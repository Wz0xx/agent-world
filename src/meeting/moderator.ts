import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { extractReplyId } from '../core/onebot-codec.ts';
import type { AppConfig, InboundImage, MeetingMemberId, NormalizedMessage } from '../core/types.ts';
import {
  appendDebateArchive,
  appendDecisionArchive,
  appendRound1RevealArchive,
  appendStatusArchive,
  createMeetingArchive,
  findLatestMeetingArchive,
  loadMeetingArchive,
} from './archive.ts';
import {
  collectDraftStatus,
  getPrivateDraftPath,
  revealDraftsToShared,
  writePrivateDraft,
} from './drafts.ts';
import { MeetingGuardStore, type GroupMetaState, type OwnerTurnCommandSpec } from './guard.ts';
import {
  extractMentionedMembers,
  isGroupOwnerMessage,
  isKnownBotSender,
  isWhitelistedGroupMessage,
  sanitizeGroupOutboundText,
} from './router.ts';
import type {
  DeliveryEnvelope,
  FreeChatHeat,
  LocalMemberId,
  MeetingMemberAdapter,
  MeetingStateRecord,
} from './types.ts';

function isPassReply(rawText: string): boolean {
  const trimmed = rawText.trim();
  return /^(\[PASS\]|\[\[silent\]\])$/i.test(trimmed);
}

function getHeatBudget(
  heat: FreeChatHeat,
  cfg: {
    maxSpeechesPerTopic: number;
    maxSpeechesPerMember: number;
    maxCallsPerTopic: number;
  },
): { maxSpeeches: number; maxPerMember: number; maxCalls: number } {
  if (heat === 'warm') {
    return {
      maxSpeeches: Math.min(3, cfg.maxSpeechesPerTopic),
      maxPerMember: Math.min(2, cfg.maxSpeechesPerMember),
      maxCalls: Math.min(5, cfg.maxCallsPerTopic),
    };
  }
  return {
    maxSpeeches: cfg.maxSpeechesPerTopic,
    maxPerMember: cfg.maxSpeechesPerMember,
    maxCalls: cfg.maxCallsPerTopic,
  };
}

function stripAtText(rawText: string): string {
  return rawText.replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
}

function makeMeetingId(now = Date.now()): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `mtg-${stamp}-${randomUUID().slice(0, 8)}`;
}

function pickUnmentionedSpeaker(
  text: string,
  lastSpeaker: MeetingMemberId | null,
  availableLocals: LocalMemberId[],
): LocalMemberId | null {
  if (availableLocals.length === 0) return null;
  if (availableLocals.length === 1) return availableLocals[0]!;

  const lower = text.toLowerCase();
  const codexHint = /(架构|代码|重构|接口|评审|bug|test|测试|锁|队列|codex|gpt)/i.test(lower);
  const agyHint = /(gemini|agy|创意|设计|界面|聊天|文案|画图|表情|记忆)/i.test(lower);

  if (codexHint && !agyHint && availableLocals.includes('codex')) return 'codex';
  if (agyHint && !codexHint && availableLocals.includes('agy')) return 'agy';

  if (lastSpeaker === 'agy' && availableLocals.includes('codex')) return 'codex';
  if (lastSpeaker === 'codex' && availableLocals.includes('agy')) return 'agy';
  return availableLocals[0]!;
}

export interface MeetingModeratorOptions {
  devLoopMode?: 'offline';
  baseDir: string;
  appConfig: AppConfig;
  guard?: MeetingGuardStore;
  adapters: Partial<Record<MeetingMemberId, MeetingMemberAdapter>>;
  sendGroupEnvelope: (botId: LocalMemberId, envelope: DeliveryEnvelope) => Promise<void>;
  cancelLocalGroupOutbox: (botId?: LocalMemberId) => void;
}

export interface MeetingModerator {
  handleGroupMessage(sourceBotId: LocalMemberId, msg: NormalizedMessage): Promise<void>;
  deliverAgentReply(
    member: LocalMemberId,
    requestId: string,
    rawText: string,
  ): Promise<{ delivered: boolean; reason?: string }>;
  submitBlindDraft(
    member: MeetingMemberId,
    requestId: string,
    rawText: string,
  ): Promise<{ accepted: boolean; revealed?: boolean; reason?: string }>;
  canDeliver(requestId: string, generation?: number): boolean;
  isGenerationCurrent(generation: number): boolean;
  recordDshInviteSent(
    targetGroupId: string,
    requestId: string,
    inviteMsgId?: string | null,
    inviteTag?: string | null,
    generation?: number,
  ): boolean;
  stop(groupId?: string, announcerBotId?: LocalMemberId): Promise<void>;
  dispose(): void;
}

export function createMeetingModerator(options: MeetingModeratorOptions): MeetingModerator {
  const { baseDir, appConfig, adapters, sendGroupEnvelope, cancelLocalGroupOutbox } = options;
  const guard = options.guard ?? new MeetingGuardStore(baseDir);

  let room: ReturnType<typeof import('../devloop/room.ts').openOfflineRoom> | undefined;
  let closed = false;
  const activeControllers = new Map<string, AbortController>();
  const blindTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const memberTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const dshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
  const recentDebateBotLog = new Set<string>();
  let freeChatBootstrapped = false;

  const meetingCfg = appConfig.meeting!;
  const freeChatCfg = meetingCfg.freeChat ?? {
    enabledByDefault: false,
    maxSpeechesPerTopic: 6,
    maxSpeechesPerMember: 2,
    maxCallsPerTopic: 8,
    globalMaxCallsPer10Min: 20,
    topicTimeoutMs: 300_000,
    minIntervalMs: 3_000,
    maxIntervalMs: 6_000,
    dshWaitTimeoutMs: 30_000,
    maxConsecutivePasses: 2,
    contextWindowSize: 10,
  };
  const groupId = meetingCfg.groupId.trim();
  const sharedMeetingDir = meetingCfg.sharedMeetingDir || join(baseDir, 'worlds', 'shared', '会议室');
  const maxFollowUps = meetingCfg.maxFollowUpsPerOwnerTurn;

  if (freeChatCfg.enabledByDefault) {
    try {
      const m = guard.getGroupState(groupId);
      if (!m.freeChatEnabled) {
        guard.registerOwnerTurn({
          groupId,
          userId: appConfig.ownerQQ || 'system',
          text: '__freechat_default_init__',
          botId: 'agy',
          maxFollowUps,
          command: { type: 'freechat_mode', enabled: true, heat: 'lively' },
          computePlan: () => ({ assignedMembers: [], preCountedFollowUps: 0, isCommand: true }),
        });
      }
      freeChatBootstrapped = true;
    } catch {
      freeChatBootstrapped = true;
    }
  }

  const memberNames: Record<MeetingMemberId, string> = {
    agy: meetingCfg.members.agy.name || 'AGY',
    codex: meetingCfg.members.codex.name || 'Codex',
    dsh: meetingCfg.members.dsh.name || 'DSH',
  };

  function getConfiguredParticipants(): MeetingMemberId[] {
    const out: MeetingMemberId[] = [];
    if (meetingCfg.members.agy.qq.trim() || adapters.agy?.isAvailable()) out.push('agy');
    if (meetingCfg.members.codex.qq.trim() || adapters.codex?.isAvailable()) out.push('codex');
    if (meetingCfg.members.dsh.enabled && meetingCfg.members.dsh.qq.trim()) out.push('dsh');
    return out;
  }

  function getAvailableMembers(): MeetingMemberId[] {
    const out: MeetingMemberId[] = [];
    for (const id of ['agy', 'codex', 'dsh'] as const) {
      if (adapters[id]?.isAvailable()) out.push(id);
    }
    return out;
  }

  function getAvailableLocals(): LocalMemberId[] {
    const out: LocalMemberId[] = [];
    for (const id of ['agy', 'codex'] as const) {
      if (adapters[id]?.isAvailable()) out.push(id);
    }
    return out;
  }

  function pickLocalAnnouncer(preferred?: LocalMemberId): LocalMemberId | null {
    if (preferred && adapters[preferred]?.isAvailable()) return preferred;
    const locals = getAvailableLocals();
    return locals[0] ?? null;
  }

  async function postModeratorNotice(
    preferredBot: LocalMemberId | undefined,
    text: string,
    atQQ?: string,
    meetingId?: string,
    explicitGeneration?: number,
  ): Promise<void> {
    const bot = pickLocalAnnouncer(preferredBot);
    if (!bot) return;
    const generation = explicitGeneration ?? guard.getGroupState(groupId).generation;
    await sendGroupEnvelope(bot, {
      targetKind: 'group',
      targetId: groupId,
      text,
      source: 'group-moderator',
      generation,
      ...(meetingId ? { meetingId } : {}),
      ...(atQQ ? { atQQ } : {}),
    });
  }

  function clearMemberTimer(requestId: string): void {
    const timer = memberTimers.get(requestId);
    if (timer) {
      clearTimeout(timer);
      memberTimers.delete(requestId);
    }
  }

  function clearAllMemberTimers(): void {
    for (const id of memberTimers.keys()) {
      clearMemberTimer(id);
    }
  }

  function clearBlindTimer(meetingId: string): void {
    const timer = blindTimers.get(meetingId);
    if (timer) {
      clearTimeout(timer);
      blindTimers.delete(meetingId);
    }
  }

  function clearAllBlindTimers(): void {
    for (const id of blindTimers.keys()) {
      clearBlindTimer(id);
    }
  }

  function scheduleLocalPump(waitMs: number): void {
    const t = setTimeout(() => {
      scheduledTimers.delete(t);
      void pumpPendingLocalFreeChat();
    }, waitMs + 10);
    t.unref?.();
    scheduledTimers.add(t);
  }

  function clearScheduledTimers(): void {
    for (const t of scheduledTimers) {
      clearTimeout(t);
    }
    scheduledTimers.clear();
  }

  function clearDshTimer(requestId?: string): void {
    if (requestId) {
      const t = dshTimers.get(requestId);
      if (t) {
        clearTimeout(t);
        dshTimers.delete(requestId);
      }
      return;
    }
    for (const [id, t] of dshTimers.entries()) {
      clearTimeout(t);
      dshTimers.delete(id);
    }
  }

  function pickNextFreeChatSpeaker(ctx: {
    lastSpeaker: MeetingMemberId | null;
    memberSpeeches: Partial<Record<MeetingMemberId, number>>;
    maxPerMember: number;
    dshInflight: boolean;
    recentText?: string;
    configured?: MeetingMemberId[];
  }): MeetingMemberId | null {
    const candidates = (ctx.configured ?? getConfiguredParticipants()).filter((id) => {
      if (id === ctx.lastSpeaker) return false;
      if ((ctx.memberSpeeches[id] ?? 0) >= ctx.maxPerMember) return false;
      if (id === 'dsh') {
        if (ctx.dshInflight) return false;
        if (!meetingCfg.members.dsh.enabled || !meetingCfg.members.dsh.qq.trim()) return false;
        if (!adapters.dsh?.isAvailable()) return false;
      }
      return true;
    });
    if (candidates.length === 0) return null;

    const text = (ctx.recentText ?? '').toLowerCase();
    let best: MeetingMemberId = candidates[0]!;
    let bestScore = -Infinity;
    for (const id of candidates) {
      const count = ctx.memberSpeeches[id] ?? 0;
      let score = count === 0 ? 25 : -15 * count;
      if (id === 'agy' && /(gemini|agy|创意|设计|好玩)/i.test(text)) score += 30;
      if (id === 'codex' && /(codex|gpt|架构|代码|评审|bug|测试)/i.test(text)) score += 30;
      if (id === 'dsh' && /(deepseek|dsh|冷静|睡觉|几点)/i.test(text)) score += 30;
      // slight jitter for natural variation
      score += Math.random() * 10;
      if (score > bestScore) {
        bestScore = score;
        best = id;
      }
    }
    return best;
  }

  function scheduleDshFreeChatTimeout(requestId: string): void {
    clearDshTimer(requestId);
    const timeoutMs = freeChatCfg.dshWaitTimeoutMs;
    if (timeoutMs <= 0) return;
    const timer = setTimeout(() => {
      dshTimers.delete(requestId);
      const res = guard.reclaimTimedOutDshToken(groupId, requestId, {
        nextMemberPicker: (ctx) => pickNextFreeChatSpeaker(ctx),
        minIntervalMs: freeChatCfg.minIntervalMs,
        maxIntervalMs: freeChatCfg.maxIntervalMs,
        globalMaxCallsPer10Min: freeChatCfg.globalMaxCallsPer10Min,
        maxConsecutivePasses: freeChatCfg.maxConsecutivePasses,
        memberTurnTimeoutMs: meetingCfg.memberTurnTimeoutMs,
        dshWaitTimeoutMs: freeChatCfg.dshWaitTimeoutMs,
      });
      if (res.ok && res.next) {
        if (res.next.member === 'dsh') {
          void dispatchDshFreeChatIfReady(res.next.requestId, res.next.generation, res.next.waitMs);
        } else {
          scheduleLocalPump(res.next.waitMs);
        }
      }
    }, timeoutMs);
    timer.unref?.();
    dshTimers.set(requestId, timer);
  }

  async function dispatchFreeChatTurnForMember(
    member: MeetingMemberId,
    claim: { requestId: string; generation: number; startedAt: number },
  ): Promise<void> {
    const adapter = adapters[member];
    if (!adapter || !adapter.isAvailable()) return;

    const controller = new AbortController();
    activeControllers.set(claim.requestId, controller);

    const timeoutMs = member === 'dsh' ? freeChatCfg.dshWaitTimeoutMs : meetingCfg.memberTurnTimeoutMs;
    if (member === 'dsh') {
      scheduleDshFreeChatTimeout(claim.requestId);
    } else if (timeoutMs > 0) {
      const timer = setTimeout(() => {
        memberTimers.delete(claim.requestId);
        activeControllers.delete(claim.requestId);
        controller.abort();
        guard.markRequestFailed(claim.requestId);
      }, timeoutMs);
      timer.unref?.();
      memberTimers.set(claim.requestId, timer);
    }

    const recentContext = guard.getRecentPublicContext(groupId, freeChatCfg.contextWindowSize);
    try {
      const res = await adapter.dispatch({
        requestId: claim.requestId,
        meetingId: null,
        groupId,
        round: 0,
        mode: 'freechat',
        prompt: '',
        images: [],
        recentContext,
        signal: controller.signal,
        generation: claim.generation,
        onReply: async (replyText) => {
          if (member === 'agy' || member === 'codex') {
            await deliverAgentReply(member, claim.requestId, replyText);
          }
        },
        onError: async () => {
          clearMemberTimer(claim.requestId);
          activeControllers.delete(claim.requestId);
          guard.markRequestFailed(claim.requestId);
        },
      });
      if (!res.asyncPending && res.reply !== undefined && (member === 'agy' || member === 'codex')) {
        await deliverAgentReply(member, claim.requestId, res.reply);
      }
    } catch {
      clearMemberTimer(claim.requestId);
      activeControllers.delete(claim.requestId);
      guard.markRequestFailed(claim.requestId);
    }
  }

  async function dispatchDshFreeChatIfReady(requestId: string, generation: number, waitMs: number): Promise<void> {
    if (!adapters.dsh?.isAvailable()) return;
    if (waitMs > 0) {
      const timer = setTimeout(() => {
        dshTimers.delete(`wait-${requestId}`);
        const claimed = guard.claimPendingFreeChatDispatch(groupId, 'dsh');
        if (claimed && claimed.requestId === requestId && claimed.generation === generation) {
          void dispatchFreeChatTurnForMember('dsh', claimed);
        }
      }, waitMs);
      timer.unref?.();
      dshTimers.set(`wait-${requestId}`, timer);
      return;
    }
    const claimed = guard.claimPendingFreeChatDispatch(groupId, 'dsh');
    if (claimed && claimed.requestId === requestId) {
      await dispatchFreeChatTurnForMember('dsh', claimed);
    }
  }

  async function pumpPendingLocalFreeChat(onlyMember?: LocalMemberId): Promise<void> {
    const locals = onlyMember
      ? (adapters[onlyMember]?.isAvailable() ? [onlyMember] : [])
      : getAvailableLocals();
    for (const member of locals) {
      const claimed = guard.claimPendingFreeChatDispatch(groupId, member);
      if (claimed) {
        await dispatchFreeChatTurnForMember(member, claimed);
      }
    }
  }

  function abortActiveRequests(requestIds?: string[]): void {
    if (!requestIds) {
      clearAllMemberTimers();
      clearDshTimer();
      clearScheduledTimers();
      for (const [reqId, ctrl] of activeControllers.entries()) {
        ctrl.abort();
        activeControllers.delete(reqId);
        adapters.dsh?.abortRequest?.(reqId);
      }
      return;
    }
    for (const reqId of requestIds) {
      clearMemberTimer(reqId);
      clearDshTimer(reqId);
      const ctrl = activeControllers.get(reqId);
      if (ctrl) {
        ctrl.abort();
        activeControllers.delete(reqId);
      }
      adapters.dsh?.abortRequest?.(reqId);
    }
  }

  function collectConfirmedDrafts(
    meetingId: string,
    participants: MeetingMemberId[],
    round = 1,
  ) {
    const confirmedSet = new Set(guard.getConfirmedDraftMembers(meetingId, round));
    const eligible = participants.filter((p) => confirmedSet.has(p));
    const unconfirmed = participants.filter((p) => !confirmedSet.has(p));
    const status = collectDraftStatus(baseDir, appConfig, meetingId, eligible);
    return {
      submitted: status.submitted,
      missing: [...status.missing, ...unconfirmed],
    };
  }

  async function revealMeetingBlindDrafts(
    meetingId: string,
    announcerBot?: LocalMemberId,
  ): Promise<{ ok: boolean; reason?: string; filePath?: string }> {
    const m = guard.getMeeting(meetingId);
    if (!m) return { ok: false, reason: '未找到会议记录' };
    if (m.phase === 'stopped' || m.phase === 'ended') {
      return { ok: false, reason: `当前会议状态为 ${m.phase}，无法公开` };
    }
    if (m.revealedRound >= 1 && m.phase === 'debate') {
      return { ok: false, reason: '第 1 轮盲答已经公开过了' };
    }

    clearBlindTimer(meetingId);
    const { submitted, missing } = collectConfirmedDrafts(meetingId, m.participants, 1);
    if (submitted.length === 0) {
      await postModeratorNotice(
        announcerBot,
        `【会议 ${meetingId}】目前还没有收到任何成员的独立盲答草稿，暂无法公开。`,
        undefined,
        meetingId,
      );
      return { ok: false, reason: 'no_drafts' };
    }

    const claimed = guard.claimMeetingReveal(meetingId, 1);
    if (!claimed.ok) {
      return { ok: false, reason: claimed.reason };
    }

    const reveal = revealDraftsToShared({
      sharedMeetingDir,
      meetingId,
      topic: m.topic,
      round: 1,
      drafts: submitted,
      missing,
      memberNames,
    });

    appendRound1RevealArchive(sharedMeetingDir, claimed.meeting, reveal.filePath, missing, memberNames);

    await postModeratorNotice(announcerBot, reveal.summaryText, undefined, meetingId, claimed.meeting.generation);
    return { ok: true, filePath: reveal.filePath };
  }

  async function deliverAgentReply(
    member: LocalMemberId,
    requestId: string,
    rawText: string,
  ): Promise<{ delivered: boolean; reason?: string }> {
    clearMemberTimer(requestId);
    activeControllers.delete(requestId);
    const req = guard.getRequest(requestId);
    if (!req) return { delivered: false, reason: 'unknown_request' };
    if (req.member !== member) return { delivered: false, reason: 'member_mismatch' };

    if (req.kind === 'blind') {
      const res = await submitBlindDraft(member, requestId, rawText);
      return { delivered: res.accepted, ...(res.reason ? { reason: res.reason } : {}) };
    }

    if (req.kind === 'freechat') {
      const passed = isPassReply(rawText);
      const sanitized = passed ? '' : sanitizeGroupOutboundText(rawText, appConfig);
      const effectivelyPassed = passed || !sanitized;
      const done = guard.completeFreeChatSpeech({
        groupId: req.groupId,
        requestId,
        member,
        passed: effectivelyPassed,
        nextMemberPicker: (ctx) => pickNextFreeChatSpeaker({ ...ctx, recentText: sanitized }),
        minIntervalMs: freeChatCfg.minIntervalMs,
        maxIntervalMs: freeChatCfg.maxIntervalMs,
        globalMaxCallsPer10Min: freeChatCfg.globalMaxCallsPer10Min,
        maxConsecutivePasses: freeChatCfg.maxConsecutivePasses,
        memberTurnTimeoutMs: meetingCfg.memberTurnTimeoutMs,
        dshWaitTimeoutMs: freeChatCfg.dshWaitTimeoutMs,
      });
      if (!done.ok) {
        return { delivered: false, reason: done.reason ?? 'cancelled' };
      }
      if (!effectivelyPassed) {
        guard.appendPublicContext(req.groupId, {
          senderId: meetingCfg.members[member].qq || member,
          senderName: memberNames[member] || member,
          text: sanitized,
          ts: Date.now(),
        });
        await sendGroupEnvelope(member, {
          targetKind: 'group',
          targetId: req.groupId,
          text: sanitized,
          source: 'group-daily',
          requestId,
          generation: req.generation,
        });
      }
      if (done.next) {
        const next = done.next;
        if (next.member === 'dsh') {
          void dispatchDshFreeChatIfReady(next.requestId, next.generation, next.waitMs);
        } else {
          scheduleLocalPump(next.waitMs);
        }
      }
      return { delivered: !effectivelyPassed, ...(effectivelyPassed ? { reason: 'passed' } : {}) };
    }

    const claim = guard.claimDelivery(requestId);
    if (!claim.ok) {
      return { delivered: false, reason: claim.reason };
    }

    const sanitized = sanitizeGroupOutboundText(rawText, appConfig);
    if (!sanitized) {
      return { delivered: false, reason: 'empty_after_sanitize' };
    }

    if (req.meetingId) {
      const m = guard.getMeeting(req.meetingId);
      if (m) {
        appendDebateArchive(sharedMeetingDir, m, {
          member,
          label: memberNames[member] || member,
          round: req.round,
          text: sanitized,
        });
      }
    }

    await sendGroupEnvelope(member, {
      targetKind: 'group',
      targetId: req.groupId,
      text: sanitized,
      source: req.kind === 'daily' ? 'group-daily' : 'group-meeting',
      requestId,
      ...(req.meetingId ? { meetingId: req.meetingId } : {}),
      generation: claim.request.generation,
    });
    return { delivered: true };
  }

  async function submitBlindDraft(
    member: MeetingMemberId,
    requestId: string,
    rawText: string,
  ): Promise<{ accepted: boolean; revealed?: boolean; reason?: string }> {
    clearMemberTimer(requestId);
    activeControllers.delete(requestId);
    const req = guard.getRequest(requestId);
    if (!req) return { accepted: false, reason: 'unknown_request' };
    if (req.member !== member || !req.meetingId) {
      return { accepted: false, reason: 'invalid_draft_request' };
    }

    const claim = guard.claimDraftSubmission(requestId);
    if (!claim.ok) {
      return { accepted: false, reason: claim.reason };
    }

    const cleaned = rawText.trim();
    if (!cleaned) {
      return { accepted: false, reason: 'empty_draft' };
    }

    const draftPath = getPrivateDraftPath(baseDir, appConfig, req.meetingId, member);
    writePrivateDraft(draftPath, cleaned);

    const m = guard.getMeeting(req.meetingId);
    if (!m || m.phase !== 'blind') {
      return { accepted: true, revealed: false };
    }

    const status = collectConfirmedDrafts(req.meetingId, m.participants, req.round);
    if (status.missing.length === 0) {
      const revealRes = await revealMeetingBlindDrafts(
        req.meetingId,
        member === 'agy' || member === 'codex' ? member : undefined,
      );
      return { accepted: true, revealed: revealRes.ok };
    }

    return { accepted: true, revealed: false };
  }

  async function dispatchMemberTurn(options: {
    member: MeetingMemberId;
    ownerTurnId?: string | null;
    meetingId?: string | null;
    round: number;
    mode: 'daily' | 'blind' | 'debate';
    topic?: string;
    prompt: string;
    images: InboundImage[];
    sharedRevealPath?: string;
    announcerBot?: LocalMemberId;
  }): Promise<boolean> {
    const adapter = adapters[options.member];
    if (!adapter || !adapter.isAvailable()) return false;

    const expiresAt =
      (options.mode === 'daily' || options.mode === 'debate') && meetingCfg.memberTurnTimeoutMs > 0
        ? Date.now() + meetingCfg.memberTurnTimeoutMs
        : null;

    const reserved = guard.tryReserveFollowUpSlot({
      groupId,
      ownerTurnId: options.ownerTurnId ?? null,
      member: options.member,
      kind: options.mode,
      meetingId: options.meetingId ?? null,
      round: options.round,
      maxFollowUps,
      expiresAt,
    });
    if (!reserved.ok) return false;

    const controller = new AbortController();
    activeControllers.set(reserved.requestId, controller);

    if (expiresAt !== null && meetingCfg.memberTurnTimeoutMs > 0) {
      const timer = setTimeout(() => {
        memberTimers.delete(reserved.requestId);
        activeControllers.delete(reserved.requestId);
        controller.abort();
        adapters[options.member]?.abortRequest?.(reserved.requestId);
        guard.markRequestFailed(reserved.requestId);
      }, meetingCfg.memberTurnTimeoutMs);
      timer.unref?.();
      memberTimers.set(reserved.requestId, timer);
    }

    const draftPath =
      options.mode === 'blind' && options.meetingId
        ? getPrivateDraftPath(baseDir, appConfig, options.meetingId, options.member)
        : undefined;

    try {
      guard.markRequestRunning(reserved.requestId);
      const res = await adapter.dispatch({
        requestId: reserved.requestId,
        meetingId: options.meetingId ?? null,
        groupId,
        round: options.round,
        mode: options.mode,
        ...(options.topic ? { topic: options.topic } : {}),
        prompt: options.prompt,
        images: options.images,
        ...(draftPath ? { draftPath } : {}),
        ...(options.sharedRevealPath ? { sharedRevealPath: options.sharedRevealPath } : {}),
        signal: controller.signal,
        generation: reserved.generation,
        onReply: async (replyText) => {
          if (options.mode === 'blind') {
            await submitBlindDraft(options.member, reserved.requestId, replyText);
          } else if (options.member === 'agy' || options.member === 'codex') {
            await deliverAgentReply(options.member, reserved.requestId, replyText);
          }
        },
        onError: async (err) => {
          clearMemberTimer(reserved.requestId);
          activeControllers.delete(reserved.requestId);
          guard.markRequestFailed(reserved.requestId);
          if (!guard.canDeliver(reserved.requestId, reserved.generation)) return;
          if (options.mode !== 'daily') {
            await postModeratorNotice(
              options.announcerBot,
              `[${memberNames[options.member]}] 本轮执行异常: ${err.message}`,
              undefined,
              options.meetingId ?? undefined,
            );
          }
        },
      });

      if (!res.asyncPending && res.reply !== undefined) {
        if (options.mode === 'blind') {
          await submitBlindDraft(options.member, reserved.requestId, res.reply);
        } else if (options.member === 'agy' || options.member === 'codex') {
          await deliverAgentReply(options.member, reserved.requestId, res.reply);
        }
      }
      return true;
    } catch (err) {
      clearMemberTimer(reserved.requestId);
      activeControllers.delete(reserved.requestId);
      guard.markRequestFailed(reserved.requestId);
      console.error(`[meeting] dispatch failed (${options.member}):`, err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async function stop(targetGroupId = groupId, announcerBotId?: LocalMemberId): Promise<void> {
    if (targetGroupId !== groupId) return;
    const stopped = guard.stopAll(groupId);
    if (stopped.stoppedMeetingId) {
      clearBlindTimer(stopped.stoppedMeetingId);
      const m = guard.getMeeting(stopped.stoppedMeetingId);
      if (m) {
        appendStatusArchive(sharedMeetingDir, m, '群主喊停，已终止当前调度并拦截所有迟到发言。');
      }
    }
    abortActiveRequests();
    cancelLocalGroupOutbox();

    await postModeratorNotice(
      announcerBotId,
      '⏹️ 已收到群主喊停：已中止所有待发与在途调度，后续迟到回执不会再发到群里。',
      undefined,
      undefined,
      stopped.generation,
    );
  }

  function startBlindTimeoutTimer(meetingId: string, announcerBot: LocalMemberId): void {
    clearBlindTimer(meetingId);
    const timeoutMs = meetingCfg.blindDraftTimeoutMs;
    const timer = setTimeout(() => {
      blindTimers.delete(meetingId);
      const m = guard.getMeeting(meetingId);
      if (!m || m.phase !== 'blind') return;
      const status = collectConfirmedDrafts(meetingId, m.participants, 1);
      if (status.missing.length === 0) {
        void revealMeetingBlindDrafts(meetingId, announcerBot);
        return;
      }
      const submittedLabels = status.submitted.map((d) => memberNames[d.member] || d.member).join('、') || '暂无';
      const missingLabels = status.missing.map((id) => memberNames[id] || id).join('、');
      void postModeratorNotice(
        announcerBot,
        [
          `⏳ 第 1 轮盲答等待超时（会议 ${meetingId}）：`,
          `- 已交稿：${submittedLabels}`,
          `- 未交稿：${missingLabels}`,
          '主持人不会擅自提前公开。请群主决定：发送 /公开 先公开现有方案，继续等待，或发 停 中止。',
        ].join('\n'),
        undefined,
        meetingId,
      );
    }, timeoutMs);
    timer.unref?.();
    blindTimers.set(meetingId, timer);
  }

  async function handleOwnerCommand(
    sourceBotId: LocalMemberId,
    rawCmdText: string,
  ): Promise<boolean> {
    const trimmed = rawCmdText.trim();
    if (!trimmed) return false;

    if (trimmed === '停' || trimmed === '/stop' || trimmed.toLowerCase().startsWith('/stop ')) {
      await stop(groupId, sourceBotId);
      return true;
    }

    if (!trimmed.startsWith('/')) return false;
    const spaceIdx = trimmed.search(/\s/);
    const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

    if (cmd === '/群帮助' || cmd === '/meeting-help') {
      await postModeratorNotice(
        sourceBotId,
        [
          '【四人群与共享会议室指令】',
          '/开会 <议题> - 创建共享会议室并开启第 1 轮独立盲答',
          '/公开 - 公开当前已收到的盲答草稿并进入辩论',
          '/辩论 [补充提示] - 发起一轮公开自由辩论（代码保持只读）',
          '/拍板 <结论> - 将最终结论写入会议纪要',
          '/散会 - 结束当前会议并回到日常闲聊模式',
          '/续会 [会议ID] - 恢复上次公开进度（不重放旧请求）',
          '/会议状态 - 查看当前群模式与会议进度',
          '/群帮助 - 查看本指令列表',
          '/自由聊天 [微热|热闹|安静] - 开启/切换自由接话模式',
          '/安静 - 立即关闭自由聊天并回到日常 2 次上限',
          '停 或 /stop - 随时一票喊停并拦截迟到消息',
        ].join('\n'),
      );
      return true;
    }

    if (cmd === '/会议状态' || cmd === '/meeting-status') {
      const meta = guard.getGroupState(groupId);
      const m = meta.activeMeetingId ? guard.getMeeting(meta.activeMeetingId) : null;
      if (!m) {
        const heatText = meta.freeChatEnabled
          ? `自由聊天（${meta.freeChatHeat === 'warm' ? '微热 3 跳' : '热闹 6 跳'}）`
          : `日常闲聊（单条最多 ${maxFollowUps} 次）`;
        const gc = guard.getGlobalCallCount10Min(groupId);
        await postModeratorNotice(
          sourceBotId,
          `【四人群状态】当前模式：${heatText} | generation=${meta.generation} | 近10分钟全局调用 ${gc}/${freeChatCfg.globalMaxCallsPer10Min}`,
        );
        return true;
      }
      const status = collectConfirmedDrafts(m.meetingId, m.participants, 1);
      await postModeratorNotice(
        sourceBotId,
        [
          `【会议状态 · ${m.meetingId}】`,
          `议题：${m.topic}`,
          `阶段：${m.phase} | 轮次：${m.round}/${m.maxRounds} | 累计调用：${m.totalCalls}/${m.maxTotalCalls}`,
          `已交盲答：${status.submitted.map((d) => memberNames[d.member]).join('、') || '无'} | 未交：${status.missing.map((x) => memberNames[x]).join('、') || '无'}`,
        ].join('\n'),
        undefined,
        m.meetingId,
      );
      return true;
    }

    if (cmd === '/开会' || cmd === '/meeting') {
      if (!arg) {
        await postModeratorNotice(sourceBotId, '用法: /开会 <议题>');
        return true;
      }
      const meta = guard.getGroupState(groupId);
      if (meta.activeMeetingId) {
        const existing = guard.getMeeting(meta.activeMeetingId);
        if (existing && (existing.phase === 'blind' || existing.phase === 'debate')) {
          await postModeratorNotice(
            sourceBotId,
            `当前已有进行中的会议 ${existing.meetingId}（${existing.topic}），请先 /散会 或 停。`,
            undefined,
            existing.meetingId,
          );
          return true;
        }
      }

      const participants = getConfiguredParticipants();
      const now = Date.now();
      const meetingId = makeMeetingId(now);
      const record = guard.createMeeting({
        meetingId,
        groupId,
        topic: arg,
        phase: 'blind',
        round: 1,
        maxRounds: meetingCfg.maxRounds,
        totalCalls: 0,
        maxTotalCalls: meetingCfg.maxTotalCallsPerMeeting,
        participants,
        generation: meta.generation,
        revealedRound: 0,
        createdAt: now,
        updatedAt: now,
      });

      const minutesPath = createMeetingArchive(sharedMeetingDir, record, memberNames);
      await postModeratorNotice(
        sourceBotId,
        [
          `📋 会议已立项：${arg}`,
          `会议编号：${meetingId}`,
          `纪要路径：${minutesPath}`,
          `第 1 轮「独立盲答」已向 ${participants.map((p) => memberNames[p]).join('、')} 派发（彼此隔离，收齐后统一公开）。`,
        ].join('\n'),
        undefined,
        meetingId,
        record.generation,
      );

      startBlindTimeoutTimer(meetingId, sourceBotId);
      const localDispatchTargets = getAvailableMembers().filter((p) => participants.includes(p));
      for (const member of localDispatchTargets) {
        void dispatchMemberTurn({
          member,
          meetingId,
          round: 1,
          mode: 'blind',
          topic: arg,
          prompt: arg,
          images: [],
          announcerBot: sourceBotId,
        });
      }
      return true;
    }

    if (cmd === '/公开' || cmd === '/reveal') {
      const meta = guard.getGroupState(groupId);
      if (!meta.activeMeetingId) {
        await postModeratorNotice(sourceBotId, '当前没有活跃会议可公开。');
        return true;
      }
      const res = await revealMeetingBlindDrafts(meta.activeMeetingId, sourceBotId);
      if (!res.ok && res.reason && res.reason !== 'no_drafts') {
        await postModeratorNotice(sourceBotId, res.reason, undefined, meta.activeMeetingId);
      }
      return true;
    }

    if (cmd === '/辩论' || cmd === '/debate') {
      const meta = guard.getGroupState(groupId);
      const m = meta.activeMeetingId ? guard.getMeeting(meta.activeMeetingId) : null;
      if (!m || m.phase === 'stopped' || m.phase === 'ended') {
        await postModeratorNotice(sourceBotId, '当前没有可辩论的活跃会议，请先 /开会 <议题> 或 /续会。');
        return true;
      }
      if (m.phase === 'blind' && m.revealedRound < 1) {
        await postModeratorNotice(sourceBotId, '第 1 轮盲答尚未公开，请先等待收齐或发送 /公开。', undefined, m.meetingId);
        return true;
      }
      const nextRound = m.round + 1;
      if (nextRound > m.maxRounds) {
        await postModeratorNotice(
          sourceBotId,
          `本场会议已达最大轮次上限 (${m.maxRounds} 轮)，请发送 /拍板 <结论> 或 /散会。`,
          undefined,
          m.meetingId,
        );
        return true;
      }
      guard.updateMeeting(m.meetingId, { phase: 'debate', round: nextRound });
      const sharedRevealPath = join(sharedMeetingDir, m.meetingId, 'round1-blind.md');
      const prompt = arg || '请针对已公开的各家方案做自由点评、质疑或补充。';

      await postModeratorNotice(
        sourceBotId,
        `💬 第 ${nextRound} 轮自由辩论开始：${prompt}`,
        undefined,
        m.meetingId,
        m.generation,
      );

      const debateTargets = getAvailableMembers().filter((p) => m.participants.includes(p));
      for (const member of debateTargets) {
        void dispatchMemberTurn({
          member,
          meetingId: m.meetingId,
          round: nextRound,
          mode: 'debate',
          topic: m.topic,
          prompt,
          images: [],
          sharedRevealPath,
          announcerBot: sourceBotId,
        });
      }
      return true;
    }

    if (cmd === '/拍板' || cmd === '/decide') {
      if (!arg) {
        await postModeratorNotice(sourceBotId, '用法: /拍板 <最终结论>');
        return true;
      }
      const meta = guard.getGroupState(groupId);
      const m = meta.activeMeetingId ? guard.getMeeting(meta.activeMeetingId) : null;
      if (!m) {
        await postModeratorNotice(sourceBotId, '当前没有关联会议记录。');
        return true;
      }
      appendDecisionArchive(sharedMeetingDir, m, arg);
      await postModeratorNotice(sourceBotId, `✅ 已将群主拍板写入会议纪要 (${m.meetingId})。`, undefined, m.meetingId);
      return true;
    }

    if (cmd === '/散会' || cmd === '/end') {
      const meta = guard.getGroupState(groupId);
      const m = meta.activeMeetingId ? guard.getMeeting(meta.activeMeetingId) : null;
      if (m) {
        clearBlindTimer(m.meetingId);
        const ended = guard.updateMeeting(m.meetingId, { phase: 'ended' });
        if (ended) appendStatusArchive(sharedMeetingDir, ended, '群主宣布散会。');
      }
      guard.setGroupMode(groupId, 'daily', null);
      await postModeratorNotice(sourceBotId, '👋 已散会，四人群已恢复日常闲聊模式。');
      return true;
    }

    if (cmd === '/续会' || cmd === '/resume-meeting') {
      const target = arg ? loadMeetingArchive(sharedMeetingDir, arg) : findLatestMeetingArchive(sharedMeetingDir, groupId);
      if (!target || target.groupId !== groupId) {
        await postModeratorNotice(sourceBotId, arg ? `未找到会议存档: ${arg}` : '暂无可恢复的历史会议存档。');
        return true;
      }
      if (target.phase === 'ended') {
        await postModeratorNotice(sourceBotId, `会议 ${target.meetingId} 已正式散会，如需新讨论请 /开会 <新议题>。`);
        return true;
      }
      const meta = guard.getGroupState(groupId);
      const restoredPhase = target.revealedRound >= 1 ? 'debate' : 'blind';
      const restored = guard.resumeMeeting({
        ...target,
        phase: restoredPhase,
        generation: meta.generation,
        updatedAt: Date.now(),
      });
      appendStatusArchive(sharedMeetingDir, restored, `群主手动续会，恢复至 ${restoredPhase} 阶段（未重放旧请求）。`);
      await postModeratorNotice(
        sourceBotId,
        `🔄 已恢复会议 ${restored.meetingId}（${restored.topic}），当前阶段：${restoredPhase}（第 ${restored.round} 轮）。未自动重放停前请求，请按需发 /公开、/辩论 或 /拍板。`,
        undefined,
        restored.meetingId,
      );
      return true;
    }

    return false;
  }

  async function handleGroupMessage(sourceBotId: LocalMemberId, msg: NormalizedMessage): Promise<void> {
    if (!isWhitelistedGroupMessage(msg, appConfig)) return;

    const knownBot = isKnownBotSender(msg.userId, appConfig);
    if (knownBot) {
      const cleanBotText = msg.text.trim();
      if (cleanBotText) {
        guard.appendPublicContext(groupId, {
          senderId: msg.userId,
          senderName: memberNames[knownBot] || knownBot,
          text: cleanBotText,
          ts: Date.now(),
        });
      }
      if (knownBot === 'dsh') {
        const meta = guard.getGroupState(groupId);
        if (meta.mode === 'meeting' && meta.activeMeetingId && cleanBotText) {
          const active = guard.getMeeting(meta.activeMeetingId);
          if (active && active.phase === 'debate') {
            const key = `${active.meetingId}:${active.round}:${cleanBotText.slice(0, 80)}`;
            if (!recentDebateBotLog.has(key)) {
              recentDebateBotLog.add(key);
              if (recentDebateBotLog.size > 200) {
                const first = recentDebateBotLog.values().next().value;
                if (first !== undefined) recentDebateBotLog.delete(first);
              }
              appendDebateArchive(sharedMeetingDir, active, {
                member: 'dsh',
                label: memberNames.dsh || 'DSH',
                round: active.round,
                text: cleanBotText,
              });
            }
          }
        }
        const dshDone = guard.completeDshFreeChatFromGroupMessage(groupId, {
          messageId: msg.messageId,
          replyToId: extractReplyId(msg.segments),
          text: cleanBotText,
          nextMemberPicker: (ctx) => pickNextFreeChatSpeaker({ ...ctx, recentText: cleanBotText }),
          minIntervalMs: freeChatCfg.minIntervalMs,
          maxIntervalMs: freeChatCfg.maxIntervalMs,
          globalMaxCallsPer10Min: freeChatCfg.globalMaxCallsPer10Min,
          maxConsecutivePasses: freeChatCfg.maxConsecutivePasses,
          memberTurnTimeoutMs: meetingCfg.memberTurnTimeoutMs,
          dshWaitTimeoutMs: freeChatCfg.dshWaitTimeoutMs,
        });
        if (dshDone.matched && dshDone.requestId) {
          clearDshTimer(dshDone.requestId);
          const next = dshDone.result?.next;
          if (next) {
            if (next.member === 'dsh') {
              void dispatchDshFreeChatIfReady(next.requestId, next.generation, next.waitMs);
            } else {
              scheduleLocalPump(next.waitMs);
            }
          }
        }
      } else {
        void pumpPendingLocalFreeChat(sourceBotId);
      }
      // Bot messages NEVER trigger commands, quota resets, or bot-to-bot loops.
      return;
    }

    // Strict owner-only authorization inside the 4-person group.
    if (!isGroupOwnerMessage(msg, appConfig)) {
      return;
    }

    // Keep control messages out of the ordinary model lane, including quotes.
    if (msg.segments.some(s=>s.type==='text' && /^\s*\/研发/u.test(String(s.data?.text ?? ''))) ||
        /^\/研发/u.test(stripAtText(msg.text))) {
      if (closed || options.devLoopMode!=='offline' || !msg.messageId || msg.userId===msg.selfId ||
          msg.sender.userId!==msg.userId || !msg.segments.length ||
          msg.segments.some(s=>s.type!=='text') || extractReplyId(msg.segments) ||
          msg.segments.map(s=>String(s.data?.text??'')).join('').trim()!==msg.text.trim()) return;
      const generation=guard.getGroupState(groupId).generation;
      const send=async (text:string) => {
        if(!closed && guard.isGenerationCurrent(groupId,generation)) {
          await postModeratorNotice(sourceBotId,text,undefined,undefined,generation);
        }
      };
      try {
        const {openOfflineRoom}=await import('../devloop/room.ts');
        if(closed || !guard.isGenerationCurrent(groupId,generation)) return;
        room ??= openOfflineRoom(baseDir,groupId,msg.userId);
        const reply=room.handle({group:groupId,sender:msg.userId,messageId:msg.messageId,
          plainText:msg.text,quoted:false,bot:false,self:false,targetKind:'group'},send);
        if(reply) await send(reply);
      } catch {console.warn('[devloop] offline command unavailable; no chat fallback');}
      return;
    }

    const cleanedText = stripAtText(msg.text) || msg.text.trim();
    const isCommandCandidate =
      cleanedText === '停' || cleanedText.startsWith('/');
    const cmdSpaceIdx = cleanedText.search(/\s/);
    const cmdLower = isCommandCandidate
      ? (cmdSpaceIdx === -1 ? cleanedText : cleanedText.slice(0, cmdSpaceIdx)).toLowerCase()
      : '';
    const cmdArg = isCommandCandidate && cmdSpaceIdx !== -1
      ? cleanedText.slice(cmdSpaceIdx + 1).trim()
      : '';

    const preMeta = guard.getGroupState(groupId);
    const mentionInfo = extractMentionedMembers(msg, appConfig);
    const senderLabel = msg.sender.card || msg.sender.nickname || '群主';

    if (!isCommandCandidate && msg.text.trim()) {
      guard.appendPublicContext(groupId, {
        senderId: msg.userId,
        senderName: senderLabel,
        text: msg.text.trim(),
        ts: Date.now(),
      });
    }

    let commandSpec: OwnerTurnCommandSpec | undefined;
    if (cleanedText === '停' || cmdLower === '/stop') {
      commandSpec = { type: 'stop' };
    } else if (cmdLower === '/安静' || cmdLower === '/quiet') {
      commandSpec = { type: 'freechat_mode', enabled: false };
    } else if (cmdLower === '/自由聊天' || cmdLower === '/freechat') {
      const argL = cmdArg.toLowerCase();
      if (argL === '安静' || argL === 'off' || argL === 'quiet' || argL === '关') {
        commandSpec = { type: 'freechat_mode', enabled: false };
      } else if (argL === '微热' || argL === 'warm') {
        commandSpec = { type: 'freechat_mode', enabled: true, heat: 'warm' };
      } else {
        commandSpec = { type: 'freechat_mode', enabled: true, heat: 'lively' };
      }
    } else if ((cmdLower === '/开会' || cmdLower === '/meeting') && cmdArg) {
      commandSpec = {
        type: 'open',
        topic: cmdArg,
        participants: getConfiguredParticipants(),
        maxRounds: meetingCfg.maxRounds,
        maxTotalCalls: meetingCfg.maxTotalCallsPerMeeting,
        meetingId: makeMeetingId(),
      };
    } else if (cmdLower === '/辩论' || cmdLower === '/debate') {
      commandSpec = {
        type: 'debate',
        prompt: cmdArg || '请针对已公开的各家方案做自由点评、质疑或补充。',
      };
    } else if (cmdLower === '/散会' || cmdLower === '/end') {
      commandSpec = { type: 'end' };
    } else if (!isCommandCandidate && preMeta.freeChatEnabled && preMeta.mode === 'daily') {
      const budget = getHeatBudget(preMeta.freeChatHeat, freeChatCfg);
      const firstMember =
        mentionInfo.members[0] ??
        pickNextFreeChatSpeaker({
          lastSpeaker: null,
          memberSpeeches: {},
          maxPerMember: budget.maxPerMember,
          dshInflight: false,
          recentText: msg.text,
        }) ??
        'agy';
      commandSpec = {
        type: 'freechat_start',
        firstMember,
        maxSpeeches: budget.maxSpeeches,
        maxPerMember: budget.maxPerMember,
        maxCalls: budget.maxCalls,
        globalMaxCallsPer10Min: freeChatCfg.globalMaxCallsPer10Min,
        topicTimeoutMs: freeChatCfg.topicTimeoutMs,
        memberTurnTimeoutMs: meetingCfg.memberTurnTimeoutMs,
        dshWaitTimeoutMs: freeChatCfg.dshWaitTimeoutMs,
      };
    }

    const availableLocals = getAvailableLocals();

    const registered = guard.registerOwnerTurn({
      groupId,
      userId: msg.userId,
      text: msg.text,
      botId: sourceBotId,
      maxFollowUps,
      ...(commandSpec ? { command: commandSpec } : {}),
      computePlan: (meta: GroupMetaState) => {
        if (isCommandCandidate) {
          return { assignedMembers: [], preCountedFollowUps: 0, isCommand: true };
        }
        if (meta.mode === 'meeting' && meta.activeMeetingId) {
          const active = guard.getMeeting(meta.activeMeetingId);
          if (active?.phase === 'blind') {
            return { assignedMembers: [], preCountedFollowUps: 0 };
          }
        }

        if (mentionInfo.members.length > 0) {
          const hasDsh = mentionInfo.members.includes('dsh') && Boolean(adapters.dsh?.isAvailable());
          const dshCount = hasDsh && maxFollowUps > 0 ? 1 : 0;
          const localBudget = Math.max(0, maxFollowUps - dshCount);
          const locals = mentionInfo.members
            .filter((m): m is LocalMemberId => m === 'agy' || m === 'codex')
            .slice(0, localBudget);
          const last = locals[locals.length - 1] ?? (dshCount ? 'dsh' : meta.lastSpeaker);
          return {
            assignedMembers: locals,
            preCountedFollowUps: dshCount,
            nextLastSpeaker: last,
          };
        }

        if (mentionInfo.mentionAll) {
          const picked = availableLocals.slice(0, Math.min(2, maxFollowUps));
          return {
            assignedMembers: picked,
            preCountedFollowUps: 0,
            nextLastSpeaker: picked[picked.length - 1] ?? meta.lastSpeaker,
          };
        }

        const picked = pickUnmentionedSpeaker(msg.text, meta.lastSpeaker, availableLocals);
        return {
          assignedMembers: picked ? [picked] : [],
          preCountedFollowUps: 0,
          nextLastSpeaker: picked ?? meta.lastSpeaker,
        };
      },
    });

    if (isCommandCandidate) {
      const outcome = registered.turn.commandOutcome;
      if (outcome) {
        if (outcome.kind === 'reject') {
          if (registered.isAnnouncer) {
            await postModeratorNotice(sourceBotId, outcome.notice, undefined, outcome.meetingId);
          }
          return;
        }
        if (outcome.kind === 'stop') {
          clearAllBlindTimers();
          abortActiveRequests();
          cancelLocalGroupOutbox();
          if (registered.isAnnouncer) {
            if (outcome.stoppedMeetingId) {
              const m = guard.getMeeting(outcome.stoppedMeetingId);
              if (m) appendStatusArchive(sharedMeetingDir, m, '群主喊停，已终止当前调度并拦截所有迟到发言。');
            }
            await postModeratorNotice(
              sourceBotId,
              '⏹️ 已收到群主喊停：已中止所有待发与在途调度，后续迟到回执不会再发到群里。',
              undefined,
              undefined,
              outcome.generation,
            );
          }
          return;
        }
        if (outcome.kind === 'end') {
          clearAllBlindTimers();
          if (registered.isAnnouncer) {
            if (outcome.endedMeeting) {
              appendStatusArchive(sharedMeetingDir, outcome.endedMeeting, '群主宣布散会。');
            }
            await postModeratorNotice(sourceBotId, '👋 已散会，四人群已恢复日常闲聊模式。');
          }
          return;
        }
        if (outcome.kind === 'freechat_mode') {
          if (!outcome.enabled) {
            clearDshTimer();
            abortActiveRequests();
            cancelLocalGroupOutbox();
          }
          if (registered.isAnnouncer) {
            const label = outcome.enabled
              ? `🔥 已开启自由聊天模式（${outcome.heat === 'warm' ? '微热：每轮最多 3 跳' : '热闹：每轮最多 6 跳'}，每人 ≤2，支持 [PASS] 沉默，随时发 /安静 或 停 退出）。`
              : '🤫 已切换回安静模式（日常默认上限 2 次，停止自动接话）。';
            await postModeratorNotice(sourceBotId, label, undefined, undefined, outcome.generation);
          }
          return;
        }
        if (outcome.kind === 'open') {
          const m = outcome.meeting;
          if (registered.isAnnouncer) {
            const minutesPath = createMeetingArchive(sharedMeetingDir, m, memberNames);
            await postModeratorNotice(
              sourceBotId,
              [
                `📋 会议已立项：${m.topic}`,
                `会议编号：${m.meetingId}`,
                `纪要路径：${minutesPath}`,
                `第 1 轮「独立盲答」已向 ${m.participants.map((p) => memberNames[p]).join('、')} 派发（彼此隔离，收齐后统一公开）。`,
              ].join('\n'),
              undefined,
              m.meetingId,
              m.generation,
            );
            startBlindTimeoutTimer(m.meetingId, sourceBotId);
            const localDispatchTargets = getAvailableMembers().filter((p) => m.participants.includes(p));
            for (const member of localDispatchTargets) {
              void dispatchMemberTurn({
                member,
                meetingId: m.meetingId,
                round: 1,
                mode: 'blind',
                topic: m.topic,
                prompt: m.topic,
                images: [],
                announcerBot: sourceBotId,
              });
            }
          } else if (m.participants.includes(sourceBotId)) {
            await dispatchMemberTurn({
              member: sourceBotId,
              meetingId: m.meetingId,
              round: 1,
              mode: 'blind',
              topic: m.topic,
              prompt: m.topic,
              images: [],
              announcerBot: sourceBotId,
            });
          }
          return;
        }
        if (outcome.kind === 'debate') {
          const m = outcome.meeting;
          const sharedRevealPath = join(sharedMeetingDir, m.meetingId, 'round1-blind.md');
          if (registered.isAnnouncer) {
            await postModeratorNotice(
              sourceBotId,
              `💬 第 ${m.round} 轮自由辩论开始：${outcome.prompt}`,
              undefined,
              m.meetingId,
              m.generation,
            );
            const debateTargets = getAvailableMembers().filter((p) => m.participants.includes(p));
            for (const member of debateTargets) {
              void dispatchMemberTurn({
                member,
                meetingId: m.meetingId,
                round: m.round,
                mode: 'debate',
                topic: m.topic,
                prompt: outcome.prompt,
                images: [],
                sharedRevealPath,
                announcerBot: sourceBotId,
              });
            }
          } else if (m.participants.includes(sourceBotId)) {
            await dispatchMemberTurn({
              member: sourceBotId,
              meetingId: m.meetingId,
              round: m.round,
              mode: 'debate',
              topic: m.topic,
              prompt: outcome.prompt,
              images: [],
              sharedRevealPath,
              announcerBot: sourceBotId,
            });
          }
          return;
        }
      }

      if (registered.isAnnouncer) {
        const handled = await handleOwnerCommand(sourceBotId, cleanedText);
        if (handled) return;
      } else {
        return;
      }
    }

    const fcOutcome = registered.turn.commandOutcome;
    if (fcOutcome?.kind === 'freechat_start') {
      abortActiveRequests();
      cancelLocalGroupOutbox();
      if (fcOutcome.member === 'dsh') {
        if (registered.isAnnouncer) {
          void dispatchDshFreeChatIfReady(fcOutcome.requestId, fcOutcome.generation, 0);
        }
      } else if (fcOutcome.member === sourceBotId) {
        await pumpPendingLocalFreeChat(sourceBotId);
      }
      return;
    }
    if (fcOutcome?.kind === 'reject') {
      abortActiveRequests();
      cancelLocalGroupOutbox();
      if (registered.isAnnouncer) {
        await postModeratorNotice(sourceBotId, fcOutcome.notice, undefined, fcOutcome.meetingId);
      }
      return;
    }

    const assignedLocals = registered.turn.assignedMembers.filter(
      (m): m is LocalMemberId => m === 'agy' || m === 'codex',
    );
    if (!assignedLocals.includes(sourceBotId)) {
      return;
    }

    const meta = registered.meta;
    const activeMeeting =
      meta.mode === 'meeting' && meta.activeMeetingId ? guard.getMeeting(meta.activeMeetingId) : null;

    if (activeMeeting && activeMeeting.phase === 'blind') {
      return;
    }

    if (activeMeeting && activeMeeting.phase === 'debate') {
      appendDebateArchive(sharedMeetingDir, activeMeeting, {
        member: 'owner',
        label: senderLabel,
        round: activeMeeting.round,
        text: msg.text,
      });
    }

    await dispatchMemberTurn({
      member: sourceBotId,
      ownerTurnId: registered.turn.ownerTurnId,
      meetingId: activeMeeting?.meetingId ?? null,
      round: activeMeeting?.round ?? 0,
      mode: 'daily',
      prompt: `${senderLabel}: ${msg.text}`,
      images: [],
      announcerBot: sourceBotId,
    });
  }

  const batonPoller = setInterval(() => {
    try {
      const m = guard.getGroupState(groupId);
      if (!m.freeChatEnabled) return;
      void pumpPendingLocalFreeChat();
    } catch {
      // ignore transient sqlite poll error
    }
  }, 500);
  batonPoller.unref?.();

  return {
    handleGroupMessage,
    deliverAgentReply,
    submitBlindDraft,
    canDeliver: (requestId: string, generation?: number) => guard.canDeliver(requestId, generation),
    isGenerationCurrent: (generation: number) => guard.isGenerationCurrent(groupId, generation),
    recordDshInviteSent(
      targetGroupId: string,
      requestId: string,
      inviteMsgId?: string | null,
      inviteTag?: string | null,
      generation?: number,
    ): boolean {
      if (targetGroupId !== groupId) return false;
      return guard.recordDshInviteSentForRequest({
        groupId,
        requestId,
        inviteMsgId,
        inviteTag,
        generation,
      });
    },
    stop,
    dispose(): void {
      closed=true;
      room?.close();
      clearInterval(batonPoller);
      clearAllBlindTimers();
      abortActiveRequests();
    },
  };
}
