import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  formatSanitizedGroupNotice,
  writeGateResultArtifact,
  writeHandoffArtifact,
  writeJobStatusMarkdown,
  writeReviewVerdictArtifact,
  writeTaskArtifact,
} from './artifacts.ts';
import { runTrustedGate } from './gate-runner.ts';
import {
  checkAllowedPaths,
  computeGateFingerprint,
  computeProjectSnapshot,
  computeWorkspaceManifest,
  DEFAULT_FORBIDDEN_PATHS,
  diffProjectSnapshots,
  isPathOutsideDir,
  sanitizeTextForSharing,
  sha256Hex,
} from './snapshot.ts';
import { DevLoopStore } from './store.ts';
import type {
  DevHandoff,
  DevJobRecord,
  DevQueueItem,
  DevRoundRecord,
  GateRunResult,
  ReviewBlocker,
  ReviewVerdict,
  ReviewVerdictType,
} from './types.ts';

export const DEFAULT_GATE_DIR = join(homedir(), '.agent-world-qa', 'gate');
export const DEFAULT_OUTPUT_PARENT_DIR = join(homedir(), '.agent-world-qa', 'runs');

export interface DevLoopOrchestratorOptions {
  projectDir: string;
  stateDir?: string;
  sharedDir?: string;
  defaultGateDir?: string;
  defaultOutputParentDir?: string;
  store?: DevLoopStore;
  gateRunner?: typeof runTrustedGate;
  leaseMs?: number;
}

function makeJobId(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `dev-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomUUID().slice(0, 6)}`;
}

function computeGateFailureSig(result: GateRunResult): string {
  const payload = JSON.stringify({
    status: result.status,
    failedChecks: [...result.failedChecks].sort(),
    summary: result.sanitizedFailureSummary.slice(0, 500),
  });
  return sha256Hex(`gate:${payload}`);
}

function computeReviewBlockerSig(blockers: ReviewBlocker[]): string {
  const normalized = blockers
    .map((b) => `${b.severity}:${b.area}:${b.summary}`.toLowerCase().trim())
    .sort();
  return sha256Hex(`review:${JSON.stringify(normalized)}`);
}

export function createDevLoopOrchestrator(options: DevLoopOrchestratorOptions) {
  const projectDir = resolve(options.projectDir);
  const sharedDir = options.sharedDir ?? join(projectDir, 'worlds', 'shared', '研发流水线');
  const defaultGateDir = options.defaultGateDir ?? DEFAULT_GATE_DIR;
  const defaultOutputParentDir = options.defaultOutputParentDir ?? DEFAULT_OUTPUT_PARENT_DIR;
  const store =
    options.store ??
    new DevLoopStore(
      options.stateDir ? join(options.stateDir, 'devloop.sqlite') : projectDir,
      Boolean(options.stateDir),
    );
  const gateRunner = options.gateRunner ?? runTrustedGate;
  const leaseMs = options.leaseMs ?? 300_000;

  function syncStatusMarkdown(jobId: string): DevJobRecord | null {
    const job = store.getJob(jobId);
    if (!job) return null;
    const rounds = store.listRounds(jobId);
    const events = store.listEvents(jobId);
    writeJobStatusMarkdown(sharedDir, job, rounds, events);
    return job;
  }

  function detectWorkspaceDrift(job: DevJobRecord):
    | { drifted: false }
    | { drifted: true; disallowed: true; changedFiles: string[]; violations: string[] }
    | { drifted: true; disallowed: false; changedFiles: string[] } {
    const prevManifest = job.lastManifest ?? job.baseManifest;
    const liveManifest = computeWorkspaceManifest(projectDir, { allowedPaths: job.allowedPaths });
    const diff = diffProjectSnapshots(prevManifest, liveManifest);
    if (diff.allChanged.length === 0) {
      return { drifted: false };
    }
    const pathCheck = checkAllowedPaths(diff.allChanged, job.allowedPaths, job.forbiddenPaths);
    if (!pathCheck.ok) {
      return {
        drifted: true,
        disallowed: true,
        changedFiles: diff.allChanged,
        violations: pathCheck.violations,
      };
    }
    return { drifted: true, disallowed: false, changedFiles: diff.allChanged };
  }

  return {
    store,
    projectDir,
    sharedDir,
    syncStatusMarkdown,
    gateProcess: options.gateRunner ? null : { projectDir, sharedDir, dbPath: store.dbPath, defaultOutputParentDir, leaseMs },

    createJob(params: {
      goal: string;
      allowedPaths?: string[];
      forbiddenPaths?: string[];
      maxFixRounds?: number;
      gateDir?: string;
      createdBy?: string;
      jobId?: string;
      now?: number;
    }): { job: DevJobRecord; taskPath: string; notice: string } {
      const now = params.now ?? Date.now();
      const gateDir = resolve(params.gateDir ?? defaultGateDir);
      if (!isPathOutsideDir(gateDir, projectDir)) {
        throw new Error('Gate directory must be outside the project directory.');
      }
      const fp = computeGateFingerprint(gateDir);
      if (!fp.ok) {
        throw new Error(`Trusted gate integrity check failed: ${fp.reason}`);
      }

      const snap = computeProjectSnapshot(projectDir);
      const maxFixRounds = Math.max(0, Math.min(2, params.maxFixRounds ?? 2));
      const allowedPaths = params.allowedPaths ?? ['src/', 'tests/'];
      const forbiddenPaths = [...new Set([...DEFAULT_FORBIDDEN_PATHS, ...(params.forbiddenPaths ?? [])])];
      const baseManifest = computeWorkspaceManifest(projectDir, { allowedPaths });
      const jobId = params.jobId ?? makeJobId(now);
      if (!/^[a-zA-Z0-9_-]{1,120}$/.test(jobId)) throw new Error('invalid_job_id');

      const job = store.createJob({
        jobId,
        goal: params.goal.trim(),
        projectDir,
        status: 'DEV_WORKING',
        currentRound: 1,
        maxFixRounds,
        baseVersion: snap.version,
        baseFiles: snap.files,
        baseManifest,
        lastVersion: null,
        lastFiles: null,
        lastManifest: null,
        lastFailureSig: null,
        lastReviewBlockerSig: null,
        consecutiveSameFailures: 0,
        consecutiveStaleCount: 0,
        allowedPaths,
        forbiddenPaths,
        gateDir,
        expectedGateSha256: fp.gate,
        createdBy: params.createdBy ?? 'owner',
        escalationReason: null,
        escalationDetail: null,
        createdAt: now,
        updatedAt: now,
      });

      const taskPath = writeTaskArtifact(sharedDir, {
        jobId: job.jobId,
        goal: job.goal,
        allowedPaths: job.allowedPaths,
        forbiddenPaths: job.forbiddenPaths,
        maxFixRounds: job.maxFixRounds,
        baseVersion: job.baseVersion,
        expectedGateSha256: job.expectedGateSha256,
        createdBy: job.createdBy,
        createdAt: job.createdAt,
      });
      syncStatusMarkdown(job.jobId);

      return { job, taskPath, notice: formatSanitizedGroupNotice(job) };
    },

    submitReady(params: {
      jobId: string;
      round: number;
      summary: string;
      selfCheckNotes?: string;
      extraChangedPaths?: string[];
      now?: number;
    }):
      | {
          accepted: true;
          duplicate: boolean;
          job: DevJobRecord;
          queueItem: DevQueueItem;
          handoff: DevHandoff;
          notice: string;
        }
      | {
          accepted: false;
          reason: string;
          job: DevJobRecord | null;
          notice?: string;
        } {
      const now = params.now ?? Date.now();
      const job = store.getJob(params.jobId);
      if (!job) return { accepted: false, reason: 'job_not_found', job: null };

      if (job.status === 'STOPPED') {
        return { accepted: false, reason: 'job_stopped', job, notice: formatSanitizedGroupNotice(job) };
      }

      const gateFp = computeGateFingerprint(job.gateDir);
      if (!gateFp.ok || gateFp.gate !== job.expectedGateSha256) {
        const escalated = store.escalateJob(
          job.jobId,
          job.currentRound,
          'gate_integrity_mismatch',
          gateFp.ok ? 'Gate fingerprint changed from task baseline' : gateFp.reason,
          now,
        )!;
        syncStatusMarkdown(job.jobId);
        return {
          accepted: false,
          reason: 'gate_integrity_mismatch',
          job: escalated,
          notice: formatSanitizedGroupNotice(escalated),
        };
      }

      const snap = computeProjectSnapshot(projectDir);
      const currManifest = computeWorkspaceManifest(projectDir, { allowedPaths: job.allowedPaths });
      const prevFiles = job.lastFiles ?? job.baseFiles;
      const prevManifest = job.lastManifest ?? job.baseManifest;
      const prevVersion = job.lastVersion ?? job.baseVersion;
      const diff = diffProjectSnapshots(prevFiles, snap.files);
      const manifestDiff = diffProjectSnapshots(prevManifest, currManifest);
      const changedFiles = [
        ...new Set([...diff.allChanged, ...manifestDiff.allChanged, ...(params.extraChangedPaths ?? [])]),
      ].sort();

      // Check idempotent duplicate before rejecting status/version
      const existingRound = store.getRound(job.jobId, params.round);
      if (
        existingRound &&
        existingRound.version === snap.version &&
        existingRound.gate === gateFp.gate &&
        existingRound.handoff
      ) {
        const enqDup = store.enqueueReady({
          jobId: job.jobId,
          round: params.round,
          version: snap.version,
          gate: gateFp.gate,
          files: snap.files,
          manifest: currManifest,
          handoff: existingRound.handoff,
          now,
        });
        if (enqDup.ok && enqDup.duplicate) {
          return {
            accepted: true,
            duplicate: true,
            job: enqDup.job,
            queueItem: enqDup.queueItem,
            handoff: existingRound.handoff,
            notice: formatSanitizedGroupNotice(enqDup.job, enqDup.round),
          };
        }
      }

      if (job.status !== 'DEV_WORKING') {
        return { accepted: false, reason: `invalid_status_${job.status}`, job, notice: formatSanitizedGroupNotice(job) };
      }
      if (job.currentRound !== params.round) {
        return { accepted: false, reason: `round_mismatch_expected_${job.currentRound}`, job };
      }

      if (params.round > 1 && snap.version === prevVersion) {
        const escalated = store.escalateJob(
          job.jobId,
          params.round,
          'unchanged_version',
          `No source changes detected for round ${params.round}`,
          now,
        )!;
        syncStatusMarkdown(job.jobId);
        return {
          accepted: false,
          reason: 'unchanged_version',
          job: escalated,
          notice: formatSanitizedGroupNotice(escalated),
        };
      }

      const pathCheck = checkAllowedPaths(changedFiles, job.allowedPaths, job.forbiddenPaths);
      if (!pathCheck.ok) {
        const escalated = store.escalateJob(
          job.jobId,
          params.round,
          'disallowed_path_change',
          `Disallowed changes: ${pathCheck.violations.join(', ')}`,
          now,
        )!;
        syncStatusMarkdown(job.jobId);
        return {
          accepted: false,
          reason: 'disallowed_path_change',
          job: escalated,
          notice: formatSanitizedGroupNotice(escalated),
        };
      }

      const handoff: DevHandoff = {
        jobId: job.jobId,
        round: params.round,
        baseVersion: prevVersion,
        version: snap.version,
        gate: gateFp.gate,
        changedFiles,
        summary: sanitizeTextForSharing(params.summary, 1_200),
        ...(params.selfCheckNotes ? { selfCheckNotes: sanitizeTextForSharing(params.selfCheckNotes, 800) } : {}),
        submittedAt: now,
      };

      const enq = store.enqueueReady({
        jobId: job.jobId,
        round: params.round,
        version: snap.version,
        gate: gateFp.gate,
        files: snap.files,
        manifest: currManifest,
        handoff,
        now,
      });
      if (!enq.ok) {
        return { accepted: false, reason: enq.reason, job: enq.job ?? job };
      }

      if (!enq.duplicate) {
        writeHandoffArtifact(sharedDir, handoff);
        syncStatusMarkdown(job.jobId);
      }

      return {
        accepted: true,
        duplicate: enq.duplicate,
        job: enq.job,
        queueItem: enq.queueItem,
        handoff,
        notice: formatSanitizedGroupNotice(enq.job, enq.round),
      };
    },

    processNextQueueItem(workerId: string, optionsOverride?: { jobId?: string; outputParentDir?: string; timeoutMs?: number; now?: number }): {
      claimed: DevQueueItem;
      gateResult: GateRunResult;
      job: DevJobRecord;
      round: DevRoundRecord;
      discarded?: boolean;
      notice: string;
    } | null {
      const now = optionsOverride?.now ?? Date.now();
      const claimed = store.claimNextQueueItem(workerId, leaseMs, now, optionsOverride?.jobId);
      if (!claimed) return null;

      const job = store.getJob(claimed.jobId);
      if (!job || job.status !== 'GATE_RUNNING') {
        return null;
      }

      // Checkpoint A: check workspace drift before running the gate
      const preDrift = detectWorkspaceDrift(job);
      const preSnap = computeProjectSnapshot(projectDir);
      let gateResult: GateRunResult;
      let postDrift: ReturnType<typeof detectWorkspaceDrift> = preDrift;

      if (preDrift.drifted && preDrift.disallowed) {
        gateResult = {
          jobId: job.jobId,
          round: claimed.round,
          status: 'error',
          version: claimed.version,
          gate: claimed.gate,
          nodeVersion: process.version,
          startedAt: new Date(now).toISOString(),
          finishedAt: new Date().toISOString(),
          checks: [],
          failedChecks: ['scope_guard'],
          sanitizedFailureSummary: sanitizeTextForSharing(
            `Disallowed workspace changes after ready: ${preDrift.violations.join(', ')}`,
          ),
          errorMessage: 'disallowed_path_change',
        };
      } else if ((preDrift.drifted && !preDrift.disallowed) || preSnap.version !== claimed.version) {
        gateResult = {
          jobId: job.jobId,
          round: claimed.round,
          status: 'stale',
          version: preSnap.version,
          gate: claimed.gate,
          nodeVersion: process.version,
          startedAt: new Date(now).toISOString(),
          finishedAt: new Date().toISOString(),
          checks: [],
          failedChecks: ['stale_guard'],
          sanitizedFailureSummary: 'Workspace changed after ready before gate execution started.',
          errorMessage: 'stale_workspace',
        };
      } else {
        gateResult = gateRunner({
          projectDir: job.projectDir,
          gateDir: job.gateDir,
          outputParentDir: optionsOverride?.outputParentDir ?? defaultOutputParentDir,
          expectedGateSha256: job.expectedGateSha256,
          jobId: job.jobId,
          round: claimed.round,
          ...(optionsOverride?.timeoutMs ? { timeoutMs: optionsOverride.timeoutMs } : {}),
        });
        // Checkpoint B: check workspace drift after gate execution finishes
        postDrift = detectWorkspaceDrift(job);
      }

      const finishedAt = Date.now();
      let nextStatus: DevJobRecord['status'];
      let nextRound = claimed.round;
      let lastFailureSig = job.lastFailureSig;
      let consecutiveSameFailures = job.consecutiveSameFailures;
      let consecutiveStaleCount = job.consecutiveStaleCount;
      let escalationReason: DevJobRecord['escalationReason'] = null;
      let escalationDetail: string | null = null;
      let eventSummary: string;

      if (gateResult.integrityError) {
        nextStatus = 'ESCALATED_TO_OWNER';
        consecutiveStaleCount = 0;
        escalationReason = 'gate_integrity_mismatch';
        escalationDetail = gateResult.errorMessage ?? 'Gate integrity check failed';
        eventSummary = `Gate integrity error: ${escalationDetail}`;
      } else if (postDrift.drifted && postDrift.disallowed) {
        nextStatus = 'ESCALATED_TO_OWNER';
        consecutiveStaleCount = 0;
        escalationReason = 'disallowed_path_change';
        escalationDetail = `Disallowed workspace drift: ${postDrift.violations.join(', ')}`;
        eventSummary = `Disallowed workspace drift detected; escalated to owner`;
      } else if (
        gateResult.status === 'stale' ||
        gateResult.version !== claimed.version ||
        gateResult.gate !== claimed.gate ||
        (postDrift.drifted && !postDrift.disallowed && gateResult.status === 'regression_pass')
      ) {
        consecutiveStaleCount = job.consecutiveStaleCount + 1;
        lastFailureSig = 'stale';
        if (consecutiveStaleCount >= 2) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'stale_workspace';
          escalationDetail = 'Workspace changed repeatedly during gate verification';
          consecutiveSameFailures = job.consecutiveSameFailures + 1;
          eventSummary = 'Repeated stale workspace detected; escalated to owner';
        } else if (claimed.round >= 1 + job.maxFixRounds) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'max_rounds_exceeded';
          escalationDetail = 'Stale workspace with no remaining fix rounds';
          consecutiveSameFailures = 1;
          eventSummary = 'Stale workspace at max rounds; escalated to owner';
        } else {
          nextStatus = 'DEV_WORKING';
          nextRound = claimed.round + 1;
          consecutiveSameFailures = 1;
          eventSummary = 'Gate result stale or version mismatch; returned to dev';
        }
      } else if (gateResult.status === 'regression_pass') {
        nextStatus = 'REVIEW_WORKING';
        lastFailureSig = null;
        consecutiveSameFailures = 0;
        consecutiveStaleCount = 0;
        eventSummary = `Gate regression_pass (${gateResult.checks.length} checks); ready for read-only review`;
      } else {
        consecutiveStaleCount = 0;
        const sig = computeGateFailureSig(gateResult);
        if (job.lastFailureSig && job.lastFailureSig === sig) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'repeated_failure_signature';
          escalationDetail = `Repeated gate failure: ${gateResult.failedChecks.join(', ') || gateResult.status}`;
          lastFailureSig = sig;
          consecutiveSameFailures = job.consecutiveSameFailures + 1;
          eventSummary = `Repeated gate failure signature; escalated to owner`;
        } else if (claimed.round >= 1 + job.maxFixRounds) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'max_rounds_exceeded';
          escalationDetail = `Gate failed (${gateResult.failedChecks.join(', ') || gateResult.status}) and fix budget exhausted`;
          lastFailureSig = sig;
          consecutiveSameFailures = 1;
          eventSummary = `Gate failed at max rounds (${job.maxFixRounds} fixes); escalated to owner`;
        } else {
          nextStatus = 'DEV_WORKING';
          nextRound = claimed.round + 1;
          lastFailureSig = sig;
          consecutiveSameFailures = 1;
          eventSummary = `Gate failed (${gateResult.failedChecks.join(', ') || gateResult.status}); returned to dev for round ${nextRound}`;
        }
      }

      const finalized = store.finalizeGateRun({
        queueId: claimed.queueId,
        workerId,
        jobId: job.jobId,
        round: claimed.round,
        expectedVersion: claimed.version,
        expectedGate: claimed.gate,
        gateResult,
        nextStatus,
        nextRound,
        lastFailureSig,
        consecutiveSameFailures,
        consecutiveStaleCount,
        escalationReason,
        escalationDetail,
        eventSummary,
        now: finishedAt,
      });

      if (!finalized.applied) {
        return {
          claimed,
          gateResult,
          job: finalized.job,
          round: finalized.round,
          discarded: true,
          notice: formatSanitizedGroupNotice(finalized.job, finalized.round),
        };
      }

      writeGateResultArtifact(sharedDir, gateResult);
      syncStatusMarkdown(job.jobId);

      return {
        claimed,
        gateResult,
        job: finalized.job,
        round: finalized.round,
        notice: formatSanitizedGroupNotice(finalized.job, finalized.round),
      };
    },

    submitReviewVerdict(params: {
      deadline?: number;
      clock?: () => number;
      jobId: string;
      round: number;
      version: string;
      gate?: string;
      reviewer: string;
      verdict: ReviewVerdictType;
      blockers?: ReviewBlocker[];
      notes: string;
      suggestedNextCases?: string[];
      now?: number;
    }):
      | { accepted: true; job: DevJobRecord; round: DevRoundRecord; verdict: ReviewVerdict; notice: string }
      | { accepted: false; reason: string; job: DevJobRecord | null } {
      const now = params.now ?? Date.now();
      const job = store.getJob(params.jobId);
      if (!job) return { accepted: false, reason: 'job_not_found', job: null };
      if (job.status !== 'REVIEW_WORKING') {
        return { accepted: false, reason: `invalid_status_${job.status}`, job };
      }
      if (job.currentRound !== params.round) {
        return { accepted: false, reason: `round_mismatch_expected_${job.currentRound}`, job };
      }

      const roundRec = store.getRound(job.jobId, params.round);
      if (!roundRec || !roundRec.version || !roundRec.gate) {
        return { accepted: false, reason: 'round_missing_gate_baseline', job };
      }

      if (params.version !== roundRec.version) {
        return { accepted: false, reason: 'stale_review_version', job };
      }
      if (params.gate && params.gate !== roundRec.gate) {
        return { accepted: false, reason: 'gate_mismatch', job };
      }

      // Live gate integrity check before accepting any review verdict
      const liveGateFp = computeGateFingerprint(job.gateDir);
      if (!liveGateFp.ok || liveGateFp.gate !== job.expectedGateSha256 || liveGateFp.gate !== roundRec.gate) {
        const escalated = store.escalateJob(
          job.jobId,
          params.round,
          'gate_integrity_mismatch',
          liveGateFp.ok ? 'Gate fingerprint changed before review sign-off' : liveGateFp.reason,
          now,
        )!;
        syncStatusMarkdown(job.jobId);
        return { accepted: false, reason: 'gate_integrity_mismatch', job: escalated };
      }

      // Checkpoint C: live workspace drift & snapshot check before accepting review verdict
      const reviewDrift = detectWorkspaceDrift(job);
      if (reviewDrift.drifted && reviewDrift.disallowed) {
        const escalated = store.escalateJob(
          job.jobId,
          params.round,
          'disallowed_path_change',
          `Disallowed workspace drift before review sign-off: ${reviewDrift.violations.join(', ')}`,
          now,
        )!;
        syncStatusMarkdown(job.jobId);
        return { accepted: false, reason: 'disallowed_path_change', job: escalated };
      }

      // Live workspace version check: if source changed after gate passed, invalidate this review verdict
      const liveSnap = computeProjectSnapshot(projectDir);
      if (liveSnap.version !== roundRec.version) {
        return { accepted: false, reason: 'stale_review_version', job };
      }
      if (reviewDrift.drifted && !reviewDrift.disallowed) {
        return { accepted: false, reason: 'stale_review_version', job };
      }

      const blockers = params.blockers ?? [];
      const verdictObj: ReviewVerdict = {
        jobId: job.jobId,
        round: params.round,
        version: roundRec.version,
        gate: roundRec.gate,
        reviewer: params.reviewer,
        verdict: params.verdict,
        blockers,
        notes: sanitizeTextForSharing(params.notes, 1_500),
        ...(params.suggestedNextCases ? { suggestedNextCases: params.suggestedNextCases } : {}),
        reviewedAt: now,
      };

      let nextStatus: DevJobRecord['status'];
      let nextRound = params.round;
      let lastFailureSig = job.lastFailureSig;
      let lastReviewBlockerSig = job.lastReviewBlockerSig;
      let consecutiveSameFailures = job.consecutiveSameFailures;
      const consecutiveStaleCount = 0;
      let escalationReason: DevJobRecord['escalationReason'] = null;
      let escalationDetail: string | null = null;
      let eventSummary: string;

      if (params.verdict === 'approve') {
        nextStatus = 'READY_FOR_OWNER';
        lastFailureSig = null;
        lastReviewBlockerSig = null;
        consecutiveSameFailures = 0;
        eventSummary = `Review approved by ${params.reviewer}; awaiting owner sign-off`;
      } else if (params.verdict === 'escalate') {
        nextStatus = 'ESCALATED_TO_OWNER';
        escalationReason = 'reviewer_escalated';
        escalationDetail = sanitizeTextForSharing(params.notes, 300) || 'Reviewer requested owner decision';
        eventSummary = `Reviewer escalated to owner`;
      } else {
        const sig = computeReviewBlockerSig(blockers);
        if (job.lastReviewBlockerSig && job.lastReviewBlockerSig === sig && blockers.length > 0) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'repeated_failure_signature';
          escalationDetail = 'Repeated review blocker signature';
          lastReviewBlockerSig = sig;
          consecutiveSameFailures = job.consecutiveSameFailures + 1;
          eventSummary = 'Repeated review blockers; escalated to owner';
        } else if (params.round >= 1 + job.maxFixRounds) {
          nextStatus = 'ESCALATED_TO_OWNER';
          escalationReason = 'max_rounds_exceeded';
          escalationDetail = `Review requested changes after exhausting ${job.maxFixRounds} fix rounds`;
          lastReviewBlockerSig = sig;
          consecutiveSameFailures = 1;
          eventSummary = 'Review requested changes at max rounds; escalated to owner';
        } else {
          nextStatus = 'DEV_WORKING';
          nextRound = params.round + 1;
          lastReviewBlockerSig = sig;
          consecutiveSameFailures = 1;
          eventSummary = `Review requested changes (${blockers.length} blockers); returned to dev for round ${nextRound}`;
        }
      }

      const finalized = store.finalizeReviewVerdict({
        deadline: params.deadline, clock: params.clock,
        jobId: job.jobId,
        round: params.round,
        verdict: verdictObj,
        nextStatus,
        nextRound,
        lastFailureSig,
        lastReviewBlockerSig,
        consecutiveSameFailures,
        consecutiveStaleCount,
        escalationReason,
        escalationDetail,
        eventSummary,
        now,
      });

      if (!finalized.applied) {
        return { accepted: false, reason: finalized.reason ?? 'stale_or_cancelled_review', job: finalized.job };
      }

      writeReviewVerdictArtifact(sharedDir, verdictObj);
      syncStatusMarkdown(job.jobId);

      return {
        accepted: true,
        job: finalized.job,
        round: finalized.round,
        verdict: verdictObj,
        notice: formatSanitizedGroupNotice(finalized.job, finalized.round),
      };
    },

    stopJob(jobId: string, reason = 'Stopped by owner', now = Date.now()) {
      const job = store.stopJob(jobId, reason, now);
      if (job) syncStatusMarkdown(jobId);
      return job ? { job, notice: formatSanitizedGroupNotice(job) } : null;
    },

    checkStalledQueue(now = Date.now(), jobId?: string) {
      const escalated = store.escalateStalledClaims(now, jobId);
      for (const job of escalated) {
        syncStatusMarkdown(job.jobId);
      }
      return escalated;
    },

    getJobStatus(jobId: string) {
      const job = store.getJob(jobId);
      if (!job) return null;
      const rounds = store.listRounds(jobId);
      const events = store.listEvents(jobId);
      return {
        job,
        rounds,
        events,
        notice: formatSanitizedGroupNotice(job, rounds.at(-1) ?? null),
      };
    },

    listJobs(limit = 50) {
      return store.listJobs(limit);
    },

    close() {
      store.close();
    },
  };
}
