import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentId } from './types.ts';
import { readJsonFile, writeJsonFile } from './state.ts';

export interface DesktopHeartbeat {
  enabled: boolean;
  clientId: string;
  updatedAt: number;
}

export interface DesktopInboxItem {
  id: string;
  receivedAt: number;
  prompt: string;
  images: string[];
  channel?: 'private' | 'group' | 'meeting';
  requestId?: string;
}

export interface DesktopOutboxItem {
  id: string;
  text: string;
  createdAt: number;
  target?: 'private' | 'group' | 'draft';
  requestId?: string;
}

export interface DesktopPrivacyState {
  enabled: boolean;
  updatedAt: number;
}

export function getRelayDir(baseDir: string, agentId: AgentId): string {
  return join(baseDir, 'state', agentId, 'relay');
}

export function isDesktopDirectActive(relayDir: string, maxAgeMs = 8_000, now = Date.now()): boolean {
  const res = readJsonFile<DesktopHeartbeat>(join(relayDir, 'desktop-heartbeat.json'));
  if (!res.ok || !res.found || !res.data || typeof res.data !== 'object') return false;
  if (res.data.enabled !== true) return false;
  if (typeof res.data.updatedAt !== 'number') return false;
  return now - res.data.updatedAt <= maxAgeMs;
}

export function enqueueDesktopInbox(relayDir: string, item: DesktopInboxItem): void {
  const file = join(relayDir, 'inbox.json');
  const res = readJsonFile<DesktopInboxItem[]>(file);
  const list = res.ok && res.found && Array.isArray(res.data) ? res.data : [];
  list.push(item);
  writeJsonFile(file, list);
}

export function hasDesktopInboxItem(relayDir: string, id: string): boolean {
  const file = join(relayDir, 'inbox.json');
  const res = readJsonFile<DesktopInboxItem[]>(file);
  if (!res.ok || !res.found || !Array.isArray(res.data)) return false;
  return res.data.some(entry => entry && entry.id === id);
}

export function removeDesktopInboxItem(relayDir: string, id: string): boolean {
  const file = join(relayDir, 'inbox.json');
  const res = readJsonFile<DesktopInboxItem[]>(file);
  if (!res.ok || !res.found || !Array.isArray(res.data)) return false;
  const next = res.data.filter(entry => entry && entry.id !== id);
  if (next.length === res.data.length) return false;
  writeJsonFile(file, next);
  return true;
}

export function drainOutboxRequests(relayDir: string): DesktopOutboxItem[] {
  const file = join(relayDir, 'outbox-requests.json');
  const res = readJsonFile<DesktopOutboxItem[]>(file);
  if (!res.ok || !res.found || !Array.isArray(res.data) || res.data.length === 0) return [];
  const items = res.data.filter(x => x && typeof x.text === 'string' && x.text.trim());
  writeJsonFile(file, []);
  return items;
}

export function isPrivacyModeEnabled(relayDir: string): boolean {
  const res = readJsonFile<DesktopPrivacyState>(join(relayDir, 'privacy.json'));
  if (!res.ok || !res.found || !res.data || typeof res.data !== 'object') return false;
  return res.data.enabled === true;
}

export function setPrivacyMode(relayDir: string, enabled: boolean): DesktopPrivacyState {
  const state: DesktopPrivacyState = { enabled, updatedAt: Date.now() };
  writeJsonFile(join(relayDir, 'privacy.json'), state);
  return state;
}

export function writePrivateMessageFile(relayDir: string, id: string, content: string, maxKeep = 30): string {
  const privateDir = join(relayDir, 'private');
  mkdirSync(privateDir, { recursive: true });
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '') || String(Date.now());
  const targetFile = join(privateDir, `${safeId}.txt`);
  const tmpFile = `${targetFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, content, 'utf8');
  renameSync(tmpFile, targetFile);

  if (maxKeep > 0) {
    try {
      const files = readdirSync(privateDir)
        .filter(name => name.endsWith('.txt'))
        .map(name => {
          const full = join(privateDir, name);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const extra of files.slice(maxKeep)) {
        rmSync(extra.full, { force: true });
      }
    } catch {
      // best-effort pruning
    }
  }

  return targetFile;
}
