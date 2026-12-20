export const MAX_BATCH_MS = 30_000;

export function createBatcher<T>(options: {
  quietMs(): number;
  maxMs?: number;
  flush(key: string, items: T[]): void;
}) {
  const maxMs = options.maxMs ?? MAX_BATCH_MS;
  const open = new Map<string, { items: T[]; since: number; timer?: ReturnType<typeof setTimeout> }>();

  return {
    add(key: string, item: T): void {
      const now = Date.now();
      const batch = open.get(key) ?? { items: [], since: now };
      batch.items.push(item);
      if (batch.timer) clearTimeout(batch.timer);
      const delay = Math.max(0, Math.min(options.quietMs(), maxMs - (now - batch.since)));
      batch.timer = setTimeout(() => {
        open.delete(key);
        options.flush(key, batch.items);
      }, delay);
      open.set(key, batch);
    },
    get size(): number {
      return open.size;
    },
    clear(): void {
      for (const batch of open.values()) {
        if (batch.timer) clearTimeout(batch.timer);
      }
      open.clear();
    },
  };
}
