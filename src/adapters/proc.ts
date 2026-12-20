import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export interface SpawnProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface SpawnProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
  idleTimedOut: boolean;
}

export function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }
}

export function spawnProcess(options: SpawnProcessOptions): Promise<SpawnProcessResult> {
  return new Promise((resolve, reject) => {
    const isWinShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.command);
    const cmd = isWinShim ? 'cmd.exe' : options.command;
    const cmdArgs = isWinShim ? ['/d', '/s', '/c', options.command, ...options.args] : options.args;

    const child = spawn(cmd, cmdArgs, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let aborted = false;
    let timedOut = false;
    let idleTimedOut = false;
    let settled = false;

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (!options.idleTimeoutMs || options.idleTimeoutMs <= 0) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimedOut = true;
        killProcessTree(child.pid);
        try { child.kill(); } catch {}
      }, options.idleTimeoutMs);
    };
    resetIdleTimer();

    const rlOut = createInterface({ input: child.stdout });
    rlOut.on('line', (line) => {
      resetIdleTimer();
      stdoutLines.push(line);
      options.onStdoutLine?.(line);
    });

    const rlErr = createInterface({ input: child.stderr });
    rlErr.on('line', (line) => {
      resetIdleTimer();
      stderrLines.push(line);
      options.onStderrLine?.(line);
    });

    const onAbort = () => {
      aborted = true;
      killProcessTree(child.pid);
      try { child.kill(); } catch {}
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        try { child.kill(); } catch {}
      }, options.timeoutMs);
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      options.signal?.removeEventListener('abort', onAbort);
      rlOut.close();
      rlErr.close();
    };

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code,
        stdout: stdoutLines.join('\n'),
        stderr: stderrLines.join('\n'),
        aborted,
        timedOut,
        idleTimedOut,
      });
    });

    if (options.stdinText !== undefined) {
      child.stdin.write(options.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}
