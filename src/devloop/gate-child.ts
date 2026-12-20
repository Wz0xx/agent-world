import { readFileSync } from 'node:fs';
import { DevLoopStore } from './store.ts';
import { createDevLoopOrchestrator } from './orchestrator.ts';

const { settings, workerId, params } = JSON.parse(readFileSync(0, 'utf8'));
const store = new DevLoopStore(settings.dbPath, true);
const controller = createDevLoopOrchestrator({ ...settings, store });
try {
  const out = controller.processNextQueueItem(workerId, params);
  process.stdout.write(JSON.stringify(out && { discarded: out.discarded, gateResult: { status: out.gateResult.status } }));
} finally {
  controller.close();
}
