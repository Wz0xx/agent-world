import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const VALID_AGENTS = new Set(['agy', 'codex']);

function assertAgentId(agentId) {
  if (!VALID_AGENTS.has(agentId)) {
    throw new Error(`Invalid agentId: ${String(agentId)}`);
  }
}

export function formatLocalDate(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatLocalDateTime(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${formatLocalDate(ms)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLocalTimeHM(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function getWorldRoot(baseDir, agentId) {
  assertAgentId(agentId);
  return join(baseDir, 'worlds', agentId);
}

export function getRoomDir(baseDir, agentId) {
  return join(getWorldRoot(baseDir, agentId), 'room');
}

export function getSharedNotePath(baseDir) {
  return join(baseDir, 'worlds', 'shared', '备忘.md');
}

export function resolveRoomFile(baseDir, agentId, relPath) {
  assertAgentId(agentId);
  const raw = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw) {
    throw new Error('文件路径不能为空');
  }
  if (raw.includes('\0') || isAbsolute(raw) || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`不允许的路径格式: ${relPath}`);
  }
  if (raw === 'shared/备忘.md' || raw === 'shared/notes.md') {
    return {
      fullPath: getSharedNotePath(baseDir),
      displayPath: 'shared/备忘.md',
      isShared: true,
    };
  }
  if (raw.startsWith('shared/')) {
    throw new Error(`共享目录仅允许读写 shared/备忘.md: ${relPath}`);
  }

  const roomDir = resolve(getRoomDir(baseDir, agentId));
  const resolved = resolve(roomDir, raw);
  if (resolved !== roomDir && !resolved.startsWith(roomDir + sep)) {
    throw new Error(`路径越界，仅允许访问当前 Agent 的 room 目录: ${relPath}`);
  }
  if (!/\.(md|txt)$/i.test(resolved)) {
    throw new Error(`仅支持读写 .md 或 .txt 文件: ${relPath}`);
  }
  return {
    fullPath: resolved,
    displayPath: relative(roomDir, resolved).replace(/\\/g, '/'),
    isShared: false,
  };
}

function writeTextAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function seedIfMissing(filePath, content) {
  if (!existsSync(filePath)) {
    writeTextAtomic(filePath, content);
  }
}

export function ensureWorldRoom(baseDir, agentId) {
  assertAgentId(agentId);
  const worldRoot = getWorldRoot(baseDir, agentId);
  const roomDir = getRoomDir(baseDir, agentId);
  mkdirSync(join(roomDir, '认识'), { recursive: true });
  mkdirSync(join(roomDir, '日记'), { recursive: true });
  mkdirSync(dirname(getSharedNotePath(baseDir)), { recursive: true });

  if (agentId === 'agy') {
    seedIfMissing(
      join(roomDir, '我是谁.md'),
      `# 我是谁 · AGY\n\n- **身份**：通过 \`agent-world\` 接入的 AGY 助手。\n- **QQ 入口**：请在 \`config.local.json\` 中配置。\n- **记忆空间**：\`worlds/agy/\`（与 \`codex\` 严格隔离，仅共享 \`shared/备忘.md\`）。\n`,
    );
    seedIfMissing(
      join(roomDir, '记忆索引.md'),
      `# 记忆索引\n\n- [主人档案](认识/主人.md)\n- [公共备忘](../shared/备忘.md)\n`,
    );
    seedIfMissing(
      join(roomDir, '认识', '主人.md'),
      `# 主人\n\n- 在此处记录你的偏好、常用项目与协作约定。\n`,
    );
  } else {
    seedIfMissing(
      join(roomDir, '我是谁.md'),
      `# 我是谁 · Codex\n\n- **身份**：通过 \`agent-world\` 接入的 Codex 助手。\n- **QQ 入口**：请在 \`config.local.json\` 中配置。\n- **记忆空间**：\`worlds/codex/\`（与 \`agy\` 严格隔离，仅共享 \`shared/备忘.md\`）。\n`,
    );
    seedIfMissing(
      join(roomDir, '记忆索引.md'),
      `# 记忆索引\n\n- [主人档案](认识/主人.md)\n- [公共备忘](../shared/备忘.md)\n`,
    );
    seedIfMissing(
      join(roomDir, '认识', '主人.md'),
      `# 主人\n\n- 在此处记录你的偏好、常用项目与协作约定。\n`,
    );
  }

  seedIfMissing(
    getSharedNotePath(baseDir),
    `# agent-world 公共备忘\n\n- 本文件为 \`agy\` 与 \`codex\` 共用的只放公共事项的白板（严禁存放任何密码或 accessToken）。\n`,
  );

  return { worldRoot, roomDir };
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      date TEXT NOT NULL,
      role TEXT NOT NULL,
      channel TEXT NOT NULL,
      privacy INTEGER NOT NULL DEFAULT 0,
      session_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text,
      content='messages',
      content_rowid='id',
      tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
  `);
}

function withArchiveDb(baseDir, agentId, fn) {
  const { worldRoot } = ensureWorldRoom(baseDir, agentId);
  const dbPath = join(worldRoot, 'archive.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    ensureSchema(db);
    return fn(db);
  } finally {
    db.close();
  }
}

export function appendArchiveMessage(baseDir, agentId, entry) {
  const text = String(entry?.text ?? '').trim();
  if (!text) return null;
  const ts = typeof entry?.ts === 'number' && Number.isFinite(entry.ts) ? entry.ts : Date.now();
  const date = formatLocalDate(ts);
  const role = String(entry?.role ?? 'user');
  const channel = String(entry?.channel ?? 'qq');
  const privacy = entry?.privacy ? 1 : 0;
  const sessionId = String(entry?.sessionId ?? '');
  const metaJson = JSON.stringify(entry?.meta ?? {});

  return withArchiveDb(baseDir, agentId, (db) => {
    const stmt = db.prepare(
      `INSERT INTO messages (ts, date, role, channel, privacy, session_id, text, meta_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const info = stmt.run(ts, date, role, channel, privacy, sessionId, text, metaJson);
    return Number(info.lastInsertRowid);
  });
}

export function getRecentMessages(baseDir, agentId, options = {}) {
  const limit = Math.max(1, Math.min(100, Number(options.limit ?? 12)));
  const includePrivacy = options.includePrivacy !== false;
  return withArchiveDb(baseDir, agentId, (db) => {
    const sql = includePrivacy
      ? `SELECT id, ts, date, role, channel, privacy, session_id, text FROM messages ORDER BY ts DESC, id DESC LIMIT ?`
      : `SELECT id, ts, date, role, channel, privacy, session_id, text FROM messages WHERE privacy = 0 ORDER BY ts DESC, id DESC LIMIT ?`;
    const rows = db.prepare(sql).all(limit);
    return rows.reverse().map((r) => ({
      id: Number(r.id),
      ts: Number(r.ts),
      date: String(r.date),
      role: String(r.role),
      channel: String(r.channel),
      privacy: Number(r.privacy),
      sessionId: String(r.session_id),
      text: String(r.text),
    }));
  });
}

function walkFiles(dir, baseDirForRel, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, baseDirForRel, out);
    } else if (entry.isFile() && /\.(md|txt)$/i.test(entry.name)) {
      out.push(relative(baseDirForRel, full).replace(/\\/g, '/'));
    }
  }
}

export function listRoomFiles(baseDir, agentId, options = {}) {
  const { roomDir } = ensureWorldRoom(baseDir, agentId);
  const includeShared = options.includeShared !== false;
  const files = [];
  walkFiles(roomDir, roomDir, files);
  files.sort((a, b) => a.localeCompare(b));
  if (includeShared && existsSync(getSharedNotePath(baseDir))) {
    files.push('shared/备忘.md');
  }
  return files;
}

export function readRoomFile(baseDir, agentId, relPath) {
  ensureWorldRoom(baseDir, agentId);
  const resolved = resolveRoomFile(baseDir, agentId, relPath);
  if (!existsSync(resolved.fullPath)) {
    return { path: resolved.displayPath, exists: false, content: '' };
  }
  return {
    path: resolved.displayPath,
    exists: true,
    content: readFileSync(resolved.fullPath, 'utf8'),
  };
}

export function writeRoomFile(baseDir, agentId, relPath, content, options = {}) {
  ensureWorldRoom(baseDir, agentId);
  const resolved = resolveRoomFile(baseDir, agentId, relPath);
  const text = String(content ?? '');
  let nextContent = text;
  if (options.append && existsSync(resolved.fullPath)) {
    const prev = readFileSync(resolved.fullPath, 'utf8');
    const sepStr = prev.length === 0 || prev.endsWith('\n') ? '' : '\n';
    nextContent = prev + sepStr + text;
  }
  writeTextAtomic(resolved.fullPath, nextContent);
  return {
    path: resolved.displayPath,
    bytes: Buffer.byteLength(nextContent, 'utf8'),
  };
}

export function appendDiary(baseDir, agentId, entry, dateStr) {
  ensureWorldRoom(baseDir, agentId);
  const targetDate = (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim()))
    ? dateStr.trim()
    : formatLocalDate();
  const relPath = `日记/${targetDate}.md`;
  const existing = readRoomFile(baseDir, agentId, relPath);
  const timeHM = formatLocalTimeHM();
  const line = `- [${timeHM}] ${String(entry ?? '').trim()}`;
  const header = existing.exists ? '' : `# ${targetDate} 日记\n\n`;
  writeRoomFile(baseDir, agentId, relPath, header + line + '\n', { append: existing.exists });
  return { path: relPath, date: targetDate };
}

function escapeFtsQuery(raw) {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/"/g, '""'))
    .filter(Boolean);
  if (tokens.length === 0) return '';
  return tokens.map((t) => `"${t}"`).join(' AND ');
}

export function searchMemory(baseDir, agentId, options = {}) {
  const query = String(options.query ?? '').trim();
  const limit = Math.max(1, Math.min(30, Number(options.limit ?? 10)));
  const includePrivacy = options.includePrivacy !== false;
  const includeShared = options.includeShared !== false;

  if (!query) {
    return { query: '', messages: [], notes: [] };
  }

  const messages = withArchiveDb(baseDir, agentId, (db) => {
    const byId = new Map();
    const privClause = includePrivacy ? '' : 'AND privacy = 0';

    const ftsQuery = escapeFtsQuery(query);
    if (ftsQuery) {
      try {
        const ftsRows = db
          .prepare(
            `SELECT m.id, m.ts, m.date, m.role, m.channel, m.privacy, m.session_id, m.text
             FROM messages_fts f
             JOIN messages m ON m.id = f.rowid
             WHERE messages_fts MATCH ? ${privClause}
             ORDER BY m.ts DESC, m.id DESC
             LIMIT ?`,
          )
          .all(ftsQuery, limit);
        for (const r of ftsRows) byId.set(Number(r.id), r);
      } catch {
        // fallback to LIKE only
      }
    }

    const likePattern = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const likeRows = db
      .prepare(
        `SELECT id, ts, date, role, channel, privacy, session_id, text
         FROM messages
         WHERE text LIKE ? ESCAPE '\\' ${privClause}
         ORDER BY ts DESC, id DESC
         LIMIT ?`,
      )
      .all(likePattern, limit);
    for (const r of likeRows) {
      if (!byId.has(Number(r.id))) byId.set(Number(r.id), r);
    }

    return Array.from(byId.values())
      .sort((a, b) => Number(b.ts) - Number(a.ts) || Number(b.id) - Number(a.id))
      .slice(0, limit)
      .map((r) => ({
        id: Number(r.id),
        ts: Number(r.ts),
        date: String(r.date),
        role: String(r.role),
        channel: String(r.channel),
        privacy: Number(r.privacy),
        sessionId: String(r.session_id),
        text: String(r.text),
      }));
  });

  const qLower = query.toLowerCase();
  const notes = [];
  const files = listRoomFiles(baseDir, agentId, { includeShared });
  for (const file of files) {
    if (notes.length >= limit) break;
    const { content } = readRoomFile(baseDir, agentId, file);
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(qLower)) {
        notes.push({
          path: file,
          line: i + 1,
          snippet: lines[i].trim().slice(0, 180),
        });
        if (notes.length >= limit) break;
      }
    }
  }

  return { query, messages, notes };
}

function truncateChars(text, max) {
  const chars = Array.from(text.trim());
  if (chars.length <= max) return text.trim();
  return `${chars.slice(0, max).join('')}…`;
}

export function getMemoryBrief(baseDir, agentId, options = {}) {
  ensureWorldRoom(baseDir, agentId);
  const recentMessagesCount = Math.max(0, Math.min(30, Number(options.recentMessages ?? 8)));
  const recentDiariesCount = Math.max(0, Math.min(7, Number(options.recentDiaries ?? 2)));
  const includePrivacy = options.includePrivacy !== false;

  const parts = [];
  const whoami = readRoomFile(baseDir, agentId, '我是谁.md');
  if (whoami.exists && whoami.content.trim()) {
    parts.push(truncateChars(whoami.content, 1200));
  }

  const index = readRoomFile(baseDir, agentId, '记忆索引.md');
  if (index.exists && index.content.trim()) {
    parts.push(truncateChars(index.content, 1200));
  }

  const files = listRoomFiles(baseDir, agentId, { includeShared: false });
  const diaryFiles = files
    .filter((f) => f.startsWith('日记/'))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, recentDiariesCount);
  if (diaryFiles.length > 0) {
    parts.push('## 近期日记');
    for (const df of diaryFiles) {
      const d = readRoomFile(baseDir, agentId, df);
      if (d.exists && d.content.trim()) {
        parts.push(`### ${df}\n${truncateChars(d.content, 1200)}`);
      }
    }
  }

  const shared = readRoomFile(baseDir, agentId, 'shared/备忘.md');
  if (shared.exists && shared.content.trim()) {
    parts.push(`## 公共备忘 (shared/备忘.md)\n${truncateChars(shared.content, 800)}`);
  }

  if (recentMessagesCount > 0) {
    const recent = getRecentMessages(baseDir, agentId, {
      limit: recentMessagesCount,
      includePrivacy,
    });
    if (recent.length > 0) {
      parts.push('## 最近归档对话');
      for (const m of recent) {
        const tag = m.privacy ? '[私密]' : '';
        parts.push(`- [${formatLocalDateTime(m.ts)}] ${m.role}${tag}: ${truncateChars(m.text.replace(/\s+/g, ' '), 220)}`);
      }
    }
  }

  return parts.join('\n\n').trim();
}

export function getMemoryStats(baseDir, agentId) {
  const counts = withArchiveDb(baseDir, agentId, (db) => {
    const row = db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN privacy = 1 THEN 1 ELSE 0 END) AS priv,
           MAX(ts) AS last_ts
         FROM messages`,
      )
      .get();
    return {
      messageCount: Number(row?.total ?? 0),
      privateCount: Number(row?.priv ?? 0),
      lastMessageAt: row?.last_ts ? Number(row.last_ts) : null,
    };
  });

  const files = listRoomFiles(baseDir, agentId, { includeShared: false });
  const diaryCount = files.filter((f) => f.startsWith('日记/')).length;
  return {
    ...counts,
    diaryCount,
    roomFileCount: files.length,
  };
}
