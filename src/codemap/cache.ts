/**
 * On-disk cache for the code map: per-blob facts plus the two file→blob
 * snapshots (worktree and default branch). Lives under ~/.origin/codemap/<repo>/ (facts shared across worktrees, snapshots per checkout)
 * and never inside the repo or git.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { gitOrNull } from '../utils/exec.js';
import { lockIsStale, readLock } from './lock-liveness.js';
import { CODEMAP_SCHEMA_VERSION, type FileFacts } from './types.js';

export interface Snapshot {
  v: number;
  commitSha: string | null;
  branch: string | null;
  builtAt: string;
  /** relPath (forward slashes) → content hash (git blob sha). */
  files: Record<string, string>;
  /** Tracked files whose language the parser does not map. */
  notMapped: string[];
  /** Set on the `remote` snapshot only: the dashboard's map this was downloaded from (see remote.ts). */
  dashboard?: { snapshotId: string; uploadedAt: string; fetchedAt: number; notMapped: number };
}

/** `remote` = the default-branch map uploaded to the dashboard, downloaded when a checkout has no local map. */
export type SnapshotName = 'worktree' | 'default' | 'remote';

export interface CodemapDirs {
  /** Keyed by the CANONICAL (main checkout) root, shared by every worktree: facts/, blame/, default.json, uploaded.json. */
  shared: string;
  /** Per working root: worktree.json, summary.json, build.lock, attempt.json, root.txt. */
  local: string;
  /** The working root this pair was resolved for. */
  workingRoot: string;
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

const sha16 = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

interface Roots { working: string; canonical: string }

const rootsMemo = new Map<string, Roots>();

/** The first directory at or above `start` that holds a `.git` entry, and that entry's path. */
function findDotGit(start: string): { dir: string; dotGit: string } | null {
  let dir = start;
  for (;;) {
    const dotGit = path.join(dir, '.git');
    try {
      fs.statSync(dotGit);
      return { dir, dotGit };
    } catch { /* keep climbing */ }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Working and canonical (main checkout) roots by reading the filesystem only: no git, no process.
 * A `.git` directory means both are that dir. A `.git` FILE (`gitdir: <path>`, relative or absolute)
 * marks a linked worktree or submodule: the working root is the dir holding the file, and the canonical
 * root is the parent of the common dir (`<gitdir>/commondir`, else the `worktrees/<name>` layout). Null
 * when nothing above `repoPath` looks like a checkout. Memoised per process by input path.
 */
export function findCheckoutRoots(repoPath: string): Roots | null {
  const key = path.resolve(repoPath);
  const hit = rootsMemo.get(key);
  if (hit) return hit;
  try {
    const found = findDotGit(key);
    if (!found) return null;
    const working = real(found.dir);
    let canonical = working;
    if (fs.statSync(found.dotGit).isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(found.dotGit, 'utf-8'));
      if (!m) return null;
      const gitdir = path.resolve(found.dir, m[1]);
      let common: string | null = null;
      try {
        const rel = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf-8').trim();
        if (rel) common = path.resolve(gitdir, rel);
      } catch { /* no commondir: derive from the worktrees/<name> layout */ }
      if (!common && path.basename(path.dirname(gitdir)) === 'worktrees') common = path.dirname(path.dirname(gitdir));
      if (common && path.basename(common) === '.git') canonical = real(path.dirname(common));
    }
    const roots = { working, canonical };
    rootsMemo.set(key, roots);
    return roots;
  } catch {
    return null;
  }
}

function dirsFor(roots: Roots): CodemapDirs {
  const shared = path.join(os.homedir(), '.origin', 'codemap', sha16(roots.canonical));
  return { shared, local: path.join(shared, 'wt', sha16(roots.working)), workingRoot: roots.working };
}

/**
 * The dirs for a path inside a checkout, from filesystem reads alone (hook-safe), or null when the
 * path is not in a git checkout.
 */
export function codemapDirsNoGit(repoPath: string): CodemapDirs | null {
  const roots = findCheckoutRoots(repoPath);
  return roots ? dirsFor(roots) : null;
}

/**
 * `shared` = `~/.origin/codemap/<sha1(canonical root)[0..16]>/`;
 * `local` = `<shared>/wt/<sha1(working root)[0..16]>/`.
 * Pass any path inside a checkout. Roots are found by walking the filesystem; only a path the
 * walk cannot place falls back to one git call. The main checkout is its own working root and
 * also gets a `wt/<hash>` dir.
 */
export function codemapDirs(repoPath: string): CodemapDirs {
  const viaFs = codemapDirsNoGit(repoPath);
  if (viaFs) return viaFs;
  const out = gitOrNull(['rev-parse', '--show-toplevel', '--git-common-dir'], { cwd: repoPath });
  const [top, commonRaw] = out ? out.split('\n').map((l) => l.trim()) : [];
  const working = real(top ? path.resolve(top) : path.resolve(repoPath));
  let canonical = working;
  if (top && commonRaw) {
    const common = path.resolve(top, commonRaw);
    if (path.basename(common) === '.git') canonical = real(path.dirname(common));
  }
  return dirsFor({ working, canonical });
}

/** Record which working root a local dir belongs to, so eviction can drop dirs of removed worktrees. */
export function writeRoot(dirs: CodemapDirs): void {
  writeAtomic(path.join(dirs.local, 'root.txt'), dirs.workingRoot);
}

function factsDir(dir: string): string {
  return path.join(dir, 'facts');
}

function factsPath(dir: string, hash: string): string {
  return path.join(factsDir(dir), `${hash}.json`);
}

/** Write via temp file + rename so a reader never sees a half-written file (also atomic enough on Windows). */
export function writeAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

/** Cached facts for a blob, or null when absent, unreadable or from another schema version. */
export function readFacts(dir: string, hash: string): FileFacts | null {
  try {
    const facts = JSON.parse(fs.readFileSync(factsPath(dir, hash), 'utf-8')) as FileFacts;
    return facts && facts.v === CODEMAP_SCHEMA_VERSION ? facts : null;
  } catch {
    return null;
  }
}

export function writeFacts(dir: string, hash: string, facts: FileFacts): void {
  writeAtomic(factsPath(dir, hash), JSON.stringify(facts));
}

/** Negative cache: this blob yields no facts (too big, minified, parser failure). Schema-versioned like facts. */
export function writeSkip(dir: string, hash: string): void {
  writeAtomic(path.join(factsDir(dir), `${hash}.skip`), JSON.stringify({ v: CODEMAP_SCHEMA_VERSION }));
}

export function isSkipped(dir: string, hash: string): boolean {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(factsDir(dir), `${hash}.skip`), 'utf-8')) as { v?: number };
    return m.v === CODEMAP_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

/** The worktree snapshot is per checkout; the default-branch and dashboard ones are shared. */
function snapshotFile(dirs: CodemapDirs, name: SnapshotName): string {
  return path.join(name === 'worktree' ? dirs.local : dirs.shared, `${name}.json`);
}

export function writeSnapshot(dirs: CodemapDirs, name: SnapshotName, snap: Snapshot): void {
  writeAtomic(snapshotFile(dirs, name), JSON.stringify(snap));
}

export function readSnapshot(dirs: CodemapDirs, name: SnapshotName): Snapshot | null {
  return readSnapshotFile(snapshotFile(dirs, name));
}

function readSnapshotFile(file: string): Snapshot | null {
  try {
    const snap = JSON.parse(fs.readFileSync(file, 'utf-8')) as Snapshot;
    return snap && snap.v === CODEMAP_SCHEMA_VERSION ? snap : null;
  } catch {
    return null;
  }
}

/** Precomputed overview of the worktree map, so the session-start hook reads one file instead of every facts file. */
export interface Summary { v: number; builtAt: string; overview: unknown }

export function writeSummary(dir: string, overview: unknown): void {
  writeAtomic(path.join(dir, 'summary.json'), JSON.stringify({ v: CODEMAP_SCHEMA_VERSION, builtAt: new Date().toISOString(), overview }));
}

/** The summary, or null when absent, unreadable or from another schema version. */
export function readSummary<T = unknown>(dir: string): { v: number; builtAt: string; overview: T } | null {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf-8'));
    return s && s.v === CODEMAP_SCHEMA_VERSION && s.overview ? s : null;
  } catch {
    return null;
  }
}

/** Facts and skip markers younger than this are never evicted (an in-flight build may not have snapshotted them). */
export const EVICT_GRACE_MS = 30 * 60_000;

/**
 * Delete cached facts no checkout needs. Kept: `keep`, default.json, remote.json, and every
 * `wt/<hash>/worktree.json`. A `wt/<hash>` dir whose recorded working root no
 * longer exists (worktree removed) is deleted first. Returns facts removed.
 */
export function evict(dirs: CodemapDirs, keep: Set<string>, nowMs: number = Date.now()): number {
  const dir = dirs.shared;
  const all = new Set(keep);
  const wtRoot = path.join(dir, 'wt');
  let locals: string[] = [];
  try { locals = fs.readdirSync(wtRoot); } catch { /* none yet */ }
  for (const name of locals) {
    const d = path.join(wtRoot, name);
    if (d !== dirs.local) {
      // Another checkout is mid-build: its facts are written before its snapshot, so nothing may be evicted now.
      if (fs.existsSync(path.join(d, 'build.lock')) && !lockIsStale(readLock(path.join(d, 'build.lock')))) return 0;
      let root: string | null = null;
      try { root = fs.readFileSync(path.join(d, 'root.txt'), 'utf-8').trim(); } catch { /* unrecorded */ }
      if (root && !fs.existsSync(root)) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
        continue;
      }
    }
    for (const sha of Object.values(readSnapshotFile(path.join(d, 'worktree.json'))?.files ?? {})) all.add(sha);
  }
  for (const sha of Object.values(readSnapshotFile(path.join(dir, 'default.json'))?.files ?? {})) all.add(sha);
  for (const sha of Object.values(readSnapshotFile(path.join(dir, 'remote.json'))?.files ?? {})) all.add(sha);
  let removed = 0;
  let names: string[];
  try {
    names = fs.readdirSync(factsDir(dir));
  } catch {
    return 0;
  }
  for (const name of names) {
    // Leftover temp files from a crashed write go too; only `<hash>.json` / `<hash>.skip` can be kept.
    const m = /^([0-9a-f]+)\.(json|skip)$/.exec(name);
    const hash = m ? m[1] : null;
    if (hash && all.has(hash)) continue;
    try {
      const file = path.join(factsDir(dir), name);
      // A recent file may belong to a build whose snapshot is not written yet.
      if (nowMs - fs.statSync(file).mtimeMs < EVICT_GRACE_MS) continue;
      fs.unlinkSync(file);
      removed++;
    } catch { /* raced with another delete */ }
  }
  return removed;
}
