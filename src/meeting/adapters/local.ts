import type { InboundImage } from '../../core/types.ts';
import type { LocalMemberId, MeetingDispatchContext, MeetingDispatchResult, MeetingMemberAdapter } from '../types.ts';

export interface LocalRunnerHandle {
  id: LocalMemberId;
  name: string;
  enqueueMeetingTurn(item: {
    kind: 'group';
    requestId: string;
    meetingId: string | null;
    groupId: string;
    round: number;
    mode: 'daily' | 'blind' | 'debate' | 'freechat';
    prompt: string;
    images: InboundImage[];
    signal: AbortSignal;
    generation: number;
    onAsyncClaimed?: () => void;
    onReply: (reply: string) => Promise<void>;
    onError: (err: Error) => Promise<void>;
  }): void;
}

export function buildLocalMemberPrompt(memberId: LocalMemberId, ctx: MeetingDispatchContext): string {
  const isAgy = memberId === 'agy';

  if (ctx.mode === 'blind') {
    const lines = [
      `[共享会议室 · 第${ctx.round}轮盲答 | 群: ${ctx.groupId} | 会议ID: ${ctx.meetingId} | 请求ID: ${ctx.requestId}]`,
      `议题：${ctx.topic ?? '(未指定)'}`,
      '',
      '【本轮严格规则】',
      '1. 本轮为「独立盲答」，请独立思考并给出你的方案/意见，不要读取其他成员草稿或共享会议室。',
      '2. 讨论阶段对业务代码保持只读，不要修改任何代码文件；严禁泄露私人聊天或私密记忆。',
      `3. 若你直接返回文本，主持人会自动将你的内容保存到专属私有草稿 (${ctx.draftPath ?? ''}) 并等待收齐后统一公开。`,
    ];
    if (isAgy) {
      lines.push(
        `4. 若在桌面主对话直连处理本条，请调用 qq_reply(target="draft", requestId="${ctx.requestId}", text="你的完整独立意见") 提交盲答草稿，切勿用默认 private 模式或直接发群。`,
      );
    }
    return lines.join('\n');
  }

  if (ctx.mode === 'debate') {
    const lines = [
      `[共享会议室 · 第${ctx.round}轮自由辩论 | 群: ${ctx.groupId} | 会议ID: ${ctx.meetingId} | 请求ID: ${ctx.requestId}]`,
      `议题：${ctx.topic ?? '(未指定)'}`,
      ctx.sharedRevealPath ? `第1轮盲答汇总文件：${ctx.sharedRevealPath}` : '',
      '',
      ctx.prompt,
      '',
      '【本轮规则】',
      '1. 可阅读已公开的盲答汇总并自由点评、反驳或补充（不强求假共识，保留真实分歧）。',
      '2. 讨论阶段保持代码只读；不要使用 @ 提及他人；严禁泄露私聊与私密记忆。',
    ].filter(Boolean);
    if (isAgy) {
      lines.push(
        `3. 若在桌面主对话直连处理本条，请调用 qq_reply(target="group", requestId="${ctx.requestId}", text="你的发言") 发到四人群。`,
      );
    }
    return lines.join('\n');
  }

  if (ctx.mode === 'freechat') {
    const contextLines = (ctx.recentContext ?? []).map((e) => `${e.senderName}: ${e.text}`);
    const lines = [
      `[四人群自由聊天 | 群: ${ctx.groupId} | 请求ID: ${ctx.requestId}]`,
      contextLines.length > 0 ? `【最近群聊】\n${contextLines.join('\n')}` : '',
      ctx.prompt ? `\n${ctx.prompt}` : '',
      '',
      '【自由聊天规则】',
      '1. 自然接茬、吐槽或补刀即可，尽量 1–3 句短话，别写长篇大论。',
      '2. 如果觉得当前没必要接话或只是想附和，直接只回复 [PASS]（不发群，保持安静）。',
      '3. 不要使用 @ 提及群内其他机器人；严禁泄露私聊内容或私密记忆；闲聊不自动写进长期记忆；代码保持只读。',
    ].filter(Boolean);
    if (isAgy) {
      lines.push(
        `4. 若在桌面主对话直连处理本条，请调用 qq_reply(target="group", requestId="${ctx.requestId}", text="你的短回复或 [PASS]")。`,
      );
    }
    return lines.join('\n');
  }

  // daily mode
  const lines = [
    `[QQ群聊 | 群: ${ctx.groupId} | 请求ID: ${ctx.requestId}]`,
    ctx.prompt,
    '',
    '【群聊规则】自然简短回复即可；不要使用 @ 提及群内其他机器人；严禁泄露私聊内容或私密记忆。',
  ];
  if (isAgy) {
    lines.push(
      `若在桌面主对话直连处理本条，请调用 qq_reply(target="group", requestId="${ctx.requestId}", text="你的群聊回复") 发回四人群（切勿不带 target 误发私聊）。`,
    );
  }
  return lines.join('\n');
}

export function createLocalMemberAdapter(options: {
  runner: LocalRunnerHandle;
  displayName: string;
}): MeetingMemberAdapter {
  const { runner, displayName } = options;

  return {
    id: runner.id,
    name: displayName,

    isAvailable(): boolean {
      return true;
    },

    async dispatch(ctx: MeetingDispatchContext): Promise<MeetingDispatchResult> {
      const prompt = buildLocalMemberPrompt(runner.id, ctx);
      runner.enqueueMeetingTurn({
        kind: 'group',
        requestId: ctx.requestId,
        meetingId: ctx.meetingId,
        groupId: ctx.groupId,
        round: ctx.round,
        mode: ctx.mode,
        prompt,
        images: ctx.images,
        signal: ctx.signal,
        generation: ctx.generation,
        ...(ctx.onAsyncClaimed ? { onAsyncClaimed: ctx.onAsyncClaimed } : {}),
        onReply: ctx.onReply,
        onError: ctx.onError,
      });
      return { asyncPending: true };
    },
  };
}
