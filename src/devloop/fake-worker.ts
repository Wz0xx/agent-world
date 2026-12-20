/**
 * Phase 2A scripted fake workers for offline demos and tests.
 * Each round's behaviour is a script entry; no model is ever called.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DevWorker, DevWorkerContext, DevWorkerResult, ReviewWorker, ReviewWorkerContext } from './contracts.ts';

export type DevScriptStep = (ctx: DevWorkerContext) => DevWorkerResult | Promise<DevWorkerResult>;
export type ReviewScriptStep = (ctx: ReviewWorkerContext) => unknown | Promise<unknown>;

export interface CallLog {
  role: 'dev' | 'review';
  round: number;
  dispatchId: string;
}

/** Write files relative to the job workspace, then report success. */
export function writeFiles(files: Record<string, string>, summary = 'scripted edit'): DevScriptStep {
  return (ctx) => {
    for (const [rel, content] of Object.entries(files)) {
      const p = join(ctx.projectDir, rel);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, content);
    }
    return { ok: true, summary, selfCheckNotes: `files: ${Object.keys(files).join(', ')}` };
  };
}

/** Wait until aborted (simulates a long-running worker that must be stoppable). */
export function hangUntilAborted(onStart?: (ctx: DevWorkerContext | ReviewWorkerContext) => void) {
  return (ctx: DevWorkerContext | ReviewWorkerContext) =>
    new Promise<never>((_, reject) => {
      onStart?.(ctx);
      if (ctx.signal.aborted) return reject(ctx.signal.reason);
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true });
    });
}

export const approve = (notes = 'looks good'): ReviewScriptStep => () => ({ verdict: 'approve', blockers: [], notes });

export const requestChanges = (id: string, summary: string, reproHint = 'rerun the gate'): ReviewScriptStep => (ctx) => ({
  verdict: 'request_changes',
  blockers: [{ id, severity: 'high', area: ctx.changedFiles[0] ?? 'src/', summary, reproHint }],
  notes: 'please fix',
});

export function createScriptedDevWorker(script: DevScriptStep[], log: CallLog[] = [], id = 'fake-agy') {
  let i = 0;
  const worker: DevWorker = {
    id,
    async develop(ctx) {
      log.push({ role: 'dev', round: ctx.round, dispatchId: ctx.dispatchId });
      const s = script[Math.min(i, script.length - 1)];
      i += 1;
      if (!s) return { ok: false, summary: '', error: 'no script step' };
      return s(ctx);
    },
  };
  return worker;
}

export function createScriptedReviewWorker(script: ReviewScriptStep[], log: CallLog[] = [], id = 'fake-codex-readonly') {
  let i = 0;
  const worker: ReviewWorker = {
    id,
    async review(ctx) {
      log.push({ role: 'review', round: ctx.round, dispatchId: ctx.dispatchId });
      const s = script[Math.min(i, script.length - 1)];
      i += 1;
      if (!s) return null;
      return s(ctx);
    },
  };
  return worker;
}
