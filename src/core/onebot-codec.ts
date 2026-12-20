import type { NormalizedMessage, OneBotSegment } from './types.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const CQ_REGEX = /\[CQ:([a-zA-Z0-9_.-]+)(?:,([^\]]*))?\]/g;

export function escapeOutgoingText(value: unknown): string {
  return String(value ?? '').replace(/\[CQ:/gi, '[CQ：');
}

function cqUnescape(text: string): string {
  return text.replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
}

function cqUnescapeParam(text: string): string {
  return cqUnescape(text.replaceAll('&#44;', ','));
}

function parseCQParams(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (!raw) return params;
  for (const pair of raw.split(',')) {
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    params[pair.slice(0, eq)] = cqUnescapeParam(pair.slice(eq + 1));
  }
  return params;
}

function segmentFromCq(type: string, data: Record<string, string>): OneBotSegment {
  switch (type) {
    case 'text':
      return { type: 'text', data: { text: data.text ?? '' } };
    case 'face':
      return { type: 'face', data: { id: String(data.id ?? '0') } };
    case 'at': {
      if (data.qq === 'all') return { type: 'at', data: { qq: 'all' } };
      const qq = Number(data.qq);
      if (Number.isFinite(qq) && qq > 0) {
        return { type: 'at', data: { qq: String(qq), ...(data.name ? { name: data.name } : {}) } };
      }
      return { type, data };
    }
    case 'reply':
      return { type: 'reply', data: { id: String(data.id ?? '0') } };
    case 'image': {
      const out: Record<string, unknown> = { file: data.file ?? data.url ?? '' };
      if (data.url !== undefined) out.url = data.url;
      if (data.summary !== undefined) out.summary = data.summary;
      return { type: 'image', data: out };
    }
    default:
      return { type, data };
  }
}

export function parseSegments(input: string): OneBotSegment[] {
  const out: OneBotSegment[] = [];
  let lastIndex = 0;
  for (const match of input.matchAll(CQ_REGEX)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      out.push({ type: 'text', data: { text: cqUnescape(input.slice(lastIndex, index)) } });
    }
    out.push(segmentFromCq(match[1]!, parseCQParams(match[2] ?? '')));
    lastIndex = index + match[0].length;
  }
  if (lastIndex < input.length) {
    out.push({ type: 'text', data: { text: cqUnescape(input.slice(lastIndex)) } });
  }
  return out;
}

export function toSegmentArray(message: Loose): OneBotSegment[] {
  if (Array.isArray(message)) return message;
  if (typeof message === 'string') {
    try {
      return parseSegments(message);
    } catch {
      return [];
    }
  }
  if (message && typeof message === 'object') return [message];
  return [];
}

export function segmentsToText(message: Loose): string {
  const list = toSegmentArray(message);
  const out: string[] = [];
  for (const seg of list) {
    const d: Loose = seg?.data ?? {};
    switch (seg?.type) {
      case 'text':
        out.push(String(d.text ?? ''));
        break;
      case 'at':
        out.push(d.qq === 'all' ? '@全体成员' : `@${d.qq ?? ''}`);
        break;
      case 'face':
        out.push(`[表情${d.id ?? ''}]`);
        break;
      case 'mface':
        out.push(`[表情${d.summary ? `:${d.summary}` : ''}]`);
        break;
      case 'image':
        out.push('[图片]');
        break;
      case 'record':
        out.push('[语音]');
        break;
      case 'video':
        out.push('[视频]');
        break;
      case 'file':
        out.push(`[文件${d.name ?? d.file ?? ''}]`);
        break;
      case 'reply':
        out.push(d.id != null ? `[引用消息 id=${String(d.id)}]` : '[引用消息]');
        break;
      case 'json':
        out.push('[卡片消息]');
        break;
      case 'forward':
        out.push('[转发消息]');
        break;
      default:
        out.push(`[${seg?.type ?? '未知'}]`);
        break;
    }
  }
  return out.join('').trim();
}

export function normalizeMessageEvent(event: Loose): NormalizedMessage | null {
  if (event?.post_type !== 'message') return null;
  const messageType = event?.message_type;
  if (messageType !== 'group' && messageType !== 'private') return null;
  const sender = event?.sender && typeof event.sender === 'object' ? event.sender : {};
  const segments = toSegmentArray(event?.message ?? event?.raw_message ?? '');
  return {
    kind: messageType,
    groupId: messageType === 'group' ? String(event?.group_id ?? '') : null,
    userId: String(event?.user_id ?? sender.user_id ?? ''),
    messageId: String(event?.message_id ?? ''),
    selfId: String(event?.self_id ?? ''),
    time: Number(event?.time ?? 0),
    rawMessage: String(event?.raw_message ?? ''),
    text: segmentsToText(segments),
    segments,
    sender: {
      userId: String(sender.user_id ?? event?.user_id ?? ''),
      nickname: String(sender.nickname ?? ''),
      card: sender.card != null ? String(sender.card) : null,
      role: sender.role != null ? String(sender.role) : null,
    },
  };
}

export function extractImageSegments(segments: OneBotSegment[]): Array<{ file?: string; url?: string }> {
  const out: Array<{ file?: string; url?: string }> = [];
  for (const seg of segments) {
    if (seg?.type !== 'image') continue;
    const d = seg.data ?? {};
    const file = typeof d.file === 'string' && d.file.trim() ? d.file.trim() : undefined;
    const url = typeof d.url === 'string' && d.url.trim() ? d.url.trim() : undefined;
    if (file || url) {
      out.push({ ...(file ? { file } : {}), ...(url ? { url } : {}) });
    }
  }
  return out;
}

export function extractReplyId(segments: OneBotSegment[]): string | null {
  for (const seg of segments) {
    if (seg?.type === 'reply' && seg.data?.id != null) {
      const id = String(seg.data.id).trim();
      if (id) return id;
    }
  }
  return null;
}

export function buildPrivateTextSegments(text: string): OneBotSegment[] {
  return [{ type: 'text', data: { text: escapeOutgoingText(text) } }];
}
