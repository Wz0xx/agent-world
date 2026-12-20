import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../core/types.ts';
import { readPrivateDraft } from '../drafts.ts';
import type { DeliveryEnvelope, MeetingDispatchContext, MeetingDispatchResult, MeetingMemberAdapter } from '../types.ts';

export function createDshMemberAdapter(options: {
  appConfig: AppConfig;
  sendGroupEnvelope: (envelope: DeliveryEnvelope) => Promise<void>;
  pollIntervalMs?: number;
}): MeetingMemberAdapter {
  const { appConfig, sendGroupEnvelope } = options;
  const pollIntervalMs = options.pollIntervalMs ?? 1_500;
  const activeTimers = new Map<string, ReturnType<typeof setInterval>>();

  function stopPoller(requestId: string): void {
    const t = activeTimers.get(requestId);
    if (t) {
      clearInterval(t);
      activeTimers.delete(requestId);
    }
  }

  return {
    id: 'dsh',
    name: appConfig.meeting?.members.dsh.name || '岸',

    isAvailable(): boolean {
      const dsh = appConfig.meeting?.members.dsh;
      return Boolean(dsh && dsh.enabled && dsh.qq.trim());
    },

    abortRequest(requestId: string): void {
      stopPoller(requestId);
    },

    async dispatch(ctx: MeetingDispatchContext): Promise<MeetingDispatchResult> {
      const dsh = appConfig.meeting?.members.dsh;
      if (!dsh || !dsh.enabled || !dsh.qq.trim()) {
        return {};
      }

      if (ctx.mode === 'blind') {
        const draftPath = ctx.draftPath ?? '';
        const text = [
          `【共享会议室 · 第${ctx.round}轮盲答 | 会议 ${ctx.meetingId}】`,
          `议题：${ctx.topic ?? '(未指定)'}`,
          `请独立思考后，把完整方案写入你的专属草稿文件：${draftPath}`,
          '写完后在群里只回一句“已交稿”即可，不要在公开前剧透正文。',
        ].join('\n');

        await sendGroupEnvelope({
          targetKind: 'group',
          targetId: ctx.groupId,
          text,
          source: 'group-moderator',
          requestId: ctx.requestId,
          ...(ctx.meetingId ? { meetingId: ctx.meetingId } : {}),
          generation: ctx.generation,
          atQQ: dsh.qq.trim(),
        });

        ctx.onAsyncClaimed?.();

        if (!draftPath) return { asyncPending: true };

        const checkOnce = async () => {
          if (ctx.signal.aborted) {
            stopPoller(ctx.requestId);
            return;
          }
          const content = readPrivateDraft(draftPath);
          if (content) {
            stopPoller(ctx.requestId);
            await ctx.onReply(content);
          }
        };

        const timer = setInterval(() => {
          void checkOnce().catch((err) => {
            stopPoller(ctx.requestId);
            void ctx.onError(err instanceof Error ? err : new Error(String(err)));
          });
        }, pollIntervalMs);
        timer.unref?.();
        activeTimers.set(ctx.requestId, timer);

        ctx.signal.addEventListener(
          'abort',
          () => {
            stopPoller(ctx.requestId);
          },
          { once: true },
        );

        return { asyncPending: true };
      }

      if (ctx.mode === 'debate') {
        const text = [
          `【共享会议室 · 第${ctx.round}轮自由辩论 | 会议 ${ctx.meetingId}】`,
          `议题：${ctx.topic ?? '(未指定)'}`,
          ctx.sharedRevealPath ? `第1轮盲答汇总已公开：${ctx.sharedRevealPath}` : '',
          ctx.prompt,
          '请直接发表你的点评、补充或反驳（保持代码只读）。',
        ]
          .filter(Boolean)
          .join('\n');

        await sendGroupEnvelope({
          targetKind: 'group',
          targetId: ctx.groupId,
          text,
          source: 'group-moderator',
          requestId: ctx.requestId,
          ...(ctx.meetingId ? { meetingId: ctx.meetingId } : {}),
          generation: ctx.generation,
          atQQ: dsh.qq.trim(),
        });
        return {};
      }

      if (ctx.mode === 'freechat') {
        const inviteTag = `[#fc-${randomUUID().slice(0, 8)}]`;
        const tail = (ctx.recentContext ?? []).slice(-4).map((e) => `${e.senderName}: ${e.text}`).join('\n');
        const text = [
          `【自由聊天 · 接话邀请 ${inviteTag}】`,
          tail ? tail : '',
          '想接梗、吐槽或补刀就自然回一两句；没新话想说也可以保持安静。',
        ]
          .filter(Boolean)
          .join('\n');

        await sendGroupEnvelope({
          targetKind: 'group',
          targetId: ctx.groupId,
          text,
          source: 'group-moderator',
          requestId: ctx.requestId,
          generation: ctx.generation,
          atQQ: dsh.qq.trim(),
          inviteTag,
        });
        ctx.onAsyncClaimed?.();
        return { asyncPending: true };
      }

      // Daily mode: DSH triggers natively from Owner's @岸 in the group, never via bot re-mention.
      return {};
    },
  };
}
