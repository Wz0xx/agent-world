import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileSha256 } from '../src/devloop/index.ts';

// Copied from tests/devloop.test.ts (phase 1) so phase 2 tests share the same mini gate.
export function setupMiniWorkspace(options?: { pass?: boolean }) {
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
