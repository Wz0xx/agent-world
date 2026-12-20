import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type {
  AgentAdapter,
  AgentId,
  AppConfig,
  InboundImage,
  NormalizedMessage,
} from './types.ts';
import { AgentStateStore } from './state.ts';
import {
  drainOutboxRequests,
  enqueueDesktopInbox,
  getRelayDir,
  hasDesktopInboxItem,
  isDesktopDirectActive,
  isPrivacyModeEnabled,
  removeDesktopInboxItem,
  setPrivacyMode,
  writePrivateMessageFile,
} from './relay.ts';
import { OneBotApiError, OneBotTimeoutError, OneBotWsClient } from './onebot-ws.ts';
import {
  buildPrivateTextSegments,
  extractImageSegments,
  extractReplyId,
  normalizeMessageEvent,
  segmentsToText,
} from './onebot-codec.ts';
import {
  buildGroupTextSegments,
  isWhitelistedGroupMessage,
  validateDeliveryEnvelope,
} from '../meeting/router.ts';
import type { DeliveryEnvelope } from '../meeting/types.ts';
import type { MeetingModerator } from '../meeting/moderator.ts';
import { createBatcher } from './batch.ts';
import { createOutbox, extractMediaDirectives, splitReplyChunks } from './outbox.ts';
import { downloadInboundImages } from './images.ts';
import { tryHandleCommand } from './commands.ts';
import {
  appendArchiveMessage,
  appendDiary,
  ensureWorldRoom,
  formatLocalDate,
  getMemoryStats,
  readRoomFile,
  searchMemory,
} from './memory.ts';

function recentIds(limit: number) {
  const ids = new Set<string>();
  return {
    add(id: string): boolean {
      if (!id) return true;
      if (ids.has(id)) return false;
      ids.add(id);
      if (ids.size > limit) {
        const oldest = ids.values().next().value;
        if (oldest !== undefined) ids.delete(oldest);
      }
      return true;
    },
  };
}

function formatLocalTime(ms = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function truncateText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const chars = Array.from(trimmed);
  if (chars.length <= limit) return trimmed;
  return `${chars.slice(0, limit).join('')}…（后略 ${chars.length - limit} 字）`;
}

export function isAuthorizedMessage(
  msg: NormalizedMessage,
  ownerQQ: string,
  allowGroups: boolean,
  allowedGroupId?: string,
): boolean {
  if (!ownerQQ) return false;
  if (msg.kind === 'private') return msg.userId === ownerQQ;
  if (msg.kind === 'group') {
    if (msg.userId !== ownerQQ) return false;
    if (allowGroups) return true;
    return Boolean(allowedGroupId && msg.groupId === allowedGroupId);
  }
  return false;
}

type QueuedTurnItem =
  | {
      kind: 'private';
      text: string;
      images: InboundImage[];
      quotedText: string | null;
      receivedAt: number;
    }
  | {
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
    };

export function createAgentRunner(options: {
  id: AgentId;
  baseDir: string;
  appConfig: AppConfig;
  adapter: AgentAdapter;
  wsUrl: string;
  accessToken?: string;
  allowGroups: boolean;
  defaults: { cwd: string; mode: string; model: string; effort: string };
}) {
  const { id, baseDir, appConfig, adapter } = options;
  const stateStore = new AgentStateStore({
    agentId: id,
    baseDir,
    defaults: {
      sessionId: null,
      cwd: options.defaults.cwd,
      mode: options.defaults.mode,
      model: options.defaults.model,
      effort: options.defaults.effort,
    },
  });

  const ws = new OneBotWsClient({
    url: options.wsUrl,
    ...(options.accessToken ? { accessToken: options.accessToken } : {}),
  });

  const seenMsgIds = recentIds(500);
  const recentOutbound = new Map<string, number>();
  const relayDir = getRelayDir(baseDir, id);
  try {
    ensureWorldRoom(baseDir, id);
  } catch (err) {
    console.warn(`[${id}] ensureWorldRoom failed:`, err instanceof Error ? err.message : String(err));
  }
  const safeArchive = (entry: Parameters<typeof appendArchiveMessage>[2]) => {
    try {
      appendArchiveMessage(baseDir, id, entry);
    } catch (err) {
      console.warn(`[${id}] archive write failed:`, err instanceof Error ? err.message : String(err));
    }
  };
  let selfId = '';
  let running = false;
  let queueActive = false;
  const queuePreferred = (sessionId: string | null) => adapter.usesQueue?.(sessionId) ?? false;
  let activeAbort: AbortController | null = null;
  let outboxRelayTimer: ReturnType<typeof setInterval> | null = null;
  let drainingRelay = false;
  let meetingModerator: MeetingModerator | null = null;
  const turnQueue: QueuedTurnItem[] = [];

  const getEnvelopePolicy = () => ({
    ownerQQ: appConfig.ownerQQ,
    meetingEnabled: Boolean(appConfig.meeting?.enabled),
    meetingGroupId: appConfig.meeting?.groupId?.trim() ?? '',
    ...(meetingModerator
      ? {
          canDeliver: (reqId: string, gen?: number) => meetingModerator!.canDeliver(reqId, gen),
          isGenerationCurrent: (gen: number) => meetingModerator!.isGenerationCurrent(gen),
        }
      : {}),
  });

  const outbox = createOutbox<DeliveryEnvelope>({
    file: join(stateStore.stateDir, 'outbox.json'),
    retryable: (err) => !(err instanceof OneBotTimeoutError || err instanceof OneBotApiError),
    stillAllowed: (item) => validateDeliveryEnvelope(item, getEnvelopePolicy()).ok,
    send: async (item) => {
      const check = validateDeliveryEnvelope(item, getEnvelopePolicy());
      if (!check.ok) {
        throw new OneBotApiError({ status: 'failed', retcode: -1, wording: `envelope blocked: ${check.reason}` });
      }
      if (item.targetKind === 'private') {
        await ws.sendPrivateMsg(item.targetId, buildPrivateTextSegments(item.text));
      } else {
        const sent = await ws.sendGroupMsg(item.targetId, buildGroupTextSegments(item.text, item.atQQ));
        if (item.atQQ && item.requestId && meetingModerator) {
          meetingModerator.recordDshInviteSent(
            item.targetId,
            item.requestId,
            sent?.message_id ?? null,
            item.inviteTag ?? null,
            item.generation,
          );
        }
      }
    },
    dropped: (item, reason, err) => {
      console.error(
        `[${id}] outbox dropped (${reason}, target=${item.targetKind}:${item.targetId}):`,
        err instanceof Error ? err.message : '',
        item.text.slice(0, 60),
      );
    },
  });

  async function sendReplyText(userId: string, rawText: string, source: 'private-turn' | 'private-cmd' | 'private-qq-reply' = 'private-turn'): Promise<void> {
    const parsed = extractMediaDirectives(rawText);
    const chunks = splitReplyChunks(parsed.text, appConfig.maxOutboundChunkChars);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const now = Date.now();
      const last = recentOutbound.get(chunk);
      if (last && now - last < 2_000) continue;
      recentOutbound.set(chunk, now);
      if (recentOutbound.size > 200) {
        const first = recentOutbound.keys().next().value;
        if (first !== undefined) recentOutbound.delete(first);
      }
      await outbox.send({
        targetKind: 'private',
        targetId: userId,
        text: chunk,
        source,
      });
      if (i < chunks.length - 1 && appConfig.splitPauseMs > 0) {
        await new Promise((r) => setTimeout(r, appConfig.splitPauseMs));
      }
    }

    const currentCwd = stateStore.get().cwd;
    for (const imgPath of parsed.images) {
      const resolved = /^(https?:\/\/|base64:\/\/)/i.test(imgPath)
        ? imgPath
        : (isAbsolute(imgPath) ? imgPath : resolve(currentCwd, imgPath));
      try {
        await ws.sendPrivateImage(userId, resolved);
        console.log(`[${id}] sent image to QQ: ${basename(resolved)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[${id}] image send failed (${resolved}):`, msg);
        await outbox.send({
          targetKind: 'private',
          targetId: userId,
          text: `（图片发送失败: ${basename(resolved)} - ${msg}）`,
          source,
        });
      }
    }

    for (const filePath of parsed.files) {
      const resolved = isAbsolute(filePath) ? filePath : resolve(currentCwd, filePath);
      try {
        await ws.uploadPrivateFile(userId, resolved);
        console.log(`[${id}] uploaded file to QQ: ${basename(resolved)}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[${id}] file upload failed (${resolved}):`, msg);
        await outbox.send({
          targetKind: 'private',
          targetId: userId,
          text: `（文件发送失败: ${basename(resolved)} - ${msg}）`,
          source,
        });
      }
    }
  }

  async function sendGroupEnvelope(envelope: DeliveryEnvelope): Promise<void> {
    const check = validateDeliveryEnvelope(envelope, getEnvelopePolicy());
    if (!check.ok) {
      console.warn(`[${id}] blocked group envelope (${check.reason})`);
      return;
    }
    const parsed = extractMediaDirectives(envelope.text);
    const chunks = splitReplyChunks(parsed.text, appConfig.maxOutboundChunkChars);
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      const chunkEnvelope: DeliveryEnvelope = {
        ...envelope,
        text: chunk,
        ...(i > 0 ? { atQQ: undefined, inviteTag: undefined } : {}),
      };
      const chunkCheck = validateDeliveryEnvelope(chunkEnvelope, getEnvelopePolicy());
      if (!chunkCheck.ok) {
        console.warn(`[${id}] stopped remaining group chunk (${chunkCheck.reason})`);
        break;
      }
      await outbox.send(chunkEnvelope);
      if (i < chunks.length - 1 && appConfig.splitPauseMs > 0) {
        await new Promise((r) => setTimeout(r, appConfig.splitPauseMs));
      }
    }
  }

  async function processQueue(): Promise<void> {
    if (running || turnQueue.length === 0) return;
    running = true;
    try {
      while (turnQueue.length > 0) {
        const head = turnQueue[0]!;
        if (head.kind === 'group') {
          turnQueue.shift();
          if (head.signal.aborted) continue;

          const controller = new AbortController();
          activeAbort = controller;
          const onExternalAbort = () => controller.abort();
          head.signal.addEventListener('abort', onExternalAbort, { once: true });

          const currentState = stateStore.get();
          const nowTs = Date.now();
          let archivedGroupInbound = false;

          try {
            if (isDesktopDirectActive(relayDir) && !queuePreferred(currentState.sessionId)) {
              const itemId = randomUUID();
              safeArchive({
                ts: nowTs,
                role: 'user',
                channel: 'qq-group',
                privacy: 0,
                sessionId: currentState.sessionId ?? '',
                text: head.prompt,
                meta: { groupId: head.groupId, requestId: head.requestId, mode: head.mode },
              });
              archivedGroupInbound = true;
              enqueueDesktopInbox(relayDir, {
                id: itemId,
                receivedAt: nowTs,
                prompt: head.prompt,
                images: head.images.map((i) => i.localPath),
                channel: head.mode === 'daily' ? 'group' : 'meeting',
                requestId: head.requestId,
              });
              console.log(`[${id}] routed group turn to Desktop main conversation (req=${head.requestId})`);

              const deadline = Date.now() + 12_000;
              let claimed = false;
              while (!controller.signal.aborted && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 300));
                if (!hasDesktopInboxItem(relayDir, itemId)) {
                  claimed = true;
                  break;
                }
              }
              if (claimed) {
                head.onAsyncClaimed?.();
                continue;
              }
              removeDesktopInboxItem(relayDir, itemId);
              if (controller.signal.aborted) continue;
              console.log(`[${id}] Desktop group relay unclaimed after 12s, falling back to CLI`);
            }

            if (!archivedGroupInbound) {
              safeArchive({
                ts: nowTs,
                role: 'user',
                channel: 'qq-group',
                privacy: 0,
                sessionId: currentState.sessionId ?? '',
                text: head.prompt,
                meta: { groupId: head.groupId, requestId: head.requestId, mode: head.mode },
              });
            }

            if (controller.signal.aborted || (meetingModerator && !meetingModerator.canDeliver(head.requestId, head.generation))) {
              continue;
            }
            queueActive = queuePreferred(currentState.sessionId);
            const result = await adapter.runTurn({
              prompt: head.prompt,
              images: head.images,
              state: currentState,
              signal: controller.signal,
              onRoute: (route) => {
                queueActive = route === 'queue';
                console.log(`[${id}] group route=${route}`);
              },
            });
            if (result.sessionId && result.sessionId !== currentState.sessionId) {
              stateStore.update({ sessionId: result.sessionId });
            }
            const reply = result.reply.trim();
            if (reply) {
              safeArchive({
                ts: Date.now(),
                role: 'assistant',
                channel: 'qq-group',
                privacy: 0,
                sessionId: result.sessionId ?? currentState.sessionId ?? '',
                text: reply,
                meta: { groupId: head.groupId, requestId: head.requestId, mode: head.mode },
              });
              await head.onReply(reply);
            }
          } catch (err) {
            await head.onError(err instanceof Error ? err : new Error(String(err)));
          } finally {
            head.signal.removeEventListener('abort', onExternalAbort);
            queueActive = false;
            activeAbort = null;
          }
          continue;
        }

        let privateCount = 0;
        while (privateCount < turnQueue.length && turnQueue[privateCount]!.kind === 'private') {
          privateCount += 1;
        }
        const batch = turnQueue.splice(0, privateCount) as Array<Extract<QueuedTurnItem, { kind: 'private' }>>;
        const images: InboundImage[] = [];
        const parts: string[] = [];
        for (const item of batch) {
          images.push(...item.images);
          const lines: string[] = [];
          if (item.quotedText) lines.push(`[引用内容] ${item.quotedText}`);
          if (item.text) lines.push(item.text);
          if (lines.length > 0) parts.push(lines.join('\n'));
        }

        const promptBody = parts.join('\n\n').trim();
        if (!promptBody && images.length === 0) continue;

        const header = `[QQ私聊 | 时间: ${formatLocalTime(batch[batch.length - 1]!.receivedAt)}]`;
        const fullPrompt = `${header}\n${promptBody || '（用户发送了图片，请查看附件）'}`;

        const controller = new AbortController();
        activeAbort = controller;
        const currentState = stateStore.get();
        const lastReceivedAt = batch[batch.length - 1]!.receivedAt;
        let archivedInbound = false;

        if (isDesktopDirectActive(relayDir) && !queuePreferred(currentState.sessionId)) {
          const itemId = randomUUID();
          const imgNote =
            images.length > 0
              ? `\n\n[附带本地图片，请使用 read_file 工具查看]\n${images.map(i => `- ${i.localPath}`).join('\n')}`
              : '';
          const privacy = isPrivacyModeEnabled(relayDir);
          let desktopPrompt: string;
          if (privacy) {
            const privatePayload = `[QQ私聊 | 时间: ${formatLocalTime(lastReceivedAt)}]\n${promptBody || '（用户发送了图片，请查看附件）'}${imgNote}`;
            const privatePath = writePrivateMessageFile(relayDir, itemId, privatePayload);
            desktopPrompt = `[QQ私聊 | 桌面直连 | 私密模式 | 时间: ${formatLocalTime(lastReceivedAt)}]\n收到新私信，请读取本地文件后仅通过 qq_reply 回复（本界面只保留简短确认，不要输出正文）：\n${privatePath}`;
          } else {
            desktopPrompt = `[QQ私聊 | 桌面直连 | 时间: ${formatLocalTime(lastReceivedAt)}]\n${promptBody || '（用户发送了图片，请查看附件）'}${imgNote}`;
          }
          safeArchive({
            ts: lastReceivedAt,
            role: 'user',
            channel: 'qq-desktop',
            privacy: privacy ? 1 : 0,
            sessionId: currentState.sessionId ?? '',
            text: promptBody || '（图片消息）',
            meta: { images: images.length },
          });
          archivedInbound = true;
          enqueueDesktopInbox(relayDir, {
            id: itemId,
            receivedAt: lastReceivedAt,
            prompt: desktopPrompt,
            images: images.map(i => i.localPath),
          });
          console.log(`[${id}] routed turn to Desktop main conversation (id=${itemId}${privacy ? ', privacy=on' : ''})`);

          const deadline = Date.now() + 12_000;
          let claimed = false;
          while (!controller.signal.aborted && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 300));
            if (!hasDesktopInboxItem(relayDir, itemId)) {
              claimed = true;
              break;
            }
          }
          if (claimed) {
            activeAbort = null;
            continue;
          }
          removeDesktopInboxItem(relayDir, itemId);
          console.log(`[${id}] Desktop relay unclaimed after 12s, falling back to CLI`);
          if (controller.signal.aborted) {
            activeAbort = null;
            continue;
          }
        }

        queueActive = queuePreferred(currentState.sessionId);
        if (!archivedInbound) {
          safeArchive({
            ts: lastReceivedAt,
            role: 'user',
            channel: queueActive ? 'qq-desktop' : 'qq-cli',
            privacy: 0,
            sessionId: currentState.sessionId ?? '',
            text: promptBody || '（图片消息）',
            meta: { images: images.length },
          });
        }
        console.log(`[${id}] turn start (session=${currentState.sessionId ?? 'new'}, images=${images.length})`);
        let slowWarnTimer: ReturnType<typeof setTimeout> | undefined;
        if (appConfig.slowWarnMs > 0) {
          const warnSec = Math.round(appConfig.slowWarnMs / 1000);
          slowWarnTimer = setTimeout(() => {
            if (controller.signal.aborted) return;
            console.log(`[${id}] slow turn warning sent (${warnSec}s)`);
            void sendReplyText(
              appConfig.ownerQQ,
              queueActive ? `⏳ 已等待桌面会话 ${warnSec} 秒。/stop 可停止等待，不会中断桌面正在执行的操作。` :
              `⏳ 本轮任务已等待 ${warnSec} 秒仍在响应中…如果疑似卡住，可随时发送 /stop 中断重试。`,
            );
          }, appConfig.slowWarnMs);
        }
        try {
          const result = await adapter.runTurn({
            prompt: fullPrompt,
            images,
            state: currentState,
            signal: controller.signal,
            onRoute: route => {
              queueActive = route === 'queue';
              console.log(`[codex] route=${route}`);
            },
          });
          if (result.sessionId && result.sessionId !== currentState.sessionId) {
            stateStore.update({ sessionId: result.sessionId });
          }
          const reply = result.reply.trim();
          console.log(`[${id}] turn done (session=${result.sessionId ?? currentState.sessionId ?? 'none'}, replyLen=${reply.length})`);
          if (reply) {
            safeArchive({
              ts: Date.now(),
              role: 'assistant',
              channel: queueActive ? 'qq-desktop' : 'qq-cli',
              privacy: 0,
              sessionId: result.sessionId ?? currentState.sessionId ?? '',
              text: reply,
            });
            await sendReplyText(appConfig.ownerQQ, reply);
          } else {
            await sendReplyText(appConfig.ownerQQ, '（本轮执行完成，但未返回文本内容。）');
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[${id}] turn failed:`, msg);
          await sendReplyText(appConfig.ownerQQ, `执行出错: ${msg}`);
        } finally {
          if (slowWarnTimer) clearTimeout(slowWarnTimer);
          queueActive = false;
          activeAbort = null;
        }
      }
    } finally {
      running = false;
    }
  }

  const batcher = createBatcher<NormalizedMessage>({
    quietMs: () => appConfig.batchQuietMs,
    maxMs: appConfig.batchMaxMs,
    flush: (_key, messages) => {
      void handleFlushedMessages(messages);
    },
  });

  async function handleFlushedMessages(messages: NormalizedMessage[]): Promise<void> {
    const cacheDir = join(baseDir, 'cache', id, 'images');
    for (const msg of messages) {
      let quotedText: string | null = null;
      const replyId = extractReplyId(msg.segments);
      if (replyId) {
        try {
          const quoted = await ws.getMsg(replyId);
          if (quoted?.message !== undefined) {
            quotedText = truncateText(segmentsToText(quoted.message), 300);
          }
        } catch {
          // ignore quoted fetch error
        }
      }

      const imgSegs = extractImageSegments(msg.segments);
      const images = await downloadInboundImages({
        cacheDir,
        messageId: msg.messageId,
        segments: imgSegs,
        ws,
      });

      turnQueue.push({
        kind: 'private',
        text: truncateText(msg.text, appConfig.maxIncomingChars),
        images,
        quotedText,
        receivedAt: msg.time ? msg.time * 1000 : Date.now(),
      });
    }
    void processQueue();
  }

  async function handleIncomingEvent(rawEvent: Record<string, unknown>): Promise<void> {
    const msg = normalizeMessageEvent(rawEvent);
    if (!msg) return;
    if (selfId && msg.userId === selfId) return;
    if (msg.selfId && msg.userId === msg.selfId) return;
    if (!seenMsgIds.add(msg.messageId)) return;

    if (msg.kind === 'group') {
      if (appConfig.meeting?.enabled) {
        if (meetingModerator && isWhitelistedGroupMessage(msg, appConfig)) {
          await meetingModerator.handleGroupMessage(id, msg);
          return;
        }
        console.log(`[${id}] ignored non-whitelisted group message from ${msg.userId} (groupId=${msg.groupId ?? ''})`);
        return;
      }
    }

    if (!isAuthorizedMessage(msg, appConfig.ownerQQ, options.allowGroups, appConfig.meeting?.enabled ? appConfig.meeting.groupId : undefined)) {
      console.log(`[${id}] ignored ${msg.kind} message from ${msg.userId} (ownerQQ=${appConfig.ownerQQ || '(unset)'})`);
      return;
    }

    const cmdOutcome = tryHandleCommand(msg.text, {
      adapter,
      stateStore,
      isRunning: () => running,
      getQueueSize: () => turnQueue.length,
      usingQueue: () => running ? queueActive : queuePreferred(stateStore.get().sessionId),
      isDesktopDirect: () => isDesktopDirectActive(relayDir),
      searchMemory: (query: string) => searchMemory(baseDir, id, { query, limit: 8, includePrivacy: true }),
      readTodayDiary: () => readRoomFile(baseDir, id, `日记/${formatLocalDate()}.md`),
      appendTodayDiary: (entry: string) => appendDiary(baseDir, id, entry),
      getMemoryStats: () => getMemoryStats(baseDir, id),
      ...(id === 'agy'
        ? {
            getPrivacyMode: () => isPrivacyModeEnabled(relayDir),
            setPrivacyMode: (enabled: boolean) => {
              setPrivacyMode(relayDir, enabled);
            },
          }
        : {}),
      abortCurrent: (clearQueue) => {
        if (clearQueue) {
          turnQueue.length = 0;
          batcher.clear();
        }
        if (activeAbort) {
          activeAbort.abort();
          return true;
        }
        return false;
      },
    });

    if (cmdOutcome.handled) {
      console.log(`[${id}] command from ${msg.userId}: ${msg.text.slice(0, 60)}`);
      if (cmdOutcome.reply) {
        await sendReplyText(appConfig.ownerQQ, cmdOutcome.reply);
      }
      if (cmdOutcome.sendFilePath) {
        try {
          await ws.uploadPrivateFile(appConfig.ownerQQ, cmdOutcome.sendFilePath);
          console.log(`[${id}] uploaded file via /send: ${basename(cmdOutcome.sendFilePath)}`);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[${id}] /send upload failed:`, errMsg);
          await sendReplyText(appConfig.ownerQQ, `文件发送失败: ${errMsg}`);
        }
      }
      if (cmdOutcome.followUpPrompt) {
        turnQueue.push({
          kind: 'private',
          text: truncateText(cmdOutcome.followUpPrompt, appConfig.maxIncomingChars),
          images: [],
          quotedText: null,
          receivedAt: Date.now(),
        });
        void processQueue();
      }
      return;
    }

    console.log(`[${id}] queued ${msg.kind} message from ${msg.userId} (len=${msg.text.length})`);
    batcher.add(msg.userId, msg);
  }

  ws.onOpen = () => {
    console.log(`[${id}] OneBot WebSocket connected (${options.wsUrl})`);
    void ws
      .getLoginInfo()
      .then((info) => {
        if (info.user_id) selfId = info.user_id;
        console.log(`[${id}] Logged in as QQ ${info.user_id || '?'} (${info.nickname || 'unknown'})`);
      })
      .catch((err) => {
        console.warn(`[${id}] get_login_info failed:`, err instanceof Error ? err.message : String(err));
      });
  };

  ws.onClose = (info) => {
    console.warn(`[${id}] OneBot WebSocket closed (code=${info.code ?? '?'})`);
  };

  ws.onError = (err) => {
    console.warn(`[${id}] OneBot WebSocket error:`, err.message);
  };

  ws.onEvent = (ev) => {
    void handleIncomingEvent(ev).catch((err) => {
      console.error(`[${id}] event handling error:`, err instanceof Error ? err.message : String(err));
    });
  };

  return {
    id,
    name: adapter.name,
    stateStore,
    attachMeetingModerator(mod: MeetingModerator): void {
      meetingModerator = mod;
    },
    sendGroupEnvelope,
    enqueueMeetingTurn(item: Extract<QueuedTurnItem, { kind: 'group' }>): void {
      turnQueue.push(item);
      void processQueue();
    },
    cancelGroupOutbox(): number {
      return outbox.cancelWhere((item) => item.targetKind === 'group');
    },
    getSelfId(): string {
      return selfId;
    },
    async start(): Promise<void> {
      outbox.start();
      if (!outboxRelayTimer) {
        outboxRelayTimer = setInterval(() => {
          if (drainingRelay || !appConfig.ownerQQ) return;
          drainingRelay = true;
          void (async () => {
            try {
              const items = drainOutboxRequests(relayDir);
              for (const item of items) {
                const target = item.target ?? 'private';
                if (target === 'group') {
                  if (!item.requestId || !meetingModerator) {
                    console.warn(`[${id}] dropped Desktop group qq_reply missing requestId or moderator`);
                    continue;
                  }
                  const res = await meetingModerator.deliverAgentReply(id, item.requestId, item.text);
                  console.log(`[${id}] Desktop group qq_reply req=${item.requestId} delivered=${res.delivered}${res.reason ? ` (${res.reason})` : ''}`);
                  continue;
                }
                if (target === 'draft') {
                  if (!item.requestId || !meetingModerator) {
                    console.warn(`[${id}] dropped Desktop draft qq_reply missing requestId or moderator`);
                    continue;
                  }
                  const res = await meetingModerator.submitBlindDraft(id, item.requestId, item.text);
                  console.log(`[${id}] Desktop draft qq_reply req=${item.requestId} accepted=${res.accepted}${res.reason ? ` (${res.reason})` : ''}`);
                  continue;
                }
                console.log(`[${id}] sent Desktop qq_reply (len=${item.text.length})`);
                safeArchive({
                  ts: item.createdAt || Date.now(),
                  role: 'assistant',
                  channel: 'qq-reply',
                  privacy: isPrivacyModeEnabled(relayDir) ? 1 : 0,
                  sessionId: stateStore.get().sessionId ?? '',
                  text: item.text,
                });
                await sendReplyText(appConfig.ownerQQ, item.text, 'private-qq-reply');
              }
            } catch (err) {
              console.error(`[${id}] outbox relay error:`, err instanceof Error ? err.message : String(err));
            } finally {
              drainingRelay = false;
            }
          })();
        }, 400);
        outboxRelayTimer.unref?.();
      }
      await ws.connect();
    },
    stop(): void {
      if (outboxRelayTimer) {
        clearInterval(outboxRelayTimer);
        outboxRelayTimer = null;
      }
      batcher.clear();
      if (activeAbort) activeAbort.abort();
      outbox.stop();
      ws.close();
    },
    /** Exposed for unit testing inbound routing & security guard without a live socket. */
    _handleIncomingEventForTest: handleIncomingEvent,
    _flushOutboxForTest: () => outbox.flush(),
  };
}
