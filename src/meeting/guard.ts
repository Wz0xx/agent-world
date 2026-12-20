import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { MeetingMemberId } from '../core/types.ts';
import type {
  FreeChatHeat,
  FreeChatTopicRecord,
  LocalMemberId,
  MeetingMode,
  MeetingPhase,
  MeetingRequestKind,
  MeetingRequestRecord,
  MeetingRequestStatus,
  MeetingStateRecord,
  PublicContextEntry,
} from './types.ts';

export interface GroupMetaState {
  groupId: string;
  generation: number;
  mode: MeetingMode;
  activeMeetingId: string | null;
  lastSpeaker: MeetingMemberId | null;
  freeChatEnabled: boolean;
  freeChatHeat: FreeChatHeat;
  dshAmbiguousUntil: number;
  updatedAt: number;
}

export interface OwnerTurnPlan {
  assignedMembers: MeetingMemberId[];
  preCountedFollowUps: number;
  nextLastSpeaker?: MeetingMemberId | null;
  isCommand?: boolean;
}

export type OwnerTurnCommandSpec =
  | {
      type: 'open';
      topic: string;
      participants: MeetingMemberId[];
      maxRounds: number;
      maxTotalCalls: number;
      meetingId: string;
    }
  | { type: 'debate'; prompt: string }
  | { type: 'stop' }
  | { type: 'end' }
  | { type: 'freechat_mode'; enabled: boolean; heat?: FreeChatHeat }
  | {
      type: 'freechat_start';
      firstMember: MeetingMemberId;
      maxSpeeches: number;
      maxPerMember: number;
      maxCalls: number;
      globalMaxCallsPer10Min: number;
      topicTimeoutMs: number;
      memberTurnTimeoutMs: number;
      dshWaitTimeoutMs: number;
    };

export type OwnerTurnCommandOutcome =
  | { kind: 'open'; meeting: MeetingStateRecord }
  | { kind: 'debate'; meeting: MeetingStateRecord; prompt: string }
  | { kind: 'stop'; generation: number; cancelledRequestIds: string[]; stoppedMeetingId: string | null }
  | { kind: 'end'; endedMeeting: MeetingStateRecord | null }
  | { kind: 'freechat_mode'; enabled: boolean; heat: FreeChatHeat; generation: number }
  | {
      kind: 'freechat_start';
      topicId: string;
      requestId: string;
      member: MeetingMemberId;
      generation: number;
      startedAt: number;
    }
  | { kind: 'reject'; notice: string; meetingId?: string };

export interface FreeChatNextDispatch {
  topicId: string;
  requestId: string;
  member: MeetingMemberId;
  generation: number;
  waitMs: number;
}

export interface FreeChatCompletionResult {
  ok: boolean;
  ended?: boolean;
  reason?: string;
  next?: FreeChatNextDispatch;
}

export interface OwnerTurnRecord {
  ownerTurnId: string;
  groupId: string;
  textHash: string;
  generation: number;
  maxFollowUps: number;
  usedFollowUps: number;
  assignedMembers: MeetingMemberId[];
  seenBots: LocalMemberId[];
  announcer: LocalMemberId;
  stopped: boolean;
  commandOutcome: OwnerTurnCommandOutcome | null;
  createdAt: number;
}

export type ReserveSlotResult =
  | { ok: true; requestId: string; generation: number }
  | {
      ok: false;
      reason:
        | 'stopped'
        | 'quota_exceeded'
        | 'duplicate_member'
        | 'meeting_inactive'
        | 'round_limit'
        | 'call_limit';
    };

export type ClaimResult =
  | { ok: true; request: MeetingRequestRecord }
  | { ok: false; reason: 'unknown' | 'cancelled' | 'duplicate' };

function isBusyError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

function hashOwnerTurn(groupId: string, userId: string, text: string): string {
  return createHash('sha256')
    .update(`${groupId}|${userId}|${text.trim()}`)
    .digest('hex');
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
          CREATE TABLE IF NOT EXISTS guard_meta (
            group_id TEXT PRIMARY KEY,
            generation INTEGER NOT NULL DEFAULT 1,
            mode TEXT NOT NULL DEFAULT 'daily',
            active_meeting_id TEXT,
            last_speaker TEXT,
            free_chat_enabled INTEGER NOT NULL DEFAULT 0,
            free_chat_heat TEXT NOT NULL DEFAULT 'lively',
            dsh_ambiguous_until INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS owner_turns (
            owner_turn_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            text_hash TEXT NOT NULL,
            generation INTEGER NOT NULL,
            max_followups INTEGER NOT NULL,
            used_followups INTEGER NOT NULL DEFAULT 0,
            assigned_json TEXT NOT NULL,
            seen_bots_json TEXT NOT NULL,
            announcer TEXT NOT NULL,
            stopped INTEGER NOT NULL DEFAULT 0,
            command_outcome_json TEXT,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_owner_turns_lookup
            ON owner_turns(group_id, text_hash, created_at DESC);

          CREATE TABLE IF NOT EXISTS requests (
            request_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            owner_turn_id TEXT,
            meeting_id TEXT,
            round INTEGER NOT NULL DEFAULT 0,
            member TEXT NOT NULL,
            kind TEXT NOT NULL,
            generation INTEGER NOT NULL,
            status TEXT NOT NULL,
            expires_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_requests_group_status
            ON requests(group_id, status);
          CREATE INDEX IF NOT EXISTS idx_requests_meeting
            ON requests(meeting_id, round, member, kind);

          CREATE TABLE IF NOT EXISTS meetings (
            meeting_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            topic TEXT NOT NULL,
            phase TEXT NOT NULL,
            round INTEGER NOT NULL,
            max_rounds INTEGER NOT NULL,
            total_calls INTEGER NOT NULL DEFAULT 0,
            max_total_calls INTEGER NOT NULL,
            participants_json TEXT NOT NULL,
            generation INTEGER NOT NULL,
            revealed_round INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);

        ensureColumn(db, 'requests', 'expires_at', 'INTEGER');
        ensureColumn(db, 'owner_turns', 'command_outcome_json', 'TEXT');
        ensureColumn(db, 'guard_meta', 'free_chat_enabled', 'INTEGER NOT NULL DEFAULT 0');
        ensureColumn(db, 'guard_meta', 'free_chat_heat', "TEXT NOT NULL DEFAULT 'lively'");
        ensureColumn(db, 'guard_meta', 'dsh_ambiguous_until', 'INTEGER NOT NULL DEFAULT 0');

        db.exec(`
          CREATE TABLE IF NOT EXISTS public_context (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id TEXT NOT NULL,
            sender_id TEXT NOT NULL,
            sender_name TEXT NOT NULL,
            text TEXT NOT NULL,
            ts INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_public_context_group_ts
            ON public_context(group_id, ts DESC, id DESC);

          CREATE TABLE IF NOT EXISTS global_calls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            group_id TEXT NOT NULL,
            member TEXT NOT NULL,
            request_id TEXT NOT NULL,
            ts INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_global_calls_group_ts
            ON global_calls(group_id, ts DESC);

          CREATE TABLE IF NOT EXISTS free_chat_topics (
            topic_id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            owner_turn_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            status TEXT NOT NULL,
            max_speeches INTEGER NOT NULL,
            used_speeches INTEGER NOT NULL DEFAULT 0,
            max_per_member INTEGER NOT NULL,
            max_calls INTEGER NOT NULL,
            used_calls INTEGER NOT NULL DEFAULT 0,
            consecutive_passes INTEGER NOT NULL DEFAULT 0,
            member_speeches_json TEXT NOT NULL,
            last_speaker TEXT,
            pending_member TEXT,
            pending_request_id TEXT,
            pending_not_before INTEGER,
            pending_started_at INTEGER,
            last_speech_sent_at INTEGER,
            dsh_inflight_request_id TEXT,
            dsh_invite_msg_id TEXT,
            dsh_invite_tag TEXT,
            expires_at INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          );

          CREATE TABLE IF NOT EXISTS consumed_dsh_replies (
            group_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            request_id TEXT NOT NULL,
            ts INTEGER NOT NULL,
            PRIMARY KEY (group_id, message_id)
          );
          CREATE INDEX IF NOT EXISTS idx_consumed_dsh_replies_group_ts
            ON consumed_dsh_replies(group_id, ts DESC);
          CREATE INDEX IF NOT EXISTS idx_free_chat_group_status
            ON free_chat_topics(group_id, status, updated_at DESC);
        `);

        ensureColumn(db, 'free_chat_topics', 'last_speech_sent_at', 'INTEGER');
        ensureColumn(db, 'free_chat_topics', 'dsh_invite_msg_id', 'TEXT');
        ensureColumn(db, 'free_chat_topics', 'dsh_invite_tag', 'TEXT');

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

function rowToRequest(row: Record<string, unknown>): MeetingRequestRecord {
  return {
    requestId: String(row.request_id),
    groupId: String(row.group_id),
    ownerTurnId: row.owner_turn_id != null ? String(row.owner_turn_id) : null,
    meetingId: row.meeting_id != null ? String(row.meeting_id) : null,
    round: Number(row.round),
    member: String(row.member) as MeetingMemberId,
    kind: String(row.kind) as MeetingRequestKind,
    generation: Number(row.generation),
    status: String(row.status) as MeetingRequestStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToMeeting(row: Record<string, unknown>): MeetingStateRecord {
  let participants: MeetingMemberId[] = [];
  try {
    participants = JSON.parse(String(row.participants_json ?? '[]')) as MeetingMemberId[];
  } catch {
    participants = [];
  }
  return {
    meetingId: String(row.meeting_id),
    groupId: String(row.group_id),
    topic: String(row.topic),
    phase: String(row.phase) as MeetingPhase,
    round: Number(row.round),
    maxRounds: Number(row.max_rounds),
    totalCalls: Number(row.total_calls),
    maxTotalCalls: Number(row.max_total_calls),
    participants,
    generation: Number(row.generation),
    revealedRound: Number(row.revealed_round ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function rowToFreeChatTopic(row: Record<string, unknown>): FreeChatTopicRecord {
  let memberSpeeches: Partial<Record<MeetingMemberId, number>> = {};
  try {
    memberSpeeches = JSON.parse(String(row.member_speeches_json ?? '{}')) as Partial<Record<MeetingMemberId, number>>;
  } catch {
    memberSpeeches = {};
  }
  return {
    topicId: String(row.topic_id),
    groupId: String(row.group_id),
    ownerTurnId: String(row.owner_turn_id),
    generation: Number(row.generation),
    status: String(row.status) as FreeChatTopicRecord['status'],
    maxSpeeches: Number(row.max_speeches),
    usedSpeeches: Number(row.used_speeches),
    maxPerMember: Number(row.max_per_member),
    maxCalls: Number(row.max_calls),
    usedCalls: Number(row.used_calls),
    consecutivePasses: Number(row.consecutive_passes),
    memberSpeeches,
    lastSpeaker: row.last_speaker != null ? (String(row.last_speaker) as MeetingMemberId) : null,
    pendingMember: row.pending_member != null ? (String(row.pending_member) as MeetingMemberId) : null,
    pendingRequestId: row.pending_request_id != null ? String(row.pending_request_id) : null,
    pendingNotBefore: row.pending_not_before != null ? Number(row.pending_not_before) : null,
    pendingStartedAt: row.pending_started_at != null ? Number(row.pending_started_at) : null,
    lastSpeechSentAt: row.last_speech_sent_at != null ? Number(row.last_speech_sent_at) : null,
    dshInflightRequestId: row.dsh_inflight_request_id != null ? String(row.dsh_inflight_request_id) : null,
    dshInviteMsgId: row.dsh_invite_msg_id != null ? String(row.dsh_invite_msg_id) : null,
    dshInviteTag: row.dsh_invite_tag != null ? String(row.dsh_invite_tag) : null,
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function ensureMetaRow(db: DatabaseSync, groupId: string, now = Date.now()): GroupMetaState {
  const existing = db.prepare(`SELECT * FROM guard_meta WHERE group_id = ?`).get(groupId) as
    | Record<string, unknown>
    | undefined;
  if (existing) {
    return {
      groupId: String(existing.group_id),
      generation: Number(existing.generation),
      mode: (String(existing.mode) === 'meeting' ? 'meeting' : 'daily') as MeetingMode,
      activeMeetingId: existing.active_meeting_id != null ? String(existing.active_meeting_id) : null,
      lastSpeaker: existing.last_speaker != null ? (String(existing.last_speaker) as MeetingMemberId) : null,
      freeChatEnabled: Number(existing.free_chat_enabled ?? 0) === 1,
      freeChatHeat: (String(existing.free_chat_heat ?? 'lively') === 'warm' ? 'warm' : 'lively') as FreeChatHeat,
      dshAmbiguousUntil: Number(existing.dsh_ambiguous_until ?? 0),
      updatedAt: Number(existing.updated_at),
    };
  }
  db.prepare(
    `INSERT INTO guard_meta (group_id, generation, mode, active_meeting_id, last_speaker, free_chat_enabled, free_chat_heat, dsh_ambiguous_until, updated_at)
     VALUES (?, 1, 'daily', NULL, NULL, 0, 'lively', 0, ?)`,
  ).run(groupId, now);
  return {
    groupId,
    generation: 1,
    mode: 'daily',
    activeMeetingId: null,
    lastSpeaker: null,
    freeChatEnabled: false,
    freeChatHeat: 'lively',
    dshAmbiguousUntil: 0,
    updatedAt: now,
  };
}

export class MeetingGuardStore {
  readonly dbPath: string;
  private schemaReady = false;

  constructor(baseDir: string) {
    this.dbPath = join(baseDir, 'state', 'meeting', 'meeting.sqlite');
  }

  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    try {
      if (!this.schemaReady) {
        ensureSchema(db);
        this.schemaReady = true;
      } else {
        db.exec('PRAGMA busy_timeout = 5000;');
      }
      return fn(db);
    } finally {
      db.close();
    }
  }

  private withImmediateTx<T>(fn: (db: DatabaseSync) => T): T {
    let attempt = 0;
    while (true) {
      try {
        return this.withDb((db) => {
          db.exec('BEGIN IMMEDIATE;');
          try {
            const res = fn(db);
            db.exec('COMMIT;');
            return res;
          } catch (err) {
            try {
              db.exec('ROLLBACK;');
            } catch {
              // ignore rollback error
            }
            throw err;
          }
        });
      } catch (err) {
        attempt += 1;
        if (attempt >= 8 || !isBusyError(err)) throw err;
      }
    }
  }

  getGroupState(groupId: string): GroupMetaState {
    return this.withImmediateTx((db) => ensureMetaRow(db, groupId));
  }

  isGenerationCurrent(groupId: string, generation: number): boolean {
    return this.withDb((db) => {
      const row = db.prepare(`SELECT generation FROM guard_meta WHERE group_id = ?`).get(groupId) as
        | { generation?: unknown }
        | undefined;
      return Boolean(row && Number(row.generation) === generation);
    });
  }

  setGroupMode(groupId: string, mode: MeetingMode, activeMeetingId: string | null): GroupMetaState {
    return this.withImmediateTx((db) => {
      const now = Date.now();
      ensureMetaRow(db, groupId, now);
      db.prepare(
        `UPDATE guard_meta SET mode = ?, active_meeting_id = ?, updated_at = ? WHERE group_id = ?`,
      ).run(mode, activeMeetingId, now, groupId);
      return ensureMetaRow(db, groupId, now);
    });
  }

  registerOwnerTurn(options: {
    groupId: string;
    userId: string;
    text: string;
    botId: LocalMemberId;
    maxFollowUps: number;
    now?: number;
    dedupWindowMs?: number;
    command?: OwnerTurnCommandSpec;
    computePlan: (meta: GroupMetaState) => OwnerTurnPlan;
  }): { isFirst: boolean; isAnnouncer: boolean; turn: OwnerTurnRecord; meta: GroupMetaState } {
    const now = options.now ?? Date.now();
    const dedupWindowMs = options.dedupWindowMs ?? 4_000;
    const textHash = hashOwnerTurn(options.groupId, options.userId, options.text);

    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, options.groupId, now);
      const candidates = db
        .prepare(
          `SELECT * FROM owner_turns
           WHERE group_id = ? AND text_hash = ? AND created_at >= ?
           ORDER BY created_at DESC LIMIT 5`,
        )
        .all(options.groupId, textHash, now - dedupWindowMs) as Array<Record<string, unknown>>;

      for (const row of candidates) {
        const seenBots = JSON.parse(String(row.seen_bots_json ?? '[]')) as LocalMemberId[];
        if (!seenBots.includes(options.botId)) {
          seenBots.push(options.botId);
          db.prepare(`UPDATE owner_turns SET seen_bots_json = ? WHERE owner_turn_id = ?`).run(
            JSON.stringify(seenBots),
            String(row.owner_turn_id),
          );
          let commandOutcome: OwnerTurnCommandOutcome | null = null;
          if (row.command_outcome_json != null && String(row.command_outcome_json)) {
            try {
              commandOutcome = JSON.parse(String(row.command_outcome_json)) as OwnerTurnCommandOutcome;
            } catch {
              commandOutcome = null;
            }
          }
          const turn: OwnerTurnRecord = {
            ownerTurnId: String(row.owner_turn_id),
            groupId: String(row.group_id),
            textHash: String(row.text_hash),
            generation: Number(row.generation),
            maxFollowUps: Number(row.max_followups),
            usedFollowUps: Number(row.used_followups),
            assignedMembers: JSON.parse(String(row.assigned_json ?? '[]')) as MeetingMemberId[],
            seenBots,
            announcer: String(row.announcer) as LocalMemberId,
            stopped: Number(row.stopped) === 1,
            commandOutcome,
            createdAt: Number(row.created_at),
          };
          return {
            isFirst: false,
            isAnnouncer: turn.announcer === options.botId,
            turn,
            meta,
          };
        }
      }

      const plan = options.computePlan(meta);
      let commandOutcome: OwnerTurnCommandOutcome | null = null;

      if (options.command) {
        const cmd = options.command;
        if (cmd.type === 'open') {
          let active: MeetingStateRecord | null = null;
          if (meta.activeMeetingId) {
            const mRow = db
              .prepare(`SELECT * FROM meetings WHERE meeting_id = ?`)
              .get(meta.activeMeetingId) as Record<string, unknown> | undefined;
            if (mRow) active = rowToMeeting(mRow);
          }
          if (active && (active.phase === 'blind' || active.phase === 'debate')) {
            commandOutcome = {
              kind: 'reject',
              notice: `当前已有进行中的会议 ${active.meetingId}（${active.topic}），请先 /散会 或 停。`,
              meetingId: active.meetingId,
            };
          } else {
            const record: MeetingStateRecord = {
              meetingId: cmd.meetingId,
              groupId: options.groupId,
              topic: cmd.topic,
              phase: 'blind',
              round: 1,
              maxRounds: cmd.maxRounds,
              totalCalls: 0,
              maxTotalCalls: cmd.maxTotalCalls,
              participants: [...cmd.participants],
              generation: meta.generation,
              revealedRound: 0,
              createdAt: now,
              updatedAt: now,
            };
            db.prepare(
              `INSERT INTO meetings (
                meeting_id, group_id, topic, phase, round, max_rounds, total_calls, max_total_calls,
                participants_json, generation, revealed_round, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              record.meetingId,
              record.groupId,
              record.topic,
              record.phase,
              record.round,
              record.maxRounds,
              record.totalCalls,
              record.maxTotalCalls,
              JSON.stringify(record.participants),
              record.generation,
              record.revealedRound,
              record.createdAt,
              record.updatedAt,
            );
            db.prepare(
              `UPDATE guard_meta SET mode = 'meeting', active_meeting_id = ?, updated_at = ? WHERE group_id = ?`,
            ).run(record.meetingId, now, options.groupId);
            commandOutcome = { kind: 'open', meeting: record };
          }
        } else if (cmd.type === 'debate') {
          let active: MeetingStateRecord | null = null;
          if (meta.activeMeetingId) {
            const mRow = db
              .prepare(`SELECT * FROM meetings WHERE meeting_id = ?`)
              .get(meta.activeMeetingId) as Record<string, unknown> | undefined;
            if (mRow) active = rowToMeeting(mRow);
          }
          if (!active || active.phase === 'stopped' || active.phase === 'ended') {
            commandOutcome = {
              kind: 'reject',
              notice: '当前没有可辩论的活跃会议，请先 /开会 <议题> 或 /续会。',
            };
          } else if (active.phase === 'blind' && active.revealedRound < 1) {
            commandOutcome = {
              kind: 'reject',
              notice: '第 1 轮盲答尚未公开，请先等待收齐或发送 /公开。',
              meetingId: active.meetingId,
            };
          } else if (active.round + 1 > active.maxRounds) {
            commandOutcome = {
              kind: 'reject',
              notice: `本场会议已达最大轮次上限 (${active.maxRounds} 轮)，请发送 /拍板 <结论> 或 /散会。`,
              meetingId: active.meetingId,
            };
          } else {
            const nextRound = active.round + 1;
            db.prepare(
              `UPDATE meetings SET phase = 'debate', round = ?, updated_at = ? WHERE meeting_id = ?`,
            ).run(nextRound, now, active.meetingId);
            commandOutcome = {
              kind: 'debate',
              meeting: { ...active, phase: 'debate', round: nextRound, updatedAt: now },
              prompt: cmd.prompt,
            };
          }
        } else if (cmd.type === 'stop') {
          const nextGen = meta.generation + 1;
          const activeReqs = db
            .prepare(
              `SELECT request_id FROM requests WHERE group_id = ? AND status IN ('reserved', 'running')`,
            )
            .all(options.groupId) as Array<{ request_id: unknown }>;
          const cancelledRequestIds = activeReqs.map((r) => String(r.request_id));

          db.prepare(
            `UPDATE requests SET status = 'cancelled', updated_at = ?
             WHERE group_id = ? AND status IN ('reserved', 'running')`,
          ).run(now, options.groupId);

          db.prepare(`UPDATE owner_turns SET stopped = 1 WHERE group_id = ? AND stopped = 0`).run(options.groupId);

          let stoppedMeetingId: string | null = null;
          if (meta.activeMeetingId) {
            const m = db
              .prepare(`SELECT phase FROM meetings WHERE meeting_id = ?`)
              .get(meta.activeMeetingId) as { phase?: unknown } | undefined;
            if (m && String(m.phase) !== 'ended') {
              db.prepare(`UPDATE meetings SET phase = 'stopped', updated_at = ? WHERE meeting_id = ?`).run(
                now,
                meta.activeMeetingId,
              );
              stoppedMeetingId = meta.activeMeetingId;
            }
          }

          const activeDsh = db
            .prepare(
              `SELECT 1 FROM free_chat_topics WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id IS NOT NULL LIMIT 1`,
            )
            .get(options.groupId);
          const nextAmbigStop = activeDsh
            ? Math.max(meta.dshAmbiguousUntil, now + 30_000)
            : meta.dshAmbiguousUntil;

          db.prepare(
            `UPDATE free_chat_topics SET status = 'stopped', pending_member = NULL, pending_request_id = NULL, dsh_inflight_request_id = NULL, dsh_invite_msg_id = NULL, dsh_invite_tag = NULL, updated_at = ?
             WHERE group_id = ? AND status = 'active'`,
          ).run(now, options.groupId);

          db.prepare(
            `UPDATE guard_meta SET generation = ?, mode = 'daily', dsh_ambiguous_until = ?, updated_at = ? WHERE group_id = ?`,
          ).run(nextGen, nextAmbigStop, now, options.groupId);

          commandOutcome = { kind: 'stop', generation: nextGen, cancelledRequestIds, stoppedMeetingId };
        } else if (cmd.type === 'end') {
          let endedMeeting: MeetingStateRecord | null = null;
          if (meta.activeMeetingId) {
            const mRow = db
              .prepare(`SELECT * FROM meetings WHERE meeting_id = ?`)
              .get(meta.activeMeetingId) as Record<string, unknown> | undefined;
            if (mRow) {
              const current = rowToMeeting(mRow);
              db.prepare(`UPDATE meetings SET phase = 'ended', updated_at = ? WHERE meeting_id = ?`).run(
                now,
                current.meetingId,
              );
              endedMeeting = { ...current, phase: 'ended', updatedAt: now };
            }
          }
          db.prepare(
            `UPDATE guard_meta SET mode = 'daily', active_meeting_id = NULL, updated_at = ? WHERE group_id = ?`,
          ).run(now, options.groupId);
          commandOutcome = { kind: 'end', endedMeeting };
        } else if (cmd.type === 'freechat_mode') {
          const nextHeat: FreeChatHeat = cmd.heat ?? meta.freeChatHeat;
          let nextGen = meta.generation;
          let nextAmbigMode = meta.dshAmbiguousUntil;
          if (!cmd.enabled) {
            nextGen = meta.generation + 1;
            const activeDsh = db
              .prepare(
                `SELECT 1 FROM free_chat_topics WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id IS NOT NULL LIMIT 1`,
              )
              .get(options.groupId);
            if (activeDsh) {
              nextAmbigMode = Math.max(meta.dshAmbiguousUntil, now + 30_000);
            }
            db.prepare(
              `UPDATE requests SET status = 'cancelled', updated_at = ?
               WHERE group_id = ? AND kind = 'freechat' AND status IN ('reserved', 'running')`,
            ).run(now, options.groupId);
            db.prepare(
              `UPDATE free_chat_topics SET status = 'stopped', pending_member = NULL, pending_request_id = NULL, dsh_inflight_request_id = NULL, dsh_invite_msg_id = NULL, dsh_invite_tag = NULL, updated_at = ?
               WHERE group_id = ? AND status = 'active'`,
            ).run(now, options.groupId);
          }
          db.prepare(
            `UPDATE guard_meta SET free_chat_enabled = ?, free_chat_heat = ?, generation = ?, dsh_ambiguous_until = ?, updated_at = ? WHERE group_id = ?`,
          ).run(cmd.enabled ? 1 : 0, nextHeat, nextGen, nextAmbigMode, now, options.groupId);
          commandOutcome = { kind: 'freechat_mode', enabled: cmd.enabled, heat: nextHeat, generation: nextGen };
        } else if (cmd.type === 'freechat_start') {
          const prevTopics = db
            .prepare(`SELECT owner_turn_id, dsh_inflight_request_id FROM free_chat_topics WHERE group_id = ? AND status = 'active'`)
            .all(options.groupId) as Array<{ owner_turn_id?: unknown; dsh_inflight_request_id?: unknown }>;

          let hadUnresolvedDsh = false;
          for (const pt of prevTopics) {
            if (pt.dsh_inflight_request_id != null && String(pt.dsh_inflight_request_id)) {
              hadUnresolvedDsh = true;
            }
            if (pt.owner_turn_id != null && String(pt.owner_turn_id) !== '__pending__') {
              db.prepare(`UPDATE owner_turns SET stopped = 1 WHERE owner_turn_id = ?`).run(String(pt.owner_turn_id));
            }
          }
          if (hadUnresolvedDsh) {
            const nextAmbig = Math.max(meta.dshAmbiguousUntil, now + cmd.dshWaitTimeoutMs);
            db.prepare(`UPDATE guard_meta SET dsh_ambiguous_until = ?, updated_at = ? WHERE group_id = ?`).run(
              nextAmbig,
              now,
              options.groupId,
            );
          }

          db.prepare(
            `UPDATE requests SET status = 'cancelled', updated_at = ?
             WHERE group_id = ? AND kind = 'freechat' AND status IN ('reserved', 'running')`,
          ).run(now, options.groupId);
          db.prepare(
            `UPDATE free_chat_topics SET status = 'superseded', pending_member = NULL, pending_request_id = NULL, dsh_inflight_request_id = NULL, dsh_invite_msg_id = NULL, dsh_invite_tag = NULL, updated_at = ?
             WHERE group_id = ? AND status = 'active'`,
          ).run(now, options.groupId);

          const gcRow = db
            .prepare(`SELECT COUNT(*) AS cnt FROM global_calls WHERE group_id = ? AND ts >= ?`)
            .get(options.groupId, now - 600_000) as { cnt?: unknown } | undefined;
          const gcCount = Number(gcRow?.cnt ?? 0);
          if (gcCount >= cmd.globalMaxCallsPer10Min) {
            commandOutcome = {
              kind: 'reject',
              notice: `⚠️ 全局 10 分钟调用已达上限（${gcCount}/${cmd.globalMaxCallsPer10Min}），本轮自由聊天已自动跳过。`,
            };
          } else {
            const topicId = `fc-${randomUUID().slice(0, 12)}`;
            const requestId = `req-${randomUUID()}`;
            const memberTimeout =
              cmd.firstMember === 'dsh' ? cmd.dshWaitTimeoutMs : cmd.memberTurnTimeoutMs;
            const reqExpires = memberTimeout > 0 ? now + memberTimeout : null;

            db.prepare(
              `INSERT INTO free_chat_topics (
                topic_id, group_id, owner_turn_id, generation, status,
                max_speeches, used_speeches, max_per_member, max_calls, used_calls,
                consecutive_passes, member_speeches_json, last_speaker,
                pending_member, pending_request_id, pending_not_before, pending_started_at, last_speech_sent_at,
                dsh_inflight_request_id, dsh_invite_msg_id, dsh_invite_tag, expires_at, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 'active', ?, 0, ?, ?, 1, 0, '{}', NULL, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
            ).run(
              topicId,
              options.groupId,
              '__pending__',
              meta.generation,
              cmd.maxSpeeches,
              cmd.maxPerMember,
              cmd.maxCalls,
              cmd.firstMember,
              requestId,
              now,
              now,
              now + cmd.topicTimeoutMs,
              now,
              now,
            );
            db.prepare(
              `INSERT INTO requests (
                request_id, group_id, owner_turn_id, meeting_id, round, member, kind, generation, status, expires_at, created_at, updated_at
              ) VALUES (?, ?, NULL, NULL, 0, ?, 'freechat', ?, 'reserved', ?, ?, ?)`,
            ).run(requestId, options.groupId, cmd.firstMember, meta.generation, reqExpires, now, now);
            db.prepare(
              `INSERT INTO global_calls (group_id, member, request_id, ts) VALUES (?, ?, ?, ?)`,
            ).run(options.groupId, cmd.firstMember, requestId, now);

            commandOutcome = {
              kind: 'freechat_start',
              topicId,
              requestId,
              member: cmd.firstMember,
              generation: meta.generation,
              startedAt: now,
            };
          }
        }
      }

      const ownerTurnId = `ot-${randomUUID()}`;
      if (commandOutcome?.kind === 'freechat_start') {
        db.prepare(`UPDATE free_chat_topics SET owner_turn_id = ? WHERE topic_id = ?`).run(
          ownerTurnId,
          commandOutcome.topicId,
        );
        db.prepare(`UPDATE requests SET owner_turn_id = ? WHERE request_id = ?`).run(
          ownerTurnId,
          commandOutcome.requestId,
        );
      }
      const seenBots: LocalMemberId[] = [options.botId];
      const usedFollowUps = Math.max(0, Math.min(options.maxFollowUps, plan.preCountedFollowUps));
      const storedGen = commandOutcome?.kind === 'stop' ? commandOutcome.generation : meta.generation;

      db.prepare(
        `INSERT INTO owner_turns (
          owner_turn_id, group_id, text_hash, generation, max_followups, used_followups,
          assigned_json, seen_bots_json, announcer, stopped, command_outcome_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      ).run(
        ownerTurnId,
        options.groupId,
        textHash,
        storedGen,
        options.maxFollowUps,
        usedFollowUps,
        JSON.stringify(plan.assignedMembers),
        JSON.stringify(seenBots),
        options.botId,
        commandOutcome ? JSON.stringify(commandOutcome) : null,
        now,
      );

      if (plan.nextLastSpeaker !== undefined) {
        db.prepare(`UPDATE guard_meta SET last_speaker = ?, updated_at = ? WHERE group_id = ?`).run(
          plan.nextLastSpeaker,
          now,
          options.groupId,
        );
      }

      const turn: OwnerTurnRecord = {
        ownerTurnId,
        groupId: options.groupId,
        textHash,
        generation: storedGen,
        maxFollowUps: options.maxFollowUps,
        usedFollowUps,
        assignedMembers: [...plan.assignedMembers],
        seenBots,
        announcer: options.botId,
        stopped: false,
        commandOutcome,
        createdAt: now,
      };
      return {
        isFirst: true,
        isAnnouncer: true,
        turn,
        meta: ensureMetaRow(db, options.groupId, now),
      };
    });
  }

  tryReserveFollowUpSlot(options: {
    groupId: string;
    ownerTurnId?: string | null;
    member: MeetingMemberId;
    kind: MeetingRequestKind;
    meetingId?: string | null;
    round?: number;
    maxFollowUps?: number;
    expiresAt?: number | null;
  }): ReserveSlotResult {
    const now = Date.now();
    const round = options.round ?? 0;

    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, options.groupId, now);

      if (options.kind === 'daily') {
        if (!options.ownerTurnId) {
          return { ok: false, reason: 'stopped' };
        }
        const turn = db
          .prepare(`SELECT * FROM owner_turns WHERE owner_turn_id = ?`)
          .get(options.ownerTurnId) as Record<string, unknown> | undefined;
        if (!turn || Number(turn.stopped) === 1 || Number(turn.generation) !== meta.generation) {
          return { ok: false, reason: 'stopped' };
        }

        const existing = db
          .prepare(
            `SELECT request_id FROM requests
             WHERE owner_turn_id = ? AND member = ? AND status NOT IN ('cancelled', 'failed')
             LIMIT 1`,
          )
          .get(options.ownerTurnId, options.member);
        if (existing) {
          return { ok: false, reason: 'duplicate_member' };
        }

        const maxAllowed = options.maxFollowUps ?? Number(turn.max_followups);
        const used = Number(turn.used_followups);
        if (used >= maxAllowed) {
          return { ok: false, reason: 'quota_exceeded' };
        }

        db.prepare(`UPDATE owner_turns SET used_followups = used_followups + 1 WHERE owner_turn_id = ?`).run(
          options.ownerTurnId,
        );
      } else {
        if (!options.meetingId) {
          return { ok: false, reason: 'meeting_inactive' };
        }
        const mRow = db
          .prepare(`SELECT * FROM meetings WHERE meeting_id = ?`)
          .get(options.meetingId) as Record<string, unknown> | undefined;
        if (!mRow) {
          return { ok: false, reason: 'meeting_inactive' };
        }
        const phase = String(mRow.phase);
        if (phase === 'stopped' || phase === 'ended') {
          return { ok: false, reason: 'stopped' };
        }
        if (round > Number(mRow.max_rounds)) {
          return { ok: false, reason: 'round_limit' };
        }
        if (Number(mRow.total_calls) >= Number(mRow.max_total_calls)) {
          return { ok: false, reason: 'call_limit' };
        }
        const existing = db
          .prepare(
            `SELECT request_id FROM requests
             WHERE meeting_id = ? AND round = ? AND member = ? AND kind = ? AND status NOT IN ('cancelled', 'failed')
             LIMIT 1`,
          )
          .get(options.meetingId, round, options.member, options.kind);
        if (existing) {
          return { ok: false, reason: 'duplicate_member' };
        }
        db.prepare(`UPDATE meetings SET total_calls = total_calls + 1, updated_at = ? WHERE meeting_id = ?`).run(
          now,
          options.meetingId,
        );
      }

      const requestId = `req-${randomUUID()}`;
      db.prepare(
        `INSERT INTO requests (
          request_id, group_id, owner_turn_id, meeting_id, round, member, kind, generation, status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`,
      ).run(
        requestId,
        options.groupId,
        options.ownerTurnId ?? null,
        options.meetingId ?? null,
        round,
        options.member,
        options.kind,
        meta.generation,
        options.expiresAt ?? null,
        now,
        now,
      );

      return { ok: true, requestId, generation: meta.generation };
    });
  }

  markRequestRunning(requestId: string): void {
    this.withImmediateTx((db) => {
      db.prepare(
        `UPDATE requests SET status = 'running', updated_at = ?
         WHERE request_id = ? AND status = 'reserved'`,
      ).run(Date.now(), requestId);
    });
  }

  markRequestFailed(requestId: string): void {
    this.withImmediateTx((db) => {
      db.prepare(
        `UPDATE requests SET status = 'failed', updated_at = ?
         WHERE request_id = ? AND status IN ('reserved', 'running')`,
      ).run(Date.now(), requestId);
    });
  }

  getRequest(requestId: string): MeetingRequestRecord | null {
    return this.withDb((db) => {
      const row = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(requestId) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToRequest(row) : null;
    });
  }

  canDeliver(requestId: string, expectedGeneration?: number): boolean {
    return this.withDb((db) => {
      const row = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(requestId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return false;
      const status = String(row.status);
      if (status !== 'reserved' && status !== 'running' && status !== 'delivered') return false;

      if (row.expires_at != null && Date.now() > Number(row.expires_at)) return false;

      const reqGen = Number(row.generation);
      if (expectedGeneration !== undefined && reqGen !== expectedGeneration) return false;

      const meta = db
        .prepare(`SELECT generation FROM guard_meta WHERE group_id = ?`)
        .get(String(row.group_id)) as { generation?: unknown } | undefined;
      if (!meta || Number(meta.generation) !== reqGen) return false;

      if (row.owner_turn_id != null) {
        const turn = db
          .prepare(`SELECT stopped FROM owner_turns WHERE owner_turn_id = ?`)
          .get(String(row.owner_turn_id)) as { stopped?: unknown } | undefined;
        if (turn && Number(turn.stopped) === 1) return false;

        if (String(row.kind) === 'freechat') {
          const t = db
            .prepare(`SELECT status FROM free_chat_topics WHERE owner_turn_id = ? ORDER BY created_at DESC LIMIT 1`)
            .get(String(row.owner_turn_id)) as { status?: unknown } | undefined;
          if (t && (String(t.status) === 'superseded' || String(t.status) === 'stopped')) return false;
        }
      }

      if (row.meeting_id != null) {
        const m = db
          .prepare(`SELECT phase FROM meetings WHERE meeting_id = ?`)
          .get(String(row.meeting_id)) as { phase?: unknown } | undefined;
        if (m && (String(m.phase) === 'stopped' || String(m.phase) === 'ended')) return false;
      }

      return true;
    });
  }

  claimDelivery(requestId: string): ClaimResult {
    return this.claimTerminalStatus(requestId, 'delivered');
  }

  claimDraftSubmission(requestId: string): ClaimResult {
    return this.claimTerminalStatus(requestId, 'draft_submitted');
  }

  private claimTerminalStatus(requestId: string, targetStatus: 'delivered' | 'draft_submitted'): ClaimResult {
    const now = Date.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(requestId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return { ok: false, reason: 'unknown' };

      const req = rowToRequest(row);
      if (req.status === 'delivered' || req.status === 'draft_submitted') {
        return { ok: false, reason: 'duplicate' };
      }
      if (req.status === 'cancelled' || req.status === 'failed') {
        return { ok: false, reason: 'cancelled' };
      }
      if (row.expires_at != null && now > Number(row.expires_at)) {
        db.prepare(`UPDATE requests SET status = 'failed', updated_at = ? WHERE request_id = ?`).run(
          now,
          requestId,
        );
        return { ok: false, reason: 'cancelled' };
      }

      const meta = ensureMetaRow(db, req.groupId, now);
      if (req.generation !== meta.generation) {
        db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(
          now,
          requestId,
        );
        return { ok: false, reason: 'cancelled' };
      }

      if (req.ownerTurnId) {
        const turn = db
          .prepare(`SELECT stopped FROM owner_turns WHERE owner_turn_id = ?`)
          .get(req.ownerTurnId) as { stopped?: unknown } | undefined;
        if (turn && Number(turn.stopped) === 1) {
          db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(
            now,
            requestId,
          );
          return { ok: false, reason: 'cancelled' };
        }
      }

      if (req.meetingId) {
        const m = db
          .prepare(`SELECT phase FROM meetings WHERE meeting_id = ?`)
          .get(req.meetingId) as { phase?: unknown } | undefined;
        if (m && (String(m.phase) === 'stopped' || String(m.phase) === 'ended')) {
          db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(
            now,
            requestId,
          );
          return { ok: false, reason: 'cancelled' };
        }
      }

      db.prepare(`UPDATE requests SET status = ?, updated_at = ? WHERE request_id = ?`).run(
        targetStatus,
        now,
        requestId,
      );
      return { ok: true, request: { ...req, status: targetStatus, updatedAt: now } };
    });
  }

  stopAll(groupId: string): {
    generation: number;
    cancelledRequestIds: string[];
    stoppedMeetingId: string | null;
  } {
    const now = Date.now();
    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, groupId, now);
      const nextGen = meta.generation + 1;

      const activeReqs = db
        .prepare(
          `SELECT request_id FROM requests WHERE group_id = ? AND status IN ('reserved', 'running')`,
        )
        .all(groupId) as Array<{ request_id: unknown }>;
      const cancelledRequestIds = activeReqs.map((r) => String(r.request_id));

      db.prepare(
        `UPDATE requests SET status = 'cancelled', updated_at = ?
         WHERE group_id = ? AND status IN ('reserved', 'running')`,
      ).run(now, groupId);

      db.prepare(`UPDATE owner_turns SET stopped = 1 WHERE group_id = ? AND stopped = 0`).run(groupId);

      let stoppedMeetingId: string | null = null;
      if (meta.activeMeetingId) {
        const m = db
          .prepare(`SELECT phase FROM meetings WHERE meeting_id = ?`)
          .get(meta.activeMeetingId) as { phase?: unknown } | undefined;
        if (m && String(m.phase) !== 'ended') {
          db.prepare(`UPDATE meetings SET phase = 'stopped', updated_at = ? WHERE meeting_id = ?`).run(
            now,
            meta.activeMeetingId,
          );
          stoppedMeetingId = meta.activeMeetingId;
        }
      }

      const activeDsh = db
        .prepare(
          `SELECT 1 FROM free_chat_topics WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id IS NOT NULL LIMIT 1`,
        )
        .get(groupId);
      const nextAmbigStop = activeDsh
        ? Math.max(meta.dshAmbiguousUntil, now + 30_000)
        : meta.dshAmbiguousUntil;

      db.prepare(
        `UPDATE guard_meta SET generation = ?, mode = 'daily', dsh_ambiguous_until = ?, updated_at = ? WHERE group_id = ?`,
      ).run(nextGen, nextAmbigStop, now, groupId);

      db.prepare(
        `UPDATE free_chat_topics SET status = 'stopped', pending_member = NULL, pending_request_id = NULL, dsh_inflight_request_id = NULL, dsh_invite_msg_id = NULL, dsh_invite_tag = NULL, updated_at = ?
         WHERE group_id = ? AND status = 'active'`,
      ).run(now, groupId);

      return { generation: nextGen, cancelledRequestIds, stoppedMeetingId };
    });
  }

  appendPublicContext(groupId: string, entry: PublicContextEntry, dedupWindowMs = 3_000): boolean {
    const text = entry.text.trim();
    if (!text) return false;
    return this.withImmediateTx((db) => {
      const dup = db
        .prepare(
          `SELECT id FROM public_context
           WHERE group_id = ? AND sender_id = ? AND text = ? AND ts >= ?
           LIMIT 1`,
        )
        .get(groupId, entry.senderId, text, entry.ts - dedupWindowMs);
      if (dup) return false;

      db.prepare(
        `INSERT INTO public_context (group_id, sender_id, sender_name, text, ts)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(groupId, entry.senderId, entry.senderName, text, entry.ts);

      db.prepare(
        `DELETE FROM public_context WHERE group_id = ? AND id NOT IN (
           SELECT id FROM public_context WHERE group_id = ? ORDER BY id DESC LIMIT 100
         )`,
      ).run(groupId, groupId);
      return true;
    });
  }

  getRecentPublicContext(groupId: string, limit = 10): PublicContextEntry[] {
    const clamped = Math.max(1, Math.min(50, limit));
    return this.withDb((db) => {
      const rows = db
        .prepare(
          `SELECT sender_id, sender_name, text, ts FROM public_context
           WHERE group_id = ? ORDER BY id DESC LIMIT ?`,
        )
        .all(groupId, clamped) as Array<Record<string, unknown>>;
      return rows.reverse().map((r) => ({
        senderId: String(r.sender_id),
        senderName: String(r.sender_name),
        text: String(r.text),
        ts: Number(r.ts),
      }));
    });
  }

  getGlobalCallCount10Min(groupId: string, now = Date.now()): number {
    return this.withDb((db) => {
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt FROM global_calls WHERE group_id = ? AND ts >= ?`)
        .get(groupId, now - 600_000) as { cnt?: unknown } | undefined;
      return Number(row?.cnt ?? 0);
    });
  }

  getActiveFreeChatTopic(groupId: string): FreeChatTopicRecord | null {
    return this.withDb((db) => {
      const row = db
        .prepare(
          `SELECT * FROM free_chat_topics WHERE group_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1`,
        )
        .get(groupId) as Record<string, unknown> | undefined;
      return row ? rowToFreeChatTopic(row) : null;
    });
  }

  claimPendingFreeChatDispatch(
    groupId: string,
    member: MeetingMemberId,
    now = Date.now(),
  ): { topicId: string; requestId: string; generation: number; startedAt: number } | null {
    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, groupId, now);
      const row = db
        .prepare(
          `SELECT * FROM free_chat_topics
           WHERE group_id = ? AND status = 'active' AND pending_member = ? AND pending_request_id IS NOT NULL
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(groupId, member) as Record<string, unknown> | undefined;
      if (!row) return null;
      const topic = rowToFreeChatTopic(row);
      if (topic.generation !== meta.generation || now >= topic.expiresAt) return null;
      if (topic.pendingNotBefore !== null && now < topic.pendingNotBefore) return null;

      const reqId = topic.pendingRequestId!;
      const reqRow = db.prepare(`SELECT status, expires_at FROM requests WHERE request_id = ?`).get(reqId) as
        | { status?: unknown; expires_at?: unknown }
        | undefined;
      if (!reqRow || String(reqRow.status) !== 'reserved') return null;
      if (reqRow.expires_at != null && now > Number(reqRow.expires_at)) return null;

      db.prepare(`UPDATE requests SET status = 'running', updated_at = ? WHERE request_id = ?`).run(now, reqId);
      if (member === 'dsh') {
        db.prepare(
          `UPDATE free_chat_topics
           SET pending_started_at = ?,
               dsh_inflight_request_id = ?,
               dsh_invite_msg_id = NULL,
               dsh_invite_tag = NULL,
               updated_at = ?
           WHERE topic_id = ?`,
        ).run(now, reqId, now, topic.topicId);
      } else {
        db.prepare(
          `UPDATE free_chat_topics SET pending_started_at = ?, updated_at = ? WHERE topic_id = ?`,
        ).run(now, now, topic.topicId);
      }
      return { topicId: topic.topicId, requestId: reqId, generation: topic.generation, startedAt: now };
    });
  }

  private advanceFreeChatTx(
    db: DatabaseSync,
    topic: FreeChatTopicRecord,
    params: {
      groupId: string;
      now: number;
      nextMemberPicker: (ctx: {
        lastSpeaker: MeetingMemberId | null;
        memberSpeeches: Partial<Record<MeetingMemberId, number>>;
        maxPerMember: number;
        dshInflight: boolean;
      }) => MeetingMemberId | null;
      minIntervalMs: number;
      maxIntervalMs: number;
      globalMaxCallsPer10Min: number;
      maxConsecutivePasses: number;
      memberTurnTimeoutMs: number;
      dshWaitTimeoutMs: number;
    },
  ): FreeChatCompletionResult {
    const gcRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM global_calls WHERE group_id = ? AND ts >= ?`)
      .get(params.groupId, params.now - 600_000) as { cnt?: unknown } | undefined;
    const gcCount = Number(gcRow?.cnt ?? 0);

    const stopNow =
      topic.usedSpeeches >= topic.maxSpeeches ||
      topic.usedCalls >= topic.maxCalls ||
      topic.consecutivePasses >= params.maxConsecutivePasses ||
      params.now >= topic.expiresAt ||
      gcCount >= params.globalMaxCallsPer10Min;

    if (stopNow) {
      db.prepare(
        `UPDATE free_chat_topics
         SET status = 'ended', pending_member = NULL, pending_request_id = NULL, pending_not_before = NULL,
             member_speeches_json = ?, used_speeches = ?, consecutive_passes = ?, last_speaker = ?,
             dsh_inflight_request_id = ?, dsh_invite_msg_id = ?, dsh_invite_tag = ?, updated_at = ?
         WHERE topic_id = ?`,
      ).run(
        JSON.stringify(topic.memberSpeeches),
        topic.usedSpeeches,
        topic.consecutivePasses,
        topic.lastSpeaker,
        topic.dshInflightRequestId,
        topic.dshInviteMsgId,
        topic.dshInviteTag,
        params.now,
        topic.topicId,
      );
      return { ok: true, ended: true };
    }

    const nextMember = params.nextMemberPicker({
      lastSpeaker: topic.lastSpeaker,
      memberSpeeches: topic.memberSpeeches,
      maxPerMember: topic.maxPerMember,
      dshInflight: Boolean(topic.dshInflightRequestId),
    });

    if (!nextMember) {
      db.prepare(
        `UPDATE free_chat_topics
         SET status = 'ended', pending_member = NULL, pending_request_id = NULL, pending_not_before = NULL,
             member_speeches_json = ?, used_speeches = ?, consecutive_passes = ?, last_speaker = ?,
             dsh_inflight_request_id = ?, dsh_invite_msg_id = ?, dsh_invite_tag = ?, updated_at = ?
         WHERE topic_id = ?`,
      ).run(
        JSON.stringify(topic.memberSpeeches),
        topic.usedSpeeches,
        topic.consecutivePasses,
        topic.lastSpeaker,
        topic.dshInflightRequestId,
        topic.dshInviteMsgId,
        topic.dshInviteTag,
        params.now,
        topic.topicId,
      );
      return { ok: true, ended: true };
    }

    const lo = Math.min(params.minIntervalMs, params.maxIntervalMs);
    const hi = Math.max(params.minIntervalMs, params.maxIntervalMs);
    const targetGapMs = lo + Math.floor(Math.random() * (hi - lo + 1));
    const waitMs =
      topic.lastSpeechSentAt != null
        ? Math.max(0, topic.lastSpeechSentAt + targetGapMs - params.now)
        : 0;

    const nextRequestId = `req-${randomUUID()}`;
    const timeoutMs = nextMember === 'dsh' ? params.dshWaitTimeoutMs : params.memberTurnTimeoutMs;
    const reqExpires = timeoutMs > 0 ? params.now + waitMs + timeoutMs : null;

    db.prepare(
      `INSERT INTO requests (
        request_id, group_id, owner_turn_id, meeting_id, round, member, kind, generation, status, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, NULL, 0, ?, 'freechat', ?, 'reserved', ?, ?, ?)`,
    ).run(nextRequestId, params.groupId, topic.ownerTurnId, nextMember, topic.generation, reqExpires, params.now, params.now);
    db.prepare(`INSERT INTO global_calls (group_id, member, request_id, ts) VALUES (?, ?, ?, ?)`).run(
      params.groupId,
      nextMember,
      nextRequestId,
      params.now,
    );
    db.prepare(
      `UPDATE free_chat_topics
       SET used_speeches = ?, used_calls = used_calls + 1, consecutive_passes = ?,
           member_speeches_json = ?, last_speaker = ?, last_speech_sent_at = ?,
           pending_member = ?, pending_request_id = ?, pending_not_before = ?, pending_started_at = NULL,
           dsh_inflight_request_id = ?, dsh_invite_msg_id = ?, dsh_invite_tag = ?, updated_at = ?
       WHERE topic_id = ?`,
    ).run(
      topic.usedSpeeches,
      topic.consecutivePasses,
      JSON.stringify(topic.memberSpeeches),
      topic.lastSpeaker,
      topic.lastSpeechSentAt,
      nextMember,
      nextRequestId,
      params.now + waitMs,
      topic.dshInflightRequestId,
      topic.dshInviteMsgId,
      topic.dshInviteTag,
      params.now,
      topic.topicId,
    );

    return {
      ok: true,
      ended: false,
      next: {
        topicId: topic.topicId,
        requestId: nextRequestId,
        member: nextMember,
        generation: topic.generation,
        waitMs,
      },
    };
  }

  completeFreeChatSpeech(options: {
    groupId: string;
    requestId: string;
    member: MeetingMemberId;
    passed: boolean;
    nextMemberPicker: (ctx: {
      lastSpeaker: MeetingMemberId | null;
      memberSpeeches: Partial<Record<MeetingMemberId, number>>;
      maxPerMember: number;
      dshInflight: boolean;
    }) => MeetingMemberId | null;
    minIntervalMs: number;
    maxIntervalMs: number;
    globalMaxCallsPer10Min: number;
    maxConsecutivePasses: number;
    memberTurnTimeoutMs: number;
    dshWaitTimeoutMs: number;
    now?: number;
  }): FreeChatCompletionResult {
    const now = options.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const reqRow = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(options.requestId) as
        | Record<string, unknown>
        | undefined;
      if (!reqRow) return { ok: false, reason: 'unknown' };
      const req = rowToRequest(reqRow);
      if (req.status === 'delivered' || req.status === 'draft_submitted') return { ok: false, reason: 'duplicate' };
      if (req.status === 'cancelled' || req.status === 'failed') return { ok: false, reason: 'cancelled' };
      if (reqRow.expires_at != null && now > Number(reqRow.expires_at)) {
        db.prepare(`UPDATE requests SET status = 'failed', updated_at = ? WHERE request_id = ?`).run(now, options.requestId);
        return { ok: false, reason: 'cancelled' };
      }

      const meta = ensureMetaRow(db, options.groupId, now);
      if (req.generation !== meta.generation) {
        db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(now, options.requestId);
        return { ok: false, reason: 'cancelled' };
      }

      const tRow = db
        .prepare(`SELECT * FROM free_chat_topics WHERE group_id = ? AND pending_request_id = ? AND status = 'active'`)
        .get(options.groupId, options.requestId) as Record<string, unknown> | undefined;
      if (!tRow) {
        db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(now, options.requestId);
        return { ok: false, reason: 'cancelled' };
      }

      const topic = rowToFreeChatTopic(tRow);
      if (topic.generation !== meta.generation || now >= topic.expiresAt) {
        db.prepare(`UPDATE requests SET status = 'cancelled', updated_at = ? WHERE request_id = ?`).run(now, options.requestId);
        db.prepare(`UPDATE free_chat_topics SET status = 'ended', pending_member = NULL, pending_request_id = NULL, updated_at = ? WHERE topic_id = ?`).run(
          now,
          topic.topicId,
        );
        return { ok: false, reason: 'cancelled' };
      }

      db.prepare(`UPDATE requests SET status = 'delivered', updated_at = ? WHERE request_id = ?`).run(now, options.requestId);

      if (options.passed) {
        topic.consecutivePasses += 1;
      } else {
        topic.consecutivePasses = 0;
        topic.usedSpeeches += 1;
        topic.memberSpeeches[options.member] = (topic.memberSpeeches[options.member] ?? 0) + 1;
        topic.lastSpeaker = options.member;
        topic.lastSpeechSentAt = now;
      }
      if (options.member === 'dsh' && topic.dshInflightRequestId === options.requestId) {
        topic.dshInflightRequestId = null;
        topic.dshInviteMsgId = null;
        topic.dshInviteTag = null;
      }

      return this.advanceFreeChatTx(db, topic, {
        groupId: options.groupId,
        now,
        nextMemberPicker: options.nextMemberPicker,
        minIntervalMs: options.minIntervalMs,
        maxIntervalMs: options.maxIntervalMs,
        globalMaxCallsPer10Min: options.globalMaxCallsPer10Min,
        maxConsecutivePasses: options.maxConsecutivePasses,
        memberTurnTimeoutMs: options.memberTurnTimeoutMs,
        dshWaitTimeoutMs: options.dshWaitTimeoutMs,
      });
    });
  }

  reclaimTimedOutDshToken(
    groupId: string,
    requestId: string,
    options: {
      nextMemberPicker: (ctx: {
        lastSpeaker: MeetingMemberId | null;
        memberSpeeches: Partial<Record<MeetingMemberId, number>>;
        maxPerMember: number;
        dshInflight: boolean;
      }) => MeetingMemberId | null;
      minIntervalMs: number;
      maxIntervalMs: number;
      globalMaxCallsPer10Min: number;
      maxConsecutivePasses: number;
      memberTurnTimeoutMs: number;
      dshWaitTimeoutMs: number;
      now?: number;
    },
  ): FreeChatCompletionResult {
    const now = options.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const tRow = db
        .prepare(`SELECT * FROM free_chat_topics WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id = ?`)
        .get(groupId, requestId) as Record<string, unknown> | undefined;
      if (!tRow) return { ok: false, reason: 'not_inflight' };

      const meta = ensureMetaRow(db, groupId, now);
      const nextAmbig = Math.max(meta.dshAmbiguousUntil, now + options.dshWaitTimeoutMs);
      db.prepare(`UPDATE guard_meta SET dsh_ambiguous_until = ?, updated_at = ? WHERE group_id = ?`).run(
        nextAmbig,
        now,
        groupId,
      );

      const topic = rowToFreeChatTopic(tRow);
      db.prepare(`UPDATE requests SET status = 'failed', updated_at = ? WHERE request_id = ?`).run(now, requestId);
      topic.dshInflightRequestId = null;
      topic.dshInviteMsgId = null;
      topic.dshInviteTag = null;
      topic.lastSpeaker = 'dsh';
      topic.consecutivePasses += 1;

      if (topic.pendingRequestId === requestId) {
        return this.advanceFreeChatTx(db, topic, {
          groupId,
          now,
          nextMemberPicker: options.nextMemberPicker,
          minIntervalMs: options.minIntervalMs,
          maxIntervalMs: options.maxIntervalMs,
          globalMaxCallsPer10Min: options.globalMaxCallsPer10Min,
          maxConsecutivePasses: options.maxConsecutivePasses,
          memberTurnTimeoutMs: options.memberTurnTimeoutMs,
          dshWaitTimeoutMs: options.dshWaitTimeoutMs,
        });
      }

      db.prepare(
        `UPDATE free_chat_topics
         SET dsh_inflight_request_id = NULL, dsh_invite_msg_id = NULL, dsh_invite_tag = NULL, updated_at = ?
         WHERE topic_id = ?`,
      ).run(now, topic.topicId);
      return { ok: true, ended: false };
    });
  }

  recordDshInviteSentForRequest(options: {
    groupId: string;
    requestId: string;
    inviteMsgId?: string | null;
    inviteTag?: string | null;
    generation?: number;
    now?: number;
  }): boolean {
    const now = options.now ?? Date.now();
    const normMsgId = options.inviteMsgId?.trim() || null;
    const normTag = options.inviteTag?.trim() || null;
    if (!normMsgId && !normTag) return false;

    return this.withImmediateTx((db) => {
      const reqRow = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(options.requestId) as
        | Record<string, unknown>
        | undefined;
      if (!reqRow) return false;
      const req = rowToRequest(reqRow);
      if (req.groupId !== options.groupId) return false;
      if (req.member !== 'dsh' || req.kind !== 'freechat') return false;
      if (req.status !== 'running') return false;
      if (reqRow.expires_at != null && now > Number(reqRow.expires_at)) return false;

      const meta = ensureMetaRow(db, options.groupId, now);
      if (req.generation !== meta.generation) return false;
      if (options.generation !== undefined && options.generation !== meta.generation) return false;

      const tRow = db
        .prepare(
          `SELECT * FROM free_chat_topics
           WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id = ?`,
        )
        .get(options.groupId, options.requestId) as Record<string, unknown> | undefined;
      if (!tRow) return false;
      const topic = rowToFreeChatTopic(tRow);
      if (topic.generation !== meta.generation || now >= topic.expiresAt) return false;

      db.prepare(
        `UPDATE free_chat_topics
         SET dsh_invite_msg_id = COALESCE(dsh_invite_msg_id, ?),
             dsh_invite_tag = COALESCE(dsh_invite_tag, ?),
             updated_at = ?
         WHERE topic_id = ? AND dsh_inflight_request_id = ?`,
      ).run(normMsgId, normTag, now, topic.topicId, options.requestId);
      return true;
    });
  }

  recordDshInviteSent(
    topicId: string,
    requestId: string,
    inviteMsgId?: string | null,
    inviteTag?: string | null,
  ): void {
    const now = Date.now();
    const normMsgId = inviteMsgId?.trim() || null;
    const normTag = inviteTag?.trim() || null;
    if (!normMsgId && !normTag) return;

    this.withImmediateTx((db) => {
      const reqRow = db.prepare(`SELECT * FROM requests WHERE request_id = ?`).get(requestId) as
        | Record<string, unknown>
        | undefined;
      if (!reqRow) return;
      const req = rowToRequest(reqRow);
      if (req.member !== 'dsh' || req.kind !== 'freechat' || req.status !== 'running') return;
      if (reqRow.expires_at != null && now > Number(reqRow.expires_at)) return;

      const meta = ensureMetaRow(db, req.groupId, now);
      if (req.generation !== meta.generation) return;

      const tRow = db
        .prepare(
          `SELECT * FROM free_chat_topics
           WHERE topic_id = ? AND status = 'active' AND dsh_inflight_request_id = ?`,
        )
        .get(topicId, requestId) as Record<string, unknown> | undefined;
      if (!tRow) return;
      const topic = rowToFreeChatTopic(tRow);
      if (topic.generation !== meta.generation || now >= topic.expiresAt) return;

      db.prepare(
        `UPDATE free_chat_topics
         SET dsh_invite_msg_id = COALESCE(dsh_invite_msg_id, ?),
             dsh_invite_tag = COALESCE(dsh_invite_tag, ?),
             updated_at = ?
         WHERE topic_id = ? AND dsh_inflight_request_id = ?`,
      ).run(normMsgId, normTag, now, topicId, requestId);
    });
  }

  completeDshFreeChatFromGroupMessage(
    groupId: string,
    options: {
      messageId?: string | null;
      replyToId?: string | null;
      text?: string;
      nextMemberPicker: (ctx: {
        lastSpeaker: MeetingMemberId | null;
        memberSpeeches: Partial<Record<MeetingMemberId, number>>;
        maxPerMember: number;
        dshInflight: boolean;
      }) => MeetingMemberId | null;
      minIntervalMs: number;
      maxIntervalMs: number;
      globalMaxCallsPer10Min: number;
      maxConsecutivePasses: number;
      memberTurnTimeoutMs: number;
      dshWaitTimeoutMs: number;
      now?: number;
    },
  ): { matched: boolean; requestId?: string; result?: FreeChatCompletionResult } {
    const now = options.now ?? Date.now();
    return this.withImmediateTx((db) => {
      const normMessageId = options.messageId?.trim() || '';
      if (normMessageId) {
        const dup = db
          .prepare(`SELECT 1 FROM consumed_dsh_replies WHERE group_id = ? AND message_id = ?`)
          .get(groupId, normMessageId);
        if (dup) return { matched: false };
      }

      const meta = ensureMetaRow(db, groupId, now);
      const tRow = db
        .prepare(
          `SELECT * FROM free_chat_topics
           WHERE group_id = ? AND status = 'active' AND dsh_inflight_request_id IS NOT NULL
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(groupId) as Record<string, unknown> | undefined;
      if (!tRow) return { matched: false };

      const topic = rowToFreeChatTopic(tRow);
      if (topic.generation !== meta.generation || now >= topic.expiresAt) return { matched: false };
      const reqId = topic.dshInflightRequestId!;
      if (topic.pendingRequestId !== reqId) return { matched: false };

      const reqRow = db.prepare(`SELECT status, expires_at, generation FROM requests WHERE request_id = ?`).get(reqId) as
        | { status?: unknown; expires_at?: unknown; generation?: unknown }
        | undefined;
      if (!reqRow || String(reqRow.status) !== 'running') return { matched: false };
      if (Number(reqRow.generation) !== meta.generation) return { matched: false };
      if (reqRow.expires_at != null && now > Number(reqRow.expires_at)) return { matched: false };

      // Require confirmed invite receipt (message_id or inviteTag) before accepting DSH replies.
      if (!topic.dshInviteMsgId && !topic.dshInviteTag) {
        return { matched: false };
      }

      const msgReplyId = options.replyToId?.trim() || '';
      const msgText = options.text ?? '';
      const msgTextLower = msgText.toLowerCase();
      const activeTagLower = topic.dshInviteTag ? topic.dshInviteTag.toLowerCase() : '';
      const tagMatched = Boolean(activeTagLower && msgTextLower.includes(activeTagLower));

      // Conflict-first rejection for explicit reply quotes.
      if (msgReplyId) {
        if (topic.dshInviteMsgId && msgReplyId !== topic.dshInviteMsgId) {
          return { matched: false };
        }
        if (!topic.dshInviteMsgId && !tagMatched) {
          return { matched: false };
        }
      }

      // Conflict-first rejection for explicit invite tags referencing another invitation.
      const foundTags = msgText.match(/\[#fc-[a-z0-9]{6,12}\]/gi) ?? [];
      if (foundTags.length > 0) {
        if (!activeTagLower || !foundTags.every((t) => t.toLowerCase() === activeTagLower)) {
          return { matched: false };
        }
      }

      const idMatched = Boolean(msgReplyId && topic.dshInviteMsgId && msgReplyId === topic.dshInviteMsgId);
      const explicitlyMatched = idMatched || tagMatched;

      // If an earlier DSH invitation was superseded/timed out/stopped and is still ambiguous,
      // reject uncorrelated DSH replies so late Topic A replies cannot hijack subsequent topics.
      // Do not clear dsh_ambiguous_until on a single matched reply; keep protecting until expiry.
      if (now < meta.dshAmbiguousUntil && !explicitlyMatched) {
        return { matched: false };
      }

      if (normMessageId) {
        db.prepare(
          `INSERT OR IGNORE INTO consumed_dsh_replies (group_id, message_id, request_id, ts)
           VALUES (?, ?, ?, ?)`,
        ).run(groupId, normMessageId, reqId, now);
        db.prepare(
          `DELETE FROM consumed_dsh_replies WHERE group_id = ? AND message_id NOT IN (
             SELECT message_id FROM consumed_dsh_replies WHERE group_id = ? ORDER BY ts DESC LIMIT 200
           )`,
        ).run(groupId, groupId);
      }

      db.prepare(`UPDATE requests SET status = 'delivered', updated_at = ? WHERE request_id = ?`).run(now, reqId);

      topic.consecutivePasses = 0;
      topic.usedSpeeches += 1;
      topic.memberSpeeches.dsh = (topic.memberSpeeches.dsh ?? 0) + 1;
      topic.lastSpeaker = 'dsh';
      topic.lastSpeechSentAt = now;
      topic.dshInflightRequestId = null;
      topic.dshInviteMsgId = null;
      topic.dshInviteTag = null;

      const result = this.advanceFreeChatTx(db, topic, {
        groupId,
        now,
        nextMemberPicker: options.nextMemberPicker,
        minIntervalMs: options.minIntervalMs,
        maxIntervalMs: options.maxIntervalMs,
        globalMaxCallsPer10Min: options.globalMaxCallsPer10Min,
        maxConsecutivePasses: options.maxConsecutivePasses,
        memberTurnTimeoutMs: options.memberTurnTimeoutMs,
        dshWaitTimeoutMs: options.dshWaitTimeoutMs,
      });
      return { matched: result.ok, requestId: reqId, result };
    });
  }

  createMeeting(record: MeetingStateRecord): MeetingStateRecord {
    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, record.groupId, record.createdAt);
      const withGen: MeetingStateRecord = { ...record, generation: meta.generation };
      db.prepare(
        `INSERT INTO meetings (
          meeting_id, group_id, topic, phase, round, max_rounds, total_calls, max_total_calls,
          participants_json, generation, revealed_round, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        withGen.meetingId,
        withGen.groupId,
        withGen.topic,
        withGen.phase,
        withGen.round,
        withGen.maxRounds,
        withGen.totalCalls,
        withGen.maxTotalCalls,
        JSON.stringify(withGen.participants),
        withGen.generation,
        withGen.revealedRound,
        withGen.createdAt,
        withGen.updatedAt,
      );
      db.prepare(
        `UPDATE guard_meta SET mode = 'meeting', active_meeting_id = ?, updated_at = ? WHERE group_id = ?`,
      ).run(withGen.meetingId, withGen.updatedAt, withGen.groupId);
      return withGen;
    });
  }

  resumeMeeting(record: MeetingStateRecord): MeetingStateRecord {
    return this.withImmediateTx((db) => {
      const meta = ensureMetaRow(db, record.groupId, record.updatedAt);
      const withGen: MeetingStateRecord = { ...record, generation: meta.generation };
      db.prepare(
        `INSERT INTO meetings (
          meeting_id, group_id, topic, phase, round, max_rounds, total_calls, max_total_calls,
          participants_json, generation, revealed_round, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(meeting_id) DO UPDATE SET
          phase = excluded.phase,
          round = excluded.round,
          revealed_round = excluded.revealed_round,
          generation = excluded.generation,
          updated_at = excluded.updated_at`,
      ).run(
        withGen.meetingId,
        withGen.groupId,
        withGen.topic,
        withGen.phase,
        withGen.round,
        withGen.maxRounds,
        withGen.totalCalls,
        withGen.maxTotalCalls,
        JSON.stringify(withGen.participants),
        withGen.generation,
        withGen.revealedRound,
        withGen.createdAt,
        withGen.updatedAt,
      );
      db.prepare(
        `UPDATE guard_meta SET mode = 'meeting', active_meeting_id = ?, updated_at = ? WHERE group_id = ?`,
      ).run(withGen.meetingId, withGen.updatedAt, withGen.groupId);
      return withGen;
    });
  }

  getConfirmedDraftMembers(meetingId: string, round: number): MeetingMemberId[] {
    return this.withDb((db) => {
      const rows = db
        .prepare(
          `SELECT DISTINCT member FROM requests
           WHERE meeting_id = ? AND round = ? AND kind = 'blind' AND status = 'draft_submitted'`,
        )
        .all(meetingId, round) as Array<{ member?: unknown }>;
      return rows.map((r) => String(r.member) as MeetingMemberId);
    });
  }

  claimMeetingReveal(
    meetingId: string,
    round: number,
  ): { ok: true; meeting: MeetingStateRecord } | { ok: false; reason: string } {
    const now = Date.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare(`SELECT * FROM meetings WHERE meeting_id = ?`).get(meetingId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return { ok: false, reason: '未找到会议记录' };
      const current = rowToMeeting(row);
      if (current.phase === 'stopped' || current.phase === 'ended') {
        return { ok: false, reason: `当前会议状态为 ${current.phase}，无法公开` };
      }
      if (current.revealedRound >= round && current.phase === 'debate') {
        return { ok: false, reason: `第 ${round} 轮盲答已经公开过了` };
      }
      const nextRound = Math.max(round, current.round);
      db.prepare(
        `UPDATE meetings SET phase = 'debate', revealed_round = ?, round = ?, updated_at = ? WHERE meeting_id = ?`,
      ).run(round, nextRound, now, meetingId);
      return {
        ok: true,
        meeting: {
          ...current,
          phase: 'debate',
          revealedRound: round,
          round: nextRound,
          updatedAt: now,
        },
      };
    });
  }

  getMeeting(meetingId: string): MeetingStateRecord | null {
    return this.withDb((db) => {
      const row = db.prepare(`SELECT * FROM meetings WHERE meeting_id = ?`).get(meetingId) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToMeeting(row) : null;
    });
  }

  updateMeeting(
    meetingId: string,
    patch: Partial<Pick<MeetingStateRecord, 'phase' | 'round' | 'revealedRound' | 'generation'>>,
  ): MeetingStateRecord | null {
    const now = Date.now();
    return this.withImmediateTx((db) => {
      const row = db.prepare(`SELECT * FROM meetings WHERE meeting_id = ?`).get(meetingId) as
        | Record<string, unknown>
        | undefined;
      if (!row) return null;
      const current = rowToMeeting(row);
      const next: MeetingStateRecord = {
        ...current,
        ...patch,
        updatedAt: now,
      };
      db.prepare(
        `UPDATE meetings SET phase = ?, round = ?, revealed_round = ?, generation = ?, updated_at = ? WHERE meeting_id = ?`,
      ).run(next.phase, next.round, next.revealedRound, next.generation, next.updatedAt, meetingId);
      return next;
    });
  }
}
