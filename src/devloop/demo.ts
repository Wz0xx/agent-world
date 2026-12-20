// Offline smoke test only; no real profiles, providers, QQ or live state.
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createDevLoopHost } from './host.ts';
import { createOfflineRun } from './offline.ts';

const scenario = process.argv[2] ?? 'A03';
const {orch, ws, workers, cleanup} = createOfflineRun(scenario);
const host = createDevLoopHost({orchestrator:orch,...workers});
try {
  const {job} = host.createTask({goal:'Offline '+scenario,allowedPaths:['src/feature/index.ts']});
  const trace = await host.runUntilSettled(job.jobId);
  const st = host.status(job.jobId)!;
  const counts = [st.counts.dev, st.rounds.filter(r=>r.gateResult).length, st.counts.review];
  const summary = {scenario, mode:'offline', status:st.job.status, counts, trace,
    events:st.events.map(e=>e.eventType), rounds:st.rounds.map(r=>({round:r.round,version:r.version,
    gate:r.gateResult?.status,verdict:r.verdict?.verdict})), evidence:ws.root};
  writeFileSync(join(ws.root,'report.json'),JSON.stringify(summary,null,2)+'\n');
  console.log(JSON.stringify(summary));
  const expected = scenario === 'A01' ? '1,1,1' : scenario === 'A02' ? '2,2,1' : '2,2,2';
  if (st.job.status !== 'READY_FOR_OWNER' || counts.join(',') !== expected) throw Error('offline_flow_failed');
  ws.exportChanges(st.job.lastVersion!);
} finally {
  host.close();
  orch.close();
  cleanup();
}
