import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sanitizeTextForSharing } from './snapshot.ts';
import type {
  DevAuditEvent,
  DevHandoff,
  DevJobRecord,
  DevRoundRecord,
  DevTaskSpec,
  GateRunResult,
  ReviewVerdict,
} from './types.ts';

export function atomicWriteText(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  atomicWriteText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function roundDir(sharedDir: string, jobId: string, round: number): string {
  return join(sharedDir, jobId, `round-${round}`);
}

export function writeTaskArtifact(sharedDir: string, spec: DevTaskSpec): string {
  const path = join(sharedDir, spec.jobId, 'task.json');
  atomicWriteJson(path, {
    ...spec,
    goal: sanitizeTextForSharing(spec.goal, 800),
  });
  return path;
}

export function writeHandoffArtifact(sharedDir: string, handoff: DevHandoff): string {
  const path = join(roundDir(sharedDir, handoff.jobId, handoff.round), 'dev-handoff.json');
  atomicWriteJson(path, {
    ...handoff,
    summary: sanitizeTextForSharing(handoff.summary, 1_200),
    ...(handoff.selfCheckNotes ? { selfCheckNotes: sanitizeTextForSharing(handoff.selfCheckNotes, 800) } : {}),
  });
  return path;
}

export function writeGateResultArtifact(sharedDir: string, gateResult: GateRunResult): string {
  const path = join(roundDir(sharedDir, gateResult.jobId, gateResult.round), 'gate-result.json');
  // Strip any absolute paths from error/summary before publishing shared artifact
  atomicWriteJson(path, {
    jobId: gateResult.jobId,
    round: gateResult.round,
    status: gateResult.status,
    version: gateResult.version,
    gate: gateResult.gate,
    nodeVersion: gateResult.nodeVersion,
    startedAt: gateResult.startedAt,
    finishedAt: gateResult.finishedAt,
    checks: gateResult.checks,
    failedChecks: gateResult.failedChecks,
    sanitizedFailureSummary: sanitizeTextForSharing(gateResult.sanitizedFailureSummary, 1_500),
    ...(gateResult.integrityError ? { integrityError: true } : {}),
    ...(gateResult.errorMessage ? { errorMessage: sanitizeTextForSharing(gateResult.errorMessage, 300) } : {}),
  });
  return path;
}

export function writeReviewVerdictArtifact(sharedDir: string, verdict: ReviewVerdict): string {
  const path = join(roundDir(sharedDir, verdict.jobId, verdict.round), 'review-verdict.json');
  atomicWriteJson(path, {
    ...verdict,
    notes: sanitizeTextForSharing(verdict.notes, 1_500),
    blockers: verdict.blockers.map((b) => ({
      ...b,
      summary: sanitizeTextForSharing(b.summary, 400),
      ...(b.reproHint ? { reproHint: sanitizeTextForSharing(b.reproHint, 400) } : {}),
    })),
    ...(verdict.suggestedNextCases
      ? { suggestedNextCases: verdict.suggestedNextCases.map((c) => sanitizeTextForSharing(c, 300)) }
      : {}),
  });
  return path;
}

export function writeJobStatusMarkdown(
  sharedDir: string,
  job: DevJobRecord,
  rounds: DevRoundRecord[],
  events: DevAuditEvent[],
): string {
  const path = join(sharedDir, job.jobId, 'status.md');
  const lines: string[] = [
    `# DevLoop Job ${job.jobId}`,
    '',
    `- **Goal**: ${sanitizeTextForSharing(job.goal, 400)}`,
    `- **Status**: \`${job.status}\``,
    `- **Round**: ${job.currentRound} (maxFixRounds=${job.maxFixRounds})`,
    `- **Base Version**: \`${job.baseVersion.slice(0, 12)}\``,
    `- **Latest Version**: \`${job.lastVersion ? job.lastVersion.slice(0, 12) : 'none'}\``,
    `- **Expected Gate**: \`${job.expectedGateSha256.slice(0, 12)}\``,
    `- **Allowed Paths**: ${job.allowedPaths.map((p) => `\`${p}\``).join(', ') || '(all snapshot files)'}`,
  ];

  if (job.escalationReason) {
    lines.push(`- **Escalation**: \`${job.escalationReason}\` — ${sanitizeTextForSharing(job.escalationDetail ?? '', 400)}`);
  }

  lines.push('', '## Rounds', '');
  if (rounds.length === 0) {
    lines.push('- (none yet)');
  } else {
    for (const r of rounds) {
      const ver = r.version ? r.version.slice(0, 12) : '-';
      const gateStatus = r.gateResult ? r.gateResult.status : '-';
      const verdict = r.verdict ? r.verdict.verdict : '-';
      lines.push(
        `- **Round ${r.round}** | status=\`${r.status}\` | version=\`${ver}\` | gate=\`${gateStatus}\` | review=\`${verdict}\` | changed=${r.changedFiles.length}`,
      );
    }
  }

  lines.push('', '## Recent Audit Events', '');
  for (const e of events.slice(-12)) {
    const stamp = new Date(e.ts).toISOString();
    lines.push(`- \`${stamp}\` [R${e.round}] \`${e.eventType}\`: ${sanitizeTextForSharing(e.summary, 300)}`);
  }

  atomicWriteText(path, `${lines.join('\n')}\n`);
  return path;
}

export function formatSanitizedGroupNotice(job: DevJobRecord, latestRound?: DevRoundRecord | null): string {
  const shortVer = (latestRound?.version ?? job.lastVersion ?? job.baseVersion).slice(0, 12);
  const head = `[研发 ${job.jobId} | R${job.currentRound} | ${shortVer}] 状态: ${job.status}`;
  if (job.status === 'READY_FOR_OWNER') {
    return `${head}\n独立门禁与只读评审均已通过，待群主拍板是否重启或上线。`;
  }
  if (job.status === 'ESCALATED_TO_OWNER') {
    const detail = sanitizeTextForSharing(job.escalationDetail ?? '', 180);
    return `${head}\n已转人工处理（${job.escalationReason ?? 'unknown'}）${detail ? `: ${detail}` : ''}。`;
  }
  if (job.status === 'REVIEW_WORKING') {
    return `${head}\n离线回归门禁已通过，等待只读独立评审。`;
  }
  if (job.status === 'GATE_RUNNING') {
    return `${head}\n已收到交付，正在隔离副本中执行固定回归门禁。`;
  }
  if (job.status === 'STOPPED') {
    return `${head}\n任务已按群主指令停止。`;
  }
  return `${head}\n当前轮次已就绪，等待继续开发或返修。`;
}
