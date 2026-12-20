/**
 * Phase 2A dispatch records (dev / review model invocations).
 *
 * Lives in the SAME SQLite file as the phase 1 job table so that
 * "check latest job state + create the unique dispatch" is one
 * BEGIN IMMEDIATE transaction. SQLite is the single source of truth.
 */
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DispatchRole } from './contracts.ts';
import type { DevJobRecord, EscalationReason, GateRunResult } from './types.ts';

export type DispatchStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'expired';

export interface DispatchRecord {
  dispatchId: string;
  jobId: string;
  round: number;
  role: DispatchRole;
  inputVersion: string;
  gate: string;
  attempt: number;
  status: DispatchStatus;
  workerId: string;
  leaseUntil: number;
  resultJson: string | null;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
  updatedAt: number;
}

export interface HostBudget {
  maxDevDispatches: number;
  maxReviewDispatches: number;
  maxTotalDispatches: number;
  jobDeadlineMs: number;
  devTimeoutMs: number;
  reviewTimeoutMs: number;
}

export const DEFAULT_HOST_BUDGET: HostBudget = {
  maxDevDispatches: 3,
  maxReviewDispatches: 3,
  maxTotalDispatches: 6,
  jobDeadlineMs: 45 * 60_000,
  devTimeoutMs: 12 * 60_000,
  reviewTimeoutMs: 6 * 60_000,
};

const ACTIVE_JOB_STATUSES = `('DEV_WORKING','GATE_RUNNING','REVIEW_WORKING')`;

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function rowToDispatch(row: Record<string, unknown>): DispatchRecord {
  return {
    dispatchId: String(row.dispatch_id),
    jobId: String(row.job_id),
    round: Number(row.round),
    role: String(row.role) as DispatchRole,
    inputVersion: String(row.input_version),
    gate: String(row.gate),
    attempt: Number(row.attempt),
    status: String(row.status) as DispatchStatus,
    workerId: String(row.worker_id),
    leaseUntil: Number(row.lease_until),
    resultJson: row.result_json != null ? String(row.result_json) : null,
    error: row.error != null ? String(row.error) : null,
    createdAt: Number(row.created_at),
    finishedAt: row.finished_at != null ? Number(row.finished_at) : null,
    updatedAt: Number(row.updated_at),
  };
}

export type ClaimResult =
  | { ok: true; dispatch: DispatchRecord }
  | { ok: false; reason: string; existing?: DispatchRecord };

export class DevDispatchStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;

  /** dbPath must be the phase 1 devloop.sqlite (schema already created by DevLoopStore). */
  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  private getDb(): DatabaseSync {
    if (this.db) return this.db;
    const db = new DatabaseSync(this.dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    this.db = db;
    this.tx((d) => {
      d.exec(`
        CREATE TABLE IF NOT EXISTS host_notice (
          job_id TEXT NOT NULL, kind TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY(job_id,kind)
        );
        CREATE TABLE IF NOT EXISTS host_limit (job_id TEXT PRIMARY KEY, deadline INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS dev_dispatch (
          dispatch_id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          round INTEGER NOT NULL,
          role TEXT NOT NULL,
          input_version TEXT NOT NULL,
          gate TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          worker_id TEXT NOT NULL,
          lease_until INTEGER NOT NULL,
          result_json TEXT,
          error TEXT,
          created_at INTEGER NOT NULL,
          finished_at INTEGER,
          updated_at INTEGER NOT NULL,
          UNIQUE(job_id, round, role, input_version, gate, attempt)
        );
        CREATE INDEX IF NOT EXISTS idx_dev_dispatch_job ON dev_dispatch(job_id, round, role);
      `);
    });
    return db;
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }

  private tx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.db ?? this.getDb();
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE;');
      } catch (err) {
        if (!isBusyError(err)) throw err;
        lastErr = err;
        const start = Date.now();
        while (Date.now() - start < 15 + attempt * 10) {
          // short sync backoff
        }
        continue;
      }
      try {
        const result = fn(db);
        db.exec('COMMIT;');
        return result;
      } catch (inner) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // ignore
        }
        throw inner;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  private event(db: DatabaseSync, jobId: string, round: number, type: string, summary: string, ts: number): void {
    db.prepare(`INSERT INTO dev_events (job_id, round, event_type, summary, ts) VALUES (?, ?, ?, ?, ?)`).run(
      jobId,
      round,
      type,
      summary,
      ts,
    );
  }

  private countForJob(db: DatabaseSync, jobId: string): { dev: number; review: number } {
    const rows = db
      .prepare(`SELECT role, COUNT(*) AS n FROM dev_dispatch WHERE job_id = ? GROUP BY role`)
      .all(jobId) as Array<{ role: string; n: number }>;
    const out = { dev: 0, review: 0 };
    for (const r of rows) {
      if (r.role === 'dev') out.dev = Number(r.n);
      if (r.role === 'review') out.review = Number(r.n);
    }
    return out;
  }

  private budgetViolation(db: DatabaseSync, job: { job_id: string; created_at: number }, role: DispatchRole, budget: HostBudget, now: number): string | null {
    const cap = db.prepare('SELECT deadline FROM host_limit WHERE job_id=?').get(job.job_id) as { deadline: number } | undefined;
    if (now >= Math.min(cap?.deadline ?? Infinity, Number(job.created_at) + budget.jobDeadlineMs)) return 'job_deadline_exceeded';
    const c = this.countForJob(db, String(job.job_id));
    if (c.dev + c.review >= budget.maxTotalDispatches) return 'total_dispatch_budget_exhausted';
    if (role === 'dev' && c.dev >= budget.maxDevDispatches) return 'dev_dispatch_budget_exhausted';
    if (role === 'review' && c.review >= budget.maxReviewDispatches) return 'review_dispatch_budget_exhausted';
    return null;
  }

  private existingForRound(db: DatabaseSync, jobId: string, round: number, role: DispatchRole): DispatchRecord | null {
    const row = db
      .prepare(
        `SELECT * FROM dev_dispatch WHERE job_id = ? AND round = ? AND role = ? ORDER BY attempt DESC, created_at DESC LIMIT 1`,
      )
      .get(jobId, round, role) as Record<string, unknown> | undefined;
    return row ? rowToDispatch(row) : null;
  }

  takeNotice(jobId: string, kind: string, now: number): boolean {
    return this.tx(db => Number(db.prepare('INSERT OR IGNORE INTO host_notice VALUES (?,?,?)').run(jobId,kind,now).changes) === 1);
  }

  releaseFailedNotice(jobId: string, kind: string): void {
    this.tx(db => { db.prepare('DELETE FROM host_notice WHERE job_id=? AND kind=?').run(jobId, kind); });
  }

  // Reattaching can shorten but never reset an existing deadline.
  bindDeadline(jobId: string, limit: number): number {
    return this.tx(db => {
      db.prepare('INSERT INTO host_limit VALUES (?,?) ON CONFLICT(job_id) DO UPDATE SET deadline=min(deadline,excluded.deadline) WHERE excluded.deadline<deadline').run(jobId,limit);
      return (db.prepare('SELECT deadline FROM host_limit WHERE job_id=?').get(jobId) as {deadline:number}).deadline;
    });
  }

  renew(dispatchId: string, workerId: string, now: number, until: number): boolean {
    return this.tx(db => Number(db.prepare(
      "UPDATE dev_dispatch SET lease_until=?, updated_at=? WHERE dispatch_id=? AND worker_id=? AND status='running' AND lease_until>? AND EXISTS(SELECT 1 FROM dev_jobs j WHERE j.job_id=dev_dispatch.job_id AND j.current_round=dev_dispatch.round AND j.status=CASE dev_dispatch.role WHEN 'dev' THEN 'DEV_WORKING' ELSE 'REVIEW_WORKING' END)"
    ).run(until,now,dispatchId,workerId,now).changes) === 1);
  }

  getDispatch(dispatchId: string): DispatchRecord | null {
    const row = this.getDb().prepare(`SELECT * FROM dev_dispatch WHERE dispatch_id = ?`).get(dispatchId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToDispatch(row) : null;
  }

  latestForRound(jobId: string, round: number, role: DispatchRole): DispatchRecord | null {
    const db = this.getDb();
    return this.existingForRound(db, jobId, round, role);
  }

  listForJob(jobId: string): DispatchRecord[] {
    const rows = this.getDb()
      .prepare(`SELECT * FROM dev_dispatch WHERE job_id = ? ORDER BY created_at ASC, round ASC`)
      .all(jobId) as Array<Record<string, unknown>>;
    return rows.map(rowToDispatch);
  }

  countsForJob(jobId: string): { dev: number; review: number; total: number } {
    const c = this.countForJob(this.getDb(), jobId);
    return { ...c, total: c.dev + c.review };
  }

  /**
   * Atomically claim the unique dev dispatch for the job's current round.
   * Fails if the job is not DEV_WORKING at that round, a dev dispatch already
   * exists for that round (no blind re-dispatch), or the budget is exhausted.
   */
  claimDevDispatch(params: { jobId: string; round: number; workerId: string; leaseMs: number; budget: HostBudget; now?: number }): ClaimResult {
    const now = params.now ?? Date.now();
    return this.tx((db) => {
      const job = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as
        | Record<string, unknown>
        | undefined;
      if (!job) return { ok: false, reason: 'job_not_found' };
      if (String(job.status) !== 'DEV_WORKING') return { ok: false, reason: `invalid_status_${String(job.status)}` };
      if (Number(job.current_round) !== params.round) return { ok: false, reason: 'round_mismatch' };
      const existing = this.existingForRound(db, params.jobId, params.round, 'dev');
      if (existing) return { ok: false, reason: 'dev_already_dispatched', existing };
      const over = this.budgetViolation(db, job as { job_id: string; created_at: number }, 'dev', params.budget, now);
      if (over) return { ok: false, reason: over };

      const inputVersion = String(job.last_version ?? job.base_version);
      const gate = String(job.expected_gate_sha256);
      const dispatchId = `dsp-${randomUUID()}`;
      db.prepare(
        `INSERT INTO dev_dispatch (dispatch_id, job_id, round, role, input_version, gate, attempt, status, worker_id, lease_until, created_at, updated_at)
         VALUES (?, ?, ?, 'dev', ?, ?, 1, 'running', ?, ?, ?, ?)`,
      ).run(dispatchId, params.jobId, params.round, inputVersion, gate, params.workerId, now + params.leaseMs, now, now);
      this.event(db, params.jobId, params.round, 'dispatch_started', `dev ${dispatchId} by ${params.workerId}`, now);
      const row = db.prepare(`SELECT * FROM dev_dispatch WHERE dispatch_id = ?`).get(dispatchId) as Record<string, unknown>;
      return { ok: true, dispatch: rowToDispatch(row) };
    });
  }

  /**
   * Atomically claim the unique read-only review dispatch. All of these must hold
   * in the same transaction (phase 2 design doc, section 2):
   *  - job.status == REVIEW_WORKING and job.currentRound == round
   *  - job.lastVersion == round.version, job.expectedGateSha256 == round.gate
   *  - round gate result is regression_pass, complete, every check passed with a log hash,
   *    and gateResult.version/gate match the round
   *  - no review dispatch exists for this round, budget not exhausted
   */
  claimReviewDispatch(params: { jobId: string; round: number; workerId: string; leaseMs: number; budget: HostBudget; now?: number }): ClaimResult {
    const now = params.now ?? Date.now();
    return this.tx((db) => {
      const job = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as
        | Record<string, unknown>
        | undefined;
      if (!job) return { ok: false, reason: 'job_not_found' };
      if (String(job.status) !== 'REVIEW_WORKING') return { ok: false, reason: `invalid_status_${String(job.status)}` };
      if (Number(job.current_round) !== params.round) return { ok: false, reason: 'round_mismatch' };
      const round = db.prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`).get(params.jobId, params.round) as
        | Record<string, unknown>
        | undefined;
      if (!round || round.version == null || round.gate == null || round.gate_result_json == null) {
        return { ok: false, reason: 'round_missing_gate_result' };
      }
      const version = String(round.version);
      const gate = String(round.gate);
      if (job.last_version == null || String(job.last_version) !== version) return { ok: false, reason: 'job_version_mismatch' };
      if (String(job.expected_gate_sha256) !== gate) return { ok: false, reason: 'gate_mismatch' };
      let gateResult: GateRunResult;
      try {
        gateResult = JSON.parse(String(round.gate_result_json)) as GateRunResult;
      } catch {
        return { ok: false, reason: 'gate_result_unparseable' };
      }
      if (gateResult.status !== 'regression_pass') return { ok: false, reason: 'gate_not_passed' };
      if (gateResult.version !== version || gateResult.gate !== gate) return { ok: false, reason: 'gate_result_binding_mismatch' };
      if (!Array.isArray(gateResult.checks) || gateResult.checks.length === 0) return { ok: false, reason: 'gate_checks_empty' };
      if (gateResult.failedChecks.length > 0) return { ok: false, reason: 'gate_has_failed_checks' };
      if (gateResult.checks.some((c) => !c.passed || !/^[0-9a-f]{64}$/i.test(c.logSha256 ?? ''))) {
        return { ok: false, reason: 'gate_checks_incomplete' };
      }
      const existing = this.existingForRound(db, params.jobId, params.round, 'review');
      if (existing) return { ok: false, reason: 'review_already_dispatched', existing };
      const over = this.budgetViolation(db, job as { job_id: string; created_at: number }, 'review', params.budget, now);
      if (over) return { ok: false, reason: over };

      const dispatchId = `dsp-${randomUUID()}`;
      db.prepare(
        `INSERT INTO dev_dispatch (dispatch_id, job_id, round, role, input_version, gate, attempt, status, worker_id, lease_until, created_at, updated_at)
         VALUES (?, ?, ?, 'review', ?, ?, 1, 'running', ?, ?, ?, ?)`,
      ).run(dispatchId, params.jobId, params.round, version, gate, params.workerId, now + params.leaseMs, now, now);
      this.event(db, params.jobId, params.round, 'dispatch_started', `review ${dispatchId} by ${params.workerId}`, now);
      const row = db.prepare(`SELECT * FROM dev_dispatch WHERE dispatch_id = ?`).get(dispatchId) as Record<string, unknown>;
      return { ok: true, dispatch: rowToDispatch(row) };
    });
  }

  /**
   * Conditionally finish a dispatch. Applied only if it is still `running`,
   * owned by the same worker, and its job is still active at the same round.
   * Late / cancelled / stale results are recorded as audit only.
   */
  finishDispatch(params: {
    clock?: () => number;
    deadline?: number;
    dispatchId: string;
    workerId: string;
    status: 'done' | 'failed';
    resultJson?: string | null;
    error?: string | null;
    now?: number;
  }): { applied: boolean; reason?: string; dispatch: DispatchRecord | null } {
    return this.tx((db) => {
      const now = params.clock?.() ?? params.now ?? Date.now();
      const row = db.prepare(`SELECT * FROM dev_dispatch WHERE dispatch_id = ?`).get(params.dispatchId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return { applied: false, reason: 'dispatch_not_found', dispatch: null };
      const d = rowToDispatch(row);
      const reject = (reason: string) => {
        this.event(db, d.jobId, d.round, 'dispatch_discarded', `${d.role} ${d.dispatchId}: ${reason}`, now);
        return { applied: false, reason, dispatch: d };
      };
      if (d.status !== 'running') return reject(`dispatch_${d.status}`);
      if (d.workerId !== params.workerId) return reject('worker_mismatch');
      const cap = db.prepare('SELECT deadline FROM host_limit WHERE job_id=?').get(d.jobId) as {deadline:number} | undefined;
      const late = now >= Math.min(params.deadline ?? Infinity, cap?.deadline ?? Infinity);
      if (now >= d.leaseUntil || late) {
        db.prepare("UPDATE dev_dispatch SET status='expired', finished_at=?, updated_at=? WHERE dispatch_id=?").run(now, now, d.dispatchId);
        return reject(late ? 'job_deadline_exceeded' : 'lease_expired');
      }
      const job = db.prepare(`SELECT status, current_round FROM dev_jobs WHERE job_id = ?`).get(d.jobId) as
        | { status: string; current_round: number }
        | undefined;
      const expectStatus = d.role === 'dev' ? 'DEV_WORKING' : 'REVIEW_WORKING';
      if (!job || job.status !== expectStatus || Number(job.current_round) !== d.round) {
        db.prepare(`UPDATE dev_dispatch SET status = 'cancelled', finished_at = ?, updated_at = ? WHERE dispatch_id = ?`).run(
          now,
          now,
          d.dispatchId,
        );
        return reject(`job_not_${expectStatus.toLowerCase()}`);
      }
      db.prepare(
        `UPDATE dev_dispatch SET status = ?, result_json = ?, error = ?, finished_at = ?, updated_at = ? WHERE dispatch_id = ?`,
      ).run(params.status, params.resultJson ?? null, params.error ?? null, now, now, d.dispatchId);
      this.event(db, d.jobId, d.round, 'dispatch_finished', `${d.role} ${d.dispatchId}: ${params.status}`, now);
      const updated = db.prepare(`SELECT * FROM dev_dispatch WHERE dispatch_id = ?`).get(d.dispatchId) as Record<string, unknown>;
      return { applied: true, dispatch: rowToDispatch(updated) };
    });
  }

  /** Cancel every running dispatch for a job (called right after STOPPED / escalation is committed). */
  cancelJobDispatches(jobId: string, reason: string, now = Date.now()): number {
    return this.tx((db) => {
      const res = db
        .prepare(
          `UPDATE dev_dispatch SET status = 'cancelled', error = ?, finished_at = ?, updated_at = ? WHERE job_id = ? AND status = 'running'`,
        )
        .run(reason, now, now, jobId);
      return Number(res.changes ?? 0);
    });
  }

  /** Mark a running dispatch whose lease expired; never re-dispatches it. */
  expireDispatch(dispatchId: string, now = Date.now()): boolean {
    return this.tx((db) => {
      const res = db
        .prepare(
          `UPDATE dev_dispatch SET status = 'expired', finished_at = ?, updated_at = ? WHERE dispatch_id = ? AND status = 'running' AND lease_until <= ?`,
        )
        .run(now, now, dispatchId, now);
      return Number(res.changes ?? 0) > 0;
    });
  }

  /**
   * Escalate ONLY if the job is still active. Unlike phase 1 escalateJob(),
   * this never overwrites STOPPED / READY_FOR_OWNER / ESCALATED_TO_OWNER.
   */
  escalateIfActive(jobId: string, round: number, reason: EscalationReason, detail: string, now = Date.now()): DevJobRecord['status'] | null {
    return this.tx((db) => {
      const res = db
        .prepare(
          `UPDATE dev_jobs SET status = 'ESCALATED_TO_OWNER', escalation_reason = ?, escalation_detail = ?, updated_at = ?
           WHERE job_id = ? AND current_round = ? AND status IN ${ACTIVE_JOB_STATUSES}`,
        )
        .run(reason, detail, now, jobId, round);
      if (Number(res.changes ?? 0) === 0) {
        const row = db.prepare(`SELECT status FROM dev_jobs WHERE job_id = ?`).get(jobId) as { status: string } | undefined;
        return row ? (row.status as DevJobRecord['status']) : null;
      }
      db.prepare(`UPDATE dev_queue SET status = 'cancelled', updated_at = ? WHERE job_id = ? AND status IN ('queued','claimed')`).run(now, jobId);
      db.prepare(
        `UPDATE dev_dispatch SET status = 'cancelled', error = ?, finished_at = ?, updated_at = ? WHERE job_id = ? AND status = 'running'`,
      ).run(`escalated:${reason}`, now, now, jobId);
      this.event(db, jobId, round, 'escalated', `${reason}: ${detail}`, now);
      return 'ESCALATED_TO_OWNER';
    });
  }
}
