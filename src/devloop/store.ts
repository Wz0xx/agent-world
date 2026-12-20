import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  DevAuditEvent,
  DevHandoff,
  DevJobRecord,
  DevJobStatus,
  DevQueueItem,
  DevQueueStatus,
  DevRoundRecord,
  EscalationReason,
  GateRunResult,
  ReviewVerdict,
} from './types.ts';

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  if (cols.some((c) => String(c.name) === column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/duplicate column name/i.test(msg)) throw err;
  }
}

function ensureSchema(db: DatabaseSync): void {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
      `);
      break;
    } catch (err) {
      if (attempt >= 11 || !isBusyError(err)) throw err;
      const start = Date.now();
      while (Date.now() - start < 15 + attempt * 10) {
        // short backoff while sibling process initializes WAL
      }
    }
  }

  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS dev_jobs (
            job_id TEXT PRIMARY KEY,
            goal TEXT NOT NULL,
            project_dir TEXT NOT NULL,
            status TEXT NOT NULL,
            current_round INTEGER NOT NULL DEFAULT 1,
            max_fix_rounds INTEGER NOT NULL DEFAULT 2,
            base_version TEXT NOT NULL,
            base_files_json TEXT NOT NULL,
            base_manifest_json TEXT NOT NULL DEFAULT '{}',
            last_version TEXT,
            last_files_json TEXT,
            last_manifest_json TEXT,
            last_failure_sig TEXT,
            last_review_blocker_sig TEXT,
            consecutive_same_failures INTEGER NOT NULL DEFAULT 0,
            consecutive_stale_count INTEGER NOT NULL DEFAULT 0,
            allowed_paths_json TEXT NOT NULL,
            forbidden_paths_json TEXT NOT NULL,
            gate_dir TEXT NOT NULL,
            expected_gate_sha256 TEXT NOT NULL,
            created_by TEXT NOT NULL,
            escalation_reason TEXT,
            escalation_detail TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS dev_queue (
            queue_id TEXT PRIMARY KEY,
            job_id TEXT NOT NULL,
            round INTEGER NOT NULL,
            version TEXT NOT NULL,
            gate TEXT NOT NULL,
            status TEXT NOT NULL,
            worker_id TEXT,
            claimed_at INTEGER,
            lease_expires_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(job_id, round, version, gate)
          );
          CREATE INDEX IF NOT EXISTS idx_dev_queue_status_created
            ON dev_queue(status, created_at ASC);

          CREATE TABLE IF NOT EXISTS dev_rounds (
            job_id TEXT NOT NULL,
            round INTEGER NOT NULL,
            base_version TEXT NOT NULL,
            version TEXT,
            gate TEXT,
            changed_files_json TEXT NOT NULL,
            handoff_json TEXT,
            gate_result_json TEXT,
            verdict_json TEXT,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(job_id, round)
          );

          CREATE TABLE IF NOT EXISTS dev_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id TEXT NOT NULL,
            round INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            summary TEXT NOT NULL,
            ts INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_dev_events_job_ts
            ON dev_events(job_id, ts DESC, id DESC);
        `);

        ensureColumn(db, 'dev_jobs', 'base_manifest_json', "TEXT NOT NULL DEFAULT '{}'");
        ensureColumn(db, 'dev_jobs', 'last_manifest_json', 'TEXT');
        ensureColumn(db, 'dev_jobs', 'last_review_blocker_sig', 'TEXT');
        ensureColumn(db, 'dev_jobs', 'consecutive_stale_count', 'INTEGER NOT NULL DEFAULT 0');

        db.exec('COMMIT;');
        return;
      } catch (inner) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error
        }
        throw inner;
      }
    } catch (err) {
      if (attempt >= 11 || !isBusyError(err)) throw err;
      const start = Date.now();
      while (Date.now() - start < 15 + attempt * 10) {
        // short backoff while sibling process migrates schema
      }
    }
  }
}

function rowToJob(row: Record<string, unknown>): DevJobRecord {
  return {
    jobId: String(row.job_id),
    goal: String(row.goal),
    projectDir: String(row.project_dir),
    status: String(row.status) as DevJobStatus,
    currentRound: Number(row.current_round),
    maxFixRounds: Number(row.max_fix_rounds),
    baseVersion: String(row.base_version),
    baseFiles: JSON.parse(String(row.base_files_json ?? '{}')) as Record<string, string>,
    baseManifest: JSON.parse(String(row.base_manifest_json ?? '{}')) as Record<string, string>,
    lastVersion: row.last_version != null ? String(row.last_version) : null,
    lastFiles: row.last_files_json != null ? (JSON.parse(String(row.last_files_json)) as Record<string, string>) : null,
    lastManifest:
      row.last_manifest_json != null ? (JSON.parse(String(row.last_manifest_json)) as Record<string, string>) : null,
    lastFailureSig: row.last_failure_sig != null ? String(row.last_failure_sig) : null,
    lastReviewBlockerSig: row.last_review_blocker_sig != null ? String(row.last_review_blocker_sig) : null,
    consecutiveSameFailures: Number(row.consecutive_same_failures ?? 0),
    consecutiveStaleCount: Number(row.consecutive_stale_count ?? 0),
    allowedPaths: JSON.parse(String(row.allowed_paths_json ?? '[]')) as string[],
    forbiddenPaths: JSON.parse(String(row.forbidden_paths_json ?? '[]')) as string[],
    gateDir: String(row.gate_dir),
    expectedGateSha256: String(row.expected_gate_sha256),
    createdBy: String(row.created_by),
    escalationReason: row.escalation_reason != null ? (String(row.escalation_reason) as EscalationReason) : null,
    escalationDetail: row.escalation_detail != null ? String(row.escalation_detail) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToQueueItem(row: Record<string, unknown>): DevQueueItem {
  return {
    queueId: String(row.queue_id),
    jobId: String(row.job_id),
    round: Number(row.round),
    version: String(row.version),
    gate: String(row.gate),
    status: String(row.status) as DevQueueStatus,
    workerId: row.worker_id != null ? String(row.worker_id) : null,
    claimedAt: row.claimed_at != null ? Number(row.claimed_at) : null,
    leaseExpiresAt: row.lease_expires_at != null ? Number(row.lease_expires_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToRound(row: Record<string, unknown>): DevRoundRecord {
  return {
    jobId: String(row.job_id),
    round: Number(row.round),
    baseVersion: String(row.base_version),
    version: row.version != null ? String(row.version) : null,
    gate: row.gate != null ? String(row.gate) : null,
    changedFiles: JSON.parse(String(row.changed_files_json ?? '[]')) as string[],
    handoff: row.handoff_json != null ? (JSON.parse(String(row.handoff_json)) as DevHandoff) : null,
    gateResult: row.gate_result_json != null ? (JSON.parse(String(row.gate_result_json)) as GateRunResult) : null,
    verdict: row.verdict_json != null ? (JSON.parse(String(row.verdict_json)) as ReviewVerdict) : null,
    status: String(row.status),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToEvent(row: Record<string, unknown>): DevAuditEvent {
  return {
    id: Number(row.id),
    jobId: String(row.job_id),
    round: Number(row.round),
    eventType: String(row.event_type),
    summary: String(row.summary),
    ts: Number(row.ts),
  };
}

function appendEventTx(db: DatabaseSync, jobId: string, round: number, eventType: string, summary: string, ts: number): void {
  db.prepare(
    `INSERT INTO dev_events (job_id, round, event_type, summary, ts) VALUES (?, ?, ?, ?, ?)`,
  ).run(jobId, round, eventType, summary, ts);
}

export class DevLoopStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(baseDirOrDbPath: string, isExplicitDbPath = false) {
    this.dbPath = isExplicitDbPath
      ? baseDirOrDbPath
      : join(baseDirOrDbPath, 'state', 'dev-loop', 'devloop.sqlite');
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      mkdirSync(dirname(this.dbPath), { recursive: true });
      const db = new DatabaseSync(this.dbPath);
      ensureSchema(db);
      this.db = db;
    }
    return this.db;
  }

  close(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close error
      }
      this.db = null;
    }
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    return fn(this.getDb());
  }

  private withImmediateTx<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.getDb();
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      try {
        db.exec('BEGIN IMMEDIATE;');
        try {
          const result = fn(db);
          db.exec('COMMIT;');
          return result;
        } catch (inner) {
          try {
            db.exec('ROLLBACK;');
          } catch {
            // ignore rollback error
          }
          throw inner;
        }
      } catch (err) {
        if (!isBusyError(err)) throw err;
        lastErr = err;
        const start = Date.now();
        while (Date.now() - start < 15 + attempt * 10) {
          // short sync backoff for SQLite WAL contention
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  createJob(record: DevJobRecord): DevJobRecord {
    return this.withImmediateTx((db) => {
      db.prepare(
        `INSERT INTO dev_jobs (
          job_id, goal, project_dir, status, current_round, max_fix_rounds,
          base_version, base_files_json, base_manifest_json,
          last_version, last_files_json, last_manifest_json,
          last_failure_sig, last_review_blocker_sig,
          consecutive_same_failures, consecutive_stale_count,
          allowed_paths_json, forbidden_paths_json,
          gate_dir, expected_gate_sha256, created_by,
          escalation_reason, escalation_detail, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.jobId,
        record.goal,
        record.projectDir,
        record.status,
        record.currentRound,
        record.maxFixRounds,
        record.baseVersion,
        JSON.stringify(record.baseFiles),
        JSON.stringify(record.baseManifest),
        record.lastVersion,
        record.lastFiles ? JSON.stringify(record.lastFiles) : null,
        record.lastManifest ? JSON.stringify(record.lastManifest) : null,
        record.lastFailureSig,
        record.lastReviewBlockerSig,
        record.consecutiveSameFailures,
        record.consecutiveStaleCount,
        JSON.stringify(record.allowedPaths),
        JSON.stringify(record.forbiddenPaths),
        record.gateDir,
        record.expectedGateSha256,
        record.createdBy,
        record.escalationReason,
        record.escalationDetail,
        record.createdAt,
        record.updatedAt,
      );
      appendEventTx(
        db,
        record.jobId,
        record.currentRound,
        'job_created',
        `Created job (maxFixRounds=${record.maxFixRounds}, baseVersion=${record.baseVersion.slice(0, 12)})`,
        record.createdAt,
      );
      return record;
    });
  }

  getJob(jobId: string): DevJobRecord | null {
    return this.withDb((db) => {
      const row = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToJob(row) : null;
    });
  }

  listJobs(limit = 50): DevJobRecord[] {
    return this.withDb((db) => {
      const rows = db
        .prepare(`SELECT * FROM dev_jobs ORDER BY updated_at DESC LIMIT ?`)
        .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;
      return rows.map(rowToJob);
    });
  }

  getRound(jobId: string, round: number): DevRoundRecord | null {
    return this.withDb((db) => {
      const row = db
        .prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`)
        .get(jobId, round) as Record<string, unknown> | undefined;
      return row ? rowToRound(row) : null;
    });
  }

  listRounds(jobId: string): DevRoundRecord[] {
    return this.withDb((db) => {
      const rows = db
        .prepare(`SELECT * FROM dev_rounds WHERE job_id = ? ORDER BY round ASC`)
        .all(jobId) as Array<Record<string, unknown>>;
      return rows.map(rowToRound);
    });
  }

  listEvents(jobId: string, limit = 100): DevAuditEvent[] {
    return this.withDb((db) => {
      const rows = db
        .prepare(`SELECT * FROM dev_events WHERE job_id = ? ORDER BY id ASC LIMIT ?`)
        .all(jobId, Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
      return rows.map(rowToEvent);
    });
  }

  enqueueReady(params: {
    jobId: string;
    round: number;
    version: string;
    gate: string;
    files: Record<string, string>;
    manifest: Record<string, string>;
    handoff: DevHandoff;
    now?: number;
  }):
    | { ok: true; duplicate: boolean; job: DevJobRecord; queueItem: DevQueueItem; round: DevRoundRecord }
    | { ok: false; reason: string; job?: DevJobRecord } {
    const now = params.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const jobRow = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as
        | Record<string, unknown>
        | undefined;
      if (!jobRow) return { ok: false, reason: 'job_not_found' };
      const job = rowToJob(jobRow);

      // Idempotency check BEFORE status transition check so duplicate ready calls return duplicate=true cleanly
      const existingQueueRow = db
        .prepare(`SELECT * FROM dev_queue WHERE job_id = ? AND round = ? AND version = ? AND gate = ?`)
        .get(params.jobId, params.round, params.version, params.gate) as Record<string, unknown> | undefined;
      if (existingQueueRow) {
        const roundRow = db
          .prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`)
          .get(params.jobId, params.round) as Record<string, unknown> | undefined;
        return {
          ok: true,
          duplicate: true,
          job,
          queueItem: rowToQueueItem(existingQueueRow),
          round: roundRow
            ? rowToRound(roundRow)
            : {
                jobId: params.jobId,
                round: params.round,
                baseVersion: params.handoff.baseVersion,
                version: params.version,
                gate: params.gate,
                changedFiles: params.handoff.changedFiles,
                handoff: params.handoff,
                gateResult: null,
                verdict: null,
                status: 'queued',
                createdAt: now,
                updatedAt: now,
              },
        };
      }

      if (job.status !== 'DEV_WORKING') {
        return { ok: false, reason: `invalid_status_${job.status}`, job };
      }
      if (job.currentRound !== params.round) {
        return { ok: false, reason: `round_mismatch_expected_${job.currentRound}`, job };
      }

      const queueId = `dq-${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO dev_queue (
          queue_id, job_id, round, version, gate, status, worker_id, claimed_at, lease_expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?)`,
      ).run(queueId, params.jobId, params.round, params.version, params.gate, now, now);

      db.prepare(
        `INSERT INTO dev_rounds (
          job_id, round, base_version, version, gate, changed_files_json, handoff_json, gate_result_json, verdict_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'gate_queued', ?, ?)
        ON CONFLICT(job_id, round) DO UPDATE SET
          base_version = excluded.base_version,
          version = excluded.version,
          gate = excluded.gate,
          changed_files_json = excluded.changed_files_json,
          handoff_json = excluded.handoff_json,
          status = 'gate_queued',
          updated_at = excluded.updated_at`,
      ).run(
        params.jobId,
        params.round,
        params.handoff.baseVersion,
        params.version,
        params.gate,
        JSON.stringify(params.handoff.changedFiles),
        JSON.stringify(params.handoff),
        now,
        now,
      );

      db.prepare(
        `UPDATE dev_jobs
         SET status = 'GATE_RUNNING', last_version = ?, last_files_json = ?, last_manifest_json = ?, updated_at = ?
         WHERE job_id = ?`,
      ).run(params.version, JSON.stringify(params.files), JSON.stringify(params.manifest), now, params.jobId);

      appendEventTx(
        db,
        params.jobId,
        params.round,
        'ready_enqueued',
        `Queued gate run (${queueId}) for version=${params.version.slice(0, 12)}, changed=${params.handoff.changedFiles.length}`,
        now,
      );

      const updatedJob = rowToJob(
        db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as Record<string, unknown>,
      );
      const queueItem = rowToQueueItem(
        db.prepare(`SELECT * FROM dev_queue WHERE queue_id = ?`).get(queueId) as Record<string, unknown>,
      );
      const roundRec = rowToRound(
        db.prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`).get(params.jobId, params.round) as Record<
          string,
          unknown
        >,
      );
      return { ok: true, duplicate: false, job: updatedJob, queueItem, round: roundRec };
    });
  }

  renewGate(jobId: string, workerId: string, now: number, until: number): boolean {
    return this.withImmediateTx(db => Number(db.prepare(
      "UPDATE dev_queue SET lease_expires_at=?, updated_at=? WHERE job_id=? AND worker_id=? AND status='claimed' AND lease_expires_at>? AND EXISTS (SELECT 1 FROM dev_jobs WHERE job_id=? AND status='GATE_RUNNING')"
    ).run(until, now, jobId, workerId, now, jobId).changes) === 1);
  }

  claimNextQueueItem(workerId: string, leaseMs = 300_000, now = Date.now(), jobId?: string): DevQueueItem | null {
    return this.withImmediateTx((db) => {
      const row = db
        .prepare(
          `SELECT q.* FROM dev_queue q
           INNER JOIN dev_jobs j ON j.job_id = q.job_id
           WHERE q.status = 'queued' AND j.status = 'GATE_RUNNING' AND j.current_round=q.round
             AND (? IS NULL OR q.job_id=?)
           ORDER BY q.created_at ASC LIMIT 1`,
        )
        .get(jobId ?? null, jobId ?? null) as Record<string, unknown> | undefined;
      if (!row) return null;

      const queueId = String(row.queue_id);
      const leaseExpiresAt = now + leaseMs;
      const res = db
        .prepare(
          `UPDATE dev_queue
           SET status = 'claimed', worker_id = ?, claimed_at = ?, lease_expires_at = ?, updated_at = ?
           WHERE queue_id = ? AND status = 'queued'`,
        )
        .run(workerId, now, leaseExpiresAt, now, queueId);
      if (Number(res.changes ?? 0) === 0) return null;

      appendEventTx(
        db,
        String(row.job_id),
        Number(row.round),
        'gate_claimed',
        `Worker ${workerId} claimed queue item ${queueId}`,
        now,
      );

      const updated = db.prepare(`SELECT * FROM dev_queue WHERE queue_id = ?`).get(queueId) as Record<string, unknown>;
      return rowToQueueItem(updated);
    });
  }

  finalizeGateRun(params: {
    queueId: string;
    workerId: string;
    jobId: string;
    round: number;
    expectedVersion: string;
    expectedGate: string;
    gateResult: GateRunResult;
    nextStatus: DevJobStatus;
    nextRound: number;
    lastFailureSig: string | null;
    consecutiveSameFailures: number;
    consecutiveStaleCount: number;
    escalationReason?: EscalationReason | null;
    escalationDetail?: string | null;
    eventSummary: string;
    now?: number;
  }): { applied: boolean; reason?: string; job: DevJobRecord; round: DevRoundRecord } {
    const now = params.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const qRow = db.prepare(`SELECT * FROM dev_queue WHERE queue_id = ?`).get(params.queueId) as
        | Record<string, unknown>
        | undefined;
      const jRow = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as
        | Record<string, unknown>
        | undefined;
      const rRow = db
        .prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`)
        .get(params.jobId, params.round) as Record<string, unknown> | undefined;

      if (!qRow || !jRow || !rRow) {
        throw new Error(`Missing devloop record during finalizeGateRun (${params.jobId} R${params.round})`);
      }

      const leaseExpired =
        qRow.lease_expires_at != null && now >= Number(qRow.lease_expires_at);
      const claimValid =
        String(qRow.status) === 'claimed' &&
        String(qRow.worker_id ?? '') === params.workerId &&
        String(qRow.job_id) === params.jobId &&
        Number(qRow.round) === params.round &&
        String(qRow.version) === params.expectedVersion &&
        String(qRow.gate) === params.expectedGate &&
        !leaseExpired;
      const jobValid =
        String(jRow.status) === 'GATE_RUNNING' &&
        Number(jRow.current_round) === params.round &&
        String(jRow.last_version ?? '') === params.expectedVersion;

      if (!claimValid || !jobValid) {
        return {
          applied: false,
          reason: !jobValid ? `job_state_${String(jRow.status)}` : 'stale_or_cancelled_claim',
          job: rowToJob(jRow),
          round: rowToRound(rRow),
        };
      }

      const qStatus: DevQueueStatus = params.gateResult.status === 'regression_pass' ? 'done' : 'failed';
      db.prepare(`UPDATE dev_queue SET status = ?, updated_at = ? WHERE queue_id = ? AND status = 'claimed'`).run(
        qStatus,
        now,
        params.queueId,
      );

      db.prepare(
        `UPDATE dev_rounds
         SET gate_result_json = ?, status = ?, updated_at = ?
         WHERE job_id = ? AND round = ?`,
      ).run(JSON.stringify(params.gateResult), params.gateResult.status, now, params.jobId, params.round);

      db.prepare(
        `UPDATE dev_jobs
         SET status = ?, current_round = ?, last_failure_sig = ?, consecutive_same_failures = ?,
             consecutive_stale_count = ?, escalation_reason = ?, escalation_detail = ?, updated_at = ?
         WHERE job_id = ? AND status = 'GATE_RUNNING' AND current_round = ?`,
      ).run(
        params.nextStatus,
        params.nextRound,
        params.lastFailureSig,
        params.consecutiveSameFailures,
        params.consecutiveStaleCount,
        params.escalationReason ?? null,
        params.escalationDetail ?? null,
        now,
        params.jobId,
        params.round,
      );

      appendEventTx(db, params.jobId, params.round, 'gate_finished', params.eventSummary, now);

      const job = rowToJob(
        db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as Record<string, unknown>,
      );
      const round = rowToRound(
        db.prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`).get(params.jobId, params.round) as Record<
          string,
          unknown
        >,
      );
      return { applied: true, job, round };
    });
  }

  finalizeReviewVerdict(params: {
    deadline?: number;
    clock?: () => number;
    jobId: string;
    round: number;
    verdict: ReviewVerdict;
    nextStatus: DevJobStatus;
    nextRound: number;
    lastFailureSig: string | null;
    lastReviewBlockerSig: string | null;
    consecutiveSameFailures: number;
    consecutiveStaleCount: number;
    escalationReason?: EscalationReason | null;
    escalationDetail?: string | null;
    eventSummary: string;
    now?: number;
  }): { applied: boolean; reason?: string; job: DevJobRecord; round: DevRoundRecord } {
    const now = params.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const jRow = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as
        | Record<string, unknown>
        | undefined;
      const rRow = db
        .prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`)
        .get(params.jobId, params.round) as Record<string, unknown> | undefined;
      if (!jRow || !rRow) {
        throw new Error(`Missing devloop record during finalizeReviewVerdict (${params.jobId} R${params.round})`);
      }

      if (params.deadline != null && (params.clock ?? Date.now)() >= params.deadline) {
        return { applied: false, reason: 'job_deadline_exceeded', job: rowToJob(jRow), round: rowToRound(rRow) };
      }
      const valid =
        String(jRow.status) === 'REVIEW_WORKING' &&
        Number(jRow.current_round) === params.round &&
        String(rRow.version ?? '') === params.verdict.version &&
        String(rRow.gate ?? '') === params.verdict.gate;

      if (!valid) {
        return {
          applied: false,
          reason: `stale_or_cancelled_review_${String(jRow.status)}`,
          job: rowToJob(jRow),
          round: rowToRound(rRow),
        };
      }

      db.prepare(
        `UPDATE dev_rounds
         SET verdict_json = ?, status = ?, updated_at = ?
         WHERE job_id = ? AND round = ?`,
      ).run(JSON.stringify(params.verdict), `review_${params.verdict.verdict}`, now, params.jobId, params.round);

      db.prepare(
        `UPDATE dev_jobs
         SET status = ?, current_round = ?, last_failure_sig = ?, last_review_blocker_sig = ?,
             consecutive_same_failures = ?, consecutive_stale_count = ?,
             escalation_reason = ?, escalation_detail = ?, updated_at = ?
         WHERE job_id = ? AND status = 'REVIEW_WORKING' AND current_round = ?`,
      ).run(
        params.nextStatus,
        params.nextRound,
        params.lastFailureSig,
        params.lastReviewBlockerSig,
        params.consecutiveSameFailures,
        params.consecutiveStaleCount,
        params.escalationReason ?? null,
        params.escalationDetail ?? null,
        now,
        params.jobId,
        params.round,
      );

      appendEventTx(db, params.jobId, params.round, 'review_finished', params.eventSummary, now);

      const job = rowToJob(
        db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(params.jobId) as Record<string, unknown>,
      );
      const round = rowToRound(
        db.prepare(`SELECT * FROM dev_rounds WHERE job_id = ? AND round = ?`).get(params.jobId, params.round) as Record<
          string,
          unknown
        >,
      );
      return { applied: true, job, round };
    });
  }

  escalateJob(
    jobId: string,
    round: number,
    reason: EscalationReason,
    detail: string,
    now = Date.now(),
  ): DevJobRecord | null {
    return this.withImmediateTx((db) => {
      const row = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      const current = rowToJob(row);
      if (current.currentRound !== round || !['DEV_WORKING','GATE_RUNNING','REVIEW_WORKING'].includes(current.status)) {
        return current;
      }

      db.prepare(
        `UPDATE dev_queue SET status = 'cancelled', updated_at = ?
         WHERE job_id = ? AND status IN ('queued', 'claimed')`,
      ).run(now, jobId);

      db.prepare(
        `UPDATE dev_jobs
         SET status = 'ESCALATED_TO_OWNER', escalation_reason = ?, escalation_detail = ?, updated_at = ?
         WHERE job_id = ?`,
      ).run(reason, detail, now, jobId);

      appendEventTx(db, jobId, round, 'escalated', `${reason}: ${detail}`, now);

      return rowToJob(db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as Record<string, unknown>);
    });
  }

  stopJob(jobId: string, reason = 'Stopped by owner', now = Date.now()): DevJobRecord | null {
    return this.withImmediateTx((db) => {
      const row = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      const job = rowToJob(row);
      if (!['DEV_WORKING','GATE_RUNNING','REVIEW_WORKING'].includes(job.status)) return job;

      db.prepare(
        `UPDATE dev_queue SET status = 'cancelled', updated_at = ?
         WHERE job_id = ? AND status IN ('queued', 'claimed')`,
      ).run(now, jobId);

      db.prepare(
        `UPDATE dev_jobs
         SET status = 'STOPPED', escalation_reason = 'owner_stopped', escalation_detail = ?, updated_at = ?
         WHERE job_id = ?`,
      ).run(reason, now, jobId);

      appendEventTx(db, jobId, job.currentRound, 'stopped', reason, now);

      return rowToJob(db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as Record<string, unknown>);
    });
  }

  escalateStalledClaims(now = Date.now(), targetJob?: string): DevJobRecord[] {
    return this.withImmediateTx((db) => {
      const stalledRows = db
        .prepare(
          `SELECT * FROM dev_queue WHERE status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ? AND (? IS NULL OR job_id = ?) AND EXISTS (SELECT 1 FROM dev_jobs j WHERE j.job_id=dev_queue.job_id AND j.current_round=dev_queue.round AND j.status='GATE_RUNNING')`,
        )
        .all(now, targetJob ?? null, targetJob ?? null) as Array<Record<string, unknown>>;
      const escalated: DevJobRecord[] = [];
      const seenJobs = new Set<string>();

      for (const row of stalledRows) {
        const queueId = String(row.queue_id);
        const jobId = String(row.job_id);
        const round = Number(row.round);
        db.prepare(`UPDATE dev_queue SET status = 'failed', updated_at = ? WHERE queue_id = ?`).run(now, queueId);
        if (seenJobs.has(jobId)) continue;
        seenJobs.add(jobId);

        db.prepare(
          `UPDATE dev_jobs
           SET status = 'ESCALATED_TO_OWNER', escalation_reason = 'queue_stalled',
               escalation_detail = ?, updated_at = ?
           WHERE job_id = ?`,
        ).run(`Queue item ${queueId} lease expired`, now, jobId);

        appendEventTx(db, jobId, round, 'escalated', `queue_stalled: lease expired (${queueId})`, now);
        const updatedRow = db.prepare(`SELECT * FROM dev_jobs WHERE job_id = ?`).get(jobId) as
          | Record<string, unknown>
          | undefined;
        if (updatedRow) escalated.push(rowToJob(updatedRow));
      }

      return escalated;
    });
  }
}
