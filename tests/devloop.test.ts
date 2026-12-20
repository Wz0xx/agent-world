import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeGateFingerprint,
  computeProjectSnapshot,
  createDevLoopOrchestrator,
  extractAndVerifyGateZip,
  fileSha256,
  runTrustedGate,
} from '../src/devloop/index.ts';

function setupMiniWorkspace(options?: { pass?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'aw-devloop-'));
  const projectDir = join(root, 'project');
  const gateDir = join(root, 'gate');
  const outDir = join(root, 'runs');
  const stateDir = join(root, 'state');
  const sharedDir = join(root, 'shared');

  mkdirSync(join(projectDir, 'src', 'feature'), { recursive: true });
  mkdirSync(join(projectDir, 'tests'), { recursive: true });
  mkdirSync(gateDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  writeFileSync(join(projectDir, 'package.json'), JSON.stringify({ name: 'mini', type: 'module' }, null, 2));
  writeFileSync(join(projectDir, 'config.example.json'), JSON.stringify({ ownerQQ: '' }, null, 2));
  writeFileSync(join(projectDir, 'src', 'feature', 'index.ts'), 'export const value = 1;\n');
  writeFileSync(join(projectDir, 'tests', 'mini.test.ts'), '// placeholder\n');

  const checkScript = [
    "import { readFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    "const txt = readFileSync(join(process.cwd(), 'src', 'feature', 'index.ts'), 'utf8');",
    "if (!txt.includes('value = 2')) {",
    "  console.error('Expected value = 2');",
    "  process.exit(1);",
    "}",
    "console.log('PASS mini-check');",
  ].join('\n');
  writeFileSync(join(gateDir, 'check.mjs'), checkScript);
  const checkHash = fileSha256(join(gateDir, 'check.mjs'));
  writeFileSync(join(gateDir, 'scripts.sha256'), `${checkHash} check.mjs\n`);

  const verifyScript = [
    "import { readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync, mkdtempSync, copyFileSync, realpathSync, renameSync } from 'node:fs';",
    "import { dirname, join, resolve } from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "import { createHash } from 'node:crypto';",
    "import { spawnSync } from 'node:child_process';",
    "const here = dirname(fileURLToPath(import.meta.url));",
    "const source = realpathSync(resolve(process.argv[2]));",
    "const parent = realpathSync(resolve(process.argv[3]));",
    "const sha = b => createHash('sha256').update(b).digest('hex');",
    "const fileHash = f => sha(readFileSync(f));",
    "function snapshot() {",
    "  const entries = {};",
    "  function scan(name) {",
    "    const file = join(source, name), stat = lstatSync(file);",
    "    if (stat.isDirectory()) { for (const n of readdirSync(file).sort()) scan(name + '/' + n); }",
    "    else if (stat.isFile()) entries[name] = fileHash(file);",
    "  }",
    "  for (const name of ['package.json', 'config.example.json', 'src', 'tests']) scan(name);",
    "  return entries;",
    "}",
    "const files = snapshot(), version = sha(JSON.stringify(files));",
    "const dir = mkdtempSync(join(parent, 'mini-run-'));",
    "for (const [name] of Object.entries(files)) {",
    "  const p = join(dir, name); mkdirSync(dirname(p), { recursive: true }); copyFileSync(join(source, name), p);",
    "}",
    "const hashes = Object.fromEntries(readFileSync(join(here, 'scripts.sha256'), 'utf8').trim().split(/\\r?\\n/).map(l => { const [h, n] = l.trim().split(/\\s+/); return [n, h.toLowerCase()]; }));",
    "copyFileSync(join(here, 'check.mjs'), join(dir, 'check.mjs'));",
    "const gate = sha(fileHash(fileURLToPath(import.meta.url)) + JSON.stringify(hashes));",
    "console.log('RUN', dir, version);",
    "const p = spawnSync(process.execPath, ['check.mjs'], { cwd: dir, encoding: 'utf8', shell: false });",
    "const log = (p.stdout || '') + '\\n' + (p.stderr || '');",
    "writeFileSync(join(dir, 'check.log'), log);",
    "const passed = p.status === 0;",
    "const run = { version, gate, node: process.version, started: new Date().toISOString(), finished: new Date().toISOString(), status: passed ? 'regression_pass' : 'needs_review', results: [{ id: 'check', exit: p.status, signal: p.signal, passed, log: 'check.log', sha256: sha(log) }] };",
    "writeFileSync(join(dir, 'result.tmp'), JSON.stringify(run, null, 2)); renameSync(join(dir, 'result.tmp'), join(dir, 'result.json'));",
    "console.log(run.status); process.exitCode = passed ? 0 : 1;",
  ].join('\n');
  writeFileSync(join(gateDir, 'verify.mjs'), verifyScript);

  if (options?.pass) {
    writeFileSync(join(projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
  }

  const cleanup = () => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore transient Windows temp handle release delay
    }
  };
  return { root, projectDir, gateDir, outDir, stateDir, sharedDir, cleanup };
}

describe('devloop phase 1 orchestrator', () => {
  it('validates gate integrity and rejects gate inside project directory', () => {
    const ws = setupMiniWorkspace({ pass: true });
    try {
      const fp = computeGateFingerprint(ws.gateDir);
      assert.equal(fp.ok, true);

      const insideRes = runTrustedGate({
        projectDir: ws.projectDir,
        gateDir: join(ws.projectDir, 'src'),
        outputParentDir: ws.outDir,
        jobId: 'j-inside',
        round: 1,
      });
      assert.equal(insideRes.status, 'error');
      assert.equal(insideRes.integrityError, true);

      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });
      const { job } = orch.createJob({ goal: 'integrity check', allowedPaths: ['src/feature/'] });

      // Tamper with gate script after job creation
      writeFileSync(join(ws.gateDir, 'check.mjs'), '// tampered\n');
      const ready = orch.submitReady({ jobId: job.jobId, round: 1, summary: 'ready' });
      assert.equal(ready.accepted, false);
      assert.equal(ready.reason, 'gate_integrity_mismatch');
      assert.equal(ready.job?.status, 'ESCALATED_TO_OWNER');
      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('runs full happy path, matches verify.mjs version exactly, and redacts paths in shared artifacts', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });
      const { job } = orch.createJob({
        goal: `Update value in ${ws.projectDir}\\src\\feature\\index.ts`,
        allowedPaths: ['src/feature/'],
      });

      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
      const snap = computeProjectSnapshot(ws.projectDir);

      const ready = orch.submitReady({
        jobId: job.jobId,
        round: 1,
        summary: `Updated ${ws.projectDir}\\src\\feature\\index.ts with accessToken="super-secret-123"`,
      });
      assert.equal(ready.accepted, true);
      assert.equal(ready.duplicate, false);
      assert.equal(ready.job.status, 'GATE_RUNNING');

      const processed = orch.processNextQueueItem('worker-1');
      assert.ok(processed);
      assert.equal(processed.gateResult.status, 'regression_pass');
      assert.equal(processed.gateResult.version, snap.version);
      assert.equal(processed.job.status, 'REVIEW_WORKING');

      const reviewed = orch.submitReviewVerdict({
        jobId: job.jobId,
        round: 1,
        version: snap.version,
        gate: processed.gateResult.gate,
        reviewer: 'codex-readonly',
        verdict: 'approve',
        notes: 'All checks look clean.',
      });
      assert.equal(reviewed.accepted, true);
      assert.equal(reviewed.job.status, 'READY_FOR_OWNER');

      // Shared artifacts must redact absolute paths and secrets
      const handoffRaw = readFileSync(join(ws.sharedDir, job.jobId, 'round-1', 'dev-handoff.json'), 'utf8');
      const statusMd = readFileSync(join(ws.sharedDir, job.jobId, 'status.md'), 'utf8');
      assert.equal(handoffRaw.includes('super-secret-123'), false);
      assert.equal(handoffRaw.includes(ws.projectDir), false);
      assert.equal(statusMd.includes(ws.projectDir), false);
      assert.equal(processed.notice.includes(ws.projectDir), false);

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('deduplicates repeated ready signals and allows only one worker to claim', () => {
    const ws = setupMiniWorkspace({ pass: true });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });
      const { job } = orch.createJob({ goal: 'queue test', allowedPaths: ['src/feature/'] });

      const r1 = orch.submitReady({ jobId: job.jobId, round: 1, summary: 'first' });
      const r2 = orch.submitReady({ jobId: job.jobId, round: 1, summary: 'duplicate' });
      assert.equal(r1.accepted && !r1.duplicate, true);
      assert.equal(r2.accepted && r2.duplicate, true);

      const c1 = orch.store.claimNextQueueItem('worker-a', 60_000);
      const c2 = orch.store.claimNextQueueItem('worker-b', 60_000);
      assert.ok(c1);
      assert.equal(c2, null);

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('supports automatic rework loop up to 2 fix rounds and escalates when exhausted', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });
      const { job } = orch.createJob({ goal: 'fix value', allowedPaths: ['src/feature/'], maxFixRounds: 2 });

      // Round 1: gate fails -> returns directly to DEV_WORKING (round 2)
      assert.equal(orch.submitReady({ jobId: job.jobId, round: 1, summary: 'attempt 1' }).accepted, true);
      const p1 = orch.processNextQueueItem('w1')!;
      assert.equal(p1.gateResult.status, 'needs_review');
      assert.equal(p1.job.status, 'DEV_WORKING');
      assert.equal(p1.job.currentRound, 2);

      // Round 2: fix value -> gate passes -> review requests changes -> round 3 DEV_WORKING
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
      assert.equal(orch.submitReady({ jobId: job.jobId, round: 2, summary: 'attempt 2' }).accepted, true);
      const p2 = orch.processNextQueueItem('w1')!;
      assert.equal(p2.job.status, 'REVIEW_WORKING');
      const rev2 = orch.submitReviewVerdict({
        jobId: job.jobId,
        round: 2,
        version: p2.gateResult.version,
        reviewer: 'codex-readonly',
        verdict: 'request_changes',
        blockers: [{ id: 'b1', severity: 'medium', area: 'feature', summary: 'add export comment' }],
        notes: 'Need doc comment',
      });
      assert.equal(rev2.accepted, true);
      assert.equal(rev2.job.status, 'DEV_WORKING');
      assert.equal(rev2.job.currentRound, 3);

      // Round 3: still requested changes -> maxFixRounds=2 exhausted -> ESCALATED_TO_OWNER
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), '// doc\nexport const value = 2;\n');
      assert.equal(orch.submitReady({ jobId: job.jobId, round: 3, summary: 'attempt 3' }).accepted, true);
      const p3 = orch.processNextQueueItem('w1')!;
      assert.equal(p3.job.status, 'REVIEW_WORKING');
      const rev3 = orch.submitReviewVerdict({
        jobId: job.jobId,
        round: 3,
        version: p3.gateResult.version,
        reviewer: 'codex-readonly',
        verdict: 'request_changes',
        blockers: [{ id: 'b2', severity: 'medium', area: 'feature', summary: 'still missing edge check' }],
        notes: 'One more issue',
      });
      assert.equal(rev3.accepted, true);
      assert.equal(rev3.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(rev3.job.escalationReason, 'max_rounds_exceeded');

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('escalates on unchanged version and repeated failure signature', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });

      // Unchanged version
      const j1 = orch.createJob({ goal: 'unchanged test', allowedPaths: ['src/feature/'] }).job;
      assert.equal(orch.submitReady({ jobId: j1.jobId, round: 1, summary: 'r1' }).accepted, true);
      assert.equal(orch.processNextQueueItem('w1')!.job.currentRound, 2);
      const unchanged = orch.submitReady({ jobId: j1.jobId, round: 2, summary: 'r2 no change' });
      assert.equal(unchanged.accepted, false);
      assert.equal(unchanged.reason, 'unchanged_version');
      assert.equal(unchanged.job?.status, 'ESCALATED_TO_OWNER');

      // Repeated failure signature
      const j2 = orch.createJob({ goal: 'repeat fail test', allowedPaths: ['src/feature/'] }).job;
      assert.equal(orch.submitReady({ jobId: j2.jobId, round: 1, summary: 'r1' }).accepted, true);
      assert.equal(orch.processNextQueueItem('w1')!.job.currentRound, 2);
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 999;\n');
      assert.equal(orch.submitReady({ jobId: j2.jobId, round: 2, summary: 'r2 wrong value' }).accepted, true);
      const rep = orch.processNextQueueItem('w1')!;
      assert.equal(rep.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(rep.job.escalationReason, 'repeated_failure_signature');

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('escalates on disallowed path changes and invalidates stale review verdicts', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
      });

      const j1 = orch.createJob({ goal: 'path guard', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'config.example.json'), JSON.stringify({ ownerQQ: 'tamper' }));
      const disallowed = orch.submitReady({ jobId: j1.jobId, round: 1, summary: 'bad edit' });
      assert.equal(disallowed.accepted, false);
      assert.equal(disallowed.reason, 'disallowed_path_change');

      // Restore config.example.json and test stale review invalidation
      writeFileSync(join(ws.projectDir, 'config.example.json'), JSON.stringify({ ownerQQ: '' }, null, 2));
      const j2 = orch.createJob({ goal: 'stale review test', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
      assert.equal(orch.submitReady({ jobId: j2.jobId, round: 1, summary: 'ok' }).accepted, true);
      const p = orch.processNextQueueItem('w1')!;
      assert.equal(p.job.status, 'REVIEW_WORKING');

      // Mutate source after gate passed -> review verdict for old version must be rejected
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 3;\n');
      const staleRev = orch.submitReviewVerdict({
        jobId: j2.jobId,
        round: 1,
        version: p.gateResult.version,
        reviewer: 'codex-readonly',
        verdict: 'approve',
        notes: 'stale approval',
      });
      assert.equal(staleRev.accepted, false);
      assert.equal(staleRev.reason, 'stale_review_version');

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('supports stopJob and escalates stalled claimed queue items', () => {
    const ws = setupMiniWorkspace({ pass: true });
    try {
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
        leaseMs: 50,
      });

      const j1 = orch.createJob({ goal: 'stop test', allowedPaths: ['src/feature/'] }).job;
      assert.equal(orch.submitReady({ jobId: j1.jobId, round: 1, summary: 'go' }).accepted, true);
      const stopped = orch.stopJob(j1.jobId, 'owner cancelled');
      assert.equal(stopped?.job.status, 'STOPPED');
      assert.equal(orch.submitReady({ jobId: j1.jobId, round: 1, summary: 'late' }).accepted, false);

      const j2 = orch.createJob({ goal: 'stall test', allowedPaths: ['src/feature/'] }).job;
      assert.equal(orch.submitReady({ jobId: j2.jobId, round: 1, summary: 'go' }).accepted, true);
      const claimed = orch.store.claimNextQueueItem('dead-worker', 50, 1000);
      assert.ok(claimed);
      const stalled = orch.checkStalledQueue(2000);
      assert.equal(stalled.length, 1);
      assert.equal(stalled[0]!.jobId, j2.jobId);
      assert.equal(stalled[0]!.escalationReason, 'queue_stalled');

      orch.close();
    } finally {
      ws.cleanup();
    }
  });

  it('guards against stop/expire races, detects root out-of-snapshot edits, escalates repeated review/stale, and checks gate before review sign-off', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      let during: () => void = () => {};
      let fakeStatus: 'regression_pass' | 'stale' = 'regression_pass';
      const other = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
        leaseMs: 60_000,
      });
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
        leaseMs: 60_000,
        gateRunner: ({ jobId, round, expectedGateSha256 }) => {
          const version = computeProjectSnapshot(ws.projectDir).version;
          during();
          return {
            jobId,
            round,
            status: fakeStatus,
            version,
            gate: expectedGateSha256 ?? '',
            checks: [{ id: 'suite', passed: fakeStatus === 'regression_pass', exit: 0, signal: null, logSha256: '' }],
            nodeVersion: process.version,
            startedAt: 't',
            finishedAt: 't',
            failedChecks: [],
            sanitizedFailureSummary: '',
          };
        },
      });

      // 1. Stop during gate run must discard late gate result
      const jStop = orch.createJob({ goal: 'stop-during', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
      assert.equal(orch.submitReady({ jobId: jStop.jobId, round: 1, summary: 'r1' }).accepted, true);
      during = () => { other.stopJob(jStop.jobId, 'stop mid-flight'); };
      const stopRes = orch.processNextQueueItem('w1')!;
      assert.equal(stopRes.discarded, true);
      assert.equal(other.getJobStatus(jStop.jobId)!.job.status, 'STOPPED');

      // 2. Lease expiry during gate run must discard late gate result
      const jExp = orch.createJob({ goal: 'expire-during', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 3;\n');
      assert.equal(orch.submitReady({ jobId: jExp.jobId, round: 1, summary: 'r1' }).accepted, true);
      during = () => { other.checkStalledQueue(Date.now() + 120_000); };
      const expRes = orch.processNextQueueItem('w1')!;
      assert.equal(expRes.discarded, true);
      assert.equal(other.getJobStatus(jExp.jobId)!.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(other.getJobStatus(jExp.jobId)!.job.escalationReason, 'queue_stalled');

      // 3. Out-of-snapshot root file additions (.env, README.md) must be blocked
      during = () => {};
      const jEnv = orch.createJob({ goal: 'env-guard', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, '.env'), 'DUMMY=1\n');
      const envRes = orch.submitReady({ jobId: jEnv.jobId, round: 1, summary: 'env' });
      assert.equal(envRes.accepted, false);
      assert.equal(envRes.reason, 'disallowed_path_change');
      rmSync(join(ws.projectDir, '.env'), { force: true });

      const jReadme = orch.createJob({ goal: 'readme-guard', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'README.md'), 'hi\n');
      const readmeRes = orch.submitReady({ jobId: jReadme.jobId, round: 1, summary: 'readme' });
      assert.equal(readmeRes.accepted, false);
      assert.equal(readmeRes.reason, 'disallowed_path_change');
      rmSync(join(ws.projectDir, 'README.md'), { force: true });

      // 4. Repeated review blockers across regression_pass must escalate
      const jRev = orch.createJob({ goal: 'same-review', allowedPaths: ['src/feature/'] }).job;
      for (let r = 1; r <= 2; r += 1) {
        writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), `export const value = ${10 + r};\n`);
        assert.equal(orch.submitReady({ jobId: jRev.jobId, round: r, summary: `r${r}` }).accepted, true);
        const pr = orch.processNextQueueItem('w1')!;
        orch.submitReviewVerdict({
          jobId: jRev.jobId,
          round: r,
          version: pr.gateResult.version,
          reviewer: 'qa',
          verdict: 'request_changes',
          blockers: [{ id: 'b', severity: 'blocker', area: 'qa', summary: 'same defect' }],
          notes: 'same',
        });
      }
      assert.equal(other.getJobStatus(jRev.jobId)!.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(other.getJobStatus(jRev.jobId)!.job.escalationReason, 'repeated_failure_signature');

      // 5. Repeated stale gate results must escalate with stale_workspace
      fakeStatus = 'stale';
      const jStale = orch.createJob({ goal: 'same-stale', allowedPaths: ['src/feature/'] }).job;
      for (let r = 1; r <= 2; r += 1) {
        writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), `export const value = ${20 + r};\n`);
        assert.equal(orch.submitReady({ jobId: jStale.jobId, round: r, summary: `r${r}` }).accepted, true);
        orch.processNextQueueItem('w1');
      }
      assert.equal(other.getJobStatus(jStale.jobId)!.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(other.getJobStatus(jStale.jobId)!.job.escalationReason, 'stale_workspace');

      // 6. Gate change before review sign-off must be rejected and escalate
      fakeStatus = 'regression_pass';
      const jGate = orch.createJob({ goal: 'gate-change-review', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 30;\n');
      assert.equal(orch.submitReady({ jobId: jGate.jobId, round: 1, summary: 'ok' }).accepted, true);
      const pg = orch.processNextQueueItem('w1')!;
      writeFileSync(join(ws.gateDir, 'verify.mjs'), '\n', { flag: 'a' });
      const badSignoff = orch.submitReviewVerdict({
        jobId: jGate.jobId,
        round: 1,
        version: pg.gateResult.version,
        reviewer: 'qa',
        verdict: 'approve',
        notes: 'should reject',
      });
      assert.equal(badSignoff.accepted, false);
      assert.equal(badSignoff.reason, 'gate_integrity_mismatch');
      assert.equal(other.getJobStatus(jGate.jobId)!.job.status, 'ESCALATED_TO_OWNER');

      // 7. init-gate rejects project ancestor and unknown non-empty directory
      const unknownDir = join(ws.root, 'unknown-dir');
      mkdirSync(unknownDir, { recursive: true });
      writeFileSync(join(unknownDir, 'keep.txt'), 'precious');
      const dummyZip = join(ws.root, 'dummy.zip');
      writeFileSync(dummyZip, 'not-a-zip');
      assert.throws(() => extractAndVerifyGateZip(dummyZip, ws.root, ws.projectDir), /ancestor/i);
      assert.throws(() => extractAndVerifyGateZip(dummyZip, unknownDir, ws.projectDir), /not a managed devloop gate/i);
      assert.equal(readFileSync(join(unknownDir, 'keep.txt'), 'utf8'), 'precious');

      orch.close();
      other.close();
    } finally {
      ws.cleanup();
    }
  });

  it('blocks post-ready scope drift across pre-gate, mid-gate, and pre-review checkpoints and tolerates polluted PSModulePath', () => {
    const ws = setupMiniWorkspace({ pass: false });
    try {
      let during: () => void = () => {};
      let gateCalled = 0;
      const orch = createDevLoopOrchestrator({
        projectDir: ws.projectDir,
        stateDir: ws.stateDir,
        sharedDir: ws.sharedDir,
        defaultGateDir: ws.gateDir,
        defaultOutputParentDir: ws.outDir,
        gateRunner: ({ jobId, round, expectedGateSha256 }) => {
          gateCalled += 1;
          const version = computeProjectSnapshot(ws.projectDir).version;
          during();
          return {
            jobId,
            round,
            status: 'regression_pass',
            version,
            gate: expectedGateSha256 ?? '',
            checks: [{ id: 'suite', passed: true, exit: 0, signal: null, logSha256: '' }],
            nodeVersion: process.version,
            startedAt: 't',
            finishedAt: 't',
            failedChecks: [],
            sanitizedFailureSummary: '',
          };
        },
      });

      // Checkpoint A: disallowed drift between ready and gate claim/start
      const jA = orch.createJob({ goal: 'drift-pre-gate', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 2;\n');
      assert.equal(orch.submitReady({ jobId: jA.jobId, round: 1, summary: 'ok' }).accepted, true);
      writeFileSync(join(ws.projectDir, '.env'), 'FAKE=1\n');
      gateCalled = 0;
      const rA = orch.processNextQueueItem('w1')!;
      assert.equal(gateCalled, 0);
      assert.equal(rA.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(rA.job.escalationReason, 'disallowed_path_change');
      rmSync(join(ws.projectDir, '.env'), { force: true });

      // Checkpoint B: disallowed drift during gate run
      const jB = orch.createJob({ goal: 'drift-mid-gate', allowedPaths: ['src/feature/'] }).job;
      writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), 'export const value = 3;\n');
      assert.equal(orch.submitReady({ jobId: jB.jobId, round: 1, summary: 'ok' }).accepted, true);
      during = () => {
        writeFileSync(join(ws.projectDir, 'README.md'), 'QA\n');
      };
      const rB = orch.processNextQueueItem('w1')!;
      assert.equal(rB.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(rB.job.escalationReason, 'disallowed_path_change');
      rmSync(join(ws.projectDir, 'README.md'), { force: true });
      during = () => {};

      // Checkpoint C: disallowed drift after gate pass before review sign-off
      for (const rel of ['.env', 'README.md']) {
        const jC = orch.createJob({ goal: `drift-review-${rel}`, allowedPaths: ['src/feature/'] }).job;
        writeFileSync(join(ws.projectDir, 'src', 'feature', 'index.ts'), `export const value = '${rel}';\n`);
        assert.equal(orch.submitReady({ jobId: jC.jobId, round: 1, summary: 'ok' }).accepted, true);
        const pC = orch.processNextQueueItem('w1')!;
        assert.equal(pC.job.status, 'REVIEW_WORKING');
        writeFileSync(join(ws.projectDir, rel), 'QA_ONLY\n');
        const rev = orch.submitReviewVerdict({
          jobId: jC.jobId,
          round: 1,
          version: pC.gateResult.version,
          reviewer: 'qa',
          verdict: 'approve',
          notes: 'should reject',
        });
        assert.equal(rev.accepted, false);
        assert.equal(rev.reason, 'disallowed_path_change');
        assert.equal(orch.getJobStatus(jC.jobId)!.job.status, 'ESCALATED_TO_OWNER');
        rmSync(join(ws.projectDir, rel), { force: true });
      }

      // Check ZipFile extraction works even when PSModulePath is polluted (simulating PS 7) using a self-contained zip
      const miniZip = join(ws.root, 'mini-gate.zip');
      const psEsc = (v: string) => `'${v.replace(/'/g, "''")}'`;
      const zipRes = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory(${psEsc(ws.gateDir)}, ${psEsc(miniZip)});`,
        ],
        { shell: false, windowsHide: true, encoding: 'utf8', timeout: 30_000 },
      );
      assert.equal(zipRes.status, 0, zipRes.stderr || zipRes.stdout);

      const targetGate = join(ws.root, 'ps7-gate');
      const origPsMod = process.env.PSModulePath;
      process.env.PSModulePath = 'C:\\nonexistent\\ps7\\Modules';
      try {
        const extracted = extractAndVerifyGateZip(miniZip, targetGate, ws.projectDir);
        assert.ok(extracted.gate.length === 64);
      } finally {
        if (origPsMod === undefined) delete process.env.PSModulePath;
        else process.env.PSModulePath = origPsMod;
      }

      orch.close();
    } finally {
      ws.cleanup();
    }
  });
});
