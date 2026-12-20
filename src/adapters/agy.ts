import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AgyAgentConfig, TurnRequest, TurnResult } from '../core/types.ts';
import { spawnProcess } from './proc.ts';

const VALID_AGY_MODES = new Set(['auto', 'accept-edits', 'plan', 'full']);

export async function resolveAgyBinary(configuredPath?: string): Promise<string | null> {
  if (configuredPath && configuredPath.trim() && existsSync(configuredPath.trim())) {
    return configuredPath.trim();
  }

  try {
    const probe = await spawnProcess({
      command: process.platform === 'win32' ? 'where.exe' : 'which',
      args: ['agy'],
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

  const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const candidates = [
    join(localAppData, 'agy', 'bin', 'agy.exe'),
    join(homedir(), '.local', 'bin', 'agy'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }

  return null;
}

export function buildAgyPrompt(prompt: string, imagePaths: string[]): string {
  if (imagePaths.length === 0) return prompt;
  const lines = imagePaths.map(p => `- ${p}`);
  return `${prompt}\n\n[附带本地图片，请使用 read_file 工具查看]\n${lines.join('\n')}`;
}

export function buildAgyArgs(options: {
  mode: string;
  model?: string;
  sessionId?: string | null;
  outputFormat?: 'json' | 'text';
  prompt: string;
}): string[] {
  const args: string[] =
    options.mode === 'full'
      ? ['--dangerously-skip-permissions', '--output-format', options.outputFormat ?? 'json']
      : ['--mode', options.mode || 'auto', '--output-format', options.outputFormat ?? 'json'];
  if (options.sessionId) {
    args.push('--conversation', options.sessionId);
  }
  if (options.model && options.model.trim()) {
    args.push('--model', options.model.trim());
  }
  args.push('-p', options.prompt);
  return args;
}

export interface ParsedAgyOutput {
  sessionId: string | null;
  reply: string;
  error: string | null;
}

export function parseAgyOutput(stdout: string): ParsedAgyOutput {
  const trimmed = stdout.trim();
  if (!trimmed) return { sessionId: null, reply: '', error: null };

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const sessionId =
      (typeof obj.conversation_id === 'string' && obj.conversation_id) ||
      (typeof obj.conversationId === 'string' && obj.conversationId) ||
      (typeof obj.session_id === 'string' && obj.session_id) ||
      (typeof obj.sessionId === 'string' && obj.sessionId) ||
      null;

    const reply =
      (typeof obj.response === 'string' && obj.response) ||
      (typeof obj.result === 'string' && obj.result) ||
      (typeof obj.text === 'string' && obj.text) ||
      (typeof obj.output === 'string' && obj.output) ||
      (typeof obj.message === 'string' && obj.message) ||
      '';

    const error = typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : null;
    return { sessionId, reply: reply.trim(), error };
  } catch {
    return { sessionId: null, reply: trimmed, error: null };
  }
}

export function createAgyAdapter(config: AgyAgentConfig): AgentAdapter {
  return {
    id: 'agy',
    name: config.name || 'AGY',

    async resolveBinary(): Promise<string | null> {
      return resolveAgyBinary(config.agyBin);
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
      if (m === 'full' || m === 'yolo' || m === 'dangerously-skip-permissions' || m === 'all') {
        return { ok: true, value: 'full' };
      }
      if (m === 'ro' || m === 'readonly' || m === 'plan') {
        return { ok: true, value: 'plan' };
      }
      if (m === 'edit' || m === 'accept-edits' || m === 'write') {
        return { ok: true, value: 'accept-edits' };
      }
      if (VALID_AGY_MODES.has(m)) {
        return { ok: true, value: m };
      }
      return {
        ok: false,
        error: `AGY 不支持模式 "${mode}"，可选: full (免确认)、auto、accept-edits、plan (ro)`,
      };
    },

    async runTurn(req: TurnRequest): Promise<TurnResult> {
      const binary = await resolveAgyBinary(config.agyBin);
      if (!binary) {
        throw new Error('未找到 agy.exe，请先安装 Antigravity CLI 或在 config.local.json 配置 agents.agy.agyBin');
      }

      const fullPrompt = buildAgyPrompt(req.prompt, req.images.map(i => i.localPath));
      const args = buildAgyArgs({
        mode: req.state.mode || config.mode || 'auto',
        model: req.state.model || config.model,
        sessionId: req.state.sessionId,
        outputFormat: 'json',
        prompt: fullPrompt,
      });

      const res = await spawnProcess({
        command: binary,
        args,
        cwd: req.state.cwd,
        timeoutMs: config.timeoutMs,
        signal: req.signal,
      });

      if (res.aborted) {
        throw new Error('任务已被 /stop 中断');
      }
      if (res.timedOut) {
        throw new Error(`AGY 执行超时 (${Math.round(config.timeoutMs / 1000)}s)`);
      }

      const parsed = parseAgyOutput(res.stdout);
      if (!parsed.reply && (res.exitCode !== 0 || parsed.error)) {
        const detail = parsed.error || res.stderr.trim() || `exit code ${res.exitCode}`;
        throw new Error(detail);
      }
      if (!parsed.reply) {
        console.warn(
          `[agy] empty reply from CLI (exit=${res.exitCode}): stdout=${res.stdout.trim().slice(0, 240)} stderr=${res.stderr.trim().slice(0, 240)}`,
        );
      }

      return {
        reply: parsed.reply,
        sessionId: parsed.sessionId ?? req.state.sessionId,
      };
    },
  };
}
