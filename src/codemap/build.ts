/**
 * Incremental code map build. Facts are cached by git blob sha, so a checkout,
 * a branch switch or an untouched file never costs a re-parse. Two snapshots
 * are produced: the working tree and the default branch. Everything is written
 * under ~/.origin/codemap; nothing goes into git or the repo.
 *
 * Never call this from a hook's hot path: parsing is real work.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { gitOrNull } from '../utils/exec.js';
import { loadCodeMap, overview } from './graph.js';
import { isRepoIgnored } from '../ignore-repos.js';
import {
  codemapDirs,
  evict,
  isSkipped,
  readFacts,
  writeFacts,
  writeSkip,
  writeRoot,
  writeSnapshot,
  writeSummary,
  type Snapshot,
  type SnapshotName,
} from './cache.js';
import {
  listTreeFiles,
  listWorktreeFiles,
  readBlobs,
  resolveDefaultBranch,
  type GitFile,
} from './git-files.js';
import { lockIsStale, readLock } from './lock-liveness.js';
import { buildNameIndex, writeNameIndex } from './names.js';
import { initParser, isExcludedPath, langForPath, parseFile, resetParser } from './parse.js';
import { CODEMAP_SCHEMA_VERSION } from './types.js';

export interface BuildResult {
  /** Distinct blobs parsed this build (a blob shared by both snapshots counts once). */
  parsed: number;
  /** Distinct blobs served from the cache. */
  reused: number;
  /** Mapped files that produced no facts: too big, minified, generated path, or a parser failure. */
  skipped: number;
  defaultBranch: string | null;
  lockedOut: boolean;
}

const BATCH_SIZE = 200;
/** This many parse throws in a row means the WASM module is probably broken: reset it. */
export const THROWS_BEFORE_RESET = 5;

interface Lock { file: string; token: string }

/** Take build.lock, or return null when a live build holds it. */
function acquireLock(dir: string): Lock | null {
  const file = path.join(dir, 'build.lock');
  const token = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, time: Date.now(), token }), { flag: 'wx' });
      return { file, token };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if (!lockIsStale(readLock(file))) return null;
    // Take over: move the stale lock aside (only one renamer wins), then create with wx.
    const aside = `${file}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(file, aside);
    } catch {
      continue; // someone else moved or replaced it; look again
    }
    if (!lockIsStale(readLock(aside))) {
      // We moved a lock that was refreshed or newly taken under us: put it back if the slot is free.
      try { fs.linkSync(aside, file); } catch { /* slot taken; the holder's lock was lost, rare */ }
      try { fs.unlinkSync(aside); } catch { /* ignore */ }
      return null;
    }
    try { fs.unlinkSync(aside); } catch { /* ignore */ }
  }
  return null;
}

/** Refresh the lock's time so a long build never looks stale. Atomic replace; only if still ours. */
function heartbeat(lock: Lock): void {
  if (readLock(lock.file)?.token !== lock.token) return;
  const tmp = `${lock.file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, time: Date.now(), token: lock.token }));
    fs.renameSync(tmp, lock.file);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function releaseLock(lock: Lock): void {
  try {
    if (readLock(lock.file)?.token === lock.token) fs.unlinkSync(lock.file);
  } catch { /* already gone */ }
}

interface Counters {
  parsed: number;
  reused: number;
  skipped: number;
  /** Blob shas already handled this build. */
  seen: Set<string>;
  /** Excluded paths already counted as skipped (they appear in both snapshots). */
  skippedPaths: Set<string>;
  /** Blobs with a skip marker; kept through eviction so the marker survives. */
  skippedShas: Set<string>;
  /** Called once per batch to keep the build lock fresh. */
  beat: () => void;
  /** Parse throws since the last file that parsed (or returned null) without throwing. */
  throwStreak: number;
  /** The parser was reset once this build; a second streak ends parsing for the build. */
  parserReset: boolean;
  /** Parsing stopped for this build: remaining files count as skipped, with no marker. */
  parserStopped: boolean;
}

/** Facts for one file; `null` = parseFile declined it (size, minified or long-line rules); `threw` = it blew up. Never throws. */
async function parseOne(relPath: string, content: string, log?: (m: string) => void): Promise<{ facts: Awaited<ReturnType<typeof parseFile>> } | { threw: true }> {
  try {
    return { facts: await parseFile(relPath, content) };
  } catch (e) {
    log?.(`codemap: skipped ${relPath}: ${(e as Error).message}`);
    return { threw: true };
  }
}

/** After a throw: count it, and on a streak reset the parser once, then give up for this build. */
async function onParseThrow(counters: Counters, log?: (m: string) => void): Promise<void> {
  counters.throwStreak++;
  if (counters.throwStreak < THROWS_BEFORE_RESET) return;
  if (counters.parserReset) {
    counters.parserStopped = true;
    log?.('codemap: parser keeps failing after a reset; the rest of this build is skipped');
    return;
  }
  counters.parserReset = true;
  counters.throwStreak = 0;
  log?.(`codemap: ${THROWS_BEFORE_RESET} parse failures in a row; resetting the parser`);
  try {
    resetParser();
    await initParser();
  } catch (e) {
    counters.parserStopped = true;
    log?.(`codemap: parser did not come back: ${(e as Error).message}`);
  }
}

async function buildSnapshot(
  dir: string,
  files: GitFile[],
  readContent: (batch: GitFile[]) => Map<string, string>,
  counters: Counters,
  log?: (m: string) => void,
): Promise<Pick<Snapshot, 'files' | 'notMapped'>> {
  const snapFiles: Record<string, string> = {};
  const notMapped: string[] = [];
  const todo: GitFile[] = [];

  for (const f of files) {
    if (isExcludedPath(f.relPath)) {
      // Decided from the path alone: never read, never cached, in neither files nor notMapped.
      if (!counters.skippedPaths.has(f.relPath) && langForPath(f.relPath)) {
        counters.skippedPaths.add(f.relPath);
        counters.skipped++;
      }
      continue;
    }
    const lang = langForPath(f.relPath);
    if (!lang) {
      notMapped.push(f.relPath);
      continue;
    }
    if (counters.seen.has(f.sha) || isSkipped(dir, f.sha)) {
      if (!counters.seen.has(f.sha)) {
        counters.seen.add(f.sha);
        counters.skippedShas.add(f.sha);
        counters.skipped++; // known skip: not read, not parsed
        continue;
      }
      // Same blob already handled this build; it is in the snapshot iff it produced facts.
      if (readFacts(dir, f.sha)?.lang === lang) snapFiles[f.relPath] = f.sha;
      continue;
    }
    const cached = readFacts(dir, f.sha);
    if (cached && cached.lang === lang) {
      counters.seen.add(f.sha);
      counters.reused++;
      snapFiles[f.relPath] = f.sha;
      continue;
    }
    todo.push(f);
  }

  for (let i = 0; i < todo.length; i += BATCH_SIZE) {
    const batch = todo.slice(i, i + BATCH_SIZE);
    counters.beat();
    const contents = readContent(batch);
    for (const f of batch) {
      if (counters.seen.has(f.sha) && readFacts(dir, f.sha)?.lang === langForPath(f.relPath)) {
        snapFiles[f.relPath] = f.sha;
        continue;
      }
      const content = contents.get(f.relPath);
      counters.seen.add(f.sha);
      if (content === undefined) { counters.skipped++; continue; }
      if (counters.parserStopped) { counters.skipped++; continue; } // no marker: the next build retries it
      const r = await parseOne(f.relPath, content, log);
      if ('threw' in r) {
        // A throw is not a verdict on the file (a broken WASM module fails every file): no marker, retried next build.
        counters.skipped++;
        await onParseThrow(counters, log);
        continue;
      }
      counters.throwStreak = 0;
      const facts = r.facts;
      if (!facts) {
        // parseFile said no (too big, minified, long lines): that is about the content, so remember it.
        counters.skipped++;
        writeSkip(dir, f.sha);
        counters.skippedShas.add(f.sha);
        continue;
      }
      writeFacts(dir, f.sha, facts);
      counters.parsed++;
      snapFiles[f.relPath] = f.sha;
    }
    // Let the event loop breathe between batches.
    await new Promise<void>((r) => setImmediate(r));
  }
  return { files: snapFiles, notMapped: notMapped.sort() };
}

function readWorktreeBatch(repoPath: string): (batch: GitFile[]) => Map<string, string> {
  return (batch) => {
    const out = new Map<string, string>();
    for (const f of batch) {
      try {
        out.set(f.relPath, fs.readFileSync(path.join(repoPath, f.relPath), 'utf-8'));
      } catch { /* vanished mid-build */ }
    }
    return out;
  };
}

function readTreeBatch(repoPath: string): (batch: GitFile[]) => Map<string, string> {
  return (batch) => {
    const blobs = readBlobs(repoPath, [...new Set(batch.map((f) => f.sha))]);
    const out = new Map<string, string>();
    for (const f of batch) {
      const content = blobs.get(f.sha);
      if (content !== undefined) out.set(f.relPath, content);
    }
    return out;
  };
}

export async function buildCodeMap(repoPath: string, opts: { log?: (m: string) => void } = {}): Promise<BuildResult> {
  const { log } = opts;
  const result: BuildResult = { parsed: 0, reused: 0, skipped: 0, defaultBranch: null, lockedOut: false };
  if (isRepoIgnored(repoPath)) return result;

  const dirs = codemapDirs(repoPath);
  const dir = dirs.shared; // facts: shared by every worktree of this repo
  const lock = acquireLock(dirs.local); // build.lock: per working root
  if (!lock) return { ...result, lockedOut: true };
  try {
    writeRoot(dirs);
    await initParser();
    const counters: Counters = { parsed: 0, reused: 0, skipped: 0, seen: new Set(), skippedPaths: new Set(), skippedShas: new Set(), beat: () => heartbeat(lock), throwStreak: 0, parserReset: false, parserStopped: false };
    const keep = new Set<string>();
    const store = (name: SnapshotName, commitSha: string | null, branch: string | null, built: Pick<Snapshot, 'files' | 'notMapped'>) => {
      writeSnapshot(dirs, name, {
        v: CODEMAP_SCHEMA_VERSION,
        commitSha,
        branch,
        builtAt: new Date().toISOString(),
        ...built,
      });
      for (const sha of Object.values(built.files)) keep.add(sha);
    };

    const worktree = await buildSnapshot(dir, listWorktreeFiles(repoPath), readWorktreeBatch(repoPath), counters, log);
    store(
      'worktree',
      gitOrNull(['rev-parse', 'HEAD'], { cwd: repoPath }),
      gitOrNull(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repoPath }),
      worktree,
    );
    let wtMap: ReturnType<typeof loadCodeMap> = null;
    try {
      wtMap = loadCodeMap(repoPath, 'worktree');
    } catch (e) {
      log?.(`codemap: worktree map not loaded: ${(e as Error).message}`);
    }
    if (wtMap) {
      const map = wtMap;
      try {
        writeSummary(dirs.local, overview(map, { repoPath }));
      } catch (e) {
        log?.(`codemap: summary not written: ${(e as Error).message}`);
      }
      try {
        writeNameIndex(dirs.local, buildNameIndex(map));
      } catch (e) {
        log?.(`codemap: name index not written: ${(e as Error).message}`);
      }
    }

    const def = resolveDefaultBranch(repoPath);
    if (def) {
      result.defaultBranch = def.name;
      const tree = await buildSnapshot(dir, listTreeFiles(repoPath, def.ref), readTreeBatch(repoPath), counters, log);
      store('default', gitOrNull(['rev-parse', def.ref], { cwd: repoPath }), def.name, tree);
    }

    for (const sha of counters.skippedShas) keep.add(sha);
    const evicted = evict(dirs, keep);
    if (evicted) log?.(`codemap: evicted ${evicted} stale entries`);
    return { ...result, parsed: counters.parsed, reused: counters.reused, skipped: counters.skipped };
  } finally {
    releaseLock(lock);
  }
}
