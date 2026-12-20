import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_FORBIDDEN_PATHS = [
  'config.local.json',
  'state/',
  'logs/',
  '.env',
  '*.key',
  '*.pem',
] as const;

const SNAPSHOT_ROOTS = ['package.json', 'config.example.json', 'src', 'tests'] as const;
const DEFAULT_MANIFEST_IGNORED_DIRS = ['.git', 'node_modules', 'state', 'logs', 'worlds', 'cache'] as const;

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function fileSha256(filePath: string): string {
  return sha256Hex(readFileSync(filePath));
}

export function normalizeRelPath(inputPath: string): string {
  return inputPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').trim();
}

export function computeProjectSnapshot(projectDir: string): {
  files: Record<string, string>;
  version: string;
} {
  const root = realpathSync(resolve(projectDir));
  const files: Record<string, string> = {};

  function scan(relName: string): void {
    const fullPath = join(root, relName);
    if (!existsSync(fullPath)) return;
    const stat = lstatSync(fullPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in snapshot: ${relName}`);
    }
    if (stat.isDirectory()) {
      const entries = readdirSync(fullPath).sort();
      for (const entry of entries) {
        scan(`${relName}/${entry}`);
      }
      return;
    }
    if (stat.isFile()) {
      files[relName] = fileSha256(fullPath);
      return;
    }
    throw new Error(`Unexpected file type in snapshot: ${relName}`);
  }

  for (const name of SNAPSHOT_ROOTS) {
    scan(name);
  }

  return {
    files,
    version: sha256Hex(JSON.stringify(files)),
  };
}

/**
 * Computes a metadata-only workspace manifest (never reads or copies file contents)
 * so out-of-snapshot changes like root `.env` or `README.md` are reliably detected
 * without touching sensitive file contents.
 */
export function computeWorkspaceManifest(
  projectDir: string,
  options?: { allowedPaths?: string[]; ignoredDirs?: string[] },
): Record<string, string> {
  const root = realpathSync(resolve(projectDir));
  const ignored = new Set(
    (options?.ignoredDirs ?? [...DEFAULT_MANIFEST_IGNORED_DIRS]).map((d) => normalizeRelPath(d).replace(/\/$/, '')),
  );
  const allowedNormalized = (options?.allowedPaths ?? []).map((p) => normalizeRelPath(p)).filter(Boolean);
  const manifest: Record<string, string> = {};

  function isIgnoredDir(relDir: string): boolean {
    if (allowedNormalized.some((pat) => matchesPattern(relDir, pat) || pat.startsWith(`${relDir}/`))) {
      return false;
    }
    return ignored.has(relDir);
  }

  function scanDir(absDir: string, relPrefix: string): void {
    const entries = readdirSync(absDir).sort();
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry}` : entry;
      const fullPath = join(absDir, entry);
      let stat;
      try {
        stat = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (!relPrefix && isIgnoredDir(rel)) continue;
        if (isIgnoredDir(rel)) continue;
        scanDir(fullPath, rel);
        continue;
      }
      const kind = stat.isSymbolicLink() ? 'link' : stat.isFile() ? 'file' : 'other';
      manifest[rel] = `${kind}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
  }

  scanDir(root, '');
  return manifest;
}

export function isSameOrAncestorDir(candidateDir: string, targetDir: string): boolean {
  const resolvedCandidate = existsSync(candidateDir)
    ? realpathSync(resolve(candidateDir))
    : resolve(candidateDir);
  const resolvedTarget = existsSync(targetDir) ? realpathSync(resolve(targetDir)) : resolve(targetDir);

  if (resolvedCandidate.toLowerCase() === resolvedTarget.toLowerCase()) {
    return true;
  }
  const rel = relative(resolvedCandidate, resolvedTarget);
  if (!rel) return true;
  if (rel.startsWith('..')) return false;
  if (/^[a-zA-Z]:/.test(rel) || isAbsolute(rel)) return false;
  return true;
}

export function diffProjectSnapshots(
  before: Record<string, string>,
  after: Record<string, string>,
): {
  added: string[];
  modified: string[];
  deleted: string[];
  allChanged: string[];
} {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];

  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of [...keys].sort()) {
    const b = before[key];
    const a = after[key];
    if (b === undefined && a !== undefined) added.push(key);
    else if (b !== undefined && a === undefined) deleted.push(key);
    else if (b !== a) modified.push(key);
  }

  return {
    added,
    modified,
    deleted,
    allChanged: [...added, ...modified, ...deleted].sort(),
  };
}

function matchesPattern(relPath: string, patternRaw: string): boolean {
  const rel = normalizeRelPath(relPath);
  const pat = normalizeRelPath(patternRaw);
  if (!pat) return false;
  if (pat.startsWith('*.')) {
    return rel.toLowerCase().endsWith(pat.slice(1).toLowerCase());
  }
  if (pat.endsWith('/')) {
    return rel === pat.slice(0, -1) || rel.startsWith(pat);
  }
  return rel === pat || rel.startsWith(`${pat}/`);
}

export function checkAllowedPaths(
  changedFiles: string[],
  allowedPaths: string[],
  forbiddenPaths: string[] = [...DEFAULT_FORBIDDEN_PATHS],
): { ok: true } | { ok: false; violations: string[] } {
  const normalizedAllowed = allowedPaths.map(normalizeRelPath).filter(Boolean);
  const normalizedForbidden = [...DEFAULT_FORBIDDEN_PATHS, ...forbiddenPaths]
    .map(normalizeRelPath)
    .filter(Boolean);
  const violations: string[] = [];

  for (const rawFile of changedFiles) {
    const file = normalizeRelPath(rawFile);
    if (!file || isAbsolute(rawFile) || /^[a-zA-Z]:/.test(rawFile) || file.split('/').includes('..')) {
      violations.push(`${rawFile} (invalid_path)`);
      continue;
    }
    if (normalizedForbidden.some((pat) => matchesPattern(file, pat))) {
      violations.push(`${file} (forbidden)`);
      continue;
    }
    if (normalizedAllowed.length > 0 && !normalizedAllowed.some((pat) => matchesPattern(file, pat))) {
      violations.push(`${file} (outside_allowed_paths)`);
    }
  }

  if (violations.length > 0) {
    return { ok: false, violations };
  }
  return { ok: true };
}

export function isPathOutsideDir(candidatePath: string, baseDir: string): boolean {
  const resolvedBase = existsSync(baseDir) ? realpathSync(resolve(baseDir)) : resolve(baseDir);
  const resolvedCandidate = existsSync(candidatePath)
    ? realpathSync(resolve(candidatePath))
    : resolve(candidatePath);

  if (resolvedCandidate.toLowerCase() === resolvedBase.toLowerCase()) {
    return false;
  }
  const rel = relative(resolvedBase, resolvedCandidate);
  if (!rel) return false;
  if (rel.startsWith('..')) return true;
  if (/^[a-zA-Z]:/.test(rel) || isAbsolute(rel)) return true;
  return false;
}

export function computeGateFingerprint(
  gateDir: string,
):
  | { ok: true; gate: string; verifySha256: string; scripts: Record<string, string> }
  | { ok: false; reason: string } {
  const verifyPath = join(gateDir, 'verify.mjs');
  const checksumPath = join(gateDir, 'scripts.sha256');
  if (!existsSync(verifyPath)) {
    return { ok: false, reason: 'missing verify.mjs in gate directory' };
  }
  if (!existsSync(checksumPath)) {
    return { ok: false, reason: 'missing scripts.sha256 in gate directory' };
  }

  const rawLines = readFileSync(checksumPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  if (rawLines.length === 0) {
    return { ok: false, reason: 'scripts.sha256 is empty' };
  }

  const scripts: Record<string, string> = {};
  for (const line of rawLines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) {
      return { ok: false, reason: `invalid line in scripts.sha256: ${line}` };
    }
    const expectedHash = parts[0]!.toLowerCase();
    const scriptName = parts[1]!;
    if (scriptName.includes('..') || scriptName.includes('/') || scriptName.includes('\\')) {
      return { ok: false, reason: `invalid script name in scripts.sha256: ${scriptName}` };
    }
    const scriptPath = join(gateDir, scriptName);
    if (!existsSync(scriptPath)) {
      return { ok: false, reason: `missing gate script: ${scriptName}` };
    }
    const actualHash = fileSha256(scriptPath).toLowerCase();
    if (actualHash !== expectedHash) {
      return { ok: false, reason: `checksum mismatch for ${scriptName}` };
    }
    scripts[scriptName] = expectedHash;
  }

  const verifySha256 = fileSha256(verifyPath).toLowerCase();
  const gate = sha256Hex(verifySha256 + JSON.stringify(scripts));
  return { ok: true, gate, verifySha256, scripts };
}

export function sanitizeTextForSharing(raw: string, maxChars = 1_500): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n/g, '\n');

  // Redact common secret assignments
  text = text.replace(
    /("(?:accessToken|access_token|token|secret|password|apiKey|api_key)"\s*:\s*")([^"]*)(")/gi,
    '$1<redacted>$3',
  );
  text = text.replace(
    /(\b(?:accessToken|access_token|token|secret|password|apiKey|api_key)\s*[=:]\s*)["']([^"'\r\n]+)["']/gi,
    '$1"<redacted>"',
  );
  text = text.replace(
    /(\b(?:accessToken|access_token|token|secret|password|apiKey|api_key)\s*[=:]\s*)([^\s,;'"}\]]+)/gi,
    '$1<redacted>',
  );
  // Redact Bearer tokens
  text = text.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>');

  // Redact Windows absolute paths (e.g. C:\Users\..., C:/Users/...)
  text = text.replace(/[A-Za-z]:[\\/][^\s"'`<>|;,\]]+/g, '<redacted-path>');
  // Redact POSIX user/home/var/tmp absolute paths
  text = text.replace(/\/(?:Users|home|var|tmp|etc|root|opt)\/[^\s"'`<>|;,\]]+/g, '<redacted-path>');

  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}…(truncated)`;
}
