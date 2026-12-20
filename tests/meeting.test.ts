import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter, AppConfig, NormalizedMessage } from '../src/core/types.ts';
import { createAgentRunner } from '../src/core/agent-runner.ts';
import { createOutbox } from '../src/core/outbox.ts';
import { MeetingGuardStore } from '../src/meeting/guard.ts';
import {
  extractMentionedMembers,
  sanitizeGroupOutboundText,
  validateDeliveryEnvelope,
} from '../src/meeting/router.ts';
import { createDshMemberAdapter, createLocalMemberAdapter } from '../src/meeting/adapters/index.ts';
import { createMeetingModerator } from '../src/meeting/moderator.ts';
import type { DeliveryEnvelope, MeetingMemberAdapter } from '../src/meeting/types.ts';

function makeAppConfig(baseDir: string, overrides?: Partial<AppConfig['meeting']>): AppConfig {
  return {
    ownerQQ: '100001',
    batchQuietMs: 10,
    batchMaxMs: 50,
    splitPauseMs: 0,
    slowWarnMs: 0,
    maxIncomingChars: 4000,
    maxOutboundChunkChars: 1500,
    agents: {
      agy: {
        enabled: true,
        name: 'AGY',
        qq: '200001',
        wsUrl: 'ws://127.0.0.1:39991',
        accessToken: '',
        snowlumaConfigPath: '',
        defaultCwd: baseDir,
        mode: 'full',
        model: '',
        agyBin: '',
        timeoutMs: 10_000,
        allowGroups: false,
      },
      codex: {
        enabled: true,
        name: 'Codex',
        qq: '200002',
        wsUrl: 'ws://127.0.0.1:39992',
        accessToken: '',
        snowlumaConfigPath: '',
        defaultCwd: baseDir,
        sandbox: 'danger-full-access',
        model: 'gpt-6.3-astra',
        effort: 'low',
        codexBin: '',
        timeoutMs: 10_000,
        idleTimeoutMs: 0,
        allowGroups: false,
      },
    },
    meeting: {
      enabled: true,
      groupId: '900001',
      maxFollowUpsPerOwnerTurn: 2,
      maxRounds: 4,
      maxTotalCallsPerMeeting: 12,
      blindDraftTimeoutMs: 180_000,
      memberTurnTimeoutMs: 60_000,
      sharedMeetingDir: join(baseDir, 'worlds', 'shared', '会议室'),
      members: {
        agy: { qq: '200001', name: 'AGY', aliases: ['AGY', 'gemini', 'agy'] },
        codex: { qq: '200002', name: 'Codex', aliases: ['Codex', 'Codex', 'codex'] },
        dsh: {
          enabled: true,
          qq: '200003',
          name: 'DSH',
          draftDir: join(baseDir, 'dsh-private-drafts'),
          aliases: ['DSH', 'deepseek', 'dsh'],
        },
      },
      ...overrides,
    },
  };
}

function makeGroupMsg(
  userId: string,
  text: string,
  options?: { groupId?: string; messageId?: string; atQQs?: string[] },
): NormalizedMessage {
  const segments: NormalizedMessage['segments'] = [];
  for (const qq of options?.atQQs ?? []) {
    segments.push({ type: 'at', data: { qq } });
  }
  segments.push({ type: 'text', data: { text } });
  return {
    kind: 'group',
    groupId: options?.groupId ?? '900001',
    userId,
    messageId: options?.messageId ?? `m-${Math.random().toString(36).slice(2)}`,
    selfId: '200001',
    time: Math.floor(Date.now() / 1000),
    rawMessage: text,
    text,
    segments,
    sender: {
      userId,
      nickname: userId === '100001' ? 'Owner' : 'Bot',
      card: null,
      role: null,
    },
  };
}

describe('meeting room & four-person group', () => {
  it('enforces strict envelope isolation and strips @mentions from group outbound text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-router-'));
    try {
      const cfg = makeAppConfig(dir);
      const policy = {
        ownerQQ: cfg.ownerQQ,
        meetingEnabled: true,
        meetingGroupId: '900001',
        canDeliver: () => true,
      };

      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '900001', text: 'hi', source: 'private-turn' },
          policy,
        ).ok,
        false,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'private', targetId: '100001', text: 'hi', source: 'group-daily' },
          policy,
        ).ok,
        false,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '999999', text: 'hi', source: 'group-daily' },
          policy,
        ).ok,
        false,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '900001', text: 'hi', source: 'group-daily', atQQ: '200003' },
          policy,
        ).ok,
        false,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '900001', text: 'hi', source: 'group-daily' },
          policy,
        ).ok,
        false,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '900001', text: 'hi', source: 'group-daily', requestId: 'req-ok' },
          policy,
        ).ok,
        true,
      );
      assert.equal(
        validateDeliveryEnvelope(
          { targetKind: 'group', targetId: '900001', text: 'hi', source: 'group-moderator', atQQ: '200003' },
          policy,
        ).ok,
        true,
      );

      const sanitized = sanitizeGroupOutboundText('嘿 @DSH @200003 @全体成员 @all @Codex 快看', cfg);
      assert.equal(sanitized.includes('@'), false);
      assert.match(sanitized, /DSH/);
      assert.match(sanitized, /全体成员/);
      assert.match(sanitized, /Codex/);

      const parsed = extractMentionedMembers(makeGroupMsg('100001', '问一下 @AGY 和 @DSH', { atQQs: ['200003'] }), cfg);
      assert.deepEqual(parsed.members, ['dsh', 'agy']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('atomically enforces max 2 follow-ups, cross-bot dedup, and bot-sender non-reset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-guard-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);

      const reg = guard.registerOwnerTurn({
        groupId: '900001',
        userId: '100001',
        text: '测试并发上限',
        botId: 'agy',
        maxFollowUps: 2,
        computePlan: () => ({ assignedMembers: ['agy', 'codex', 'dsh'], preCountedFollowUps: 0 }),
      });

      const results = await Promise.all([
        Promise.resolve(guard.tryReserveFollowUpSlot({ groupId: '900001', ownerTurnId: reg.turn.ownerTurnId, member: 'agy', kind: 'daily', maxFollowUps: 2 })),
        Promise.resolve(guard.tryReserveFollowUpSlot({ groupId: '900001', ownerTurnId: reg.turn.ownerTurnId, member: 'codex', kind: 'daily', maxFollowUps: 2 })),
        Promise.resolve(guard.tryReserveFollowUpSlot({ groupId: '900001', ownerTurnId: reg.turn.ownerTurnId, member: 'dsh', kind: 'daily', maxFollowUps: 2 })),
      ]);

      const okCount = results.filter((r) => r.ok).length;
      const quotaErrCount = results.filter((r) => !r.ok && r.reason === 'quota_exceeded').length;
      assert.equal(okCount, 2);
      assert.equal(quotaErrCount, 1);

      // Cross-bot dedup: same owner text seen by agy and codex with different messageIds
      const sent: Array<{ bot: string; env: DeliveryEnvelope }> = [];
      let agyCalls = 0;
      let codexCalls = 0;
      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: {
            id: 'agy',
            name: 'AGY',
            isAvailable: () => true,
            async dispatch() {
              agyCalls += 1;
              return { reply: 'AGY收到' };
            },
          },
          codex: {
            id: 'codex',
            name: 'Codex',
            isAvailable: () => true,
            async dispatch() {
              codexCalls += 1;
              return { reply: 'Codex收到' };
            },
          },
          dsh: {
            id: 'dsh',
            name: 'DSH',
            isAvailable: () => true,
            async dispatch() {
              return {};
            },
          },
        },
        sendGroupEnvelope: async (bot, env) => {
          sent.push({ bot, env });
        },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '今晚吃什么', { messageId: 'm-1' }));
      await mod.handleGroupMessage('codex', makeGroupMsg('100001', '今晚吃什么', { messageId: 'm-2' }));
      assert.equal(agyCalls + codexCalls, 1);
      assert.equal(sent.length, 1);

      // Bot message must not trigger commands or replies
      await mod.handleGroupMessage('agy', makeGroupMsg('200002', '/开会 越权测试', { messageId: 'm-bot' }));
      assert.equal(sent.length, 1);

      // Explicit @DSH @AGY @Codex caps total to 2 (DSH takes 1 slot, so only 1 local bot replies)
      agyCalls = 0;
      codexCalls = 0;
      await mod.handleGroupMessage(
        'agy',
        makeGroupMsg('100001', '@DSH @AGY @Codex 都来看一眼', { messageId: 'm-3', atQQs: ['200003', '200001', '200002'] }),
      );
      await mod.handleGroupMessage(
        'codex',
        makeGroupMsg('100001', '@DSH @AGY @Codex 都来看一眼', { messageId: 'm-4', atQQs: ['200003', '200001', '200002'] }),
      );
      assert.equal(agyCalls + codexCalls, 1);

      // Non-whitelisted group is ignored completely
      agyCalls = 0;
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '@AGY 你好', { groupId: '999999' }));
      assert.equal(agyCalls, 0);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops late & duplicate deliveries after 停 and purges only group outbox retries', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-stop-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const sentPrivate: string[] = [];
      const sentGroup: string[] = [];
      let failNext = true;

      const outbox = createOutbox<DeliveryEnvelope>({
        retryable: () => true,
        stillAllowed: (item) =>
          validateDeliveryEnvelope(item, {
            ownerQQ: cfg.ownerQQ,
            meetingEnabled: true,
            meetingGroupId: '900001',
            canDeliver: (reqId, gen) => guard.canDeliver(reqId, gen),
          }).ok,
        send: async (item) => {
          if (failNext) throw new Error('network down');
          if (item.targetKind === 'private') sentPrivate.push(item.text);
          else sentGroup.push(item.text);
        },
        dropped: () => {},
      });

      const delivered: DeliveryEnvelope[] = [];
      let capturedReqId = '';
      let abortedSeen = false;

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: {
            id: 'agy',
            name: 'AGY',
            isAvailable: () => true,
            async dispatch(ctx) {
              capturedReqId = ctx.requestId;
              ctx.signal.addEventListener('abort', () => {
                abortedSeen = true;
              });
              return { asyncPending: true };
            },
          },
        },
        sendGroupEnvelope: async (_bot, env) => {
          const check = validateDeliveryEnvelope(env, {
            ownerQQ: cfg.ownerQQ,
            meetingEnabled: true,
            meetingGroupId: '900001',
            canDeliver: (reqId, gen) => guard.canDeliver(reqId, gen),
          });
          assert.equal(check.ok, true, `expected valid envelope, got ${check.ok ? 'ok' : check.reason}`);
          delivered.push(env);
        },
        cancelLocalGroupOutbox: () => {
          outbox.cancelWhere((item) => item.targetKind === 'group');
        },
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '@AGY 慢慢想', { messageId: 'm-1' }));
      assert.ok(capturedReqId);

      // Enqueue one private retry and one group retry in outbox
      await outbox.send({ targetKind: 'private', targetId: '100001', text: 'priv-keep', source: 'private-turn' });
      await outbox.send({ targetKind: 'group', targetId: '900001', text: 'grp-drop', source: 'group-daily', requestId: capturedReqId });
      assert.equal(outbox.size, 2);

      // Owner sends 停
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '停', { messageId: 'm-stop' }));
      assert.equal(abortedSeen, true);
      assert.equal(outbox.size, 1); // private item preserved!

      // Late reply arrives -> must be dropped
      const late = await mod.deliverAgentReply('agy', capturedReqId, '迟到的消息');
      assert.equal(late.delivered, false);
      assert.equal(late.reason, 'cancelled');

      // Duplicate delivery test on a fresh request
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '@AGY 再试一次', { messageId: 'm-2' }));
      const first = await mod.deliverAgentReply('agy', capturedReqId, '正常回复');
      const dup = await mod.deliverAgentReply('agy', capturedReqId, '重复回复');
      assert.equal(first.delivered, true);
      assert.equal(dup.delivered, false);
      assert.equal(dup.reason, 'duplicate');
      assert.equal(delivered.filter((d) => d.text === '正常回复').length, 1);

      // After a subsequent stop, even an already-delivered request cannot pass canDeliver for retries
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '停', { messageId: 'm-stop-2' }));
      assert.equal(guard.canDeliver(capturedReqId), false);

      outbox.stop();
      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates round 1 blind drafts, handles timeout without auto-reveal, and supports manual resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-blind-'));
    try {
      const cfg = makeAppConfig(dir, { blindDraftTimeoutMs: 250 });
      const guard = new MeetingGuardStore(dir);
      const groupMsgs: DeliveryEnvelope[] = [];
      let dshPrompted = false;

      const dshAdapter = createDshMemberAdapter({
        appConfig: cfg,
        pollIntervalMs: 20,
        sendGroupEnvelope: async (env) => {
          dshPrompted = true;
          groupMsgs.push(env);
        },
      });

      const pendingBlind: Record<string, { reqId: string; draftPath: string }> = {};
      const makeBlindStub = (id: 'agy' | 'codex', name: string): MeetingMemberAdapter => ({
        id,
        name,
        isAvailable: () => true,
        async dispatch(ctx) {
          pendingBlind[id] = { reqId: ctx.requestId, draftPath: ctx.draftPath! };
          return { asyncPending: true };
        },
      });

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: makeBlindStub('agy', 'AGY'),
          codex: makeBlindStub('codex', 'Codex'),
          dsh: dshAdapter,
        },
        sendGroupEnvelope: async (_bot, env) => {
          groupMsgs.push(env);
        },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/开会 一位成员超时时，主持人应继续等还是先公开？'));
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(dshPrompted, true);
      assert.ok(pendingBlind.agy);
      assert.ok(pendingBlind.codex);

      // Draft paths must NOT be inside worlds/shared/
      assert.equal(pendingBlind.agy.draftPath.includes('shared'), false);
      assert.equal(pendingBlind.codex.draftPath.includes('shared'), false);

      // Submit agy and codex drafts; DSH delays -> must NOT auto-reveal
      await mod.submitBlindDraft('agy', pendingBlind.agy.reqId, 'AGY意见：先列未交稿名单，由群主决定。');
      await mod.submitBlindDraft('codex', pendingBlind.codex.reqId, 'Codex意见：严禁提前公开，超时提醒群主。');

      const active = guard.getGroupState('900001');
      assert.ok(active.activeMeetingId);
      const revealFile = join(cfg.meeting!.sharedMeetingDir, active.activeMeetingId, 'round1-blind.md');
      assert.equal(existsSync(revealFile), false);

      // Wait for blindDraftTimeoutMs (250ms) -> timeout notice lists missing DSH without revealing
      await new Promise((r) => setTimeout(r, 320));
      assert.equal(existsSync(revealFile), false);
      assert.ok(
        groupMsgs.some((m) => m.text.includes('未交稿：DSH')),
        `expected timeout notice with 未交稿：DSH, got: ${JSON.stringify(groupMsgs.map((m) => m.text))}`,
      );

      // Owner explicitly runs /公开 -> reveals round1-blind.md with DSH marked absent
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/公开'));
      assert.equal(existsSync(revealFile), true);
      const revealedText = readFileSync(revealFile, 'utf8');
      assert.match(revealedText, /AGY意见/);
      assert.match(revealedText, /Codex意见/);
      assert.match(revealedText, /缺席\/超时/);

      // Owner stops and manually resumes -> no auto-replay of old requests
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '停'));
      const preResumeCount = groupMsgs.length;
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', `/续会 ${active.activeMeetingId}`));
      assert.equal(groupMsgs.length, preResumeCount + 1);
      assert.match(groupMsgs[groupMsgs.length - 1]!.text, /未自动重放停前请求/);

      // Decision & end
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/拍板 超时不自动公开，交给群主决定'));
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/散会'));
      const minutesPath = join(cfg.meeting!.sharedMeetingDir, active.activeMeetingId, 'minutes.md');
      const minutes = readFileSync(minutesPath, 'utf8');
      assert.match(minutes, /群主拍板/);
      assert.match(minutes, /散会/);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps non-whitelisted group blocked on createAgentRunner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-runner-'));
    try {
      const cfg = makeAppConfig(dir);
      let called = false;
      const dummyAdapter: AgentAdapter = {
        id: 'agy',
        name: 'AGY',
        async resolveBinary() { return 'agy.exe'; },
        async getBinaryVersion() { return '1.6.0'; },
        normalizeMode(mode) { return { ok: true, value: mode }; },
        async runTurn() {
          called = true;
          return { reply: 'ok' };
        },
      };
      const runner = createAgentRunner({
        id: 'agy',
        baseDir: dir,
        appConfig: cfg,
        adapter: dummyAdapter,
        wsUrl: 'ws://127.0.0.1:39991',
        allowGroups: false,
        defaults: { cwd: dir, mode: 'full', model: '', effort: '' },
      });

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        adapters: {
          agy: createLocalMemberAdapter({
            runner: { id: 'agy', name: 'AGY', enqueueMeetingTurn: runner.enqueueMeetingTurn },
            displayName: 'AGY',
          }),
        },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => runner.cancelGroupOutbox(),
      });
      runner.attachMeetingModerator(mod);

      await runner._handleIncomingEventForTest({
        post_type: 'message',
        message_type: 'group',
        group_id: 999999,
        user_id: 100001,
        message_id: 501,
        message: 'hello',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(called, false);

      mod.dispose();
      runner.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reserves DSH slot regardless of mention order and enforces memberTurnTimeoutMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-timeout-'));
    try {
      const cfg = makeAppConfig(dir, { memberTurnTimeoutMs: 80 });
      const guard = new MeetingGuardStore(dir);
      const calls: Array<{ member: string; requestId: string; aborted: boolean }> = [];

      const makeLocal = (id: 'agy' | 'codex', name: string): MeetingMemberAdapter => ({
        id,
        name,
        isAvailable: () => true,
        async dispatch(ctx) {
          const rec = { member: id, requestId: ctx.requestId, aborted: false };
          calls.push(rec);
          ctx.signal.addEventListener('abort', () => {
            rec.aborted = true;
          });
          return { asyncPending: true };
        },
      });

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: makeLocal('agy', 'AGY'),
          codex: makeLocal('codex', 'Codex'),
          dsh: { id: 'dsh', name: 'DSH', isAvailable: () => true, async dispatch() { return {}; } },
        },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => {},
      });

      // DSH mentioned LAST must still reserve 1 slot, so only 1 local bot is dispatched
      await mod.handleGroupMessage(
        'agy',
        makeGroupMsg('100001', '大家看过来', { messageId: 'm-ord-1', atQQs: ['200001', '200002', '200003'] }),
      );
      await mod.handleGroupMessage(
        'codex',
        makeGroupMsg('100001', '大家看过来', { messageId: 'm-ord-2', atQQs: ['200001', '200002', '200003'] }),
      );
      assert.equal(calls.length, 1);

      // Member timeout aborts signal and rejects late reply
      await new Promise((r) => setTimeout(r, 130));
      assert.equal(calls[0]!.aborted, true);
      const late = await mod.deliverAgentReply(calls[0]!.member as 'agy' | 'codex', calls[0]!.requestId, 'late');
      assert.equal(late.delivered, false);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents same-second meeting ID collision and blocks non-whitelisted group even if allowGroups=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-collision-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const pending: Array<{ reqId: string; onReply: (t: string) => Promise<void> }> = [];
      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: {
            id: 'agy',
            name: 'AGY',
            isAvailable: () => true,
            async dispatch(ctx) {
              pending.push({ reqId: ctx.requestId, onReply: ctx.onReply });
              return { asyncPending: true };
            },
          },
        },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => {},
      });

      const oldNow = Date.now;
      Date.now = () => 1800000000200;
      try {
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/开会 ONE'));
        const firstId = guard.getGroupState('900001').activeMeetingId!;
        await pending[0]!.onReply('OLD-SECRET-DRAFT');
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/散会'));
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/开会 TWO'));
        const secondId = guard.getGroupState('900001').activeMeetingId!;
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/公开'));

        assert.notEqual(firstId, secondId);
        const revealPath = join(cfg.meeting!.sharedMeetingDir, secondId, 'round1-blind.md');
        assert.equal(existsSync(revealPath) && readFileSync(revealPath, 'utf8').includes('OLD-SECRET-DRAFT'), false);
      } finally {
        Date.now = oldNow;
      }

      // Legacy allowGroups=true must still block non-whitelisted groups when meeting.enabled=true
      let called = false;
      const runner = createAgentRunner({
        id: 'agy',
        baseDir: dir,
        appConfig: cfg,
        adapter: {
          id: 'agy',
          name: 'AGY',
          async resolveBinary() { return 'agy.exe'; },
          async getBinaryVersion() { return '1.6.0'; },
          normalizeMode(mode) { return { ok: true, value: mode }; },
          async runTurn() { called = true; return { reply: 'bad' }; },
        },
        wsUrl: 'ws://127.0.0.1:39991',
        allowGroups: true,
        defaults: { cwd: dir, mode: 'full', model: '', effort: '' },
      });
      runner.attachMeetingModerator(mod);
      await runner._handleIncomingEventForTest({
        post_type: 'message',
        message_type: 'group',
        group_id: 999999,
        user_id: 100001,
        message_id: 601,
        message: 'should not leak to private',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(called, false);

      mod.dispose();
      runner.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('commits /开会 and /辩论 atomically so dual moderators never miss dispatch or split rounds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-mtg-atomic-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const calls: Array<{ member: string; mode: string; meetingId: string | null; round: number }> = [];
      const makeStub = (id: 'agy' | 'codex') => {
        let lastOnReply: ((t: string) => Promise<void>) | null = null;
        const adapter: MeetingMemberAdapter = {
          id,
          name: id,
          isAvailable: () => true,
          async dispatch(ctx) {
            calls.push({ member: id, mode: ctx.mode, meetingId: ctx.meetingId, round: ctx.round });
            lastOnReply = ctx.onReply;
            return { asyncPending: true };
          },
        };
        return { adapter, reply: async (t: string) => { if (lastOnReply) await lastOnReply(t); } };
      };

      const agyStub = makeStub('agy');
      const codexStub = makeStub('codex');
      const dshStub: MeetingMemberAdapter = { id: 'dsh', name: 'DSH', isAvailable: () => true, async dispatch() { return {}; } };

      const modAgy = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { agy: agyStub.adapter, dsh: dshStub },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => {},
      });
      const modCodex = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { codex: codexStub.adapter, dsh: dshStub },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => {},
      });

      for (const order of [['agy', 'codex'], ['codex', 'agy']] as const) {
        calls.length = 0;
        const mods = { agy: modAgy, codex: modCodex };
        const openCmd = `/开会 concurrent-${order[0]}`;
        await Promise.all([
          mods[order[0]].handleGroupMessage(order[0], makeGroupMsg('100001', openCmd, { messageId: `o1-${order[0]}` })),
          mods[order[1]].handleGroupMessage(order[1], makeGroupMsg('100001', openCmd, { messageId: `o2-${order[1]}` })),
        ]);

        const openCalls = calls.filter((c) => c.mode === 'blind');
        assert.equal(openCalls.length, 2, `expected both local members dispatched for ${order[0]}`);
        assert.equal(openCalls[0]!.meetingId, openCalls[1]!.meetingId);
        assert.equal(openCalls[0]!.round, 1);
        assert.equal(openCalls[1]!.round, 1);

        await agyStub.reply('draft-a');
        await codexStub.reply('draft-c');
        await modAgy.handleGroupMessage('agy', makeGroupMsg('100001', '/公开', { messageId: `rev-${order[0]}` }));

        const debateCmd = `/辩论 round2-${order[0]}`;
        await Promise.all([
          mods[order[0]].handleGroupMessage(order[0], makeGroupMsg('100001', debateCmd, { messageId: `d1-${order[0]}` })),
          mods[order[1]].handleGroupMessage(order[1], makeGroupMsg('100001', debateCmd, { messageId: `d2-${order[1]}` })),
        ]);

        const debateCalls = calls.filter((c) => c.mode === 'debate');
        assert.equal(debateCalls.length, 2, `expected both local members in debate for ${order[0]}`);
        assert.equal(debateCalls[0]!.round, 2);
        assert.equal(debateCalls[1]!.round, 2);
        assert.equal(debateCalls[0]!.meetingId, debateCalls[1]!.meetingId);

        await modAgy.handleGroupMessage('agy', makeGroupMsg('100001', '/散会', { messageId: `end-${order[0]}` }));
      }

      modAgy.dispose();
      modCodex.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('handles concurrent multi-process cold start SQLite initialization without duplicate column errors', async () => {
    const guardModuleUrl = new URL('../src/meeting/guard.ts', import.meta.url).href;
    for (let round = 0; round < 5; round += 1) {
      const dir = mkdtempSync(join(tmpdir(), `aw-mtg-cold-${round}-`));
      try {
        const script = [
          `import { MeetingGuardStore } from ${JSON.stringify(guardModuleUrl)};`,
          `const g = new MeetingGuardStore(process.argv[1]);`,
          `g.getGroupState('900001');`,
        ].join(' ');
        const procs = Array.from({ length: 4 }, () =>
          new Promise<{ code: number | null; stderr: string }>((resolve) => {
            const p = spawn(process.execPath, ['--input-type=module', '-e', script, dir], {
              stdio: ['ignore', 'ignore', 'pipe'],
              windowsHide: true,
            });
            let stderr = '';
            p.stderr.on('data', (chunk) => { stderr += String(chunk); });
            p.on('close', (code) => resolve({ code, stderr }));
          }),
        );
        const results = await Promise.all(procs);
        for (const r of results) {
          assert.equal(r.code, 0, `cold start failed: ${r.stderr}`);
          assert.equal(/duplicate column name/i.test(r.stderr), false, r.stderr);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
    }
  });
});
