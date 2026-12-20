import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentRunner } from '../src/core/agent-runner.ts';
import { OneBotWsClient } from '../src/core/onebot-ws.ts';
import type { AppConfig, FreeChatConfig, NormalizedMessage } from '../src/core/types.ts';
import { MeetingGuardStore } from '../src/meeting/guard.ts';
import { createDshMemberAdapter, createLocalMemberAdapter } from '../src/meeting/adapters/index.ts';
import { createMeetingModerator } from '../src/meeting/moderator.ts';
import type { DeliveryEnvelope, MeetingMemberAdapter } from '../src/meeting/types.ts';

function makeAppConfig(baseDir: string, freeChatOverrides?: Partial<FreeChatConfig>): AppConfig {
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
      memberTurnTimeoutMs: 5_000,
      sharedMeetingDir: join(baseDir, 'worlds', 'shared', '会议室'),
      members: {
        agy: { qq: '200001', name: 'AGY', aliases: ['AGY', 'gemini', 'agy'] },
        codex: { qq: '200002', name: 'Codex', aliases: ['Codex', 'Codex', 'codex'] },
        dsh: {
          enabled: true,
          qq: '200003',
          name: 'DSH',
          draftDir: join(baseDir, 'dsh-drafts'),
          aliases: ['DSH', 'deepseek', 'dsh'],
        },
      },
      freeChat: {
        enabledByDefault: false,
        maxSpeechesPerTopic: 6,
        maxSpeechesPerMember: 2,
        maxCallsPerTopic: 8,
        globalMaxCallsPer10Min: 20,
        topicTimeoutMs: 300_000,
        minIntervalMs: 0,
        maxIntervalMs: 0,
        dshWaitTimeoutMs: 250,
        maxConsecutivePasses: 2,
        contextWindowSize: 10,
        ...freeChatOverrides,
      },
    },
  };
}

function makeGroupMsg(
  userId: string,
  text: string,
  options?: { messageId?: string; atQQs?: string[] },
): NormalizedMessage {
  const segments: NormalizedMessage['segments'] = [];
  for (const qq of options?.atQQs ?? []) {
    segments.push({ type: 'at', data: { qq } });
  }
  segments.push({ type: 'text', data: { text } });
  return {
    kind: 'group',
    groupId: '900001',
    userId,
    messageId: options?.messageId ?? `m-${Math.random().toString(36).slice(2)}`,
    selfId: '200001',
    time: Math.floor(Date.now() / 1000),
    rawMessage: text,
    text,
    segments,
    sender: { userId, nickname: userId === '100001' ? 'Owner' : 'Bot', card: null, role: null },
  };
}

describe('free chat mode v2', () => {
  it('supports /自由聊天 toggle, [PASS] two-ledger budgets, and early end on 2 consecutive passes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-pass-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const sent: DeliveryEnvelope[] = [];
      const calls: Array<{ member: string; requestId: string }> = [];
      const script = ['[PASS]', '[[silent]]'];

      const makeStub = (id: 'agy' | 'codex'): MeetingMemberAdapter => ({
        id,
        name: id,
        isAvailable: () => true,
        async dispatch(ctx) {
          calls.push({ member: id, requestId: ctx.requestId });
          const nextReply = script.shift() ?? 'should not happen';
          return { reply: nextReply };
        },
      });

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { agy: makeStub('agy'), codex: makeStub('codex') },
        sendGroupEnvelope: async (_bot, env) => { sent.push(env); },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/自由聊天'));
      assert.equal(guard.getGroupState('900001').freeChatEnabled, true);
      assert.equal(sent.length, 1);

      // Start topic -> agy says [PASS], codex says [[silent]] -> both silent, topic ends
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '大家随便聊聊', { atQQs: ['200001'] }));
      await new Promise((r) => setTimeout(r, 650));

      const groupSpeeches = sent.filter((e) => e.source === 'group-daily');
      assert.equal(groupSpeeches.length, 0);
      assert.equal(calls.length, 2);
      assert.equal(guard.getActiveFreeChatTopic('900001'), null);
      assert.equal(guard.getGlobalCallCount10Min('900001'), 2);

      // Turn back off with /安静
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/安静'));
      assert.equal(guard.getGroupState('900001').freeChatEnabled, false);
      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces 3-speech warm cap, per-member <=2 cap, no consecutive same speaker, and stop cancellation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-caps-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const sent: DeliveryEnvelope[] = [];
      const order: string[] = [];

      const makeStub = (id: 'agy' | 'codex'): MeetingMemberAdapter => ({
        id,
        name: id,
        isAvailable: () => true,
        async dispatch(ctx) {
          order.push(id);
          return { reply: `${id}-line-${order.length}` };
        },
      });

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { agy: makeStub('agy'), codex: makeStub('codex') },
        sendGroupEnvelope: async (_bot, env) => { sent.push(env); },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/自由聊天 微热'));
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '今晚吃火锅吗', { atQQs: ['200001'] }));
      await new Promise((r) => setTimeout(r, 1300));

      const speeches = sent.filter((e) => e.source === 'group-daily');
      assert.equal(speeches.length, 3);
      assert.notEqual(order[0], order[1]);
      assert.notEqual(order[1], order[2]);
      assert.equal(order.filter((x) => x === 'agy').length <= 2, true);
      assert.equal(order.filter((x) => x === 'codex').length <= 2, true);

      // Verify /stop terminates an active topic
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '再聊一句', { atQQs: ['200001'] }));
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '停'));
      assert.equal(guard.getActiveFreeChatTopic('900001'), null);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reclaims timed-out DSH baton and ignores late DSH message without re-igniting topic', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-dsh-'));
    try {
      const cfg = makeAppConfig(dir, { dshWaitTimeoutMs: 120, maxSpeechesPerTopic: 3, maxConsecutivePasses: 3 });
      cfg.meeting!.members.codex.qq = '';
      const guard = new MeetingGuardStore(dir);
      const sent: DeliveryEnvelope[] = [];
      const localCalls: string[] = [];

      const dshAdapter = createDshMemberAdapter({
        appConfig: cfg,
        sendGroupEnvelope: async (env) => { sent.push(env); },
      });
      const agyAdapter: MeetingMemberAdapter = {
        id: 'agy',
        name: 'AGY',
        isAvailable: () => true,
        async dispatch() {
          localCalls.push('agy');
          return { reply: 'AGY接住了！' };
        },
      };

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { agy: agyAdapter, dsh: dshAdapter },
        sendGroupEnvelope: async (_bot, env) => { sent.push(env); },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/自由聊天'));
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '点一下DSH', { atQQs: ['200003'] }));

      // Wait past dshWaitTimeoutMs (120ms) + baton pump
      await new Promise((r) => setTimeout(r, 750));
      assert.equal(sent.some((e) => e.atQQ === '200003'), true);
      assert.equal(localCalls.length >= 1, true);

      // Late DSH message arrives -> recorded into public_context, does NOT trigger extra local calls
      const callsBefore = localCalls.length;
      await mod.handleGroupMessage('agy', makeGroupMsg('200003', '我来晚了，几点了还不睡'));
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(localCalls.length, callsBefore);

      const ctx = guard.getRecentPublicContext('900001', 10);
      assert.equal(ctx.some((c) => c.text.includes('几点了还不睡')), true);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records passive DSH reply into active debate minutes.md', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-debate-log-'));
    try {
      const cfg = makeAppConfig(dir);
      const guard = new MeetingGuardStore(dir);
      const pending: Array<{ onReply: (t: string) => Promise<void> }> = [];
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
              pending.push({ onReply: ctx.onReply });
              return { asyncPending: true };
            },
          },
          dsh: { id: 'dsh', name: 'DSH', isAvailable: () => true, async dispatch() { return {}; } },
        },
        sendGroupEnvelope: async () => {},
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/开会 测试记账'));
      const mid = guard.getGroupState('900001').activeMeetingId!;
      await pending[0]!.onReply('AGY草稿');
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/公开'));
      await mod.handleGroupMessage('agy', makeGroupMsg('200003', 'DSH的直发辩论补充'));

      const minutesPath = join(cfg.meeting!.sharedMeetingDir, mid, 'minutes.md');
      assert.equal(existsSync(minutesPath), true);
      assert.match(readFileSync(minutesPath, 'utf8'), /DSH的直发辩论补充/);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('free chat v2.2 DSH invite receipt correlation', () => {
  it('handles normal/old/current/foreign quote correlation via real runner and OneBot message_id', async () => {
    const origConnect = OneBotWsClient.prototype.connect;
    const origSendGroup = OneBotWsClient.prototype.sendGroupMsg;
    let seq = 0;
    const invites: Array<{ mid: string; text: string }> = [];

    OneBotWsClient.prototype.connect = async () => { throw new Error('network disabled'); };
    OneBotWsClient.prototype.sendGroupMsg = async (_gid, segments) => {
      const segs = Array.isArray(segments) ? segments : [];
      const mid = String(81000 + (++seq));
      const text = segs.map((s: { type?: string; data?: { text?: string } }) => s?.data?.text ?? '').join('');
      if (segs.some((s: { type?: string; data?: { qq?: string } }) => s?.type === 'at' && s?.data?.qq === '200003')) {
        invites.push({ mid, text });
      }
      return { message_id: mid };
    };

    try {
      const runTrial = async (mode: 'normal' | 'old' | 'current' | 'foreign') => {
        invites.length = 0;
        const dir = mkdtempSync(join(tmpdir(), `aw-fc-v22-${mode}-`));
        const cfg = makeAppConfig(dir, { dshWaitTimeoutMs: 30_000 });
        const guard = new MeetingGuardStore(dir);
        const runner = createAgentRunner({
          id: 'agy',
          baseDir: dir,
          appConfig: cfg,
          adapter: {
            id: 'agy',
            name: 'AGY',
            resolveBinary: async () => null,
            getBinaryVersion: async () => null,
            runTurn: async () => ({ sessionId: 's', reply: 'AGY收到', stderr: '', code: 0 }),
          },
          wsUrl: 'ws://127.0.0.1:1',
          allowGroups: false,
          defaults: { cwd: dir, mode: 'read-only', model: '', effort: '' },
        });
        const adapters: Partial<Record<'agy' | 'dsh', MeetingMemberAdapter>> = {
          agy: createLocalMemberAdapter({ runner, displayName: 'AGY' }),
          dsh: createDshMemberAdapter({
            appConfig: cfg,
            sendGroupEnvelope: (env) => runner.sendGroupEnvelope(env),
          }),
        };
        const mod = createMeetingModerator({
          baseDir: dir,
          appConfig: cfg,
          guard,
          adapters,
          sendGroupEnvelope: async (_b, env) => { await runner.sendGroupEnvelope(env); },
          cancelLocalGroupOutbox: () => { runner.cancelGroupOutbox(); },
        });
        runner.attachMeetingModerator(mod);

        const feed = async (text: string, quote?: string) => {
          const ev: Record<string, unknown> = {
            post_type: 'message',
            message_type: 'group',
            group_id: '900001',
            user_id: quote ? '200003' : '100001',
            message_id: ++seq,
            sender: { nickname: 'QA' },
            message: [
              ...(quote ? [{ type: 'reply', data: { id: quote } }] : []),
              { type: 'text', data: { text } },
            ],
          };
          await runner._handleIncomingEventForTest(ev);
          await new Promise((r) => setTimeout(r, 25));
        };

        try {
          await feed('/自由聊天');
          if (mode === 'old' || mode === 'current') await feed('DSH，请答A');
          await feed('DSH，请答B');
          const topic = guard.getActiveFreeChatTopic('900001')!;
          assert.ok(topic.dshInflightRequestId);
          assert.ok(topic.dshInviteMsgId);
          assert.ok(topic.dshInviteTag);
          assert.ok(invites.length >= 1);

          const good = invites.at(-1)!.mid;
          const incoming = mode === 'old' ? invites[0]!.mid : mode === 'foreign' ? '70001' : good;
          await feed('模拟答复', incoming);
          const after = guard.getActiveFreeChatTopic('900001')!;
          if (mode === 'old' || mode === 'foreign') {
            assert.equal(after.usedSpeeches, 0);
          } else {
            assert.equal(after.memberSpeeches.dsh, 1);
            assert.ok(after.usedSpeeches >= 1);
          }
          if (mode === 'current') {
            assert.ok(guard.getGroupState('900001').dshAmbiguousUntil > Date.now());
          }
        } finally {
          mod.dispose();
          runner.stop();
          rmSync(dir, { recursive: true, force: true });
        }
      };

      for (const mode of ['normal', 'old', 'current', 'foreign'] as const) {
        await runTrial(mode);
      }
    } finally {
      OneBotWsClient.prototype.connect = origConnect;
      OneBotWsClient.prototype.sendGroupMsg = origSendGroup;
    }
  });

  it('handles outbox delayed retry and rejects receipt for superseded or expired invites', async () => {
    const origConnect = OneBotWsClient.prototype.connect;
    const origSendGroup = OneBotWsClient.prototype.sendGroupMsg;
    let seq = 0;
    let failNext = false;
    const sentInvites: string[] = [];

    OneBotWsClient.prototype.connect = async () => { throw new Error('network disabled'); };
    OneBotWsClient.prototype.sendGroupMsg = async (_gid, segments) => {
      if (failNext) {
        failNext = false;
        throw new Error('transient socket disconnect');
      }
      const mid = String(82000 + (++seq));
      const segs = Array.isArray(segments) ? segments : [];
      if (segs.some((s: { type?: string; data?: { qq?: string } }) => s?.type === 'at' && s?.data?.qq === '200003')) {
        sentInvites.push(mid);
      }
      return { message_id: mid };
    };

    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-v22-retry-'));
    try {
      const cfg = makeAppConfig(dir, { dshWaitTimeoutMs: 30_000 });
      const guard = new MeetingGuardStore(dir);
      const runner = createAgentRunner({
        id: 'agy',
        baseDir: dir,
        appConfig: cfg,
        adapter: {
          id: 'agy',
          name: 'AGY',
          resolveBinary: async () => null,
          getBinaryVersion: async () => null,
          runTurn: async () => ({ sessionId: 's', reply: 'ok', stderr: '', code: 0 }),
        },
        wsUrl: 'ws://127.0.0.1:1',
        allowGroups: false,
        defaults: { cwd: dir, mode: 'read-only', model: '', effort: '' },
      });
      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: createLocalMemberAdapter({ runner, displayName: 'AGY' }),
          dsh: createDshMemberAdapter({ appConfig: cfg, sendGroupEnvelope: (env) => runner.sendGroupEnvelope(env) }),
        },
        sendGroupEnvelope: async (_b, env) => { await runner.sendGroupEnvelope(env); },
        cancelLocalGroupOutbox: () => { runner.cancelGroupOutbox(); },
      });
      runner.attachMeetingModerator(mod);

      try {
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/自由聊天'));
        failNext = true;
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', 'DSH，延迟重试测试', { atQQs: ['200003'] }));
        const beforeFlush = guard.getActiveFreeChatTopic('900001')!;
        assert.equal(beforeFlush.dshInviteMsgId, null);
        assert.equal(beforeFlush.dshInviteTag, null);

        // Before outbox flush succeeds, DSH message must NOT be credited
        await runner._handleIncomingEventForTest({
          post_type: 'message',
          message_type: 'group',
          group_id: '900001',
          user_id: '200003',
          message_id: ++seq,
          sender: { nickname: 'DSH' },
          message: [{ type: 'text', data: { text: '提前到达的答复' } }],
        });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 0);

        // Flush outbox -> succeeds and records message_id + inviteTag
        await runner._flushOutboxForTest();
        const afterFlush = guard.getActiveFreeChatTopic('900001')!;
        assert.ok(afterFlush.dshInviteMsgId);
        assert.ok(afterFlush.dshInviteTag);
        assert.equal(sentInvites.length, 1);

        // Matching reply after retry succeeds
        await runner._handleIncomingEventForTest({
          post_type: 'message',
          message_type: 'group',
          group_id: '900001',
          user_id: '200003',
          message_id: ++seq,
          sender: { nickname: 'DSH' },
          message: [
            { type: 'reply', data: { id: afterFlush.dshInviteMsgId } },
            { type: 'text', data: { text: '重试后的正式答复' } },
          ],
        });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.memberSpeeches.dsh, 1);

        // Superseded invite queued in outbox must NOT send or record receipt
        failNext = true;
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', 'DSH，话题A', { atQQs: ['200003'] }));
        const oldReqId = guard.getActiveFreeChatTopic('900001')!.dshInflightRequestId!;
        await mod.handleGroupMessage('agy', makeGroupMsg('100001', 'DSH，话题B', { atQQs: ['200003'] }));
        await runner._flushOutboxForTest();
        assert.equal(mod.recordDshInviteSent('900001', oldReqId, '99999', '[#fc-deadbeef]'), false);
        assert.equal(guard.getActiveFreeChatTopic('900001')!.dshInviteMsgId !== '99999', true);
      } finally {
        mod.dispose();
        runner.stop();
      }
    } finally {
      OneBotWsClient.prototype.connect = origConnect;
      OneBotWsClient.prototype.sendGroupMsg = origSendGroup;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates second DSH invite in the same topic, deduplicates repeated replies, and supports inviteTag fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-v22-same-topic-'));
    try {
      const cfg = makeAppConfig(dir, {
        dshWaitTimeoutMs: 30_000,
        maxSpeechesPerTopic: 6,
        maxSpeechesPerMember: 2,
        maxCallsPerTopic: 8,
        minIntervalMs: 0,
        maxIntervalMs: 0,
      });
      cfg.meeting!.members.codex.qq = '';
      const guard = new MeetingGuardStore(dir);
      const sent: DeliveryEnvelope[] = [];
      let inviteSeq = 0;
      let returnMsgId = true;

      const dshAdapter = createDshMemberAdapter({
        appConfig: cfg,
        sendGroupEnvelope: async (env) => {
          sent.push(env);
          if (env.atQQ && env.requestId) {
            const mid = returnMsgId ? `inv-${++inviteSeq}` : null;
            guard.recordDshInviteSentForRequest({
              groupId: '900001',
              requestId: env.requestId,
              inviteMsgId: mid,
              inviteTag: env.inviteTag ?? null,
              generation: env.generation,
            });
          }
        },
      });
      const agyAdapter: MeetingMemberAdapter = {
        id: 'agy',
        name: 'AGY',
        isAvailable: () => true,
        async dispatch() {
          return { reply: 'AGY接一下' };
        },
      };

      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: { agy: agyAdapter, dsh: dshAdapter },
        sendGroupEnvelope: async (_b, env) => { sent.push(env); },
        cancelLocalGroupOutbox: () => {},
      });

      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '/自由聊天'));
      await mod.handleGroupMessage('agy', makeGroupMsg('100001', '第一轮点DSH', { atQQs: ['200003'] }));
      await new Promise((r) => setTimeout(r, 30));

      const t1 = guard.getActiveFreeChatTopic('900001')!;
      const msg1 = t1.dshInviteMsgId!;
      const tag1 = t1.dshInviteTag!;
      assert.ok(msg1 && tag1);

      const dshReply1: NormalizedMessage = {
        ...makeGroupMsg('200003', 'DSH第一次回复', { messageId: 'dsh-msg-1' }),
        segments: [
          { type: 'reply', data: { id: msg1 } },
          { type: 'text', data: { text: 'DSH第一次回复' } },
        ],
      };
      await mod.handleGroupMessage('agy', dshReply1);
      // Duplicate arrival of exact same DSH reply must be ignored
      await mod.handleGroupMessage('agy', dshReply1);
      await new Promise((r) => setTimeout(r, 120));

      // Now agy should have spoken once (total 2), and second invite to DSH should be issued without message_id (tag fallback test)
      returnMsgId = false;
      const t2Check = guard.getActiveFreeChatTopic('900001')!;
      assert.equal(t2Check.usedSpeeches, 2);
      // Wait for second DSH invite if scheduled
      for (let i = 0; i < 10; i++) {
        if (guard.getActiveFreeChatTopic('900001')?.dshInviteTag) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const t2 = guard.getActiveFreeChatTopic('900001')!;
      if (t2.dshInflightRequestId && !t2.dshInviteTag) {
        // Test tag fallback directly when no msgId was recorded
        guard.recordDshInviteSentForRequest({
          groupId: '900001',
          requestId: t2.dshInflightRequestId,
          inviteMsgId: null,
          inviteTag: '[#fc-aabb1122]',
          generation: t2.generation,
        });
      }
      const t2Now = guard.getActiveFreeChatTopic('900001')!;
      const tag2 = t2Now.dshInviteTag!;
      assert.ok(tag2);
      assert.notEqual(tag2, tag1);

      // Old msg1 or old tag1 must be rejected for second invite
      await mod.handleGroupMessage('agy', {
        ...makeGroupMsg('200003', `复用旧tag ${tag1}`, { messageId: 'dsh-old-tag' }),
      });
      await mod.handleGroupMessage('agy', {
        ...makeGroupMsg('200003', '引用旧邀请', { messageId: 'dsh-old-quote' }),
        segments: [
          { type: 'reply', data: { id: msg1 } },
          { type: 'text', data: { text: '引用旧邀请' } },
        ],
      });
      assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 2);

      // Matching tag2 succeeds even with no inviteMsgId recorded (or if msgId matches)
      if (!t2Now.dshInviteMsgId) {
        // Unrelated quote without tag must be rejected conservatively
        await mod.handleGroupMessage('agy', {
          ...makeGroupMsg('200003', '无关引用', { messageId: 'dsh-foreign-notag' }),
          segments: [
            { type: 'reply', data: { id: '70099' } },
            { type: 'text', data: { text: '无关引用' } },
          ],
        });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 2);
      }

      await mod.handleGroupMessage('agy', makeGroupMsg('200003', `带着新标记 ${tag2}`, { messageId: 'dsh-msg-2' }));
      assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches >= 3, true);

      mod.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps ambiguity window across C after B, allows plain reply after expiry, and rejects mixed tags', async () => {
    const origConnect = OneBotWsClient.prototype.connect;
    const origSendGroup = OneBotWsClient.prototype.sendGroupMsg;
    let seq = 0;

    OneBotWsClient.prototype.connect = async () => { throw new Error('network disabled'); };
    OneBotWsClient.prototype.sendGroupMsg = async () => ({ message_id: String(83000 + (++seq)) });

    const dir = mkdtempSync(join(tmpdir(), 'aw-fc-v23-cross-'));
    try {
      const cfg = makeAppConfig(dir, { dshWaitTimeoutMs: 30_000 });
      const guard = new MeetingGuardStore(dir);
      const runner = createAgentRunner({
        id: 'agy',
        baseDir: dir,
        appConfig: cfg,
        adapter: {
          id: 'agy',
          name: 'AGY',
          resolveBinary: async () => null,
          getBinaryVersion: async () => null,
          runTurn: async () => ({ sessionId: 's', reply: 'ok', stderr: '', code: 0 }),
        },
        wsUrl: 'ws://127.0.0.1:1',
        allowGroups: false,
        defaults: { cwd: dir, mode: 'read-only', model: '', effort: '' },
      });
      const mod = createMeetingModerator({
        baseDir: dir,
        appConfig: cfg,
        guard,
        adapters: {
          agy: createLocalMemberAdapter({ runner, displayName: 'AGY' }),
          dsh: createDshMemberAdapter({ appConfig: cfg, sendGroupEnvelope: (env) => runner.sendGroupEnvelope(env) }),
        },
        sendGroupEnvelope: async (_b, env) => { await runner.sendGroupEnvelope(env); },
        cancelLocalGroupOutbox: () => { runner.cancelGroupOutbox(); },
      });
      runner.attachMeetingModerator(mod);

      const feed = async (text: string, opts?: { bot?: boolean; quote?: string; msgId?: number }) => {
        const ev: Record<string, unknown> = {
          post_type: 'message',
          message_type: 'group',
          group_id: '900001',
          user_id: opts?.bot ? '200003' : '100001',
          message_id: opts?.msgId ?? ++seq,
          sender: { nickname: opts?.bot ? 'DSH' : 'QA' },
          message: [
            ...(opts?.quote ? [{ type: 'reply', data: { id: opts.quote } }] : []),
            { type: 'text', data: { text } },
          ],
        };
        await runner._handleIncomingEventForTest(ev);
        await new Promise((r) => setTimeout(r, 25));
      };

      try {
        await feed('/自由聊天');
        await feed('DSH，请答A');
        const topicA = guard.getActiveFreeChatTopic('900001')!;
        const lateMsgIdA = ++seq;
        await feed('DSH，请答B');
        const topicB = guard.getActiveFreeChatTopic('900001')!;
        const ambigUntil = guard.getGroupState('900001').dshAmbiguousUntil;
        assert.ok(ambigUntil > Date.now());

        // P2: mixed tags (plain and quoted) must be rejected
        await feed(`mixed ${topicA.dshInviteTag} ${topicB.dshInviteTag}`, { bot: true });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 0);
        await feed(`mixedq ${topicA.dshInviteTag} ${topicB.dshInviteTag}`, { bot: true, quote: topicB.dshInviteMsgId! });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 0);

        // Repeat of current B tag is accepted and must NOT clear ambiguity window
        await feed(`dup ${topicB.dshInviteTag} ${topicB.dshInviteTag}`, { bot: true });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.memberSpeeches.dsh, 1);
        assert.ok(guard.getGroupState('900001').dshAmbiguousUntil > Date.now());

        // P1: start C, deliver late uncorrelated A reply -> must be rejected
        await feed('DSH，请答C');
        const topicC = guard.getActiveFreeChatTopic('900001')!;
        await feed('A的延迟无引用答复', { bot: true, msgId: lateMsgIdA });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.usedSpeeches, 0);
        assert.equal(guard.getActiveFreeChatTopic('900001')!.dshInflightRequestId, topicC.dshInflightRequestId);

        // Valid quoted C reply succeeds
        await feed('C正式答复', { bot: true, quote: topicC.dshInviteMsgId! });
        assert.equal(guard.getActiveFreeChatTopic('900001')!.memberSpeeches.dsh, 1);

        // After ambiguity window expires, plain reply without quote/tag is accepted again
        await feed('DSH，请答D');
        const expiresAfter = guard.getGroupState('900001').dshAmbiguousUntil + 1;
        const plainRes = guard.completeDshFreeChatFromGroupMessage('900001', {
          messageId: 'dsh-plain-after-expiry',
          text: '窗口结束后的普通回复',
          now: expiresAfter,
          nextMemberPicker: () => null,
          minIntervalMs: 0,
          maxIntervalMs: 0,
          globalMaxCallsPer10Min: 20,
          maxConsecutivePasses: 2,
          memberTurnTimeoutMs: 5_000,
          dshWaitTimeoutMs: 30_000,
        });
        assert.equal(plainRes.matched, true);
      } finally {
        mod.dispose();
        runner.stop();
      }
    } finally {
      OneBotWsClient.prototype.connect = origConnect;
      OneBotWsClient.prototype.sendGroupMsg = origSendGroup;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
