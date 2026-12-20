import { validateReviewOutput, type DevWorker, type ReviewWorker } from './contracts.ts';
import type { TaskWorkspace } from './workspace.ts';
import { sanitizeTextForSharing } from './snapshot.ts';

// Transport is supplied by a trusted operator, never by the chat message.
// No paths to the host, credentials, conversations, DB handles or executable commands cross this boundary.
export type TaskChannel = (input: string, signal: AbortSignal) => Promise<string>;
export function createProposalWorkers(ws: TaskWorkspace, dev: TaskChannel, review: TaskChannel) {
  if (dev === review) throw Error('separate_channels_required');
  let boundJob: string | undefined;
  async function request(role: 'dev' | 'review', ctx: Parameters<DevWorker['develop']>[0] | Parameters<ReviewWorker['review']>[0]) {
    ctx.signal.throwIfAborted();
    boundJob ??= ctx.jobId;
    if (ctx.jobId !== boundJob || ctx.projectDir !== ws.projectDir) throw Error('wrong_task');
    const version = ws.version();
    if ('version' in ctx && (ctx.version !== version || ctx.gateResult.status !== 'regression_pass')) throw Error('wrong_version');
    const files = ws.material(role === 'review');
    if ('cumulativeChangedFiles' in ctx && ctx.cumulativeChangedFiles.some(p => !files.some(f => f.path === p))) throw Error('incomplete_review');
    const message = JSON.stringify({
      role, dispatchId:ctx.dispatchId, round:ctx.round, version, files,
      goal:sanitizeTextForSharing(ctx.goal, 2000),
      blockers:ctx.previousBlockers.map(b => ({
        id:b.id, severity:b.severity, area:sanitizeTextForSharing(b.area,200),
        summary:sanitizeTextForSharing(b.summary,500), reproHint:sanitizeTextForSharing(b.reproHint ?? '',800),
      })),
      ...('previousGate' in ctx ? { previousGate:ctx.previousGate } : { gate:ctx.gate, status:ctx.gateResult.status }),
    });
    if (Buffer.byteLength(message) > 512 * 1024) throw Error('input_too_large');
    const raw = await (role === 'dev' ? dev : review)(message, ctx.signal);
    ctx.signal.throwIfAborted();
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > 512 * 1024) throw Error('bad_output_size');
    const reply = JSON.parse(raw);
    if (reply?.dispatchId !== ctx.dispatchId || reply?.version !== version || ws.version() !== version) throw Error('stale_reply');
    return reply.payload;
  }
  const devWorker: DevWorker = {
    id:'proposal-dev',
    async develop(ctx) {
      const p = await request('dev', ctx);
      if (!p || typeof p.summary !== 'string' || !p.summary.trim() || Object.keys(p).some(k=>!['summary','edits'].includes(k))) throw Error('bad_proposal');
      ws.apply(p.edits, ctx.allowedPaths, ctx.forbiddenPaths, ctx.round, ctx.signal);
      return {ok:true, summary:sanitizeTextForSharing(p.summary,1200)};
    },
  };
  const reviewWorker: ReviewWorker = {
    id:'proposal-review',
    async review(ctx) {
      const p = await request('review', ctx);
      if (!p || Object.keys(p).some(k=>!['verdict','blockers','notes','suggestedNextCases'].includes(k))) return null;
      const v = validateReviewOutput(p);
      if (!v.ok) return null;
      return JSON.parse(JSON.stringify(v.value, (_, val) => typeof val === 'string' ? sanitizeTextForSharing(val,1500) : val));
    },
  };
  return {devWorker, reviewWorker};
}
