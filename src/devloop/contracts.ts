/**
 * Phase 2 worker contracts.
 *
 * The host is a deterministic program: it decides *when* a worker runs and
 * binds identity / round / version / gate from its own dispatch context.
 * Workers never write the queue or the job table, and their self-reported
 * identity, version or gate are never trusted.
 */
import type { GateRunResult, ReviewBlocker, ReviewVerdictType } from './types.ts';

export type DispatchRole = 'dev' | 'review';

export interface DevWorkerContext {
  dispatchId: string;
  jobId: string;
  round: number;
  goal: string;
  projectDir: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  /** Present on fix rounds: what failed last time. */
  previousGate: { status: string; failedChecks: string[]; summary: string } | null;
  previousBlockers: ReviewBlocker[];
  signal: AbortSignal;
}

export interface DevWorkerResult {
  ok: boolean;
  summary: string;
  selfCheckNotes?: string;
  error?: string;
}

export interface ReviewWorkerContext {
  dispatchId: string;
  jobId: string;
  round: number;
  goal: string;
  projectDir: string;
  version: string;
  gate: string;
  changedFiles: string[];
  cumulativeChangedFiles: string[];
  gateResult: GateRunResult;
  previousBlockers: ReviewBlocker[];
  signal: AbortSignal;
}

export interface DevWorker {
  id: string;
  develop(ctx: DevWorkerContext): Promise<DevWorkerResult>;
}

export interface ReviewWorker {
  id: string;
  /** Must return a structured object; free text is never interpreted as a verdict. */
  review(ctx: ReviewWorkerContext): Promise<unknown>;
}

export interface ValidatedReviewOutput {
  verdict: ReviewVerdictType;
  blockers: ReviewBlocker[];
  notes: string;
  suggestedNextCases?: string[];
}

const VERDICTS = new Set<ReviewVerdictType>(['approve', 'request_changes', 'escalate']);
const SEVERITIES = new Set<ReviewBlocker['severity']>(['blocker', 'high', 'medium', 'low']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Strict validation of reviewer output. Any ambiguity is a rejection:
 * unknown enums, truncated/missing fields, approve with blocker/high,
 * request_changes without a reproducible blocker.
 */
export function validateReviewOutput(
  raw: unknown,
): { ok: true; value: ValidatedReviewOutput } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) return { ok: false, reason: 'not_an_object' };
  const verdict = raw.verdict;
  if (typeof verdict !== 'string' || !VERDICTS.has(verdict as ReviewVerdictType)) {
    return { ok: false, reason: 'unknown_verdict' };
  }
  if (raw.blockers !== undefined && !Array.isArray(raw.blockers)) {
    return { ok: false, reason: 'blockers_not_array' };
  }
  const blockers: ReviewBlocker[] = [];
  const seenIds = new Set<string>();
  for (const b of (raw.blockers as unknown[] | undefined) ?? []) {
    if (!isPlainObject(b)) return { ok: false, reason: 'blocker_not_object' };
    const { id, severity, area, summary, reproHint } = b;
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) {
      return { ok: false, reason: 'blocker_bad_id' };
    }
    if (seenIds.has(id)) return { ok: false, reason: 'blocker_duplicate_id' };
    seenIds.add(id);
    if (typeof severity !== 'string' || !SEVERITIES.has(severity as ReviewBlocker['severity'])) {
      return { ok: false, reason: 'blocker_unknown_severity' };
    }
    if (typeof area !== 'string' || !area.trim()) return { ok: false, reason: 'blocker_missing_area' };
    if (typeof summary !== 'string' || !summary.trim()) return { ok: false, reason: 'blocker_missing_summary' };
    if (reproHint !== undefined && typeof reproHint !== 'string') return { ok: false, reason: 'blocker_bad_repro' };
    blockers.push({
      id,
      severity: severity as ReviewBlocker['severity'],
      area: area.trim().slice(0, 200),
      summary: summary.trim().slice(0, 500),
      ...(typeof reproHint === 'string' && reproHint.trim() ? { reproHint: reproHint.trim().slice(0, 800) } : {}),
    });
  }
  if (typeof raw.notes !== 'string') return { ok: false, reason: 'missing_notes' };
  let suggestedNextCases: string[] | undefined;
  if (raw.suggestedNextCases !== undefined) {
    if (!Array.isArray(raw.suggestedNextCases) || raw.suggestedNextCases.some((s) => typeof s !== 'string')) {
      return { ok: false, reason: 'bad_suggested_cases' };
    }
    suggestedNextCases = (raw.suggestedNextCases as string[]).slice(0, 20).map((s) => s.slice(0, 300));
  }

  if (verdict === 'approve' && blockers.some((b) => b.severity === 'blocker' || b.severity === 'high')) {
    return { ok: false, reason: 'approve_with_high_blocker' };
  }
  if (verdict === 'request_changes') {
    if (blockers.length === 0) return { ok: false, reason: 'request_changes_without_blocker' };
    if (!blockers.some((b) => b.reproHint)) return { ok: false, reason: 'request_changes_without_repro' };
  }

  return {
    ok: true,
    value: {
      verdict: verdict as ReviewVerdictType,
      blockers,
      notes: raw.notes,
      ...(suggestedNextCases ? { suggestedNextCases } : {}),
    },
  };
}
