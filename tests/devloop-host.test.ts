import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  approve,
  createDevLoopHost,
  createDevLoopOrchestrator,
  createScriptedDevWorker,
  createScriptedReviewWorker,
  hangUntilAborted,
  requestChanges,
  runTrustedGate,
  validateReviewOutput,
  writeFiles,
  type CallLog,
  type DevScriptStep,
  type HostNoticeKind,
  type ReviewScriptStep,
} from '../src/devloop/index.ts';
import { setupMiniWorkspace } from './devloop-fixture.ts';

const PASS_SRC = 'export const value = 2;\n';
const FAIL_SRC = 'export const value = 3;\n';

function setupHost(opts: {
  dev: DevScriptStep[];
  review: ReviewScriptStep[];
  gateHook?: (ctx: { ws: ReturnType<typeof setupMiniWorkspace>; host: () => ReturnType<typeof createDevLoopHost>; jobId: () => string }) => void;
  budget?: Parameters<typeof createDevLoopHost>[0]['budget'];
}) {
  const ws = setupMiniWorkspace();
  const log: CallLog[] = [];
  const notices: Array<{ kind: HostNoticeKind; text: string }> = [];
  let gateCalls = 0;
  let hostRef: ReturnType<typeof createDevLoopHost> | null = null;
  let jobIdRef = '';
  const orch = createDevLoopOrchestrator({
    projectDir: ws.projectDir,
    stateDir: ws.stateDir,
    sharedDir: ws.sharedDir,
    defaultGateDir: ws.gateDir,
    defaultOutputParentDir: ws.outDir,
    gateRunner: (o) => {
      gateCalls += 1;
      opts.gateHook?.({ ws, host: () => hostRef!, jobId: () => jobIdRef });
      return runTrustedGate(o);
    },
  });
  const host = createDevLoopHost({
    orchestrator: orch,
    devWorker: createScriptedDevWorker(opts.dev, log),
    reviewWorker: createScriptedReviewWorker(opts.review, log),
    gateOutputParentDir: ws.outDir,
    onNotice: (kind, _jobId, text) => notices.push({ kind, text }),
    ...(opts.budget ? { budget: opts.budget } : {}),
  });
  hostRef = host;
  const create = () => {
    const { job } = host.createTask({ goal: 'make value equal 2', gateDir: ws.gateDir, allowedPaths: ['src/', 'tests/'] });
    jobIdRef = job.jobId;
    return job.jobId;
  };
  const counts = () => ({
    dev: log.filter((c) => c.role === 'dev').length,
    review: log.filter((c) => c.role === 'review').length,
    gate: gateCalls,
  });
  const cleanup = () => {
    host.close();
    orch.close();
    ws.cleanup();
  };
  return { ws, orch, host, log, notices, create, counts, cleanup };
}

describe('devloop phase 2A host', () => {
  it('A01: one command, first round passes, stops at READY_FOR_OWNER', async () => {
    const t = setupHost({ dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })], review: [approve()] });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'READY_FOR_OWNER');
      assert.deepEqual(t.counts(), { dev: 1, review: 1, gate: 1 });
      assert.deepEqual(t.notices.map((n) => n.kind), ['accepted', 'completed']);
      // Further steps do nothing (no auto merge / deploy / re-dispatch).
      const again = await t.host.step(jobId);
      assert.equal(again.action, 'idle_terminal');
      assert.deepEqual(t.counts(), { dev: 1, review: 1, gate: 1 });
    } finally {
      t.cleanup();
    }
  });

  it('A02: gate fails round 1, passes round 2, no owner relay needed', async () => {
    const t = setupHost({
      dev: [
        writeFiles({ 'src/feature/index.ts': FAIL_SRC }, 'first try'),
        (ctx) => {
          assert.ok(ctx.previousGate, 'fix round must receive previous gate failure');
          assert.ok(ctx.previousGate!.failedChecks.includes('check'));
          return writeFiles({ 'src/feature/index.ts': PASS_SRC }, 'fixed')(ctx);
        },
      ],
      review: [approve()],
    });
    try {
      const jobId = t.create();
      const trace = await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'READY_FOR_OWNER', JSON.stringify(trace));
      assert.equal(st.job.currentRound, 2);
      assert.deepEqual(t.counts(), { dev: 2, review: 1, gate: 2 });
      assert.deepEqual(st.counts, { dev: 2, review: 1, total: 3 });
    } finally {
      t.cleanup();
    }
  });

  it('A03: review requests changes, fix round approved, blocker id carried into fix context', async () => {
    const t = setupHost({
      dev: [
        writeFiles({ 'src/feature/index.ts': PASS_SRC }),
        (ctx) => {
          assert.deepEqual(ctx.previousBlockers.map((b) => b.id), ['STYLE-01']);
          return writeFiles({ 'src/feature/index.ts': `// documented\n${PASS_SRC}` }, 'addressed STYLE-01')(ctx);
        },
      ],
      review: [requestChanges('STYLE-01', 'missing doc comment', 'open src/feature/index.ts'), approve('fixed')],
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'READY_FOR_OWNER');
      assert.deepEqual(t.counts(), { dev: 2, review: 2, gate: 2 });
      assert.equal(st.rounds[0]!.verdict?.verdict, 'request_changes');
      assert.equal(st.rounds[1]!.verdict?.verdict, 'approve');
      assert.equal(st.rounds[1]!.verdict?.reviewer, 'fake-codex-readonly');
    } finally {
      t.cleanup();
    }
  });

  it('A04: dev budget exhausted escalates instead of a further round', async () => {
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': FAIL_SRC })],
      review: [approve()],
      budget: { maxDevDispatches: 1 },
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(st.job.escalationReason, 'budget_exceeded');
      assert.deepEqual(t.counts(), { dev: 1, review: 0, gate: 1 });
      assert.deepEqual(t.notices.map((n) => n.kind), ['accepted', 'needs_decision']);
    } finally {
      t.cleanup();
    }
  });

  it('A06a: stop during dev aborts worker, late result discarded', async () => {
    let host: ReturnType<typeof createDevLoopHost> | null = null;
    let jobId = '';
    const t = setupHost({
      dev: [hangUntilAborted(() => setImmediate(() => host!.stop(jobId, 'owner said stop'))) as DevScriptStep],
      review: [approve()],
    });
    host = t.host;
    try {
      jobId = t.create();
      const r = await t.host.step(jobId);
      assert.equal(r.action, 'discarded');
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'STOPPED');
      assert.equal(st.dispatches[0]!.status, 'cancelled');
      assert.deepEqual(t.counts(), { dev: 1, review: 0, gate: 0 });
      assert.equal((await t.host.step(jobId)).action, 'idle_terminal');
      assert.deepEqual(t.notices.map((n) => n.kind), ['accepted', 'stopped']);
    } finally {
      t.cleanup();
    }
  });

  it('A06b: stop during gate keeps STOPPED, no review dispatched', async () => {
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })],
      review: [approve()],
      gateHook: ({ host, jobId }) => host().stop(jobId(), 'stop mid gate'),
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'STOPPED');
      assert.deepEqual(t.counts(), { dev: 1, review: 0, gate: 1 });
      assert.equal(st.events.some((e) => e.eventType === 'gate_finished'), false);
    } finally {
      t.cleanup();
    }
  });

  it('A06c: stop during review discards verdict', async () => {
    let host: ReturnType<typeof createDevLoopHost> | null = null;
    let jobId = '';
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })],
      review: [hangUntilAborted(() => setImmediate(() => host!.stop(jobId))) as ReviewScriptStep],
    });
    host = t.host;
    try {
      jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'STOPPED');
      assert.equal(st.rounds[0]!.verdict, null);
      assert.deepEqual(t.counts(), { dev: 1, review: 1, gate: 1 });
    } finally {
      t.cleanup();
    }
  });

  it('A07a: out-of-scope file appears during gate -> escalated, review starts 0 times', async () => {
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })],
      review: [approve()],
      gateHook: ({ ws }) => writeFileSync(join(ws.projectDir, 'README.md'), 'sneaky\n'),
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(st.job.escalationReason, 'disallowed_path_change');
      assert.equal(st.rounds[0]!.gateResult?.status, 'regression_pass', 'raw gate passed, yet job escalated');
      assert.equal(t.counts().review, 0);
      assert.equal(st.counts.review, 0);
    } finally {
      t.cleanup();
    }
  });

  it('A07b: reviewer writes out-of-scope file -> approve is not accepted', async () => {
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })],
      review: [
        (ctx) => {
          writeFileSync(join(ctx.projectDir, 'README.md'), 'reviewer must be read-only\n');
          return { verdict: 'approve', blockers: [], notes: 'ok' };
        },
      ],
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'ESCALATED_TO_OWNER');
      assert.notEqual(st.job.status, 'READY_FOR_OWNER');
      assert.equal(st.rounds[0]!.verdict, null);
    } finally {
      t.cleanup();
    }
  });

  it('A07c: in-scope source changes during review -> stale verdict escalated, not looped', async () => {
    const t = setupHost({
      dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })],
      review: [
        (ctx) => {
          writeFileSync(join(ctx.projectDir, 'src', 'feature', 'index.ts'), `${PASS_SRC}// drift\n`);
          return { verdict: 'approve', blockers: [], notes: 'ok' };
        },
      ],
    });
    try {
      const jobId = t.create();
      await t.host.runUntilSettled(jobId);
      const st = t.host.status(jobId)!;
      assert.equal(st.job.status, 'ESCALATED_TO_OWNER');
      assert.equal(st.job.escalationReason, 'version_mismatch');
      assert.equal(t.counts().review, 1);
    } finally {
      t.cleanup();
    }
  });

  it('A08: lost dispatch (lease expired, no owner) escalates without blind re-dispatch', async () => {
    const t = setupHost({ dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })], review: [approve()] });
    try {
      const jobId = t.create();
      const job = t.orch.store.getJob(jobId)!;
      const claim = t.host.dispatch.claimDevDispatch({
        jobId,
        round: 1,
        workerId: 'crashed-host-worker',
        leaseMs: 1,
        budget: t.host.budget,
        now: job.createdAt,
      });
      assert.equal(claim.ok, true);
      await new Promise((r) => setTimeout(r, 10));
      const r = await t.host.step(jobId);
      assert.equal(r.action, 'escalated');
      const st = t.host.status(jobId)!;
      assert.equal(st.job.escalationReason, 'dispatch_lost');
      assert.equal(t.counts().dev, 0, 'never re-launched the model');
      assert.equal(st.dispatches[0]!.status, 'expired');
    } finally {
      t.cleanup();
    }
  });

  it('A10: free-text or contradictory review output is never accepted', async () => {
    for (const bad of [
      'LGTM 通过',
      { verdict: 'approve', blockers: [{ id: 'X-1', severity: 'high', area: 'src', summary: 's' }], notes: '' },
      { verdict: 'request_changes', blockers: [], notes: 'fix it' },
      { verdict: 'ship_it', blockers: [], notes: '' },
    ]) {
      const t = setupHost({ dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })], review: [() => bad] });
      try {
        const jobId = t.create();
        await t.host.runUntilSettled(jobId);
        const st = t.host.status(jobId)!;
        assert.equal(st.job.status, 'ESCALATED_TO_OWNER', JSON.stringify(bad));
        assert.equal(st.job.escalationReason, 'invalid_review_output');
      } finally {
        t.cleanup();
      }
    }
    assert.equal(validateReviewOutput({ verdict: 'approve', blockers: [], notes: 'ok' }).ok, true);
  });

  it('A05-lite: two hosts on the same DB never double-dispatch a round', async () => {
    const t = setupHost({ dev: [writeFiles({ 'src/feature/index.ts': PASS_SRC })], review: [approve()] });
    try {
      const jobId = t.create();
      const a = t.host.dispatch.claimDevDispatch({ jobId, round: 1, workerId: 'w1', leaseMs: 60_000, budget: t.host.budget });
      const b = t.host.dispatch.claimDevDispatch({ jobId, round: 1, workerId: 'w2', leaseMs: 60_000, budget: t.host.budget });
      assert.equal(a.ok, true);
      assert.equal(b.ok, false);
      if (!b.ok) assert.equal(b.reason, 'dev_already_dispatched');
      // Second host sees a live foreign dispatch and waits.
      const r = await t.host.step(jobId);
      assert.equal(r.action, 'waiting_on_dispatch');
      assert.equal(t.counts().dev, 0);
    } finally {
      t.cleanup();
    }
  });
});
