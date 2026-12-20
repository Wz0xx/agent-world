// Offline smoke test only: no profiles, providers, QQ adapters or live state.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { setupMiniWorkspace } from '../../tests/devloop-fixture.ts';
import { createDevLoopOrchestrator } from './orchestrator.ts';
import { createTaskWorkspace } from './workspace.ts';
import { createProposalWorkers, type TaskChannel } from './proposal-workers.ts';
import { gateEnvironment } from './gate-runner.ts';

const probe = fileURLToPath(new URL('../../tests/devloop-probe.mjs', import.meta.url));

// The only built-in profile. Never reads a project name or a path from a message.
export function createOfflineRun(scenario: string, jobDir?: string) {
  if (!['A01','A02','A03'].includes(scenario)) throw Error('invalid_scenario');
  const w = setupMiniWorkspace();
  try {
    const ws = createTaskWorkspace(w.projectDir,['src/feature/index.ts'],jobDir);
    function channel(): TaskChannel {
      return (input,signal) => new Promise((resolve,reject) => {
        const child = spawn(process.execPath, [
          '--no-warnings','--permission','--allow-fs-read='+probe,probe,scenario,
        ], {cwd:ws.root, windowsHide:true, shell:false, signal, env:gateEnvironment(),stdio:['pipe','pipe','pipe']});
        let output = '';
        child.on('error',reject);
        child.stdout.setEncoding('utf8').on('data', chunk => {output += chunk;});
        child.stderr.resume();
        child.stdin.on('error',()=>{});
        child.on('close', code => code === 0 ? resolve(output) : reject(Error('fixture_exit')));
        child.stdin.end(input);
      });
    }
    const dir = jobDir ?? ws.root;
    const out = join(dir, 'runs');
    mkdirSync(out, { recursive:true });
    const orch = createDevLoopOrchestrator({
      projectDir:ws.projectDir, stateDir:join(dir,'control'), sharedDir:join(dir,'evidence'),
      defaultGateDir:w.gateDir, defaultOutputParentDir:out,
    });
    const workers = createProposalWorkers(ws,channel(),channel());
    workers.devWorker.id = 'offline-developer';
    workers.reviewWorker.id = 'offline-reviewer';
    return {orch, ws, workers, cleanup:w.cleanup};
  } catch (error) {
    w.cleanup();
    throw error;
  }
}
