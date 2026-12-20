import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { AgentId, AgyAgentConfig, AppConfig, CodexAgentConfig, FreeChatConfig, MeetingConfig } from './types.ts';

function defaultAgyConfig(baseDir: string): AgyAgentConfig {
  return {
    enabled: true,
    name: 'AGY',
    qq: '',
    wsUrl: 'ws://127.0.0.1:3004',
    accessToken: '',
    snowlumaConfigPath: '',
    defaultCwd: baseDir,
    mode: 'auto',
    model: '',
    agyBin: '',
    timeoutMs: 1_800_000,
    allowGroups: false,
  };
}

function defaultCodexConfig(baseDir: string): CodexAgentConfig {
  return {
    enabled: true,
    name: 'Codex',
    qq: '',
    wsUrl: 'ws://127.0.0.1:3005',
    accessToken: '',
    snowlumaConfigPath: '',
    defaultCwd: baseDir,
    sandbox: 'workspace-write',
    model: 'gpt-6.3-astra',
    effort: 'high',
    codexBin: '',
    timeoutMs: 1_800_000,
    idleTimeoutMs: 0,
    allowGroups: false,
  };
}

function defaultFreeChatConfig(): FreeChatConfig {
  return {
    enabledByDefault: false,
    maxSpeechesPerTopic: 6,
    maxSpeechesPerMember: 2,
    maxCallsPerTopic: 8,
    globalMaxCallsPer10Min: 20,
    topicTimeoutMs: 300_000,
    minIntervalMs: 3_000,
    maxIntervalMs: 6_000,
    dshWaitTimeoutMs: 30_000,
    maxConsecutivePasses: 2,
    contextWindowSize: 10,
  };
}

function defaultMeetingConfig(baseDir: string, agy: AgyAgentConfig, codex: CodexAgentConfig): MeetingConfig {
  return {
    enabled: false,
    groupId: '',
    maxFollowUpsPerOwnerTurn: 2,
    maxRounds: 6,
    maxTotalCallsPerMeeting: 18,
    blindDraftTimeoutMs: 180_000,
    memberTurnTimeoutMs: 180_000,
    sharedMeetingDir: resolve(baseDir, 'worlds', 'shared', '会议室'),
    members: {
      agy: {
        qq: agy.qq || '',
        name: agy.name || 'AGY',
        aliases: ['agy', 'gemini'],
      },
      codex: {
        qq: codex.qq || '',
        name: codex.name || 'Codex',
        aliases: ['codex', 'gpt'],
      },
      dsh: {
        enabled: true,
        qq: '',
        name: 'DSH',
        draftDir: '',
        aliases: ['dsh', 'deepseek'],
      },
    },
    freeChat: defaultFreeChatConfig(),
  };
}

function normalizeAliases(raw: unknown, fallback: string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const cleaned = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  return cleaned.length > 0 ? cleaned : [...fallback];
}

interface SnowLumaWsEntry {
  port?: unknown;
  host?: unknown;
  path?: unknown;
  token?: unknown;
  accessToken?: unknown;
}

function pickWsEntry(raw: unknown): SnowLumaWsEntry | null {
  if (Array.isArray(raw)) {
    const first = raw[0];
    return first && typeof first === 'object' ? (first as SnowLumaWsEntry) : null;
  }
  if (raw && typeof raw === 'object') {
    return raw as SnowLumaWsEntry;
  }
  return null;
}

function applySnowLumaConfig(agent: { wsUrl: string; accessToken: string; snowlumaConfigPath: string }, baseDir: string): void {
  const rawPath = agent.snowlumaConfigPath.trim();
  if (!rawPath) return;
  const resolved = isAbsolute(rawPath) ? rawPath : resolve(baseDir, rawPath);
  if (!existsSync(resolved)) return;
  try {
    const parsed = JSON.parse(readFileSync(resolved, 'utf8')) as Record<string, unknown>;
    let port: number | undefined;
    let host = '127.0.0.1';
    let pathSuffix = '';
    let token = '';

    const networks = parsed.networks as Record<string, unknown> | undefined;
    const wsConfig = parsed.ws as Record<string, unknown> | undefined;
    const firstServer = pickWsEntry(networks?.wsServers) ?? pickWsEntry(wsConfig?.wsServers);
    if (firstServer) {
      if (typeof firstServer.port === 'number' && Number.isFinite(firstServer.port)) port = firstServer.port;
      if (typeof firstServer.host === 'string' && firstServer.host && firstServer.host !== '0.0.0.0') {
        host = firstServer.host;
      }
      if (typeof firstServer.path === 'string' && firstServer.path && firstServer.path !== '/') {
        pathSuffix = firstServer.path.startsWith('/') ? firstServer.path : `/${firstServer.path}`;
      }
      if (typeof firstServer.token === 'string') token = firstServer.token;
      else if (typeof firstServer.accessToken === 'string') token = firstServer.accessToken;
    }

    if (port === undefined && typeof parsed.port === 'number' && Number.isFinite(parsed.port)) {
      port = parsed.port;
    }
    if (!token) {
      if (typeof parsed.accessToken === 'string') token = parsed.accessToken;
      else if (typeof parsed.token === 'string') token = parsed.token;
    }

    if (!agent.wsUrl.trim() && port !== undefined) {
      agent.wsUrl = `ws://${host}:${port}${pathSuffix}`;
    }
    if (!agent.accessToken.trim() && token) {
      agent.accessToken = token;
    }
  } catch {
    // Ignore malformed external config here; validateConfigForRun reports missing fields.
  }
}

export function loadConfig(options: { baseDir: string; configPath?: string }): { config: AppConfig; path: string; exists: boolean } {
  const targetPath = options.configPath
    ? (isAbsolute(options.configPath) ? options.configPath : resolve(options.baseDir, options.configPath))
    : resolve(options.baseDir, 'config.local.json');

  const agyDef = defaultAgyConfig(options.baseDir);
  const codexDef = defaultCodexConfig(options.baseDir);

  if (!existsSync(targetPath)) {
    return {
      exists: false,
      path: targetPath,
      config: {
        ownerQQ: '',
        batchQuietMs: 1500,
        batchMaxMs: 15_000,
        splitPauseMs: 600,
        slowWarnMs: 60_000,
        maxIncomingChars: 4000,
        maxOutboundChunkChars: 1500,
        agents: { agy: agyDef, codex: codexDef },
        meeting: defaultMeetingConfig(options.baseDir, agyDef, codexDef),
      },
    };
  }

  const raw = JSON.parse(readFileSync(targetPath, 'utf8')) as Partial<AppConfig>;
  const rawAgents = raw.agents ?? ({} as Partial<AppConfig['agents']>);

  const agy: AgyAgentConfig = { ...agyDef, ...(rawAgents.agy ?? {}) };
  const codex: CodexAgentConfig = { ...codexDef, ...(rawAgents.codex ?? {}) };

  applySnowLumaConfig(agy, options.baseDir);
  applySnowLumaConfig(codex, options.baseDir);

  const meetingDef = defaultMeetingConfig(options.baseDir, agy, codex);
  const rawMeeting = (raw.meeting ?? {}) as Partial<MeetingConfig>;
  const rawMembers = (rawMeeting.members ?? {}) as Partial<MeetingConfig['members']>;
  const rawSharedDir = typeof rawMeeting.sharedMeetingDir === 'string' && rawMeeting.sharedMeetingDir.trim()
    ? rawMeeting.sharedMeetingDir.trim()
    : meetingDef.sharedMeetingDir;
  const resolvedSharedDir = isAbsolute(rawSharedDir) ? rawSharedDir : resolve(options.baseDir, rawSharedDir);

  const rawFreeChat = (rawMeeting.freeChat ?? {}) as Partial<FreeChatConfig>;
  const freeChatDef = defaultFreeChatConfig();
  const numPos = (val: unknown, fb: number, min = 0) =>
    typeof val === 'number' && Number.isFinite(val) && val >= min ? Math.floor(val) : fb;
  const freeChat: FreeChatConfig = {
    enabledByDefault: Boolean(rawFreeChat.enabledByDefault ?? freeChatDef.enabledByDefault),
    maxSpeechesPerTopic: numPos(rawFreeChat.maxSpeechesPerTopic, freeChatDef.maxSpeechesPerTopic, 1),
    maxSpeechesPerMember: numPos(rawFreeChat.maxSpeechesPerMember, freeChatDef.maxSpeechesPerMember, 1),
    maxCallsPerTopic: numPos(rawFreeChat.maxCallsPerTopic, freeChatDef.maxCallsPerTopic, 1),
    globalMaxCallsPer10Min: numPos(rawFreeChat.globalMaxCallsPer10Min, freeChatDef.globalMaxCallsPer10Min, 1),
    topicTimeoutMs: numPos(rawFreeChat.topicTimeoutMs, freeChatDef.topicTimeoutMs, 1000),
    minIntervalMs: numPos(rawFreeChat.minIntervalMs, freeChatDef.minIntervalMs, 0),
    maxIntervalMs: numPos(rawFreeChat.maxIntervalMs, freeChatDef.maxIntervalMs, 0),
    dshWaitTimeoutMs: numPos(rawFreeChat.dshWaitTimeoutMs, freeChatDef.dshWaitTimeoutMs, 1000),
    maxConsecutivePasses: numPos(rawFreeChat.maxConsecutivePasses, freeChatDef.maxConsecutivePasses, 1),
    contextWindowSize: numPos(rawFreeChat.contextWindowSize, freeChatDef.contextWindowSize, 1),
  };

  const meeting: MeetingConfig = {
    enabled: Boolean(rawMeeting.enabled ?? meetingDef.enabled),
    groupId: String(rawMeeting.groupId ?? meetingDef.groupId).trim(),
    maxFollowUpsPerOwnerTurn:
      typeof rawMeeting.maxFollowUpsPerOwnerTurn === 'number' && rawMeeting.maxFollowUpsPerOwnerTurn >= 0
        ? Math.floor(rawMeeting.maxFollowUpsPerOwnerTurn)
        : meetingDef.maxFollowUpsPerOwnerTurn,
    maxRounds:
      typeof rawMeeting.maxRounds === 'number' && rawMeeting.maxRounds >= 1
        ? Math.floor(rawMeeting.maxRounds)
        : meetingDef.maxRounds,
    maxTotalCallsPerMeeting:
      typeof rawMeeting.maxTotalCallsPerMeeting === 'number' && rawMeeting.maxTotalCallsPerMeeting >= 1
        ? Math.floor(rawMeeting.maxTotalCallsPerMeeting)
        : meetingDef.maxTotalCallsPerMeeting,
    blindDraftTimeoutMs:
      typeof rawMeeting.blindDraftTimeoutMs === 'number' && rawMeeting.blindDraftTimeoutMs >= 1000
        ? rawMeeting.blindDraftTimeoutMs
        : meetingDef.blindDraftTimeoutMs,
    memberTurnTimeoutMs:
      typeof rawMeeting.memberTurnTimeoutMs === 'number' && rawMeeting.memberTurnTimeoutMs >= 1000
        ? rawMeeting.memberTurnTimeoutMs
        : meetingDef.memberTurnTimeoutMs,
    sharedMeetingDir: resolvedSharedDir,
    members: {
      agy: {
        qq: String(rawMembers.agy?.qq ?? meetingDef.members.agy.qq).trim(),
        name: String(rawMembers.agy?.name ?? meetingDef.members.agy.name).trim() || 'AGY',
        aliases: normalizeAliases(rawMembers.agy?.aliases, meetingDef.members.agy.aliases),
      },
      codex: {
        qq: String(rawMembers.codex?.qq ?? meetingDef.members.codex.qq).trim(),
        name: String(rawMembers.codex?.name ?? meetingDef.members.codex.name).trim() || 'Codex',
        aliases: normalizeAliases(rawMembers.codex?.aliases, meetingDef.members.codex.aliases),
      },
      dsh: {
        enabled: rawMembers.dsh?.enabled !== undefined ? Boolean(rawMembers.dsh.enabled) : meetingDef.members.dsh.enabled,
        qq: String(rawMembers.dsh?.qq ?? meetingDef.members.dsh.qq).trim(),
        name: String(rawMembers.dsh?.name ?? meetingDef.members.dsh.name).trim() || 'DSH',
        draftDir: String(rawMembers.dsh?.draftDir ?? meetingDef.members.dsh.draftDir).trim(),
        aliases: normalizeAliases(rawMembers.dsh?.aliases, meetingDef.members.dsh.aliases),
      },
    },
    freeChat,
  };

  return {
    exists: true,
    path: targetPath,
    config: {
      ownerQQ: String(raw.ownerQQ ?? '').trim(),
      batchQuietMs: typeof raw.batchQuietMs === 'number' && raw.batchQuietMs >= 0 ? raw.batchQuietMs : 1500,
      batchMaxMs: typeof raw.batchMaxMs === 'number' && raw.batchMaxMs >= 500 ? raw.batchMaxMs : 15_000,
      splitPauseMs: typeof raw.splitPauseMs === 'number' && raw.splitPauseMs >= 0 ? raw.splitPauseMs : 600,
      slowWarnMs: typeof raw.slowWarnMs === 'number' && raw.slowWarnMs >= 0 ? raw.slowWarnMs : 60_000,
      maxIncomingChars: typeof raw.maxIncomingChars === 'number' && raw.maxIncomingChars > 100 ? raw.maxIncomingChars : 4000,
      maxOutboundChunkChars: typeof raw.maxOutboundChunkChars === 'number' && raw.maxOutboundChunkChars > 100 ? raw.maxOutboundChunkChars : 1500,
      agents: { agy, codex },
      meeting,
    },
  };
}

export function validateConfigForRun(config: AppConfig, selected: AgentId[]): string[] {
  const issues: string[] = [];
  if (!config.ownerQQ.trim()) {
    issues.push('ownerQQ 未填写（必须填写主人 QQ 号以开启私聊白名单安全拦截）');
  }
  for (const id of selected) {
    const agent = config.agents[id];
    if (!agent.enabled) continue;
    if (!agent.wsUrl.trim()) {
      issues.push(`agents.${id}.wsUrl 未填写（也未通过 snowlumaConfigPath 解析到端口）`);
    }
    if (!agent.defaultCwd.trim() || !existsSync(agent.defaultCwd)) {
      issues.push(`agents.${id}.defaultCwd 不存在或未填写: ${agent.defaultCwd}`);
    }
  }
  if (config.meeting?.enabled && !config.meeting.groupId.trim()) {
    issues.push('meeting.enabled 已开启，但 meeting.groupId 未填写');
  }
  return issues;
}
