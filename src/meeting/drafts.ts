import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AppConfig, MeetingMemberId } from '../core/types.ts';
import type { DraftSubmission } from './types.ts';

export function sanitizeMeetingId(meetingId: string): string {
  const cleaned = String(meetingId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned || 'meeting';
}

export function getPrivateDraftPath(
  baseDir: string,
  config: AppConfig,
  meetingId: string,
  member: MeetingMemberId,
): string {
  const safeId = sanitizeMeetingId(meetingId);
  if (member === 'agy' || member === 'codex') {
    return join(baseDir, 'worlds', member, 'room', 'drafts', `${safeId}.md`);
  }
  const customDir = config.meeting?.members.dsh.draftDir?.trim();
  if (customDir) {
    return join(customDir, `${safeId}.md`);
  }
  return join(baseDir, 'state', 'meeting', 'dsh-drafts', `${safeId}.md`);
}

export function writePrivateDraft(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${content.trim()}\n`, 'utf8');
  renameSync(tmp, filePath);
}

export function readPrivateDraft(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

export function collectDraftStatus(
  baseDir: string,
  config: AppConfig,
  meetingId: string,
  participants: MeetingMemberId[],
): {
  submitted: DraftSubmission[];
  missing: MeetingMemberId[];
} {
  const submitted: DraftSubmission[] = [];
  const missing: MeetingMemberId[] = [];
  const now = Date.now();
  for (const member of participants) {
    const filePath = getPrivateDraftPath(baseDir, config, meetingId, member);
    const content = readPrivateDraft(filePath);
    if (content) {
      submitted.push({ member, filePath, content, submittedAt: now });
    } else {
      missing.push(member);
    }
  }
  return { submitted, missing };
}

export function revealDraftsToShared(options: {
  sharedMeetingDir: string;
  meetingId: string;
  topic: string;
  round: number;
  drafts: DraftSubmission[];
  missing: MeetingMemberId[];
  memberNames: Record<MeetingMemberId, string>;
}): { filePath: string; summaryText: string } {
  const safeId = sanitizeMeetingId(options.meetingId);
  const meetingDir = join(options.sharedMeetingDir, safeId);
  mkdirSync(meetingDir, { recursive: true });
  const filePath = join(meetingDir, `round${options.round}-blind.md`);

  const mdLines: string[] = [
    `# 第 ${options.round} 轮盲答汇总：${options.topic}`,
    '',
    `- 会议编号: \`${safeId}\``,
    `- 公开时间: ${new Date().toISOString()}`,
    '',
  ];

  const groupLines: string[] = [`【第 ${options.round} 轮盲答已公开 · ${options.topic}】`];

  for (const d of options.drafts) {
    const label = options.memberNames[d.member] || d.member;
    mdLines.push(`## ${label} (\`${d.member}\`)`, '', d.content.trim(), '');
    const preview = d.content.replace(/\s+/g, ' ').trim();
    const shortPreview = preview.length > 180 ? `${preview.slice(0, 180)}…` : preview;
    groupLines.push(`- ${label}: ${shortPreview}`);
  }

  for (const m of options.missing) {
    const label = options.memberNames[m] || m;
    mdLines.push(`## ${label} (\`${m}\`)`, '', '（本轮缺席/超时，未提交独立草稿）', '');
    groupLines.push(`- ${label}: （缺席/超时，未交稿）`);
  }

  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${mdLines.join('\n')}\n`, 'utf8');
  renameSync(tmp, filePath);

  groupLines.push('', `完整版已写入共享会议室: ${filePath}`, '现在可以发送 /辩论 开始自由辩论，或 /拍板 <结论> 定案。');
  return { filePath, summaryText: groupLines.join('\n') };
}
