import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PANEL_HTML_PATH = join(__dirname, 'panel.html');
const REPO_ROOT = resolve(__dirname, '..', '..', '..');
const DEFAULT_WORLD_ROOT = existsSync(join(REPO_ROOT, 'package.json'))
  ? REPO_ROOT
  : join(homedir(), '.gemini', 'antigravity', 'scratch', 'agent-world');
const WORLD_ROOT = process.env.AGENT_WORLD_ROOT || DEFAULT_WORLD_ROOT;
const CONFIG_PATH = join(WORLD_ROOT, 'config.local.json');

const MEM_STORE_CANDIDATES = [
  join(REPO_ROOT, 'src', 'core', 'memory-store.mjs'),
  join(WORLD_ROOT, 'src', 'core', 'memory-store.mjs'),
  join(homedir(), '.gemini', 'antigravity', 'scratch', 'agent-world', 'src', 'core', 'memory-store.mjs'),
];
const MEM_STORE_PATH = MEM_STORE_CANDIDATES.find((p) => existsSync(p));
if (!MEM_STORE_PATH) {
  throw new Error('Could not locate src/core/memory-store.mjs. Set AGENT_WORLD_ROOT to your agent-world directory.');
}
const {
  appendDiary,
  getMemoryBrief,
  getMemoryStats,
  listRoomFiles,
  readRoomFile,
  searchMemory,
  writeRoomFile,
} = await import(pathToFileURL(MEM_STORE_PATH).href);

const MIME = 'text/html;profile=mcp-app';
const URI_AGY = 'ui://agent-world/agy.html';
const URI_CODEX = 'ui://agent-world/codex.html';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const APP_ONLY_META = { ui: { visibility: ['app'] } };

const TOOLS = [
  {
    name: 'open_agy_world',
    description: '打开 🐱 AGY World（AGY QQ 桥接）控制台面板。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: URI_AGY },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: '🐱 AGY World' },
          { type: 'aux_pane', title: '🐱 AGY World' },
        ],
      },
    },
  },
  {
    name: 'open_codex_world',
    description: '打开 ⚡ Codex World（Codex QQ 桥接）控制台面板。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: {
      ui: { resourceUri: URI_CODEX },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: '⚡ Codex World' },
          { type: 'aux_pane', title: '⚡ Codex World' },
        ],
      },
    },
  },
  {
    name: 'qq_reply',
    description: '将回复文本、本机文件或图片通过 agy-world QQ 桥发送（默认发回主人私聊；仅回复四人群聊时传 target="group" + requestId，提交第1轮盲答草稿时传 target="draft" + requestId）。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要发送的正文，长回复可用空行分段' },
        files: { type: 'array', items: { type: 'string' }, description: '可选：要上传到 QQ 的本机文件路径列表' },
        images: { type: 'array', items: { type: 'string' }, description: '可选：要发送到 QQ 的本机图片路径列表' },
        target: { type: 'string', enum: ['private', 'group', 'draft'], description: '投递目标：默认 private（私聊）；四人群聊传 group；盲答草稿传 draft' },
        requestId: { type: 'string', description: '当 target 为 group 或 draft 时必填，填群聊/会议提示中的请求ID' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_brief',
    description: '读取 AGY（agy）的核心人设、记忆索引、近期日记、公共备忘与最近归档对话（开新会话时一键接回记忆）。',
    inputSchema: {
      type: 'object',
      properties: {
        recentMessages: { type: 'integer', description: '附带最近多少条归档对话（默认 8）' },
        recentDiaries: { type: 'integer', description: '附带最近几天的日记（默认 2）' },
        includePrivacy: { type: 'boolean', description: '是否包含私密模式归档（默认 true）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_search',
    description: '在 AGY（agy）的 archive.sqlite 历史对话与 room 笔记（含 shared/备忘.md）中搜索关键词。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        limit: { type: 'integer', description: '最多返回条数（默认 10）' },
        includePrivacy: { type: 'boolean', description: '是否检索私密模式归档（默认 true）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: '列出或读取 AGY（agy）记忆室中的笔记文件（如 我是谁.md、记忆索引.md、认识/主人.md、日记/YYYY-MM-DD.md 或 shared/备忘.md）。',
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
    description: '写入或追加 AGY（agy）记忆室中的 .md/.txt 笔记文件（支持 shared/备忘.md）。',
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
    description: '向 AGY（agy）的每日日记追加一条带时间戳的记录（默认写入今天）。',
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
  {
    name: 'ui_relay_poll',
    description: '桌面端 aux_pane 心跳与入站 QQ 消息拉取。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
        clientId: { type: 'string' },
        enabled: { type: 'boolean' },
        claim: { type: 'boolean' },
        takeover: { type: 'boolean', description: '显式接管当前桌面直连独占权' },
      },
      required: ['agent', 'clientId', 'enabled'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_set_privacy',
    description: '设置桌面直连私密模式开关（仅保留暗号在主对话）。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
        enabled: { type: 'boolean' },
      },
      required: ['agent', 'enabled'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_get_state',
    description: '读取 AGY World 与 Codex World 的运行状态、脱敏配置与最近日志。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_save_config',
    description: '保存 ownerQQ 及指定 Agent 的本地配置到 config.local.json。',
    inputSchema: {
      type: 'object',
      properties: {
        ownerQQ: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'codex'] },
        patch: { type: 'object' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_start_bridge',
    description: '后台启动指定 Agent 的 QQ 桥接进程。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_stop_bridge',
    description: '停止正在运行的指定 Agent QQ 桥接进程。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'ui_reset_session',
    description: '重置指定 Agent 的持久化家会话 ID（相当于 /new）。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
      },
      required: ['agent'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
];

function readJsonSafe(filePath, fallback) {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function defaultConfig() {
  return {
    ownerQQ: '',
    batchQuietMs: 1500,
    batchMaxMs: 15000,
    splitPauseMs: 600,
    maxIncomingChars: 4000,
    maxOutboundChunkChars: 1500,
    agents: {
      agy: {
        enabled: true,
        name: 'AGY',
        qq: '',
        wsUrl: 'ws://127.0.0.1:3004',
        accessToken: '',
        snowlumaConfigPath: '',
        defaultCwd: WORLD_ROOT,
        mode: 'auto',
        model: '',
        agyBin: '',
        timeoutMs: 600000,
        allowGroups: false,
      },
      codex: {
        enabled: true,
        name: 'Codex',
        qq: '',
        wsUrl: 'ws://127.0.0.1:3005',
        accessToken: '',
        snowlumaConfigPath: '',
        defaultCwd: WORLD_ROOT,
        sandbox: 'workspace-write',
        model: 'gpt-6.3-astra',
        effort: 'high',
        codexBin: '',
        timeoutMs: 600000,
        allowGroups: false,
      },
    },
  };
}

function loadRawConfig() {
  const def = defaultConfig();
  const raw = readJsonSafe(CONFIG_PATH, {});
  return {
    ...def,
    ...raw,
    agents: {
      agy: { ...def.agents.agy, ...(raw?.agents?.agy ?? {}) },
      codex: { ...def.agents.codex, ...(raw?.agents?.codex ?? {}) },
    },
  };
}

const binaryCache = new Map();

function runQuick(cmd, args) {
  return new Promise((resolveDone) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolveDone(null);
    }, 4000);
    child.on('error', () => { clearTimeout(timer); resolveDone(null); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolveDone(code === 0 ? out.trim() : null);
    });
  });
}

async function resolveBinaryInfo(id, configuredPath) {
  const cacheKey = `${id}:${configuredPath || ''}`;
  if (binaryCache.has(cacheKey)) return binaryCache.get(cacheKey);

  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  let bin = configuredPath?.trim() && existsSync(configuredPath.trim()) ? configuredPath.trim() : null;

  if (!bin) {
    const probe = await runQuick(process.platform === 'win32' ? 'where.exe' : 'which', [id]);
    if (probe) {
      const first = probe.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (first && existsSync(first)) bin = first;
    }
  }

  if (!bin && id === 'agy') {
    const candidate = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(candidate)) bin = candidate;
  }

  if (!bin && id === 'codex') {
    const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
    if (existsSync(binRoot)) {
      const { readdirSync, statSync } = await import('node:fs');
      const found = readdirSync(binRoot, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => join(binRoot, d.name, 'codex.exe'))
        .filter(p => existsSync(p))
        .map(p => ({ p, m: statSync(p).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (found[0]) bin = found[0].p;
    }
  }

  const version = bin ? await runQuick(bin, ['--version']) : null;
  const info = { binaryPath: bin, binaryVersion: version };
  binaryCache.set(cacheKey, info);
  return info;
}

function getPidFile(agent) {
  return join(WORLD_ROOT, 'state', agent, 'bridge.pid');
}

function getLogFile(agent) {
  return join(WORLD_ROOT, 'logs', `${agent}.log`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getRunningPid(agent) {
  const pidFile = getPidFile(agent);
  if (!existsSync(pidFile)) return null;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  if (isPidAlive(pid)) return pid;
  try { rmSync(pidFile, { force: true }); } catch {}
  return null;
}

function readTailLogs(agent, maxLines = 40) {
  const logFile = getLogFile(agent);
  if (!existsSync(logFile)) return [];
  try {
    const lines = readFileSync(logFile, 'utf8').split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-maxLines)
      .map(line => line.replace(/access_token=[^\s&"']+/gi, 'access_token=***'));
  } catch {
    return [];
  }
}

function pickWsEntry(raw) {
  if (Array.isArray(raw)) return raw[0] && typeof raw[0] === 'object' ? raw[0] : null;
  if (raw && typeof raw === 'object') return raw;
  return null;
}

function resolveEffectiveSnowluma(raw) {
  let effectiveWsUrl = String(raw.wsUrl || '').trim();
  let hasToken = Boolean(String(raw.accessToken || '').trim());
  const slPath = String(raw.snowlumaConfigPath || '').trim();
  if (!slPath || !existsSync(slPath)) {
    return { effectiveWsUrl, hasAccessToken: hasToken };
  }
  const parsed = readJsonSafe(slPath, null);
  if (!parsed || typeof parsed !== 'object') {
    return { effectiveWsUrl, hasAccessToken: hasToken };
  }
  const entry = pickWsEntry(parsed.networks?.wsServers) ?? pickWsEntry(parsed.ws?.wsServers);
  let port;
  let host = '127.0.0.1';
  let pathSuffix = '';
  let token = '';
  if (entry) {
    if (typeof entry.port === 'number' && Number.isFinite(entry.port)) port = entry.port;
    if (typeof entry.host === 'string' && entry.host && entry.host !== '0.0.0.0') host = entry.host;
    if (typeof entry.path === 'string' && entry.path && entry.path !== '/') {
      pathSuffix = entry.path.startsWith('/') ? entry.path : `/${entry.path}`;
    }
    token = String(entry.accessToken || entry.token || '').trim();
  }
  if (port === undefined && typeof parsed.port === 'number' && Number.isFinite(parsed.port)) port = parsed.port;
  if (!token) token = String(parsed.accessToken || parsed.token || '').trim();
  if (!effectiveWsUrl && port !== undefined) effectiveWsUrl = `ws://${host}:${port}${pathSuffix}`;
  if (!hasToken && token) hasToken = true;
  return { effectiveWsUrl, hasAccessToken: hasToken };
}

function computeIssues(cfg, agentId) {
  const issues = [];
  if (!String(cfg.ownerQQ || '').trim()) {
    issues.push('ownerQQ 未填写（必须填写主人 QQ 号以开启私聊白名单）');
  }
  const a = cfg.agents[agentId];
  const sl = resolveEffectiveSnowluma(a);
  if (!sl.effectiveWsUrl) {
    issues.push('wsUrl 与 snowlumaConfigPath 均未解析到有效地址');
  }
  if (!String(a.defaultCwd || '').trim() || !existsSync(a.defaultCwd)) {
    issues.push(`defaultCwd 不存在: ${a.defaultCwd || '(空)'}`);
  }
  return issues;
}

async function getRedactedStateSnapshot() {
  const cfg = loadRawConfig();
  const [agyBin, codexBin] = await Promise.all([
    resolveBinaryInfo('agy', cfg.agents.agy.agyBin),
    resolveBinaryInfo('codex', cfg.agents.codex.codexBin),
  ]);

  const buildAgent = (id, binInfo) => {
    const raw = cfg.agents[id];
    const sl = resolveEffectiveSnowluma(raw);
    const session = readJsonSafe(join(WORLD_ROOT, 'state', id, 'session.json'), null);
    const pid = getRunningPid(id);
    return {
      enabled: Boolean(raw.enabled),
      name: String(raw.name || id),
      qq: String(raw.qq || ''),
      wsUrl: sl.effectiveWsUrl,
      snowlumaConfigPath: String(raw.snowlumaConfigPath || ''),
      hasAccessToken: sl.hasAccessToken,
      defaultCwd: String(raw.defaultCwd || WORLD_ROOT),
      mode: id === 'agy' ? String(raw.mode || 'auto') : String(raw.sandbox || 'workspace-write'),
      model: String(raw.model || ''),
      effort: id === 'codex' ? String(raw.effort || 'high') : '',
      allowGroups: Boolean(raw.allowGroups),
      binaryPath: binInfo.binaryPath,
      binaryVersion: binInfo.binaryVersion,
      session,
      running: pid !== null,
      pid,
      desktopDirectActive: isRelayActive(id),
      privacyMode: isPrivacyMode(id),
      memoryStats: getMemoryStats(WORLD_ROOT, id),
      issues: computeIssues(cfg, id),
      logs: readTailLogs(id, 40),
    };
  };

  return {
    ownerQQ: String(cfg.ownerQQ || ''),
    batchQuietMs: cfg.batchQuietMs,
    splitPauseMs: cfg.splitPauseMs,
    configExists: existsSync(CONFIG_PATH),
    agents: {
      agy: buildAgent('agy', agyBin),
      codex: buildAgent('codex', codexBin),
    },
  };
}

function saveConfigPatch(args) {
  const cfg = loadRawConfig();
  if (typeof args.ownerQQ === 'string') {
    cfg.ownerQQ = args.ownerQQ.trim();
  }
  const agentId = args.agent;
  if ((agentId === 'agy' || agentId === 'codex') && args.patch && typeof args.patch === 'object') {
    const p = args.patch;
    const target = cfg.agents[agentId];
    if (typeof p.enabled === 'boolean') target.enabled = p.enabled;
    if (typeof p.qq === 'string') target.qq = p.qq.trim();
    if (typeof p.wsUrl === 'string') target.wsUrl = p.wsUrl.trim();
    if (typeof p.snowlumaConfigPath === 'string') target.snowlumaConfigPath = p.snowlumaConfigPath.trim();
    if (p.clearAccessToken === true) {
      target.accessToken = '';
    } else if (typeof p.accessToken === 'string' && p.accessToken.trim()) {
      target.accessToken = p.accessToken.trim();
    }
    if (typeof p.defaultCwd === 'string' && p.defaultCwd.trim()) target.defaultCwd = p.defaultCwd.trim();
    if (typeof p.model === 'string') target.model = p.model.trim();
    if (agentId === 'agy' && typeof p.mode === 'string' && p.mode.trim()) {
      target.mode = p.mode.trim();
    }
    if (agentId === 'codex') {
      if (typeof p.mode === 'string' && p.mode.trim()) target.sandbox = p.mode.trim();
      if (typeof p.effort === 'string' && p.effort.trim()) target.effort = p.effort.trim();
    }
  }
  writeJsonAtomic(CONFIG_PATH, cfg);
}

async function startBridge(agent) {
  const existingPid = getRunningPid(agent);
  if (existingPid !== null) {
    return { alreadyRunning: true, pid: existingPid };
  }
  const cfg = loadRawConfig();
  const issues = computeIssues(cfg, agent);
  if (issues.length > 0) {
    throw new Error(`配置未完成，无法启动：${issues.join('；')}`);
  }

  const logFile = getLogFile(agent);
  mkdirSync(dirname(logFile), { recursive: true });
  const pidFile = getPidFile(agent);
  mkdirSync(dirname(pidFile), { recursive: true });

  const outFd = openSync(logFile, 'a');
  const errFd = openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [join(WORLD_ROOT, 'src', 'index.ts'), '--only', agent], {
      cwd: WORLD_ROOT,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', outFd, errFd],
    });
    child.unref();
    if (child.pid) {
      writeFileSync(pidFile, String(child.pid), 'utf8');
    }
    return { alreadyRunning: false, pid: child.pid ?? null };
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }
}

async function stopBridge(agent) {
  const pid = getRunningPid(agent);
  const pidFile = getPidFile(agent);
  if (pid === null) {
    try { rmSync(pidFile, { force: true }); } catch {}
    return { stopped: false };
  }
  if (process.platform === 'win32') {
    await runQuick('taskkill', ['/PID', String(pid), '/T', '/F']);
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  try { rmSync(pidFile, { force: true }); } catch {}
  return { stopped: true, pid };
}

function resetSession(agent) {
  const sessionFile = join(WORLD_ROOT, 'state', agent, 'session.json');
  const current = readJsonSafe(sessionFile, null);
  if (current && typeof current === 'object') {
    current.sessionId = null;
    current.updatedAt = new Date().toISOString();
    writeJsonAtomic(sessionFile, current);
  }
}

function getRelayDir(agent) {
  return join(WORLD_ROOT, 'state', agent, 'relay');
}

function isRelayActive(agent, maxAgeMs = 8000) {
  const hb = readJsonSafe(join(getRelayDir(agent), 'desktop-heartbeat.json'), null);
  if (!hb || typeof hb !== 'object' || hb.enabled !== true || typeof hb.updatedAt !== 'number') return false;
  return Date.now() - hb.updatedAt <= maxAgeMs;
}

function isPrivacyMode(agent) {
  const p = readJsonSafe(join(getRelayDir(agent), 'privacy.json'), null);
  return Boolean(p && typeof p === 'object' && p.enabled === true);
}

function setPrivacyMode(agent, enabled) {
  writeJsonAtomic(join(getRelayDir(agent), 'privacy.json'), {
    enabled: Boolean(enabled),
    updatedAt: Date.now(),
  });
}

function pollRelay(args) {
  const agent = args.agent;
  if (agent !== 'agy' && agent !== 'codex') throw new Error('无效的 agent 参数');
  const clientId = String(args.clientId || '').trim();
  const enabled = Boolean(args.enabled);
  const claim = args.claim !== false;
  const takeover = Boolean(args.takeover);
  const relayDir = getRelayDir(agent);
  const hbFile = join(relayDir, 'desktop-heartbeat.json');
  const now = Date.now();
  const existing = readJsonSafe(hbFile, null);
  const existingFresh = Boolean(
    existing &&
    typeof existing === 'object' &&
    existing.enabled === true &&
    typeof existing.updatedAt === 'number' &&
    now - existing.updatedAt <= 8000
  );
  const alreadyOwner = existingFresh && existing.clientId === clientId;

  let isOwner = false;
  if (enabled) {
    if (takeover || alreadyOwner || !existingFresh) {
      writeJsonAtomic(hbFile, { enabled: true, clientId, updatedAt: now });
      isOwner = true;
    } else {
      isOwner = false;
    }
  } else {
    if (!existing || existing.clientId === clientId || !existingFresh) {
      writeJsonAtomic(hbFile, { enabled: false, clientId, updatedAt: now });
    }
    isOwner = false;
  }

  let items = [];
  if (isOwner && claim) {
    const inboxFile = join(relayDir, 'inbox.json');
    const raw = readJsonSafe(inboxFile, []);
    if (Array.isArray(raw) && raw.length > 0) {
      items = raw.filter(x => x && typeof x.prompt === 'string' && x.prompt.trim());
      writeJsonAtomic(inboxFile, []);
    }
  }

  const latest = readJsonSafe(hbFile, null);
  return {
    items,
    desktopDirectActive: isRelayActive(agent),
    isOwner,
    ownerClientId: latest && latest.enabled === true ? String(latest.clientId || '') : null,
    privacyMode: isPrivacyMode(agent),
  };
}

function queueQqReply(args) {
  const target = args?.target === undefined ? 'private' : String(args.target).trim();
  if (target !== 'private' && target !== 'group' && target !== 'draft') {
    throw new Error(`无效的 qq_reply target: ${target}`);
  }
  const requestId = typeof args?.requestId === 'string' ? args.requestId.trim() : '';
  if ((target === 'group' || target === 'draft') && !requestId) {
    throw new Error(`qq_reply 当 target=${target} 时必须提供 requestId`);
  }

  const parts = [];
  const baseText = String(args?.text ?? '').trim();
  if (baseText) parts.push(baseText);
  if (Array.isArray(args?.images)) {
    for (const img of args.images) {
      if (typeof img === 'string' && img.trim()) parts.push(`[[img:${img.trim()}]]`);
    }
  }
  if (Array.isArray(args?.files)) {
    for (const f of args.files) {
      if (typeof f === 'string' && f.trim()) parts.push(`[[file:${f.trim()}]]`);
    }
  }
  const cleaned = parts.join('\n\n').trim();
  if (!cleaned) throw new Error('qq_reply 的 text、files、images 不能全为空');
  if (getRunningPid('agy') === null) {
    throw new Error('agy-world QQ 桥当前未运行，无法发送 QQ 回复（请在侧边栏启动或运行 .\\agy-world.ps1）');
  }
  const outboxFile = join(getRelayDir('agy'), 'outbox-requests.json');
  const list = readJsonSafe(outboxFile, []);
  const next = Array.isArray(list) ? list : [];
  next.push({
    id: randomUUID(),
    text: cleaned,
    createdAt: Date.now(),
    target,
    ...(requestId ? { requestId } : {}),
  });
  writeJsonAtomic(outboxFile, next);
  return target;
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'qq_reply': {
      const target = queueQqReply(args);
      const msg =
        target === 'draft'
          ? '已提交第 1 轮盲答草稿到会议主持人。'
          : target === 'group'
            ? '已通过 agy-world 投递到四人群聊。'
            : '已通过 agy-world 发送到主人 QQ。';
      return {
        content: [{ type: 'text', text: msg }],
      };
    }
    case 'memory_brief': {
      const text = getMemoryBrief(WORLD_ROOT, 'agy', {
        recentMessages: args.recentMessages,
        recentDiaries: args.recentDiaries,
        includePrivacy: args.includePrivacy,
      });
      return { content: [{ type: 'text', text: text || '（记忆室暂无内容）' }] };
    }
    case 'memory_search': {
      const res = searchMemory(WORLD_ROOT, 'agy', {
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
        const files = listRoomFiles(WORLD_ROOT, 'agy');
        return {
          content: [{ type: 'text', text: files.length > 0 ? files.join('\n') : '（暂无笔记文件）' }],
          structuredContent: { files },
        };
      }
      const res = readRoomFile(WORLD_ROOT, 'agy', p);
      return {
        content: [{ type: 'text', text: res.exists ? res.content : `文件不存在: ${res.path}` }],
        structuredContent: res,
      };
    }
    case 'memory_write': {
      const res = writeRoomFile(WORLD_ROOT, 'agy', args.path, args.content, { append: Boolean(args.append) });
      return {
        content: [{ type: 'text', text: `已写入 ${res.path} (${res.bytes} bytes)` }],
        structuredContent: res,
      };
    }
    case 'memory_append_diary': {
      const res = appendDiary(WORLD_ROOT, 'agy', args.entry, args.date);
      return {
        content: [{ type: 'text', text: `已追加日记: ${res.path}` }],
        structuredContent: res,
      };
    }
    case 'ui_relay_poll': {
      const res = pollRelay(args);
      return {
        content: [{ type: 'text', text: `relay polled (${res.items.length})` }],
        structuredContent: res,
      };
    }
    case 'ui_set_privacy': {
      const agent = args.agent;
      if (agent !== 'agy' && agent !== 'codex') throw new Error('无效的 agent 参数');
      setPrivacyMode(agent, Boolean(args.enabled));
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: `已${args.enabled ? '开启' : '关闭'} ${agent} 私密模式。` }],
        structuredContent: snapshot,
      };
    }
    case 'open_agy_world': {
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: '已打开 🐱 AGY World 控制台。' }],
        structuredContent: { defaultAgent: 'agy', ...snapshot },
      };
    }
    case 'open_codex_world': {
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: '已打开 ⚡ Codex World 控制台。' }],
        structuredContent: { defaultAgent: 'codex', ...snapshot },
      };
    }
    case 'ui_get_state': {
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: '已刷新状态。' }],
        structuredContent: snapshot,
      };
    }
    case 'ui_save_config': {
      saveConfigPatch(args);
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: '配置已保存到 config.local.json。' }],
        structuredContent: snapshot,
      };
    }
    case 'ui_start_bridge': {
      const agent = args.agent;
      if (agent !== 'agy' && agent !== 'codex') throw new Error('无效的 agent 参数');
      await startBridge(agent);
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: `已启动 ${agent} QQ 桥。` }],
        structuredContent: snapshot,
      };
    }
    case 'ui_stop_bridge': {
      const agent = args.agent;
      if (agent !== 'agy' && agent !== 'codex') throw new Error('无效的 agent 参数');
      await stopBridge(agent);
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: `已停止 ${agent} QQ 桥。` }],
        structuredContent: snapshot,
      };
    }
    case 'ui_reset_session': {
      const agent = args.agent;
      if (agent !== 'agy' && agent !== 'codex') throw new Error('无效的 agent 参数');
      resetSession(agent);
      const snapshot = await getRedactedStateSnapshot();
      return {
        content: [{ type: 'text', text: `已重置 ${agent} 会话。` }],
        structuredContent: snapshot,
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
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'agy-world', version: '0.1.0' },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'resources/list') {
    return {
      resources: [
        { uri: URI_AGY, name: '🐱 AGY World', mimeType: MIME, _meta: { ui: { prefersBorder: false } } },
        { uri: URI_CODEX, name: '⚡ Codex World', mimeType: MIME, _meta: { ui: { prefersBorder: false } } },
      ],
    };
  }
  if (method === 'resources/templates/list') return { resourceTemplates: [] };
  if (method === 'resources/read') {
    if (p.uri !== URI_AGY && p.uri !== URI_CODEX) {
      throw new Error(`未知资源 URI: ${p.uri}`);
    }
    const defaultAgent = p.uri === URI_CODEX ? 'codex' : 'agy';
    const html = readFileSync(PANEL_HTML_PATH, 'utf8').replace(
      "/*__DEFAULT_AGENT__*/'agy'",
      `'${defaultAgent}'`,
    );
    return {
      contents: [{ uri: p.uri, mimeType: MIME, text: html }],
    };
  }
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
