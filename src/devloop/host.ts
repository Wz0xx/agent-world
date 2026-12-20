/**
 * Phase 2A local host ("主持人").
 *
 * Design: a single-step state machine. Each `step()` re-reads the latest job
 * state from SQLite, performs at most ONE action, commits it, and returns.
 * Crash recovery is therefore "call step() again": nothing is kept only in
 * memory except AbortControllers for in-flight workers.
 *
 * The host never trusts worker-reported identity / version / gate. It binds
 * them from its own dispatch context and uses the phase 1 orchestrator API
 * (submitReady / processNextQueueItem / submitReviewVerdict / stopJob).
 */
import { randomUUID } from 'node:crypto';
import { runGateChild } from './gate-process.ts';
import { computeGateFingerprint, computeProjectSnapshot, sanitizeTextForSharing } from './snapshot.ts';
import { createDevLoopOrchestrator } from './orchestrator.ts';
import { DevDispatchStore, DEFAULT_HOST_BUDGET, type DispatchRecord, type HostBudget } from './dispatch-store.ts';
import { validateReviewOutput, type DevWorker, type DevWorkerResult, type ReviewWorker } from './contracts.ts';
import type { DevJobRecord, DevRoundRecord, EscalationReason, ReviewBlocker } from './types.ts';

type Orchestrator = ReturnType<typeof createDevLoopOrchestrator>;

export type HostAction =
  | 'idle_terminal'
  | 'dev_submitted'
  | 'dev_rejected'
  | 'gate_finished'
  | 'gate_discarded'
  | 'gate_waiting'
  | 'review_submitted'
  | 'review_rejected'
  | 'waiting_on_dispatch'
  | 'escalated'
  | 'discarded'
  | 'job_not_found';

export interface HostStepResult {
  jobId: string;
  action: HostAction;
  status: DevJobRecord['status'] | null;
  round: number;
  detail?: string;
}

export type HostNoticeKind = 'accepted' | 'needs_decision' | 'completed' | 'stopped';

export interface DevLoopHostOptions {
  orchestrator: Orchestrator;
  devWorker: DevWorker;
  reviewWorker: ReviewWorker;
  budget?: Partial<HostBudget>;
  hostId?: string;
  /** Extra lease margin on top of worker timeout for DB write-back. */
  leaseMarginMs?: number;
  gateOutputParentDir?: string;
  gateTimeoutMs?: number;
  /** Sanitized notice sink (QQ / desktop in 2C). Called at most once per job per terminal kind. */
  onNotice?: (kind: HostNoticeKind, jobId: string, text: string) => void;
  now?: () => number;
}

const TERMINAL = new Set<DevJobRecord['status']>(['READY_FOR_OWNER', 'ESCALATED_TO_OWNER', 'STOPPED']);

class WorkerTimeoutError extends Error {}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  external: AbortController,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      external.abort(new WorkerTimeoutError('worker_timeout'));
      reject(new WorkerTimeoutError('worker_timeout'));
    }, timeoutMs);
  });
  const aborted = new Promise<never>((_, reject) => {
    if (external.signal.aborted) reject(external.signal.reason ?? new Error('aborted'));
    external.signal.addEventListener('abort', () => reject(external.signal.reason ?? new Error('aborted')), { once: true });
  });
  try {
    return await Promise.race([fn(external.signal), timeout, aborted]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createDevLoopHost(options: DevLoopHostOptions) {
  const orch = options.orchestrator;
  const budget: HostBudget = { ...DEFAULT_HOST_BUDGET, ...(options.budget ?? {}) };
  for (const [key, v] of Object.entries(budget)) {
    if (!Number.isSafeInteger(v) || v < 0 || v > 2147483647) throw new Error('invalid_budget:' + key);
  }
  const hostId = options.hostId ?? `host-${process.pid}`;
  const leaseMargin = options.leaseMarginMs ?? 30_000;
  if (!Number.isSafeInteger(leaseMargin) || leaseMargin < 0 ||
      !Number.isSafeInteger(options.gateTimeoutMs ?? 300000) || (options.gateTimeoutMs ?? 300000) < 1) throw Error('invalid_host_timeout');
  const clock = options.now ?? (() => Date.now());
  // Ensure phase 1 schema exists before opening a second connection.
  orch.listJobs(1);
  const dispatch = new DevDispatchStore(orch.store.dbPath);
  const inflight = new Map<string, AbortController>(); // jobId -> controller
  const deadline = (job: DevJobRecord) => dispatch.bindDeadline(job.jobId, job.createdAt + budget.jobDeadlineMs);

  function notify(kind: HostNoticeKind, jobId: string): void {
    if (!options.onNotice || !dispatch.takeNotice(jobId, kind, clock())) return;
    const st = orch.getJobStatus(jobId);
    try {
      options.onNotice(kind, jobId, st?.notice ?? `${jobId}: ${kind}`);
    } catch {
      // Synchronous sink rejected the handoff; allow the next status step to retry only the notice.
      dispatch.releaseFailedNotice(jobId, kind);
    }
  }

  function notifyTerminal(job: DevJobRecord | null): void {
    if (!job) return;
    if (job.status === 'READY_FOR_OWNER') notify('completed', job.jobId);
    else if (job.status === 'ESCALATED_TO_OWNER') notify('needs_decision', job.jobId);
    else if (job.status === 'STOPPED') notify('stopped', job.jobId);
  }

  function result(jobId: string, action: HostAction, detail?: string): HostStepResult {
    const job = orch.store.getJob(jobId);
    if (job && TERMINAL.has(job.status)) notifyTerminal(job);
    return {
      jobId,
      action,
      status: job?.status ?? null,
      round: job?.currentRound ?? 0,
      ...(detail ? { detail: sanitizeTextForSharing(detail, 400) } : {}),
    };
  }

  function escalate(job: DevJobRecord, reason: EscalationReason, detail: string): HostStepResult {
    dispatch.escalateIfActive(job.jobId, job.currentRound, reason, sanitizeTextForSharing(detail, 300), clock());
    orch.syncStatusMarkdown(job.jobId);
    return result(job.jobId, 'escalated', `${reason}: ${detail}`);
  }

  function settle(job: DevJobRecord, params: Parameters<DevDispatchStore['finishDispatch']>[0]) {
    const rec = dispatch.getDispatch(params.dispatchId);
    const lateWorker = rec && params.status === 'done' && clock() >= rec.createdAt +
      (rec.role === 'dev' ? budget.devTimeoutMs : budget.reviewTimeoutMs);
    const fin = dispatch.finishDispatch({ ...params, ...(lateWorker ? { status: 'failed' as const, error: 'timeout', resultJson: null } : {}), deadline: deadline(job), clock });
    if (lateWorker && fin.applied) {
      escalate(job, 'worker_timeout', 'worker_timeout');
      return { ...fin, applied: false, reason: 'worker_timeout' };
    }
    if (fin.reason === 'job_deadline_exceeded') escalate(job, 'budget_exceeded', fin.reason);
    if (fin.reason === 'lease_expired') escalate(job, 'dispatch_lost', fin.reason);
    return fin;
  }

  function watch(job: DevJobRecord, rec: DispatchRecord, ctrl: AbortController, timeout: number) {
    const limit = rec.createdAt + timeout;
    const timer = setInterval(() => {
      try {
        const now = clock();
        const end = Math.min(limit, deadline(job));
        if (now >= end) ctrl.abort(new WorkerTimeoutError('worker_timeout'));
        else if (!dispatch.renew(rec.dispatchId, rec.workerId, now, Math.min(now + 30000, end + leaseMargin))) {
          ctrl.abort(new Error('dispatch_lost'));
        }
      } catch { ctrl.abort(new Error('heartbeat_failed')); }
    }, 3000);
    return timer;
  }

  function previousContext(job: DevJobRecord): {
    previousGate: { status: string; failedChecks: string[]; summary: string } | null;
    previousBlockers: ReviewBlocker[];
  } {
    if (job.currentRound <= 1) return { previousGate: null, previousBlockers: [] };
    const prev = orch.store.getRound(job.jobId, job.currentRound - 1);
    const g = prev?.gateResult;
    return {
      previousGate:
        g && g.status !== 'regression_pass'
          ? { status: g.status, failedChecks: g.failedChecks, summary: g.sanitizedFailureSummary }
          : null,
      previousBlockers: prev?.verdict?.blockers ?? [],
    };
  }

  function cumulativeChanged(rounds: DevRoundRecord[], upTo: number): string[] {
    const set = new Set<string>();
    for (const r of rounds) if (r.round <= upTo) for (const f of r.changedFiles) set.add(f);
    return [...set].sort();
  }

  /** Handle an already-existing dispatch for the current round (crash recovery / concurrent host). */
  function handleExisting(job: DevJobRecord, existing: DispatchRecord): HostStepResult | 'resubmit' {
    const now = clock();
    if (existing.status === 'running') {
      if (inflight.has(job.jobId)) return result(job.jobId, 'waiting_on_dispatch', existing.dispatchId);
      if (existing.leaseUntil > now) return result(job.jobId, 'waiting_on_dispatch', existing.dispatchId);
      // Lease expired and nobody in this process owns it: outcome unknown -> owner, never blind re-dispatch.
      if (!dispatch.expireDispatch(existing.dispatchId, now)) return result(job.jobId, 'discarded', 'dispatch_updated');
      return escalate(job, 'dispatch_lost', `${existing.role} dispatch lease expired with unknown outcome`);
    }
    if (existing.status === 'done' && existing.resultJson) return 'resubmit';
    return escalate(job, existing.status === 'failed' ? 'worker_failed' : 'dispatch_lost', `${existing.role} dispatch ${existing.status}${existing.error ? `: ${existing.error}` : ''}`);
  }

  async function stepDev(job: DevJobRecord): Promise<HostStepResult> {
    let devResult: DevWorkerResult;
    let dispatchRec: DispatchRecord;
    const existing = dispatch.latestForRound(job.jobId, job.currentRound, 'dev');
    if (existing) {
      const h = handleExisting(job, existing);
      if (h !== 'resubmit') return h;
      dispatchRec = existing;
      devResult = JSON.parse(existing.resultJson!) as DevWorkerResult;
    } else {
      const claim = dispatch.claimDevDispatch({
        jobId: job.jobId,
        round: job.currentRound,
        workerId: options.devWorker.id,
        leaseMs: Math.min(30000, budget.devTimeoutMs + leaseMargin),
        budget,
        now: clock(),
      });
      if (!claim.ok) {
        if (/budget|deadline/.test(claim.reason)) return escalate(job, 'budget_exceeded', claim.reason);
        if (claim.existing) return result(job.jobId, 'waiting_on_dispatch', claim.reason);
        return result(job.jobId, 'discarded', claim.reason);
      }
      dispatchRec = claim.dispatch;
      const ctrl = new AbortController();
      inflight.set(job.jobId, ctrl);
      const prev = previousContext(job);
      const pulse = watch(job, dispatchRec, ctrl, budget.devTimeoutMs);
      try {
        devResult = await runWithTimeout(
          (signal) =>
            options.devWorker.develop({
              dispatchId: dispatchRec.dispatchId,
              jobId: job.jobId,
              round: job.currentRound,
              goal: job.goal,
              projectDir: job.projectDir,
              allowedPaths: job.allowedPaths,
              forbiddenPaths: job.forbiddenPaths,
              ...prev,
              signal,
            }),
          Math.max(1, Math.min(dispatchRec.createdAt + budget.devTimeoutMs, deadline(job)) - clock()),
          ctrl,
        );
      } catch (err) {
        const timedOut = err instanceof WorkerTimeoutError;
        const fin = settle(job, {
          dispatchId: dispatchRec.dispatchId,
          workerId: dispatchRec.workerId,
          status: 'failed',
          error: timedOut ? 'timeout' : sanitizeTextForSharing(String((err as Error)?.message ?? err), 200),
          now: clock(),
        });
        if (!fin.applied) return result(job.jobId, 'discarded', fin.reason);
        return escalate(job, timedOut ? 'worker_timeout' : 'worker_failed', timedOut ? 'dev worker timed out' : 'dev worker crashed');
      } finally {
        clearInterval(pulse);
        inflight.delete(job.jobId);
      }
      const fin = settle(job, {
        dispatchId: dispatchRec.dispatchId,
        workerId: dispatchRec.workerId,
        status: devResult.ok ? 'done' : 'failed',
        resultJson: JSON.stringify(devResult),
        error: devResult.ok ? null : sanitizeTextForSharing(devResult.error ?? 'dev reported failure', 200),
        now: clock(),
      });
      if (!fin.applied) return result(job.jobId, 'discarded', fin.reason);
      if (!devResult.ok) return escalate(job, 'worker_failed', devResult.error ?? 'dev reported failure');
    }

    // Worker process has exited; the host (not the model) submits ready.
    if (clock() >= deadline(job)) return escalate(job, 'budget_exceeded', 'job_deadline_exceeded');
    const ready = orch.submitReady({
      jobId: job.jobId,
      round: job.currentRound,
      summary: devResult.summary || '(no summary)',
      ...(devResult.selfCheckNotes ? { selfCheckNotes: devResult.selfCheckNotes } : {}),
      now: clock(),
    });
    if (ready.accepted) return result(job.jobId, 'dev_submitted', ready.duplicate ? 'duplicate' : undefined);
    return result(job.jobId, 'dev_rejected', ready.reason);
  }

  async function stepGate(job: DevJobRecord): Promise<HostStepResult> {
    if (inflight.has(job.jobId)) return result(job.jobId, 'gate_waiting');
    const workerId = hostId + ':gate:' + randomUUID();
    const remaining = deadline(job) - clock();
    if (remaining <= 0) return escalate(job, 'budget_exceeded', 'job_deadline_exceeded');
    const params = {
      jobId: job.jobId,
      ...(options.gateOutputParentDir ? { outputParentDir: options.gateOutputParentDir } : {}),
      timeoutMs: Math.min(remaining, options.gateTimeoutMs ?? 300000),
    };
    let out;
    if (orch.gateProcess) {
      const ctrl = new AbortController();
      inflight.set(job.jobId, ctrl);
      const settings = { ...orch.gateProcess, leaseMs: Math.min(30000, orch.gateProcess.leaseMs) };
      const heartbeat = setInterval(() => {
        try {
          const now = clock();
          if (orch.store.getJob(job.jobId)?.status === 'STOPPED' || now >= deadline(job)) ctrl.abort();
          else orch.store.renewGate(job.jobId, workerId, now, now + settings.leaseMs);
        } catch { ctrl.abort(); }
      }, Math.max(20, Math.min(500, Math.floor(settings.leaseMs / 3))));
      // Revoke the claim before terminating the verifier, not after waiting for child cleanup.
      const timer = setTimeout(() => {
        try {
          if (orch.store.getJob(job.jobId)?.status === 'GATE_RUNNING') {
            const expired = clock() >= deadline(job);
            escalate(job, expired ? 'budget_exceeded' : 'worker_timeout', expired ? 'job_deadline_exceeded' : 'gate_timeout');
          }
        } finally { ctrl.abort(); }
      }, params.timeoutMs);
      try {
        out = await runGateChild({ settings, workerId, params: { ...params, timeoutMs: params.timeoutMs + 20000 } }, ctrl.signal);
      } catch {
        const current = orch.store.getJob(job.jobId);
        if (current?.status !== 'GATE_RUNNING' || current.currentRound !== job.currentRound) return result(job.jobId, 'gate_discarded');
        return clock() >= deadline(job) ? escalate(job, 'budget_exceeded', 'job_deadline_exceeded')
          : escalate(job, 'worker_failed', 'gate_child_failed');
      } finally {
        clearInterval(heartbeat);
        clearTimeout(timer);
        inflight.delete(job.jobId);
      }
    } else {
      // Injected synchronous test runner only.
      out = orch.processNextQueueItem(workerId, { ...params, now: clock() });
    }
    if (!out) {
      orch.checkStalledQueue(clock(), job.jobId);
      return result(job.jobId, 'gate_waiting');
    }
    if (out.discarded) return result(job.jobId, 'gate_discarded', out.gateResult.status);
    return result(job.jobId, 'gate_finished', out.gateResult.status);
  }

  async function stepReview(job: DevJobRecord): Promise<HostStepResult> {
    const round = orch.store.getRound(job.jobId, job.currentRound);
    let raw: unknown;
    let dispatchRec: DispatchRecord;
    const existing = dispatch.latestForRound(job.jobId, job.currentRound, 'review');
    if (existing) {
      const h = handleExisting(job, existing);
      if (h !== 'resubmit') return h;
      dispatchRec = existing;
      raw = JSON.parse(existing.resultJson!);
    } else {
      const claim = dispatch.claimReviewDispatch({
        jobId: job.jobId,
        round: job.currentRound,
        workerId: options.reviewWorker.id,
        leaseMs: Math.min(30000, budget.reviewTimeoutMs + leaseMargin),
        budget,
        now: clock(),
      });
      if (!claim.ok) {
        if (/budget|deadline/.test(claim.reason)) return escalate(job, 'budget_exceeded', claim.reason);
        if (claim.existing) return result(job.jobId, 'waiting_on_dispatch', claim.reason);
        if (/^invalid_status_|round_mismatch/.test(claim.reason)) return result(job.jobId, 'discarded', claim.reason);
        // REVIEW_WORKING but preconditions do not hold: unknown state never defaults to pass.
        return escalate(job, 'version_mismatch', `review preconditions failed: ${claim.reason}`);
      }
      dispatchRec = claim.dispatch;

      // Re-check right before starting the reviewer (version + gate live).
      const liveSnap = computeProjectSnapshot(job.projectDir);
      const liveGate = computeGateFingerprint(job.gateDir);
      if (liveSnap.version !== dispatchRec.inputVersion) {
        settle(job, { dispatchId: dispatchRec.dispatchId, workerId: dispatchRec.workerId, status: 'failed', error: 'pre_spawn_version_changed', now: clock() });
        return escalate(job, 'version_mismatch', 'workspace changed after gate, before review start');
      }
      if (!liveGate.ok || liveGate.gate !== dispatchRec.gate) {
        settle(job, { dispatchId: dispatchRec.dispatchId, workerId: dispatchRec.workerId, status: 'failed', error: 'pre_spawn_gate_changed', now: clock() });
        return escalate(job, 'gate_integrity_mismatch', 'gate changed before review start');
      }

      const ctrl = new AbortController();
      inflight.set(job.jobId, ctrl);
      const prev = previousContext(job);
      const pulse = watch(job, dispatchRec, ctrl, budget.reviewTimeoutMs);
      try {
        raw = await runWithTimeout(
          (signal) =>
            options.reviewWorker.review({
              dispatchId: dispatchRec.dispatchId,
              jobId: job.jobId,
              round: job.currentRound,
              goal: job.goal,
              projectDir: job.projectDir,
              version: dispatchRec.inputVersion,
              gate: dispatchRec.gate,
              changedFiles: round?.changedFiles ?? [],
              cumulativeChangedFiles: cumulativeChanged(orch.store.listRounds(job.jobId), job.currentRound),
              gateResult: round!.gateResult!,
              previousBlockers: prev.previousBlockers,
              signal,
            }),
          Math.max(1, Math.min(dispatchRec.createdAt + budget.reviewTimeoutMs, deadline(job)) - clock()),
          ctrl,
        );
      } catch (err) {
        const timedOut = err instanceof WorkerTimeoutError;
        const fin = settle(job, {
          dispatchId: dispatchRec.dispatchId,
          workerId: dispatchRec.workerId,
          status: 'failed',
          error: timedOut ? 'timeout' : 'review_worker_crashed',
          now: clock(),
        });
        if (!fin.applied) return result(job.jobId, 'discarded', fin.reason);
        return escalate(job, timedOut ? 'worker_timeout' : 'worker_failed', timedOut ? 'review worker timed out' : 'review worker crashed');
      } finally {
        clearInterval(pulse);
        inflight.delete(job.jobId);
      }
      let resultJson: string;
      try {
        resultJson = JSON.stringify(raw ?? null);
      } catch {
        resultJson = 'null';
      }
      const fin = settle(job, {
        dispatchId: dispatchRec.dispatchId,
        workerId: dispatchRec.workerId,
        status: 'done',
        resultJson,
        now: clock(),
      });
      if (!fin.applied) return result(job.jobId, 'discarded', fin.reason);
    }

    const valid = validateReviewOutput(raw);
    if (!valid.ok) return escalate(job, 'invalid_review_output', valid.reason);

    // Identity, version and gate are bound from the dispatch, never from the model.
    const sub = orch.submitReviewVerdict({
      jobId: job.jobId,
      round: dispatchRec.round,
      version: dispatchRec.inputVersion,
      gate: dispatchRec.gate,
      reviewer: dispatchRec.workerId,
      deadline: deadline(job), clock,
      verdict: valid.value.verdict,
      blockers: valid.value.blockers,
      notes: valid.value.notes,
      ...(valid.value.suggestedNextCases ? { suggestedNextCases: valid.value.suggestedNextCases } : {}),
      now: clock(),
    });
    if (sub.accepted) return result(job.jobId, 'review_submitted', valid.value.verdict);
    if (sub.reason === 'job_deadline_exceeded') return escalate(job, 'budget_exceeded', sub.reason);
    const after = orch.store.getJob(job.jobId);
    if (sub.reason === 'stale_review_version' && after?.status === 'REVIEW_WORKING') {
      // v1: do not loop re-submitting; hand to owner with the reason.
      return escalate(after, 'version_mismatch', 'review verdict was for a stale version');
    }
    return result(job.jobId, 'review_rejected', sub.reason);
  }

  async function step(jobId: string): Promise<HostStepResult> {
    const job = orch.store.getJob(jobId);
    if (!job) return { jobId, action: 'job_not_found', status: null, round: 0 };
    if (TERMINAL.has(job.status)) return result(jobId, 'idle_terminal');
    if (clock() >= deadline(job)) {
      return escalate(job, 'budget_exceeded', 'job_deadline_exceeded');
    }
    switch (job.status) {
      case 'DEV_WORKING':
        return stepDev(job);
      case 'GATE_RUNNING':
        return stepGate(job);
      case 'REVIEW_WORKING':
        return stepReview(job);
      default:
        return escalate(job, 'dispatch_lost', `unknown job status ${job.status}`);
    }
  }

  return {
    hostId,
    budget,
    dispatch,

    /** Create a job and announce acceptance (owner command entry in 2C calls this). */
    createTask(params: Parameters<Orchestrator['createJob']>[0]) {
      const created = orch.createJob(params);
      deadline(created.job);
      notify('accepted', created.job.jobId);
      return created;
    },

    step,

    /** Drive a job until it reaches a terminal state or makes no progress. */
    async runUntilSettled(jobId: string, maxSteps = 40): Promise<HostStepResult[]> {
      const trace: HostStepResult[] = [];
      let idleStreak = 0;
      for (let i = 0; i < maxSteps; i += 1) {
        const r = await step(jobId);
        trace.push(r);
        if (r.action === 'idle_terminal' || r.action === 'job_not_found') break;
        if (r.status && TERMINAL.has(r.status)) {
          trace.push(await step(jobId));
          break;
        }
        if (r.action === 'waiting_on_dispatch' || r.action === 'gate_waiting' || r.action === 'discarded') {
          idleStreak += 1;
          if (idleStreak >= 3) break;
        } else {
          idleStreak = 0;
        }
      }
      return trace;
    },

    /**
     * Stop first, clean up second: commit STOPPED + invalidate dispatches,
     * then abort the in-flight worker. Late results are audit-only.
     */
    stop(jobId: string, reason = 'Stopped by owner') {
      const stopped = orch.stopJob(jobId, reason, clock());
      const cancelled = dispatch.cancelJobDispatches(jobId, 'owner_stopped', clock());
      const ctrl = inflight.get(jobId);
      if (ctrl) ctrl.abort(new Error('owner_stopped'));
      if (stopped?.job.status === 'STOPPED') notify('stopped', jobId);
      return { job: stopped?.job ?? null, cancelledDispatches: cancelled, abortedInflight: Boolean(ctrl), cleanupPending: Boolean(ctrl) };
    },

    status(jobId: string) {
      const st = orch.getJobStatus(jobId);
      if (!st) return null;
      return { ...st, dispatches: dispatch.listForJob(jobId), counts: dispatch.countsForJob(jobId) };
    },

    close() {
      for (const c of inflight.values()) c.abort(new Error('host_closed'));
      dispatch.close();
    },
  };
}

export type DevLoopHost = ReturnType<typeof createDevLoopHost>;
