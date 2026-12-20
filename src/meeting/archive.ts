import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MeetingMemberId } from '../core/types.ts';
import type { MeetingStateRecord } from './types.ts';
import { sanitizeMeetingId } from './drafts.ts';

function writeTextAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

function appendFileAtomicOrDirect(filePath: string, addition: string): void {
  const prev = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  writeTextAtomic(filePath, `${prev}${addition}`);
}

function formatTs(ms = Date.now()): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function getMeetingArchiveDir(sharedMeetingDir: string, meetingId: string): string {
  return join(sharedMeetingDir, sanitizeMeetingId(meetingId));
}

export function saveMeetingStateSnapshot(sharedMeetingDir: string, record: MeetingStateRecord): void {
  const dir = getMeetingArchiveDir(sharedMeetingDir, record.meetingId);
  mkdirSync(dir, { recursive: true });
  writeTextAtomic(join(dir, 'state.json'), `${JSON.stringify(record, null, 2)}\n`);
}

export function createMeetingArchive(
  sharedMeetingDir: string,
  record: MeetingStateRecord,
  memberNames: Record<MeetingMemberId, string>,
): string {
  const dir = getMeetingArchiveDir(sharedMeetingDir, record.meetingId);
  mkdirSync(dir, { recursive: true });
  saveMeetingStateSnapshot(sharedMeetingDir, record);
  const minutesPath = join(dir, 'minutes.md');
  const participantsLabel = record.participants.map((p) => `${memberNames[p] || p}(${p})`).join('、');
  const header = [
    `# 会议纪要：${record.topic}`,
    '',
    `- 会议编号: \`${record.meetingId}\``,
    `- 群号: \`${record.groupId}\``,
    `- 创建时间: ${formatTs(record.createdAt)}`,
    `- 参与成员: ${participantsLabel}`,
    `- 规则: 第 1 轮独立盲答隔离，公开后进入自由辩论，代码在讨论阶段只读。`,
    '',
    '---',
    '',
  ].join('\n');
  writeTextAtomic(minutesPath, header);
  return minutesPath;
}

export function appendRound1RevealArchive(
  sharedMeetingDir: string,
  record: MeetingStateRecord,
  revealFilePath: string,
  missing: MeetingMemberId[],
  memberNames: Record<MeetingMemberId, string>,
): void {
  saveMeetingStateSnapshot(sharedMeetingDir, record);
  const minutesPath = join(getMeetingArchiveDir(sharedMeetingDir, record.meetingId), 'minutes.md');
  const missingText = missing.length > 0
    ? missing.map((m) => memberNames[m] || m).join('、')
    : '无（全员已交稿）';
  const block = [
    `## 第 ${record.revealedRound} 轮 · 盲答公开 (${formatTs()})`,
    '',
    `- 汇总文件: \`${revealFilePath}\``,
    `- 缺席/超时成员: ${missingText}`,
    '',
  ].join('\n');
  appendFileAtomicOrDirect(minutesPath, block);
}

export function appendDebateArchive(
  sharedMeetingDir: string,
  record: MeetingStateRecord,
  entry: { member: MeetingMemberId | 'owner' | 'moderator'; label: string; round: number; text: string },
): void {
  saveMeetingStateSnapshot(sharedMeetingDir, record);
  const minutesPath = join(getMeetingArchiveDir(sharedMeetingDir, record.meetingId), 'minutes.md');
  const block = [
    `### [R${entry.round}] ${entry.label} (${formatTs()})`,
    '',
    entry.text.trim(),
    '',
  ].join('\n');
  appendFileAtomicOrDirect(minutesPath, block);
}

export function appendDecisionArchive(
  sharedMeetingDir: string,
  record: MeetingStateRecord,
  decisionText: string,
): void {
  saveMeetingStateSnapshot(sharedMeetingDir, record);
  const minutesPath = join(getMeetingArchiveDir(sharedMeetingDir, record.meetingId), 'minutes.md');
  const block = [
    `## 群主拍板 (${formatTs()})`,
    '',
    decisionText.trim(),
    '',
  ].join('\n');
  appendFileAtomicOrDirect(minutesPath, block);
}

export function appendStatusArchive(
  sharedMeetingDir: string,
  record: MeetingStateRecord,
  note: string,
): void {
  saveMeetingStateSnapshot(sharedMeetingDir, record);
  const minutesPath = join(getMeetingArchiveDir(sharedMeetingDir, record.meetingId), 'minutes.md');
  appendFileAtomicOrDirect(minutesPath, `- [${formatTs()}] ${note.trim()}\n\n`);
}

export function loadMeetingArchive(sharedMeetingDir: string, meetingId: string): MeetingStateRecord | null {
  const filePath = join(getMeetingArchiveDir(sharedMeetingDir, meetingId), 'state.json');
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as MeetingStateRecord;
  } catch {
    return null;
  }
}

export function findLatestMeetingArchive(sharedMeetingDir: string, groupId: string): MeetingStateRecord | null {
  if (!existsSync(sharedMeetingDir)) return null;
  const entries = readdirSync(sharedMeetingDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  let latest: MeetingStateRecord | null = null;
  for (const dir of entries) {
    const rec = loadMeetingArchive(sharedMeetingDir, dir.name);
    if (!rec || rec.groupId !== groupId) continue;
    if (!latest || rec.updatedAt > latest.updatedAt) {
      latest = rec;
    }
  }
  return latest;
}
