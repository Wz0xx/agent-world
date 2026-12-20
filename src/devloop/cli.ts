import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractAndVerifyGateZip } from './gate-runner.ts';
import { createDevLoopOrchestrator, DEFAULT_GATE_DIR } from './orchestrator.ts';
import type { ReviewBlocker, ReviewVerdictType } from './types.ts';

function parseArgs(argv: string[]): { cmd: string; flags: Map<string, string[]> } {
  const cmd = argv[0] ?? 'help';
  const flags = new Map<string, string[]>();
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      const arr = flags.get(key) ?? [];
      arr.push(next);
      flags.set(key, arr);
      i += 1;
    } else {
      flags.set(key, ['true']);
    }
  }
  return { cmd, flags };
}

function getFlag(flags: Map<string, string[]>, key: string): string | undefined {
  return flags.get(key)?.at(-1);
}

function getFlags(flags: Map<string, string[]>, key: string): string[] {
  return flags.get(key) ?? [];
}

function main(): void {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const projectDir = resolve(getFlag(flags, 'project') ?? process.cwd());

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(
      [
        'agent-world devloop CLI (Phase 1)',
        'Commands:',
        '  init-gate --zip <path> [--gate-dir <dir>] [--project <dir>]',
        '  create --goal <text> [--allow <path>]... [--max-fix-rounds <0..2>] [--gate-dir <dir>] [--project <dir>]',
        '  ready --job <jobId> --round <n> --summary <text> [--notes <text>] [--project <dir>]',
        '  run-gate [--worker <id>] [--project <dir>] [--out-dir <dir>]',
        '  review --job <jobId> --round <n> --version <sha> --verdict <approve|request_changes|escalate> --notes <text> [--reviewer <name>] [--blockers-json <file>] [--project <dir>]',
        '  status [--job <jobId>] [--project <dir>]',
        '  stop --job <jobId> [--reason <text>] [--project <dir>]',
        '  check-stalled [--project <dir>]',
      ].join('\n'),
    );
    return;
  }

  if (cmd === 'init-gate') {
    const zip = getFlag(flags, 'zip');
    if (!zip) throw new Error('Missing --zip <path>');
    const gateDir = resolve(getFlag(flags, 'gate-dir') ?? DEFAULT_GATE_DIR);
    const res = extractAndVerifyGateZip(zip, gateDir, projectDir);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const orch = createDevLoopOrchestrator({
    projectDir,
    ...(getFlag(flags, 'gate-dir') ? { defaultGateDir: getFlag(flags, 'gate-dir')! } : {}),
    ...(getFlag(flags, 'out-dir') ? { defaultOutputParentDir: getFlag(flags, 'out-dir')! } : {}),
  });

  try {
    if (cmd === 'create') {
      const goal = getFlag(flags, 'goal');
      if (!goal) throw new Error('Missing --goal <text>');
      const allows = getFlags(flags, 'allow');
      const maxFix = getFlag(flags, 'max-fix-rounds');
      const res = orch.createJob({
        goal,
        ...(allows.length > 0 ? { allowedPaths: allows } : {}),
        ...(maxFix !== undefined ? { maxFixRounds: Number(maxFix) } : {}),
        ...(getFlag(flags, 'gate-dir') ? { gateDir: getFlag(flags, 'gate-dir')! } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'ready') {
      const jobId = getFlag(flags, 'job');
      const round = Number(getFlag(flags, 'round'));
      const summary = getFlag(flags, 'summary');
      if (!jobId || !Number.isInteger(round) || !summary) {
        throw new Error('Missing --job, --round, or --summary');
      }
      const res = orch.submitReady({
        jobId,
        round,
        summary,
        ...(getFlag(flags, 'notes') ? { selfCheckNotes: getFlag(flags, 'notes')! } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.accepted) process.exitCode = 1;
      return;
    }

    if (cmd === 'run-gate') {
      const workerId = getFlag(flags, 'worker') ?? `cli-${process.pid}`;
      const res = orch.processNextQueueItem(workerId, {
        ...(getFlag(flags, 'out-dir') ? { outputParentDir: getFlag(flags, 'out-dir')! } : {}),
      });
      console.log(JSON.stringify(res ?? { idle: true }, null, 2));
      if (res && (res.discarded || res.gateResult.status !== 'regression_pass')) process.exitCode = 1;
      return;
    }

    if (cmd === 'review') {
      const jobId = getFlag(flags, 'job');
      const round = Number(getFlag(flags, 'round'));
      const version = getFlag(flags, 'version');
      const verdict = getFlag(flags, 'verdict') as ReviewVerdictType | undefined;
      const notes = getFlag(flags, 'notes') ?? '';
      if (!jobId || !Number.isInteger(round) || !version || !verdict) {
        throw new Error('Missing --job, --round, --version, or --verdict');
      }
      const blockersFile = getFlag(flags, 'blockers-json');
      const blockers: ReviewBlocker[] = blockersFile
        ? (JSON.parse(readFileSync(blockersFile, 'utf8')) as ReviewBlocker[])
        : [];
      const res = orch.submitReviewVerdict({
        jobId,
        round,
        version,
        reviewer: getFlag(flags, 'reviewer') ?? 'codex-readonly',
        verdict,
        blockers,
        notes,
        ...(getFlag(flags, 'gate') ? { gate: getFlag(flags, 'gate')! } : {}),
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.accepted) process.exitCode = 1;
      return;
    }

    if (cmd === 'status') {
      const jobId = getFlag(flags, 'job');
      if (jobId) {
        const res = orch.getJobStatus(jobId);
        if (!res) {
          console.error(`Job not found: ${jobId}`);
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(JSON.stringify(orch.listJobs(), null, 2));
      }
      return;
    }

    if (cmd === 'stop') {
      const jobId = getFlag(flags, 'job');
      if (!jobId) throw new Error('Missing --job <jobId>');
      const res = orch.stopJob(jobId, getFlag(flags, 'reason') ?? 'Stopped via CLI');
      if (!res) {
        console.error(`Job not found: ${jobId}`);
        process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'check-stalled') {
      const escalated = orch.checkStalledQueue();
      console.log(JSON.stringify({ escalatedCount: escalated.length, escalated }, null, 2));
      return;
    }

    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    orch.close();
  }
}

try {
  main();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
