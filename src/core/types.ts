export type AgentId = 'agy' | 'codex';
export type MeetingMemberId = 'agy' | 'codex' | 'dsh';

export interface MeetingMemberConfig {
  qq: string;
  name: string;
  aliases: string[];
}

export interface MeetingDshConfig extends MeetingMemberConfig {
  enabled: boolean;
  draftDir: string;
}

export interface FreeChatConfig {
  enabledByDefault: boolean;
  maxSpeechesPerTopic: number;
  maxSpeechesPerMember: number;
  maxCallsPerTopic: number;
  globalMaxCallsPer10Min: number;
  topicTimeoutMs: number;
  minIntervalMs: number;
  maxIntervalMs: number;
  dshWaitTimeoutMs: number;
  maxConsecutivePasses: number;
  contextWindowSize: number;
}

export interface MeetingConfig {
  enabled: boolean;
  groupId: string;
  maxFollowUpsPerOwnerTurn: number;
  maxRounds: number;
  maxTotalCallsPerMeeting: number;
  blindDraftTimeoutMs: number;
  memberTurnTimeoutMs: number;
  sharedMeetingDir: string;
  members: {
    agy: MeetingMemberConfig;
    codex: MeetingMemberConfig;
    dsh: MeetingDshConfig;
  };
  freeChat?: FreeChatConfig;
}

export interface AgyAgentConfig {
  enabled: boolean;
  name: string;
  qq: string;
  wsUrl: string;
  accessToken: string;
  snowlumaConfigPath: string;
  defaultCwd: string;
  mode: string;
  model: string;
  agyBin: string;
  timeoutMs: number;
  allowGroups: boolean;
}

export interface CodexAgentConfig {
  enabled: boolean;
  name: string;
  qq: string;
  wsUrl: string;
  accessToken: string;
  snowlumaConfigPath: string;
  defaultCwd: string;
  sandbox: string;
  model: string;
  effort: string;
  codexBin: string;
  timeoutMs: number;
  idleTimeoutMs: number;
  allowGroups: boolean;
}

export interface AppConfig {
  ownerQQ: string;
  batchQuietMs: number;
  batchMaxMs: number;
  splitPauseMs: number;
  slowWarnMs: number;
  maxIncomingChars: number;
  maxOutboundChunkChars: number;
  agents: {
    agy: AgyAgentConfig;
    codex: CodexAgentConfig;
  };
  meeting?: MeetingConfig;
}

export interface OneBotSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface NormalizedMessage {
  kind: 'group' | 'private';
  groupId: string | null;
  userId: string;
  messageId: string;
  selfId: string;
  time: number;
  rawMessage: string;
  text: string;
  segments: OneBotSegment[];
  sender: {
    userId: string;
    nickname: string;
    card: string | null;
    role: string | null;
  };
}

export interface InboundImage {
  localPath: string;
  url?: string;
  file?: string;
}

export interface AgentSessionState {
  sessionId: string | null;
  cwd: string;
  mode: string;
  model: string;
  effort: string;
  updatedAt: string;
}

export interface TurnRequest {
  prompt: string;
  images: InboundImage[];
  state: AgentSessionState;
  signal: AbortSignal;
  onRoute?: (route: "queue" | "cli") => void;
}

export interface TurnResult {
  reply: string;
  sessionId?: string | null;
  warnings?: string[];
}

export interface AdapterStatus {
  id: AgentId;
  name: string;
  binaryPath: string | null;
  sessionId: string | null;
  cwd: string;
  mode: string;
  model: string;
  effort: string;
  running: boolean;
  queuedCount: number;
}

export interface AgentAdapter {
  readonly id: AgentId;
  readonly name: string;
  resolveBinary(): Promise<string | null>;
  getBinaryVersion(binaryPath: string): Promise<string | null>;
  normalizeMode(mode: string): { ok: true; value: string } | { ok: false; error: string };
  usesQueue?: (sessionId: string | null) => boolean;
  runTurn(req: TurnRequest): Promise<TurnResult>;
}
