import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AgentAdapter, CodexAgentConfig, TurnRequest, TurnResult } from '../core/types.ts';
import { activeWriterError, queueTurn, writerBusy } from './desktop-queue.ts';
import { spawnProcess } from './proc.ts';

export function isInGitRepo(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  let current = resolve(dirPath);
  while (current) {
    if (existsSync(join(current, '.git'))) return true;
    const parent = dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return false;
}

export async function resolveCodexBinary(configuredPath?: string): Promise<string | null> {
  if (configuredPath && configuredPath.trim() && existsSync(configuredPath.trim())) {
    return configuredPath.trim();
  }

  try {
    const probe = await spawnProcess({
      command: process.platform === 'win32' ? 'where.exe' : 'which',
      args: ['codex'],
      cwd: process.cwd(),
      timeoutMs: 5_000,
    });
    if (probe.exitCode === 0) {
      const first = probe.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
      if (first && existsSync(first)) return first;
    }
  } catch {
    // ignore PATH lookup error
  }

  const home = homedir();
  const codexConfig = join(home, '.codex', 'config.toml');
  if (existsSync(codexConfig)) {
    try {
      const content = readFileSync(codexConfig, 'utf8');
      const match = content.match(/CODEX_CLI_PATH\s*=\s*['"]([^'"]+)['"]/);
      if (match?.[1] && existsSync(match[1])) return match[1];
    } catch {
      // ignore config read error
    }
  }

  const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const binRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
  if (existsSync(binRoot)) {
    try {
      const candidates = readdirSync(binRoot, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => join(binRoot, d.name, 'codex.exe'))
        .filter(p => existsSync(p))
        .map(p => ({ path: p, mtimeMs: statSync(p).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates[0]) return candidates[0].path;
    } catch {
      // ignore scan error
    }
  }

  return null;
}

export function buildCodexArgs(options: {
  cwd: string;
  sandbox: string;
  model: string;
  effort: string;
  sessionId?: string | null;
  images?: string[];
  lastMessageFile?: string;
  skipGitRepoCheck?: boolean;
}): string[] {
  const args: string[] = ['exec', '-C', options.cwd, '-s', options.sandbox];

  if (options.sessionId) {
    args.push('resume', options.sessionId);
  }

  if (options.model) {
    args.push('-m', options.model);
  }
  if (options.effort) {
    args.push('-c', `model_reasoning_effort=${options.effort}`);
  }
  args.push('-c', 'approval_policy="never"');
  if (options.skipGitRepoCheck ?? !isInGitRepo(options.cwd)) {
    args.push('--skip-git-repo-check');
  }
  for (const img of options.images ?? []) {
    args.push('-i', img);
  }
  args.push('--json');
  if (options.lastMessageFile) {
    args.push('-o', options.lastMessageFile);
  }
  args.push('-');
  return args;
}

export interface ParsedCodexJsonl {
  sessionId: string | null;
  messages: string[];
  errors: string[];
}

export function parseCodexJsonl(lines: string[]): ParsedCodexJsonl {
  let sessionId: string | null = null;
  const messages: string[] = [];
  const errors: string[] = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'thread.started' && typeof obj.thread_id === 'string' && obj.thread_id) {
      sessionId = obj.thread_id;
    } else if (typeof obj.session_id === 'string' && obj.session_id) {
      sessionId = obj.session_id;
    } else if (type === 'item.completed' && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>;
      if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        messages.push(item.text.trim());
      }
    } else if (type === 'error' && typeof obj.message === 'string' && obj.message.trim()) {
      errors.push(obj.message.trim());
    } else if (type === 'turn.failed' && obj.error && typeof obj.error === 'object') {
      const errObj = obj.error as Record<string, unknown>;
      if (typeof errObj.message === 'string' && errObj.message.trim()) {
        errors.push(errObj.message.trim());
      }
    }
  }

  return { sessionId, messages, errors };
}

export function createCodexAdapter(config: CodexAgentConfig): AgentAdapter {
  return {
    id: 'codex',
    usesQueue: writerBusy,
    name: config.name || 'Codex',

    async resolveBinary(): Promise<string | null> {
      return resolveCodexBinary(config.codexBin);
    },

    async getBinaryVersion(binaryPath: string): Promise<string | null> {
      try {
        const res = await spawnProcess({
          command: binaryPath,
          args: ['--version'],
          cwd: process.cwd(),
          timeoutMs: 5_000,
        });
        return res.exitCode === 0 ? res.stdout.trim() || null : null;
      } catch {
        return null;
      }
    },

    normalizeMode(mode: string): { ok: true; value: string } | { ok: false; error: string } {
      const m = mode.trim().toLowerCase();
      if (m === 'ro' || m === 'read-only' || m === 'readonly') {
        return { ok: true, value: 'read-only' };
      }
      if (m === 'write' || m === 'rw' || m === 'workspace-write') {
        return { ok: true, value: 'workspace-write' };
      }
      if (m === 'full' || m === 'danger-full-access' || m === 'all') {
        return { ok: true, value: 'danger-full-access' };
      }
      return {
        ok: false,
        error: `Codex 不支持模式 "${mode}"，可选: read-only (ro)、workspace-write (write)、danger-full-access (full)`,
      };
    },

    async runTurn(req: TurnRequest): Promise<TurnResult> {
      const binary = await resolveCodexBinary(config.codexBin);
      if (!binary) {
        throw new Error('未找到 codex.exe，请在 config.local.json 中配置 agents.codex.codexBin');
      }

      const sendQueued = () => {
        req.onRoute?.('queue');
        return queueTurn(binary, req, config.timeoutMs);
      };
      if (writerBusy(req.state.sessionId)) return sendQueued();
      req.onRoute?.('cli');
      const lastMsgFile = join(tmpdir(), `agent-world-codex-${randomUUID()}.txt`);
      const args = buildCodexArgs({
        cwd: req.state.cwd,
        sandbox: req.state.mode || config.sandbox || 'workspace-write',
        model: req.state.model || config.model || 'gpt-6.3-astra',
        effort: req.state.effort || config.effort || 'high',
        sessionId: req.state.sessionId,
        images: req.images.map(img => img.localPath),
        lastMessageFile: lastMsgFile,
      });

      const lines: string[] = [];
      try {
        const res = await spawnProcess({
          command: binary,
          args,
          cwd: req.state.cwd,
          stdinText: req.prompt,
          timeoutMs: config.timeoutMs,
          idleTimeoutMs: config.idleTimeoutMs,
          signal: req.signal,
          onStdoutLine: (line) => {
            lines.push(line);
          },
        });

        if (res.aborted) {
          throw new Error('任务已被 /stop 中断');
        }
        if (res.idleTimedOut) {
          throw new Error(`Codex 已连续 ${Math.round(config.idleTimeoutMs / 1000)} 秒无任何响应（疑似网络或上游服务卡住），已自动中断，请重试`);
        }
        if (res.timedOut) {
          throw new Error(`Codex 执行超时 (${Math.round(config.timeoutMs / 1000)}s)`);
        }

        const parsed = parseCodexJsonl(lines);
        let fileReply = '';
        if (existsSync(lastMsgFile)) {
          try {
            fileReply = readFileSync(lastMsgFile, 'utf8').trim();
          } catch {
            // ignore temp file read error
          }
        }

        const reply = fileReply || parsed.messages[parsed.messages.length - 1] || '';
        if (res.exitCode !== 0 && !reply) {
          // A competing writer may have acquired the lock since the read probe.
          // Only switch routes on a confirmed resume failure before any turn started.
          if (req.state.sessionId && /thread\/resume/.test(res.stderr + parsed.errors.join(' ')) &&
              activeWriterError(res.stderr + parsed.errors.join(' ')) &&
              !lines.some(line => /"type"\s*:\s*"(turn\.started|item\.started|item\.completed)"/.test(line))) {
            return await sendQueued();
          }
          const detail = parsed.errors[parsed.errors.length - 1] || res.stderr.trim() || `exit code ${res.exitCode}`;
          throw new Error(detail);
        }

        return {
          reply,
          sessionId: parsed.sessionId ?? req.state.sessionId,
        };
      } finally {
        await rm(lastMsgFile, { force: true }).catch(() => {});
      }
    },
  };
}
