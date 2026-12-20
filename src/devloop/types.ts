export type DevJobStatus =
  | 'CREATED'
  | 'DEV_WORKING'
  | 'GATE_RUNNING'
  | 'REVIEW_WORKING'
  | 'READY_FOR_OWNER'
  | 'ESCALATED_TO_OWNER'
  | 'STOPPED';

export type DevQueueStatus = 'queued' | 'claimed' | 'done' | 'failed' | 'cancelled';

export type GateStatus = 'regression_pass' | 'needs_review' | 'stale' | 'error';

export type ReviewVerdictType = 'approve' | 'request_changes' | 'escalate';

export type EscalationReason =
  | 'max_rounds_exceeded'
  | 'unchanged_version'
  | 'repeated_failure_signature'
  | 'disallowed_path_change'
  | 'gate_integrity_mismatch'
  | 'stale_workspace'
  | 'reviewer_escalated'
  | 'version_mismatch'
  | 'owner_stopped'
  | 'queue_stalled'
  // Phase 2A host-level reasons
  | 'budget_exceeded'
  | 'worker_failed'
  | 'worker_timeout'
  | 'invalid_review_output'
  | 'dispatch_lost';

export interface DevTaskSpec {
  jobId: string;
  goal: string;
  allowedPaths: string[];
  forbiddenPaths: string[];
  maxFixRounds: number;
  baseVersion: string;
  expectedGateSha256: string;
  createdBy: string;
  createdAt: number;
}

export interface DevHandoff {
  jobId: string;
  round: number;
  baseVersion: string;
  version: string;
  gate: string;
  changedFiles: string[];
  summary: string;
  selfCheckNotes?: string;
  submittedAt: number;
}

export interface GateCheckItem {
  id: string;
  exit: number | null;
  signal: string | null;
  passed: boolean;
  logSha256: string;
}

export interface GateRunResult {
  jobId: string;
  round: number;
  status: GateStatus;
  version: string;
  gate: string;
  nodeVersion: string;
  startedAt: string;
  finishedAt: string;
  checks: GateCheckItem[];
  failedChecks: string[];
  sanitizedFailureSummary: string;
  integrityError?: boolean;
  errorMessage?: string;
}

export interface ReviewBlocker {
  id: string;
  severity: 'blocker' | 'high' | 'medium' | 'low';
  area: string;
  summary: string;
  reproHint?: string;
}

export interface ReviewVerdict {
  jobId: string;
  round: number;
  version: string;
  gate: string;
  reviewer: string;
  verdict: ReviewVerdictType;
  blockers: ReviewBlocker[];
  notes: string;
  suggestedNextCases?: string[];
  reviewedAt: number;
}

export interface DevJobRecord {
  jobId: string;
  goal: string;
  projectDir: string;
  status: DevJobStatus;
  currentRound: number;
  maxFixRounds: number;
  baseVersion: string;
  baseFiles: Record<string, string>;
  baseManifest: Record<string, string>;
  lastVersion: string | null;
  lastFiles: Record<string, string> | null;
  lastManifest: Record<string, string> | null;
  lastFailureSig: string | null;
  lastReviewBlockerSig: string | null;
  consecutiveSameFailures: number;
  consecutiveStaleCount: number;
  allowedPaths: string[];
  forbiddenPaths: string[];
  gateDir: string;
  expectedGateSha256: string;
  createdBy: string;
  escalationReason: EscalationReason | null;
  escalationDetail: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DevRoundRecord {
  jobId: string;
  round: number;
  baseVersion: string;
  version: string | null;
  gate: string | null;
  changedFiles: string[];
  handoff: DevHandoff | null;
  gateResult: GateRunResult | null;
  verdict: ReviewVerdict | null;
  status: string;
  createdAt: number;
  updatedAt: number;
}

export interface DevQueueItem {
  queueId: string;
  jobId: string;
  round: number;
  version: string;
  gate: string;
  status: DevQueueStatus;
  workerId: string | null;
  claimedAt: number | null;
  leaseExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DevAuditEvent {
  id: number;
  jobId: string;
  round: number;
  eventType: string;
  summary: string;
  ts: number;
}
