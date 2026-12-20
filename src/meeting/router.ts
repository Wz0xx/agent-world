import type { AppConfig, MeetingMemberId, NormalizedMessage, OneBotSegment } from '../core/types.ts';
import { escapeOutgoingText } from '../core/onebot-codec.ts';
import type { DeliveryEnvelope } from './types.ts';

export interface EnvelopePolicy {
  ownerQQ: string;
  meetingEnabled: boolean;
  meetingGroupId: string;
  canDeliver?: (requestId: string, generation?: number) => boolean;
  isGenerationCurrent?: (generation: number) => boolean;
}

export function isWhitelistedGroupMessage(msg: NormalizedMessage, config: AppConfig): boolean {
  if (msg.kind !== 'group') return false;
  const meeting = config.meeting;
  if (!meeting || !meeting.enabled || !meeting.groupId.trim()) return false;
  return msg.groupId === meeting.groupId.trim();
}

export function isGroupOwnerMessage(msg: NormalizedMessage, config: AppConfig): boolean {
  return isWhitelistedGroupMessage(msg, config) && Boolean(config.ownerQQ) && msg.userId === config.ownerQQ;
}

export function isKnownBotSender(userId: string, config: AppConfig): MeetingMemberId | null {
  const uid = userId.trim();
  if (!uid) return null;
  const agyQQ = config.meeting?.members.agy.qq || config.agents.agy.qq;
  const codexQQ = config.meeting?.members.codex.qq || config.agents.codex.qq;
  const dshQQ = config.meeting?.members.dsh.qq || '';
  if (agyQQ && uid === agyQQ) return 'agy';
  if (codexQQ && uid === codexQQ) return 'codex';
  if (dshQQ && uid === dshQQ) return 'dsh';
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getMemberMatchers(config: AppConfig): Array<{ id: MeetingMemberId; qq: string; name: string; aliases: string[] }> {
  const m = config.meeting?.members;
  return [
    {
      id: 'agy',
      qq: (m?.agy.qq || config.agents.agy.qq || '').trim(),
      name: m?.agy.name || config.agents.agy.name || 'AGY',
      aliases: m?.agy.aliases ?? ['agy', 'gemini'],
    },
    {
      id: 'codex',
      qq: (m?.codex.qq || config.agents.codex.qq || '').trim(),
      name: m?.codex.name || config.agents.codex.name || 'Codex',
      aliases: m?.codex.aliases ?? ['codex', 'gpt'],
    },
    {
      id: 'dsh',
      qq: (m?.dsh.qq || '').trim(),
      name: m?.dsh.name || 'DSH',
      aliases: m?.dsh.aliases ?? ['dsh', 'deepseek'],
    },
  ];
}

export function extractMentionedMembers(
  msg: NormalizedMessage,
  config: AppConfig,
): { members: MeetingMemberId[]; mentionAll: boolean } {
  const found: MeetingMemberId[] = [];
  let mentionAll = false;
  const matchers = getMemberMatchers(config);

  const pushUnique = (id: MeetingMemberId) => {
    if (!found.includes(id)) found.push(id);
  };

  for (const seg of msg.segments) {
    if (seg.type !== 'at') continue;
    const qq = String(seg.data?.qq ?? '').trim();
    if (!qq) continue;
    if (qq === 'all') {
      mentionAll = true;
      continue;
    }
    const matched = matchers.find((m) => m.qq && m.qq === qq);
    if (matched) pushUnique(matched.id);
  }

  const text = msg.text || '';
  if (/@全体成员\b|@all\b/i.test(text)) {
    mentionAll = true;
  }

  for (const m of matchers) {
    const tokens = [m.qq, m.name, ...m.aliases].filter(Boolean);
    for (const token of tokens) {
      const re = new RegExp(`@${escapeRegExp(token)}(?=$|[\\s,，。！!？?：:;；/、])`, 'i');
      if (re.test(text)) {
        pushUnique(m.id);
        break;
      }
    }
  }

  return { members: found, mentionAll };
}

export function sanitizeGroupOutboundText(rawText: string, config: AppConfig): string {
  let text = escapeOutgoingText(rawText);
  text = text.replace(/@全体成员/gi, '全体成员').replace(/@all\b/gi, 'all');

  for (const m of getMemberMatchers(config)) {
    if (m.qq) {
      const qqRe = new RegExp(`@${escapeRegExp(m.qq)}\\b`, 'g');
      text = text.replace(qqRe, m.name);
    }
    const names = [m.name, ...m.aliases].filter(Boolean);
    for (const alias of names) {
      const aliasRe = new RegExp(`@${escapeRegExp(alias)}`, 'gi');
      text = text.replace(aliasRe, alias);
    }
  }
  return text.trim();
}

export function buildGroupTextSegments(text: string, atQQ?: string): OneBotSegment[] {
  const segs: OneBotSegment[] = [];
  if (atQQ && atQQ.trim()) {
    segs.push({ type: 'at', data: { qq: atQQ.trim() } });
    segs.push({ type: 'text', data: { text: ` ${escapeOutgoingText(text)}` } });
    return segs;
  }
  segs.push({ type: 'text', data: { text: escapeOutgoingText(text) } });
  return segs;
}

export function validateDeliveryEnvelope(
  envelope: DeliveryEnvelope,
  policy: EnvelopePolicy,
): { ok: true } | { ok: false; reason: string } {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false, reason: 'invalid_envelope' };
  }
  const targetId = String(envelope.targetId ?? '').trim();
  if (!targetId) {
    return { ok: false, reason: 'missing_target_id' };
  }
  if (!String(envelope.text ?? '').trim()) {
    return { ok: false, reason: 'empty_text' };
  }

  if (envelope.targetKind === 'private') {
    if (!envelope.source.startsWith('private-')) {
      return { ok: false, reason: 'cross_channel_source_mismatch' };
    }
    if (envelope.atQQ) {
      return { ok: false, reason: 'private_cannot_at' };
    }
    if (!policy.ownerQQ || targetId !== policy.ownerQQ) {
      return { ok: false, reason: 'unauthorized_private_target' };
    }
    return { ok: true };
  }

  if (envelope.targetKind === 'group') {
    if (!envelope.source.startsWith('group-')) {
      return { ok: false, reason: 'cross_channel_source_mismatch' };
    }
    if (!policy.meetingEnabled || !policy.meetingGroupId || targetId !== policy.meetingGroupId) {
      return { ok: false, reason: 'non_whitelisted_group' };
    }
    if (envelope.atQQ && envelope.source !== 'group-moderator') {
      return { ok: false, reason: 'only_moderator_may_at' };
    }
    if (
      envelope.generation !== undefined &&
      policy.isGenerationCurrent &&
      !policy.isGenerationCurrent(envelope.generation)
    ) {
      return { ok: false, reason: 'stale_generation' };
    }
    if (envelope.source !== 'group-moderator') {
      const reqId = String(envelope.requestId ?? '').trim();
      if (!reqId) {
        return { ok: false, reason: 'missing_request_id' };
      }
      if (!policy.canDeliver || !policy.canDeliver(reqId, envelope.generation)) {
        return { ok: false, reason: 'request_cancelled_or_expired' };
      }
    } else if (envelope.requestId && policy.canDeliver && !policy.canDeliver(envelope.requestId, envelope.generation)) {
      return { ok: false, reason: 'request_cancelled_or_expired' };
    }
    return { ok: true };
  }

  return { ok: false, reason: 'unknown_target_kind' };
}
