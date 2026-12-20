import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  appendArchiveMessage,
  appendDiary,
  ensureWorldRoom,
  getMemoryBrief,
  getMemoryStats,
  getRecentMessages,
  listRoomFiles,
  readRoomFile,
  searchMemory,
  writeRoomFile,
} from '../src/core/memory.ts';

const CODEX_MCP_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'mcp', 'codex-memory-mcp.mjs');

function startCodexMcp(tempRoot: string) {
  const child = spawn(process.execPath, [CODEX_MCP_PATH], {
    windowsHide: true,
    env: { ...process.env, AGENT_WORLD_ROOT: tempRoot },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let seq = 0;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    const id = typeof msg.id === 'number' ? msg.id : null;
    if (id !== null && pending.has(id)) {
      const resolve = pending.get(id)!;
      pending.delete(id);
      resolve(msg);
    }
  });

  function call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex MCP timeout for ${method}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  return {
    call,
    close() {
      rl.close();
      child.kill();
    },
  };
}

describe('phase 2 memory room & sqlite archive', () => {
  it('seeds rooms idempotently, isolates agents (1A), shares shared/备忘.md, and archives+searches (2存)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mem-'));
    try {
      ensureWorldRoom(dir, 'agy');
      ensureWorldRoom(dir, 'codex');

      writeRoomFile(dir, 'agy', '认识/测试.md', '# 测试\nAGY 专属笔记\n');
      // Idempotent re-seed must not overwrite existing files
      ensureWorldRoom(dir, 'agy');
      assert.match(readRoomFile(dir, 'agy', '认识/测试.md').content, /AGY 专属笔记/);

      // Isolation: codex cannot see agy's note, and path traversal is blocked
      assert.equal(readRoomFile(dir, 'codex', '认识/测试.md').exists, false);
      assert.throws(() => readRoomFile(dir, 'agy', '../codex/room/我是谁.md'));
      assert.throws(() => writeRoomFile(dir, 'agy', '..\\..\\evil.txt', 'nope'));

      // Shared board works for both
      writeRoomFile(dir, 'agy', 'shared/备忘.md', '# 公共\n端口3004\n');
      assert.match(readRoomFile(dir, 'codex', 'shared/备忘.md').content, /端口3004/);

      // Archive normal + privacy=1 messages
      appendArchiveMessage(dir, 'agy', {
        ts: 1000,
        role: 'user',
        channel: 'qq-desktop',
        privacy: 0,
        text: 'Hello biological clocks',
      });
      appendArchiveMessage(dir, 'agy', {
        ts: 2000,
        role: 'assistant',
        channel: 'qq-reply',
        privacy: 1,
        text: '私密暗号测试内容',
      });
      appendArchiveMessage(dir, 'codex', {
        ts: 3000,
        role: 'user',
        channel: 'qq-cli',
        privacy: 0,
        text: 'Codex 专属记录',
      });

      assert.equal(getRecentMessages(dir, 'agy', { limit: 10, includePrivacy: true }).length, 2);
      assert.equal(getRecentMessages(dir, 'agy', { limit: 10, includePrivacy: false }).length, 1);

      // Search Chinese 2-char & English keywords
      const zhHit = searchMemory(dir, 'agy', { query: '私密' });
      assert.equal(zhHit.messages.length, 1);
      assert.equal(zhHit.messages[0]?.privacy, 1);

      const enHit = searchMemory(dir, 'agy', { query: 'biological' });
      assert.equal(enHit.messages.length, 1);

      // Cross-agent isolation on search
      assert.equal(searchMemory(dir, 'agy', { query: 'Codex 专属' }).messages.length, 0);
      assert.equal(searchMemory(dir, 'codex', { query: '私密暗号' }).messages.length, 0);

      // Diary & brief & stats
      appendDiary(dir, 'agy', '今天测试通过啦', '2026-12-18');
      const brief = getMemoryBrief(dir, 'agy');
      assert.match(brief, /我是谁 · AGY/);
      assert.match(brief, /今天测试通过啦/);
      assert.match(brief, /\[私密\]/);

      const stats = getMemoryStats(dir, 'agy');
      assert.equal(stats.messageCount, 2);
      assert.equal(stats.privateCount, 1);
      assert.equal(stats.diaryCount, 1);
      assert.ok(listRoomFiles(dir, 'agy').includes('shared/备忘.md'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes codex_world_memory MCP tools scoped to codex', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aw-codex-mcp-'));
    const client = startCodexMcp(tempRoot);
    try {
      const init = await client.call('initialize', { protocolVersion: '2025-11-25' });
      assert.ok((init.result as Record<string, unknown>).capabilities);

      const toolsRes = await client.call('tools/list');
      const tools = (toolsRes.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      assert.deepEqual(tools, [
        'memory_brief',
        'memory_search',
        'memory_read',
        'memory_write',
        'memory_append_diary',
      ]);

      await client.call('tools/call', {
        name: 'memory_write',
        arguments: { path: '认识/测试Codex.md', content: 'Codex 记忆测试' },
      });
      await client.call('tools/call', {
        name: 'memory_append_diary',
        arguments: { entry: 'Codex 日记条目', date: '2026-12-18' },
      });

      const searchRes = await client.call('tools/call', {
        name: 'memory_search',
        arguments: { query: '记忆测试' },
      });
      const sc = (searchRes.result as { structuredContent: { notes: Array<{ path: string }> } }).structuredContent;
      assert.equal(sc.notes.length, 1);
      assert.equal(sc.notes[0]?.path, '认识/测试Codex.md');

      const briefRes = await client.call('tools/call', {
        name: 'memory_brief',
        arguments: {},
      });
      const briefText = (briefRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
      assert.match(briefText, /我是谁 · Codex/);
      assert.match(briefText, /Codex 日记条目/);
    } finally {
      client.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
