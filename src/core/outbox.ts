import { readJsonFile, writeJsonFile } from './state.ts';

const INVISIBLE_ONLY = /^[\s\u200B-\u200D\u2060\uFEFF]*$/;
const MEDIA_DIRECTIVE_RE = /\[\[(file|img):([^[\]\r\n]+)\]\]/gi;

export interface MediaDirectivesResult {
  text: string;
  files: string[];
  images: string[];
}

export function extractMediaDirectives(rawText: string): MediaDirectivesResult {
  const files: string[] = [];
  const images: string[] = [];
  const cleaned = rawText
    .replace(/\r\n/g, '\n')
    .replace(MEDIA_DIRECTIVE_RE, (_full, kind: string, rawPath: string) => {
      const target = rawPath.trim();
      if (target) {
        if (kind.toLowerCase() === 'file') files.push(target);
        else images.push(target);
      }
      return '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return {
    text: INVISIBLE_ONLY.test(cleaned) ? '' : cleaned,
    files,
    images,
  };
}

export function splitReplyChunks(rawText: string, maxChars = 1500): string[] {
  const normalized = rawText.replace(/\r\n/g, '\n').trim();
  if (!normalized || INVISIBLE_ONLY.test(normalized)) return [];

  const paragraphs = normalized.split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const chunks: string[] = [];

  for (const para of paragraphs) {
    if (para.length <= maxChars) {
      chunks.push(para);
      continue;
    }
    const lines = para.split('\n');
    let current = '';
    for (const line of lines) {
      if (line.length > maxChars) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        let pos = 0;
        while (pos < line.length) {
          chunks.push(line.slice(pos, pos + maxChars));
          pos += maxChars;
        }
        continue;
      }
      const next = current ? `${current}\n${line}` : line;
      if (next.length > maxChars) {
        if (current) chunks.push(current);
        current = line;
      } else {
        current = next;
      }
    }
    if (current) chunks.push(current);
  }

  return chunks.filter(c => !INVISIBLE_ONLY.test(c));
}

export function createOutbox<T>(options: {
  send(item: T): Promise<void>;
  retryable?(error: unknown): boolean;
  dropped(item: T, reason: 'ttl' | 'stop' | 'error' | 'cancelled', error?: unknown): void;
  stillAllowed?(item: T): boolean;
  intervalMs?: number;
  ttlMs?: number;
  maxTries?: number;
  file?: string;
}) {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  const maxTries = options.maxTries ?? 40;
  const canRetry = options.retryable ?? (() => true);
  const waiting: Array<{ item: T; tries: number; since: number }> = [];
  let timer: ReturnType<typeof setInterval> | undefined;
  let flushing = false;

  function persist(): void {
    if (!options.file) return;
    try {
      writeJsonFile(options.file, waiting);
    } catch {
      // best-effort persistence
    }
  }

  function restore(): void {
    if (!options.file) return;
    const loaded = readJsonFile<unknown[]>(options.file);
    if (!loaded.ok || !loaded.found || !Array.isArray(loaded.data)) return;
    const now = Date.now();
    for (const raw of loaded.data) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as { item?: T; tries?: unknown; since?: unknown };
      if (entry.item === undefined || typeof entry.tries !== 'number' || typeof entry.since !== 'number') continue;
      if (now - entry.since > ttlMs || entry.tries >= maxTries) {
        options.dropped(entry.item, 'ttl');
      } else if (options.stillAllowed && !options.stillAllowed(entry.item)) {
        options.dropped(entry.item, 'cancelled');
      } else {
        waiting.push({ item: entry.item, tries: entry.tries, since: entry.since });
      }
    }
    persist();
  }

  async function flush(): Promise<void> {
    if (flushing) return;
    flushing = true;
    let changed = false;
    try {
      for (const entry of [...waiting]) {
        const remove = () => {
          const idx = waiting.indexOf(entry);
          if (idx >= 0) waiting.splice(idx, 1);
        };
        if (Date.now() - entry.since > ttlMs || entry.tries >= maxTries) {
          remove();
          options.dropped(entry.item, 'ttl');
          changed = true;
          continue;
        }
        if (options.stillAllowed && !options.stillAllowed(entry.item)) {
          remove();
          options.dropped(entry.item, 'cancelled');
          changed = true;
          continue;
        }
        try {
          await options.send(entry.item);
          remove();
          changed = true;
        } catch (error) {
          if (!canRetry(error)) {
            remove();
            options.dropped(entry.item, 'error', error);
            changed = true;
            continue;
          }
          entry.tries += 1;
          changed = true;
        }
      }
    } finally {
      flushing = false;
      if (changed) persist();
    }
  }

  return {
    async send(item: T): Promise<boolean> {
      if (options.stillAllowed && !options.stillAllowed(item)) {
        options.dropped(item, 'cancelled');
        return false;
      }
      try {
        await options.send(item);
        return true;
      } catch (error) {
        if (!canRetry(error)) {
          options.dropped(item, 'error', error);
          return false;
        }
        waiting.push({ item, tries: 1, since: Date.now() });
        persist();
        return false;
      }
    },
    cancelWhere(predicate: (item: T) => boolean): number {
      let removed = 0;
      for (let i = waiting.length - 1; i >= 0; i -= 1) {
        const entry = waiting[i]!;
        if (predicate(entry.item)) {
          waiting.splice(i, 1);
          options.dropped(entry.item, 'cancelled');
          removed += 1;
        }
      }
      if (removed > 0) persist();
      return removed;
    },
    get size(): number {
      return waiting.length;
    },
    flush,
    start(): void {
      if (timer) return;
      restore();
      timer = setInterval(() => {
        void flush();
      }, options.intervalMs ?? 3_000);
      timer.unref?.();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (options.file) {
        persist();
        waiting.length = 0;
        return;
      }
      for (const entry of waiting.splice(0)) {
        options.dropped(entry.item, 'stop');
      }
    },
  };
}
