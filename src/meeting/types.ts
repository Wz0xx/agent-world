import type { InboundImage, MeetingMemberId } from '../core/types.ts';

export type LocalMemberId = 'agy' | 'codex';
export type MeetingMode = 'daily' | 'meeting';
export type MeetingPhase = 'idle' | 'blind' | 'debate' | 'stopped' | 'ended';

export type DeliveryTargetKind = 'private' | 'group';

export type DeliverySource =
  | 'private-turn'
  | 'private-cmd'
  | 'private-qq-reply'
  | 'group-daily'
  | 'group-meeting'
  | 'group-moderator'
  | 'group-qq-reply';

export interface DeliveryEnvelope {
  targetKind: DeliveryTargetKind;
  targetId: string;
  text: string;
  source: DeliverySource;
  requestId?: string;
  meetingId?: string;
  generation?: number;
  atQQ?: string;
  inviteTag?: string;
}

export type MeetingRequestKind = 'daily' | 'blind' | 'debate' | 'freechat';
export type FreeChatHeat = 'warm' | 'lively';

export interface PublicContextEntry {
  senderId: string;
  senderName: string;
  text: string;
  ts: number;
}

export interface FreeChatTopicRecord {
  topicId: string;
  groupId: string;
  ownerTurnId: string;
  generation: number;
  status: 'active' | 'ended' | 'stopped' | 'superseded';
  maxSpeeches: number;
  usedSpeeches: number;
  maxPerMember: number;
  maxCalls: number;
  usedCalls: number;
  consecutivePasses: number;
  memberSpeeches: Partial<Record<MeetingMemberId, number>>;
  lastSpeaker: MeetingMemberId | null;
  pendingMember: MeetingMemberId | null;
  pendingRequestId: string | null;
  pendingNotBefore: number | null;
  pendingStartedAt: number | null;
  lastSpeechSentAt: number | null;
  dshInflightRequestId: string | null;
  dshInviteMsgId: string | null;
  dshInviteTag: string | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export type MeetingRequestStatus =
  | 'reserved'
  | 'running'
  | 'delivered'
  | 'draft_submitted'
  | 'cancelled'
  | 'failed';

export interface MeetingRequestRecord {
  requestId: string;
  groupId: string;
  ownerTurnId: string | null;
  meetingId: string | null;
  round: number;
  member: MeetingMemberId;
  kind: MeetingRequestKind;
  generation: number;
  status: MeetingRequestStatus;
  createdAt: number;
  updatedAt: number;
}

export interface MeetingStateRecord {
  meetingId: string;
  groupId: string;
  topic: string;
  phase: MeetingPhase;
  round: number;
  maxRounds: number;
  totalCalls: number;
  maxTotalCalls: number;
  participants: MeetingMemberId[];
  generation: number;
  revealedRound: number;
  createdAt: number;
  updatedAt: number;
}

export interface DraftSubmission {
  member: MeetingMemberId;
  filePath: string;
  content: string;
  submittedAt: number;
}

export interface MeetingDispatchContext {
  requestId: string;
  meetingId: string | null;
  groupId: string;
  round: number;
  mode: MeetingRequestKind;
  topic?: string;
  prompt: string;
  images: InboundImage[];
  draftPath?: string;
  sharedRevealPath?: string;
  recentContext?: PublicContextEntry[];
  signal: AbortSignal;
  generation: number;
  onAsyncClaimed?: () => void;
  onReply: (reply: string) => Promise<void>;
  onError: (err: Error) => Promise<void>;
}

export interface MeetingDispatchResult {
  asyncPending?: boolean;
  reply?: string;
}

export interface MeetingMemberAdapter {
  readonly id: MeetingMemberId;
  readonly name: string;
  isAvailable(): boolean;
  dispatch(ctx: MeetingDispatchContext): Promise<MeetingDispatchResult>;
  abortRequest?(requestId: string): void;
}
