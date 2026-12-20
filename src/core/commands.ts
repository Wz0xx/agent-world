import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { AgentAdapter } from './types.ts';
import type { AgentStateStore } from './state.ts';

export interface CommandContext {
  adapter: AgentAdapter;
  stateStore: AgentStateStore;
  isRunning: () => boolean;
  getQueueSize: () => number;
  abortCurrent: (clearQueue?: boolean) => boolean;
  usingQueue?: () => boolean;
  isDesktopDirect?: () => boolean;
  getPrivacyMode?: () => boolean;
  setPrivacyMode?: (enabled: boolean) => void;
  searchMemory?: (query: string) => {
    messages: Array<{ date: string; ts: number; role: string; privacy: number; text: string }>;
    notes: Array<{ path: string; line: number; snippet: string }>;
  };
  readTodayDiary?: () => { path: string; exists: boolean; content: string };
  appendTodayDiary?: (entry: string) => { path: string };
  getMemoryStats?: () => { messageCount: number; privateCount: number; diaryCount: number; roomFileCount: number };
}

export interface CommandOutcome {
  handled: boolean;
  reply?: string;
  followUpPrompt?: string;
  sendFilePath?: string;
}

export function tryHandleCommand(rawText: string, ctx: CommandContext): CommandOutcome {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) return { handled: false };

  const spaceIdx = trimmed.search(/\s/);
  const cmd = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const arg = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

  if (ctx.adapter.id === 'codex' && ctx.isRunning() && ['/new', '/resume', '/cd', '/mode', '/model'].includes(cmd) &&
      (cmd === '/new' || arg)) {
    return { handled: true, reply: '本轮尚未结束，请结束后再切换会话或设置。' };
  }

  switch (cmd) {
    case '/help':
    case '/commands':
    case '/?':
    case '/帮助': {
      const modeHint =
        ctx.adapter.id === 'agy'
          ? '/mode <full|auto|accept-edits|plan> - 切换执行模式（full 免确认，plan 只读规划）'
          : '/mode <ro|write|full> - 切换沙盒模式（read-only / workspace-write / danger-full-access）';
      return {
        handled: true,
        reply: [
          `【${ctx.adapter.name} (${ctx.adapter.id}) 指令列表】`,
          '/help - 查看本指令列表（支持 /帮助、/?）',
          '/status - 查看当前会话、工作目录、模式与队列状态',
          '/new [首句] - 开启新的持久化会话（可附带首句直接发送）',
          '/resume <会话ID> - 绑定到指定的历史会话 ID',
          ctx.adapter.id === 'codex' ? '/stop [clear] - 中断 CLI 或停止等待桌面回复（clear 清空桥接队列）' : '/stop [clear] - 中断当前正在执行的任务（加 clear 同时清空排队）',
          '/cd <路径> - 切换当前工作目录',
          modeHint,
          '/model <模型名> [effort] - 切换模型（Codex 可附带 reasoning effort）',
          '/send <文件路径> - 直接把本机文件发到 QQ',
          ...(ctx.getPrivacyMode ? ['/privacy <on|off> - 开关桌面直连私密模式（支持 /私密 开|关）'] : []),
          ...(ctx.searchMemory ? ['/recall <关键词> - 搜索本地记忆归档与笔记（支持 /记忆）'] : []),
          ...(ctx.readTodayDiary ? ['/diary [内容] - 查看或追加今天的日记（支持 /日记）'] : []),
        ].join('\n'),
      };
    }

    case '/status': {
      const s = ctx.stateStore.get();
      return {
        handled: true,
        reply: [
          `【${ctx.adapter.name} (${ctx.adapter.id}) 状态】`,
          ctx.usingQueue?.() ? '路由模式: Codex 原生队列（已有写入者；沿用桌面模型和权限，需 QQ full 模式）' :
          `路由模式: ${ctx.isDesktopDirect?.() ? '桌面端主对话直连 (aux_pane)' : 'CLI 后台模式'}`,
          ...(ctx.getPrivacyMode
            ? [`私密模式: ${ctx.getPrivacyMode() ? '已开启（主对话只留暗号）' : '已关闭'}`]
            : []),
          ...(ctx.getMemoryStats
            ? [
                (() => {
                  const m = ctx.getMemoryStats();
                  return `记忆库: ${m.messageCount} 条归档 | ${m.roomFileCount} 篇笔记 | ${m.diaryCount} 篇日记`;
                })(),
              ]
            : []),
          `运行状态: ${ctx.isRunning() ? '执行中' : '空闲'} (排队 ${ctx.getQueueSize()} 条)`,
          `会话 ID: ${s.sessionId ?? '(尚未建立，下一条消息自动创建)'}`,
          `工作目录: ${s.cwd}`,
          `模式: ${s.mode}`,
          `模型: ${s.model || '(默认)'}${s.effort ? ` | effort=${s.effort}` : ''}`,
          `更新时间: ${s.updatedAt}`,
        ].join('\n'),
      };
    }

    case '/new': {
      ctx.stateStore.resetSession();
      if (arg) {
        return {
          handled: true,
          reply: '已开启新会话，正在处理你的消息…',
          followUpPrompt: arg,
        };
      }
      return {
        handled: true,
        reply: '已开启新会话。下一条消息会自动创建新的持久化会话。',
      };
    }

    case '/resume': {
      if (!arg) {
        return { handled: true, reply: '用法: /resume <会话ID>' };
      }
      const next = ctx.stateStore.update({ sessionId: arg });
      return {
        handled: true,
        reply: `已绑定会话 ID: ${next.sessionId}`,
      };
    }

    case '/stop': {
      const clearQueue = arg.toLowerCase() === 'clear';
      const queued = ctx.usingQueue?.();
      const aborted = ctx.abortCurrent(clearQueue);
      if (queued && aborted) return { handled: true, reply: '正在停止等待并尝试撤回本条排队消息。桌面已开始的任务请在桌面停止。' };
      if (!aborted && !clearQueue) {
        return { handled: true, reply: '当前没有正在运行的任务。' };
      }
      return {
        handled: true,
        reply: clearQueue ? '已中断当前任务并清空排队消息。' : '已发送中断信号给当前任务。',
      };
    }

    case '/cd': {
      if (!arg) {
        return { handled: true, reply: `当前工作目录: ${ctx.stateStore.get().cwd}\n用法: /cd <目录路径>` };
      }
      const currentCwd = ctx.stateStore.get().cwd;
      const target = isAbsolute(arg) ? arg : resolve(currentCwd, arg);
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        return { handled: true, reply: `目录不存在或不是文件夹: ${target}` };
      }
      const next = ctx.stateStore.update({ cwd: target });
      return { handled: true, reply: `工作目录已切换为: ${next.cwd}` };
    }

    case '/mode': {
      if (!arg) {
        return { handled: true, reply: `当前模式: ${ctx.stateStore.get().mode}\n用法: /mode <模式>` };
      }
      const normalized = ctx.adapter.normalizeMode(arg);
      if (!normalized.ok) {
        return { handled: true, reply: normalized.error };
      }
      const next = ctx.stateStore.update({ mode: normalized.value });
      return { handled: true, reply: `模式已切换为: ${next.mode}` };
    }

    case '/model': {
      if (!arg) {
        const s = ctx.stateStore.get();
        return {
          handled: true,
          reply: `当前模型: ${s.model || '(默认)'}${s.effort ? ` | effort=${s.effort}` : ''}\n用法: /model <模型名> [effort]`,
        };
      }
      const parts = arg.split(/\s+/).filter(Boolean);
      const model = parts[0]!;
      const effort = parts[1];
      const next = ctx.stateStore.update({
        model,
        ...(effort !== undefined ? { effort } : {}),
      });
      return {
        handled: true,
        reply: `模型已切换为: ${next.model}${next.effort ? ` (effort=${next.effort})` : ''}`,
      };
    }

    case '/send': {
      if (!arg) {
        return { handled: true, reply: '用法: /send <本机文件路径>' };
      }
      const currentCwd = ctx.stateStore.get().cwd;
      const target = isAbsolute(arg) ? arg : resolve(currentCwd, arg);
      if (!existsSync(target) || !statSync(target).isFile()) {
        return { handled: true, reply: `文件不存在或不是普通文件: ${target}` };
      }
      return {
        handled: true,
        sendFilePath: target,
      };
    }

    case '/privacy':
    case '/私密': {
      if (!ctx.getPrivacyMode || !ctx.setPrivacyMode) {
        return { handled: true, reply: '当前 Agent 不支持桌面直连私密模式。' };
      }
      if (!arg) {
        return {
          handled: true,
          reply: `当前私密模式: ${ctx.getPrivacyMode() ? '已开启' : '已关闭'}\n用法: /privacy on | /privacy off（或 /私密 开 | /私密 关）`,
        };
      }
      const lower = arg.toLowerCase();
      if (lower === 'on' || lower === '1' || lower === 'true' || lower === '开' || lower === '开启') {
        ctx.setPrivacyMode(true);
        return {
          handled: true,
          reply: '🔒 私密模式已开启：接下来的 QQ 私聊正文会藏进本地文件，回复仅通过 qq_reply 发回，AGY 主对话界面只留简短暗号。',
        };
      }
      if (lower === 'off' || lower === '0' || lower === 'false' || lower === '关' || lower === '关闭') {
        ctx.setPrivacyMode(false);
        return {
          handled: true,
          reply: '🔓 私密模式已关闭：已恢复普通桌面直连显示。',
        };
      }
      return {
        handled: true,
        reply: '用法: /privacy on | /privacy off（或 /私密 开 | /私密 关）',
      };
    }

    case '/recall':
    case '/记忆': {
      if (!ctx.searchMemory) {
        return { handled: true, reply: '当前 Agent 未启用记忆检索。' };
      }
      if (!arg) {
        return { handled: true, reply: '用法: /recall <关键词>（或 /记忆 <关键词>）' };
      }
      const res = ctx.searchMemory(arg);
      if (res.notes.length === 0 && res.messages.length === 0) {
        return { handled: true, reply: `没有搜到与「${arg}」相关的记忆。` };
      }
      const lines: string[] = [`【记忆检索: ${arg}】`];
      if (res.notes.length > 0) {
        lines.push('笔记命中:');
        for (const n of res.notes.slice(0, 5)) {
          lines.push(`- ${n.path}:${n.line} | ${n.snippet}`);
        }
      }
      if (res.messages.length > 0) {
        lines.push('对话归档:');
        for (const m of res.messages.slice(0, 5)) {
          const priv = m.privacy ? '[私密]' : '';
          const preview = m.text.replace(/\s+/g, ' ').slice(0, 90);
          lines.push(`- [${m.date}] ${m.role}${priv}: ${preview}`);
        }
      }
      return { handled: true, reply: lines.join('\n') };
    }

    case '/diary':
    case '/日记': {
      if (!ctx.readTodayDiary || !ctx.appendTodayDiary) {
        return { handled: true, reply: '当前 Agent 未启用日记功能。' };
      }
      if (!arg) {
        const d = ctx.readTodayDiary();
        if (!d.exists || !d.content.trim()) {
          return { handled: true, reply: '今天还没有写日记哦，发 /diary <内容> 可以记一笔。' };
        }
        const trimmedContent = d.content.trim();
        const preview = trimmedContent.length > 1400 ? `${trimmedContent.slice(0, 1400)}…` : trimmedContent;
        return { handled: true, reply: preview };
      }
      ctx.appendTodayDiary(arg);
      return { handled: true, reply: '已记入今天日记。' };
    }

    default:
      return { handled: false };
  }
}
