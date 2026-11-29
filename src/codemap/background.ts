// Hooks never parse and never run git. They only check a 2-minute debounce marker and spawn a DETACHED `origin map build --background`. Modelled on
// maybeSpawnBriefGeneration in repo-brief.ts.
import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { isRepoIgnored } from '../ignore-repos.js';
import { isBakeoffRepo } from '../memory.js';
import { codemapDirsNoGit } from './cache.js';

export const CODEMAP_ATTEMPT_DEBOUNCE_MS = 2 * 60 * 1000; // 2 min

/** Pure decision: spawn unless the repo is skipped or we tried within the debounce. Runs no git. */
export function shouldSpawnCodeMapBuild(i: { skipRepo: boolean; lastAttemptMs: number; nowMs: number }): boolean {
  if (i.skipRepo) return false;
  return i.nowMs - i.lastAttemptMs >= CODEMAP_ATTEMPT_DEBOUNCE_MS;
}

function attemptPath(localDir: string): string {
  return path.join(localDir, 'attempt.json');
}

function lastAttempt(localDir: string): number {
  try {
    const t = JSON.parse(fs.readFileSync(attemptPath(localDir), 'utf-8'))?.at;
    return typeof t === 'number' ? t : 0;
  } catch { return 0; }
}

function markAttempt(localDir: string, nowMs: number): void {
  try {
    const p = attemptPath(localDir);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ at: nowMs }), { mode: 0o600 });
  } catch { /* best effort */ }
}

/**
 * `spawnFn` is injectable for tests. `repoPath` is any path inside the checkout
 * (the hook's cwd is fine); the child runs in that checkout's WORKING root.
 */
export function maybeSpawnCodeMapBuild(repoPath: string, nowMs: number = Date.now(), spawnFn: typeof spawn = spawn): void {
  try {
    // No git at all: the checkout (and the child's cwd) is found by walking the filesystem. Not in a
    // checkout means no attempt marker and no spawn. No parsing; the detached child decides whether
    // anything changed (buildCodeMap is incremental and reuses unchanged files).
    const dirs = codemapDirsNoGit(repoPath);
    if (!dirs) return;
    const decide = shouldSpawnCodeMapBuild({
      skipRepo: isBakeoffRepo(dirs.workingRoot) || isRepoIgnored(dirs.workingRoot),
      lastAttemptMs: lastAttempt(dirs.local),
      nowMs,
    });
    if (!decide) return;
    const bin = process.argv[1];
    if (!bin) return;
    markAttempt(dirs.local, nowMs); // mark BEFORE spawn so we don't double-fire
    const child = spawnFn(process.execPath, [bin, 'map', 'build', '--background'], {
      cwd: dirs.workingRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch { /* best-effort — the map is a nicety, never break a hook */ }
}
