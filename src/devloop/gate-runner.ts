import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { computeGateFingerprint, isPathOutsideDir, isSameOrAncestorDir, sanitizeTextForSharing } from './snapshot.ts';
import type { GateCheckItem, GateRunResult, GateStatus } from './types.ts';

export function gateEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'TZ']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

const MANAGED_GATE_MARKER = '.devloop-managed-gate';

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function extractAndVerifyGateZip(
  zipPath: string,
  gateDir: string,
  projectDir?: string,
): { gateDir: string; gate: string; verifySha256: string; scripts: Record<string, string> } {
  const absZip = resolve(zipPath);
  const absGate = resolve(gateDir);
  if (!existsSync(absZip)) {
    throw new Error(`Gate zip not found: ${absZip}`);
  }
  if (absGate === parse(absGate).root) {
    throw new Error('Refusing to initialize gate at filesystem root.');
  }
  if (absGate.toLowerCase() === resolve(homedir()).toLowerCase()) {
    throw new Error('Refusing to initialize gate at user home directory.');
  }
  if (projectDir) {
    if (!isPathOutsideDir(absGate, projectDir)) {
      throw new Error('Gate directory must be located outside the project directory.');
    }
    if (isSameOrAncestorDir(absGate, projectDir)) {
      throw new Error('Gate directory must not be the project directory or one of its ancestors.');
    }
  }

  if (existsSync(absGate)) {
    const entries = readdirSync(absGate);
    if (entries.length > 0) {
      const hasMarker = entries.includes(MANAGED_GATE_MARKER);
      const hasGatePair = entries.includes('verify.mjs') && entries.includes('scripts.sha256');
      if (!hasMarker && !hasGatePair) {
        throw new Error('Refusing to replace non-empty directory that is not a managed devloop gate.');
      }
    }
  }

  const parentDir = dirname(absGate);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, '.gate-stage-'));
  let backupDir: string | null = null;

  try {
    const script = [
      'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory(${psSingleQuote(absZip)}, ${psSingleQuote(stageDir)});`,
    ].join(' ');
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.PSModulePath;
    delete cleanEnv.PSMODULEPATH;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: 60_000,
      env: cleanEnv,
    });
    if (res.status !== 0 || res.error) {
      throw new Error(
        `Failed to extract gate zip: ${res.error?.message || res.stderr || res.stdout || `exit ${res.status}`}`,
      );
    }

    const fp = computeGateFingerprint(stageDir);
    if (!fp.ok) {
      throw new Error(`Gate verification failed after extraction: ${fp.reason}`);
    }

    writeFileSync(
      join(stageDir, MANAGED_GATE_MARKER),
      JSON.stringify({ gate: fp.gate, updatedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    );

    if (existsSync(absGate)) {
      backupDir = join(parentDir, `.gate-backup-${Date.now()}-${process.pid}`);
      renameSync(absGate, backupDir);
    }

    try {
      renameSync(stageDir, absGate);
    } catch (swapErr) {
      if (backupDir && existsSync(backupDir) && !existsSync(absGate)) {
        try {
          renameSync(backupDir, absGate);
        } catch {
          // best effort rollback
        }
      }
      throw swapErr;
    }

    if (backupDir && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    return {
      gateDir: absGate,
      gate: fp.gate,
      verifySha256: fp.verifySha256,
      scripts: fp.scripts,
    };
  } catch (err) {
    if (existsSync(stageDir)) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // ignore stage cleanup error
      }
    }
    throw err;
  }
}

function readTail(filePath: string, maxChars = 600): string {
  if (!existsSync(filePath)) return '';
  try {
    const content = readFileSync(filePath, 'utf8');
    if (content.length <= maxChars) return content;
    return content.slice(content.length - maxChars);
  } catch {
    return '';
  }
}

export function runTrustedGate(options: {
  projectDir: string;
  gateDir: string;
  outputParentDir: string;
  expectedGateSha256?: string;
  jobId: string;
  round: number;
  timeoutMs?: number;
}): GateRunResult {
  const startedAt = new Date().toISOString();
  const absProject = resolve(options.projectDir);
  const absGate = resolve(options.gateDir);
  const absOutParent = resolve(options.outputParentDir);

  if (!isPathOutsideDir(absGate, absProject)) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: '',
      gate: '',
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: 'Gate directory must be outside project directory.',
      integrityError: true,
      errorMessage: 'gate_inside_project',
    };
  }
  if (!isPathOutsideDir(absOutParent, absProject)) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: '',
      gate: '',
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: 'Gate output directory must be outside project directory.',
      integrityError: true,
      errorMessage: 'output_inside_project',
    };
  }

  const fp = computeGateFingerprint(absGate);
  if (!fp.ok) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: '',
      gate: '',
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: sanitizeTextForSharing(`Gate integrity error: ${fp.reason}`),
      integrityError: true,
      errorMessage: fp.reason,
    };
  }

  if (options.expectedGateSha256 && fp.gate !== options.expectedGateSha256) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: '',
      gate: fp.gate,
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: 'Gate fingerprint mismatch against expected task baseline.',
      integrityError: true,
      errorMessage: 'gate_fingerprint_mismatch',
    };
  }

  mkdirSync(absOutParent, { recursive: true });

  const proc = spawnSync(
    process.execPath,
    [join(absGate, 'verify.mjs'), absProject, absOutParent],
    {
      cwd: absGate,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 300_000,
      maxBuffer: 8 * 1024 * 1024,
      env: gateEnvironment(),
    },
  );

  const stdout = proc.stdout || '';
  const stderr = proc.stderr || '';
  const runMatch = /^RUN\s+(.+?)\s+([0-9a-f]{64})\s*$/im.exec(stdout);
  if (!runMatch) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: '',
      gate: fp.gate,
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: sanitizeTextForSharing(
        proc.error?.message || stderr || stdout || `verify.mjs exited with code ${proc.status}`,
      ),
      errorMessage: 'missing_run_header',
    };
  }

  const runDir = runMatch[1]!.trim();
  const runVersion = runMatch[2]!.trim().toLowerCase();
  const resultPath = join(runDir, 'result.json');
  if (!existsSync(resultPath)) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: runVersion,
      gate: fp.gate,
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: sanitizeTextForSharing(
        `result.json missing after verify.mjs exit=${proc.status} signal=${proc.signal ?? 'none'}`,
      ),
      errorMessage: 'missing_result_json',
    };
  }

  let parsed: {
    version?: string;
    gate?: string;
    node?: string;
    started?: string;
    finished?: string;
    status?: string;
    results?: Array<{
      id?: string;
      exit?: number | null;
      signal?: string | null;
      passed?: boolean;
      log?: string;
      sha256?: string;
    }>;
  };
  try {
    parsed = JSON.parse(readFileSync(resultPath, 'utf8'));
  } catch (err) {
    return {
      jobId: options.jobId,
      round: options.round,
      status: 'error',
      version: runVersion,
      gate: fp.gate,
      nodeVersion: process.version,
      startedAt,
      finishedAt: new Date().toISOString(),
      checks: [],
      failedChecks: [],
      sanitizedFailureSummary: sanitizeTextForSharing(
        `Failed to parse result.json: ${err instanceof Error ? err.message : String(err)}`,
      ),
      errorMessage: 'invalid_result_json',
    };
  }

  const rawChecks = Array.isArray(parsed.results) ? parsed.results : [];
  const checks: GateCheckItem[] = rawChecks.map((c) => ({
    id: String(c.id ?? 'unknown'),
    exit: c.exit ?? null,
    signal: c.signal ?? null,
    passed: Boolean(c.passed),
    logSha256: String(c.sha256 ?? ''),
  }));
  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.id);

  let status: GateStatus;
  if (parsed.status === 'stale' || proc.status === 2) {
    status = 'stale';
  } else if (parsed.status === 'regression_pass' && proc.status === 0 && !proc.error && failedChecks.length === 0) {
    status = 'regression_pass';
  } else if (parsed.status === 'needs_review' || failedChecks.length > 0 || proc.status === 1) {
    status = 'needs_review';
  } else {
    status = 'error';
  }

  const failureSnippets: string[] = [];
  for (const rc of rawChecks) {
    if (rc.passed) continue;
    const logFile = rc.log ? join(runDir, rc.log) : '';
    const tail = logFile ? readTail(logFile, 450) : '';
    failureSnippets.push(
      `[${String(rc.id ?? 'unknown')} exit=${rc.exit ?? 'null'}] ${sanitizeTextForSharing(tail, 450)}`,
    );
  }

  return {
    jobId: options.jobId,
    round: options.round,
    status,
    version: String(parsed.version ?? runVersion).toLowerCase(),
    gate: String(parsed.gate ?? fp.gate).toLowerCase(),
    nodeVersion: String(parsed.node ?? process.version),
    startedAt: String(parsed.started ?? startedAt),
    finishedAt: String(parsed.finished ?? new Date().toISOString()),
    checks,
    failedChecks,
    sanitizedFailureSummary: sanitizeTextForSharing(failureSnippets.join('\n')),
  };
}
