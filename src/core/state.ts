import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentId, AgentSessionState } from './types.ts';

export type ReadJsonResult<T> =
  | { ok: true; found: true; data: T }
  | { ok: true; found: false }
  | { ok: false; error: string };

export function readJsonFile<T>(filePath: string): ReadJsonResult<T> {
  if (!existsSync(filePath)) return { ok: true, found: false };
  try {
    const raw = readFileSync(filePath, 'utf8');
    return { ok: true, found: true, data: JSON.parse(raw) as T };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function writeJsonFile(filePath: string, data: unknown): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export class AgentStateStore {
  readonly agentId: AgentId;
  readonly stateDir: string;
  readonly sessionFile: string;
  private state: AgentSessionState;

  constructor(options: { agentId: AgentId; baseDir: string; defaults: Omit<AgentSessionState, 'updatedAt'> }) {
    this.agentId = options.agentId;
    this.stateDir = join(options.baseDir, 'state', options.agentId);
    this.sessionFile = join(this.stateDir, 'session.json');
    this.state = {
      ...options.defaults,
      updatedAt: new Date().toISOString(),
    };
    this.load();
  }

  private load(): void {
    const res = readJsonFile<Partial<AgentSessionState>>(this.sessionFile);
    if (!res.ok || !res.found || !res.data || typeof res.data !== 'object') {
      return;
    }
    const d = res.data;
    this.state = {
      sessionId: typeof d.sessionId === 'string' && d.sessionId.trim() ? d.sessionId.trim() : null,
      cwd: typeof d.cwd === 'string' && d.cwd.trim() ? d.cwd.trim() : this.state.cwd,
      mode: typeof d.mode === 'string' && d.mode.trim() ? d.mode.trim() : this.state.mode,
      model: typeof d.model === 'string' ? d.model : this.state.model,
      effort: typeof d.effort === 'string' ? d.effort : this.state.effort,
      updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : new Date().toISOString(),
    };
  }

  get(): AgentSessionState {
    return { ...this.state };
  }

  update(patch: Partial<Omit<AgentSessionState, 'updatedAt'>>): AgentSessionState {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    writeJsonFile(this.sessionFile, this.state);
    return this.get();
  }

  resetSession(): AgentSessionState {
    return this.update({ sessionId: null });
  }
}
