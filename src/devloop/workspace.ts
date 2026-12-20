import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { relative, isAbsolute, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { checkAllowedPaths, computeProjectSnapshot, sha256Hex } from './snapshot.ts';

type Snapshot = ReturnType<typeof computeProjectSnapshot>;
type Edit = { path: string; before: string; content: string };
const maxFile = 128 * 1024;

function safePath(rel: string) {
  if (!/^(?:src|tests)\/[A-Za-z0-9._/-]+\.(?:[cm]?[jt]sx?|json|css|html|md)$/.test(rel) ||
      rel.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.') ||
        /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(s) ||
        /^(?:config\.local\.json|state|logs|worlds|cache|node_modules|secrets?)$/i.test(s))) throw Error('unsafe_workspace_path');
}

// Refuse links, hardlinks, aliases and files which changed since the manifest.
function readPinned(root: string, rel: string, expected: string) {
  const path = join(root, rel);
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || relative(root, realpathSync(path)).replaceAll('\\', '/') !== rel) throw Error('untrusted_file');
  const bytes = readFileSync(path);
  if (sha256Hex(bytes) !== expected) throw Error('workspace_drift');
  return bytes;
}

function copySnapshot(root: string, dest: string, snap: Snapshot) {
  mkdirSync(dest);
  for (const [path, hash] of Object.entries(snap.files)) {
    if (!['package.json', 'config.example.json'].includes(path)) safePath(path);
    const data = readPinned(root, path, hash);
    mkdirSync(dirname(join(dest, path)), {recursive:true});
    writeFileSync(join(dest, path), data, {flag:'wx'});
  }
  if (computeProjectSnapshot(dest).version !== snap.version) throw Error('copy_mismatch');
}

// A host-side capability for a fresh candidate only. Never serialize root paths to workers.
export function createTaskWorkspace(input: string, selection: string[], parent = tmpdir()) {
  const source = realpathSync(input);
  const base = computeProjectSnapshot(source);
  const files = [...new Set(selection)].sort();
  if (!files.length || files.length > 20) throw Error('invalid_selection');
  for (const f of files) {
    safePath(f);
    if (!Object.hasOwn(base.files, f)) throw Error('not_in_baseline');
  }
  const rel = relative(source, realpathSync(parent));
  if (!(rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel))) throw Error('nested_workspace');
  const root = mkdtempSync(join(realpathSync(parent), 'dev-candidate-'));
  const baseline = join(root, 'baseline'), projectDir = join(root, 'candidate');
  copySnapshot(source, baseline, base);
  copySnapshot(baseline, projectDir, base);
  let current = base;
  const read = (dir: string, snap: Snapshot, f: string) => {
    const bytes = readPinned(dir, f, snap.files[f]);
    if (bytes.length > maxFile || bytes.includes(0)) throw Error('not_small_text');
    return new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
  };
  const verify = () => {
    if (computeProjectSnapshot(projectDir).version !== current.version ||
        computeProjectSnapshot(baseline).version !== base.version) throw Error('workspace_drift');
  };
  function material(review = false) {
    verify();
    return files.map(path => ({
      path, before: current.files[path], content: read(projectDir, current, path),
      ...(review ? { original: read(baseline, base, path) } : {}),
    }));
  }
  function apply(edits: Edit[], allowed: string[], forbidden: string[], round: number, signal: AbortSignal) {
    verify();
    if (!allowed.length || !Array.isArray(edits) || !edits.length || edits.length > files.length) throw Error('invalid_edits');
    const seen = new Set<string>();
    const prepared = edits.map(e => {
      if (!e || !files.includes(e.path) || seen.has(e.path) || !checkAllowedPaths([e.path], allowed, forbidden).ok ||
          e.before !== current.files[e.path] || typeof e.content !== 'string' || e.content.includes('\0') ||
          Buffer.byteLength(e.content) > maxFile || sha256Hex(e.content) === e.before) throw Error('invalid_edit');
      seen.add(e.path);
      read(projectDir, current, e.path);
      return {path:e.path, content:e.content};
    });
    // Stage outside the candidate. A partial I/O failure quarantines the entire disposable job.
    const staged = prepared.map(e => {
      const temp = join(root, randomUUID());
      writeFileSync(temp, e.content, {flag:'wx'});
      return {...e, temp};
    });
    signal.throwIfAborted();
    verify();
    for (const e of staged) renameSync(e.temp, join(projectDir, e.path));
    const next = computeProjectSnapshot(projectDir);
    const expected = {...current.files};
    for (const e of staged) expected[e.path] = sha256Hex(e.content);
    if (next.version !== sha256Hex(JSON.stringify(expected))) throw Error('candidate_mismatch');
    copySnapshot(projectDir, join(root, 'round-' + round), next);
    current = next;
  }

  function exportChanges(version: string) {
    verify();
    if (current.version !== version || computeProjectSnapshot(source).version !== base.version) throw Error('stale_export');
    const edits = files.filter(f => current.files[f] !== base.files[f]).map(path => ({
      path, before: base.files[path], after: current.files[path], content:read(projectDir, current, path),
    }));
    const report = {base:base.version, candidate:current.version, edits};
    writeFileSync(join(root,'changes.json'), JSON.stringify(report,null,2)+'\n', {flag:'wx'});
    return report;
  }
  return {root, projectDir, material, apply, exportChanges, version:()=>current.version};
}

export type TaskWorkspace = ReturnType<typeof createTaskWorkspace>;
