import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  appendDiary,
  getMemoryBrief,
  listRoomFiles,
  readRoomFile,
  searchMemory,
  writeRoomFile,
} from '../core/memory-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORLD_ROOT = resolve(__dirname, '..', '..');
const WORLD_ROOT = process.env.AGENT_WORLD_ROOT || DEFAULT_WORLD_ROOT;
const AGENT_ID = 'codex';
const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'memory_brief',
    description: '读取Codex（codex）的核心人设、记忆索引、近期日记、公共备忘与最近归档对话（开新会话时一键接回记忆）。',
    inputSchema: {
      type: 'object',
      properties: {
        recentMessages: { type: 'integer', description: '附带最近多少条归档对话（默认 8）' },
        recentDiaries: { type: 'integer', description: '附带最近几天的日记（默认 2）' },
        includePrivacy: { type: 'boolean', description: '是否包含私密归档（默认 true）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: '在Codex（codex）的 archive.sqlite 历史对话与 room 笔记（含 shared/备忘.md）中搜索关键词。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'integer', description: '最多返回条数（默认 10）' },
        includePrivacy: { type: 'boolean', description: '是否检索私密归档（默认 true）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: '列出或读取Codex（codex）记忆室中的笔记文件（如 我是谁.md、记忆索引.md、认识/主人.md、日记/YYYY-MM-DD.md 或 shared/备忘.md）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对 room 的路径；留空或 "/" 则列出全部文件' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_write',
    description: '写入或追加Codex（codex）记忆室中的 .md/.txt 笔记文件（支持 shared/备忘.md）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对 room 的路径（如 认识/主人.md、记忆索引.md 或 shared/备忘.md）' },
        content: { type: 'string', description: '写入内容' },
        append: { type: 'boolean', description: '是否追加到末尾（默认 false 覆盖）' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_append_diary',
    description: '向Codex（codex）的每日日记追加一条带时间戳的记录（默认写入今天）。',
    inputSchema: {
      type: 'object',
      properties: {
        entry: { type: 'string', description: '日记条目正文' },
        date: { type: 'string', description: '可选 YYYY-MM-DD 日期，默认今天' },
      },
      required: ['entry'],
      additionalProperties: false,
    },
  },
];

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'memory_brief': {
      const text = getMemoryBrief(WORLD_ROOT, AGENT_ID, {
        recentMessages: args.recentMessages,
        recentDiaries: args.recentDiaries,
        includePrivacy: args.includePrivacy,
      });
      return { content: [{ type: 'text', text: text || '（记忆室暂无内容）' }] };
    }
    case 'memory_search': {
      const res = searchMemory(WORLD_ROOT, AGENT_ID, {
        query: args.query,
        limit: args.limit,
        includePrivacy: args.includePrivacy,
      });
      const lines = [];
      if (res.notes.length > 0) {
        lines.push('【笔记命中】');
        for (const n of res.notes) lines.push(`- ${n.path}:${n.line} | ${n.snippet}`);
      }
      if (res.messages.length > 0) {
        lines.push('【对话归档】');
        for (const m of res.messages) {
          const priv = m.privacy ? '[私密]' : '';
          lines.push(`- [${m.date}] ${m.role}${priv}: ${m.text}`);
        }
      }
      return {
        content: [{ type: 'text', text: lines.length > 0 ? lines.join('\n') : `未找到与「${args.query}」相关的记忆。` }],
        structuredContent: res,
      };
    }
    case 'memory_read': {
      const p = String(args.path ?? '').trim();
      if (!p || p === '/') {
        const files = listRoomFiles(WORLD_ROOT, AGENT_ID);
        return {
          content: [{ type: 'text', text: files.length > 0 ? files.join('\n') : '（暂无笔记文件）' }],
          structuredContent: { files },
        };
      }
      const res = readRoomFile(WORLD_ROOT, AGENT_ID, p);
      return {
        content: [{ type: 'text', text: res.exists ? res.content : `文件不存在: ${res.path}` }],
        structuredContent: res,
      };
    }
    case 'memory_write': {
      const res = writeRoomFile(WORLD_ROOT, AGENT_ID, args.path, args.content, { append: Boolean(args.append) });
      return {
        content: [{ type: 'text', text: `已写入 ${res.path} (${res.bytes} bytes)` }],
        structuredContent: res,
      };
    }
    case 'memory_append_diary': {
      const res = appendDiary(WORLD_ROOT, AGENT_ID, args.entry, args.date);
      return {
        content: [{ type: 'text', text: `已追加日记: ${res.path}` }],
        structuredContent: res,
      };
    }
    default:
      throw new Error(`未知工具: ${name}`);
  }
}

async function dispatch(req) {
  const method = req.method;
  const p = req.params ?? {};

  if (method === 'initialize') {
    const requested = p.protocolVersion;
    const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'codex-world-memory', version: '0.1.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'resources/list') return { resources: [] };
  if (method === 'resources/templates/list') return { resourceTemplates: [] };
  if (method === 'tools/call') {
    try {
      return await handleToolCall(p.name, p.arguments ?? {});
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      };
    }
  }

  const err = new Error(`Method not found: ${method}`);
  err.code = -32601;
  throw err;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return;

  try {
    const result = await dispatch(req);
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
  } catch (err) {
    const code = typeof err?.code === 'number' ? err.code : -32603;
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code, message } })}\n`);
  }
});
