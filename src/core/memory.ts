import type { AgentId } from './types.ts';
import {
  appendArchiveMessage as appendArchiveMessageImpl,
  appendDiary as appendDiaryImpl,
  ensureWorldRoom as ensureWorldRoomImpl,
  formatLocalDate as formatLocalDateImpl,
  formatLocalDateTime as formatLocalDateTimeImpl,
  getMemoryBrief as getMemoryBriefImpl,
  getMemoryStats as getMemoryStatsImpl,
  getRecentMessages as getRecentMessagesImpl,
  listRoomFiles as listRoomFilesImpl,
  readRoomFile as readRoomFileImpl,
  searchMemory as searchMemoryImpl,
  writeRoomFile as writeRoomFileImpl,
} from './memory-store.mjs';

export interface ArchivedMessage {
  id: number;
  ts: number;
  date: string;
  role: string;
  channel: string;
  privacy: number;
  sessionId: string;
  text: string;
}

export interface MemorySearchResult {
  query: string;
  messages: ArchivedMessage[];
  notes: Array<{ path: string; line: number; snippet: string }>;
}

export interface MemoryStats {
  messageCount: number;
  privateCount: number;
  lastMessageAt: number | null;
  diaryCount: number;
  roomFileCount: number;
}

export const formatLocalDate: (ms?: number) => string = formatLocalDateImpl;
export const formatLocalDateTime: (ms?: number) => string = formatLocalDateTimeImpl;

export const ensureWorldRoom: (baseDir: string, agentId: AgentId) => { worldRoot: string; roomDir: string } =
  ensureWorldRoomImpl;

export const appendArchiveMessage: (
  baseDir: string,
  agentId: AgentId,
  entry: {
    ts?: number;
    role: string;
    channel: string;
    privacy?: number | boolean;
    sessionId?: string;
    text: string;
    meta?: Record<string, unknown>;
  },
) => number | null = appendArchiveMessageImpl;

export const getRecentMessages: (
  baseDir: string,
  agentId: AgentId,
  options?: { limit?: number; includePrivacy?: boolean },
) => ArchivedMessage[] = getRecentMessagesImpl;

export const listRoomFiles: (
  baseDir: string,
  agentId: AgentId,
  options?: { includeShared?: boolean },
) => string[] = listRoomFilesImpl;

export const readRoomFile: (
  baseDir: string,
  agentId: AgentId,
  relPath: string,
) => { path: string; exists: boolean; content: string } = readRoomFileImpl;

export const writeRoomFile: (
  baseDir: string,
  agentId: AgentId,
  relPath: string,
  content: string,
  options?: { append?: boolean },
) => { path: string; bytes: number } = writeRoomFileImpl;

export const appendDiary: (
  baseDir: string,
  agentId: AgentId,
  entry: string,
  dateStr?: string,
) => { path: string; date: string } = appendDiaryImpl;

export const searchMemory: (
  baseDir: string,
  agentId: AgentId,
  options: { query: string; limit?: number; includePrivacy?: boolean; includeShared?: boolean },
) => MemorySearchResult = searchMemoryImpl;

export const getMemoryBrief: (
  baseDir: string,
  agentId: AgentId,
  options?: { recentMessages?: number; recentDiaries?: number; includePrivacy?: boolean },
) => string = getMemoryBriefImpl;

export const getMemoryStats: (baseDir: string, agentId: AgentId) => MemoryStats = getMemoryStatsImpl;
