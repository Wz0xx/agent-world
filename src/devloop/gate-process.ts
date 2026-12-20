import { gateEnvironment } from './gate-runner.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../adapters/proc.ts';

// Use .NET's process tree API when PowerShell 7 is present. On slow Windows
// hosts taskkill /T can take several seconds. Only pass our live child's numeric PID.
function stopTree(child: ChildProcess, launched: number) {
  const pid = child.pid;
  const live = () => child.exitCode === null && child.signalCode === null;
  if (!pid || !live()) return;
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGTERM'); } catch { if (live()) child.kill(); }
    return;
  }
  const script = [
    "$ErrorActionPreference='Stop'",
    '$p=[Diagnostics.Process]::GetProcessById(' + pid + ')',
    'if(([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -gt ' + (Date.now()+100) + '){ exit 2 }',
    'if(([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() -lt ' + (launched-1000) + '){ exit 2 }',
    '$p.Kill($true)',
  ].join(';');
  const killer = spawn('pwsh.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
    {windowsHide:true, shell:false, stdio:'ignore', env:gateEnvironment(), timeout:5000});
  killer.on('error',()=>{});
  killer.once('close',code=>{ if (code !== 0 && live()) killProcessTree(pid); });
}

type Outcome = { discarded: boolean; gateResult: { status: string } } | null;

// Only this installation's controller is executable. No shell or worker-supplied command.
export function runGateChild(input: object, signal: AbortSignal): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const launched = Date.now();
    const child = spawn(process.execPath, ['--no-warnings', fileURLToPath(new URL('./gate-child.ts', import.meta.url))],
      { detached:process.platform !== 'win32', env: gateEnvironment(), windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
    const abort = () => {
      stopTree(child, launched);
    };
    signal.addEventListener('abort', abort, { once: true });
    let output = '';
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (output.length < 4096) output += chunk;
      else abort();
    });
    child.once('error', reject);
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted || code !== 0) return reject(new Error('gate_child_failed'));
      try { resolve(JSON.parse(output)); } catch { reject(new Error('gate_child_protocol')); }
    });
    child.stdin.end(JSON.stringify(input));
  });
}
