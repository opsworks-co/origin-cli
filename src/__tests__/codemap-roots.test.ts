// Hooks resolve the checkout from the filesystem alone: no git process. Each case is checked
// against what `git rev-parse --show-toplevel --git-common-dir` says.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const gitCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock('../utils/exec.js', async (orig) => {
  const actual = (await orig()) as typeof import('../utils/exec.js');
  return { ...actual, gitOrNull: (...a: Parameters<typeof actual.gitOrNull>) => { gitCalls.n++; return actual.gitOrNull(...a); } };
});
vi.mock('../ignore-repos.js', () => ({ isRepoIgnored: () => false }));
vi.mock('../memory.js', () => ({ isBakeoffRepo: () => false }));

import { codemapDirs, codemapDirsNoGit, findCheckoutRoots } from '../codemap/cache.js';
import { maybeSpawnCodeMapBuild } from '../codemap/background.js';
import { buildCodeMapContext } from '../codemap/context.js';

let base: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();
const real = (p: string) => fs.realpathSync(p);
const sha16 = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** The old, git-based resolution, as the reference. (--git-common-dir prints relative to the CWD, so resolve against `p`, not the toplevel: the old code resolved against the toplevel and misplaced the canonical root when run from a subdirectory.) */
function viaGit(p: string) {
  const [top, commonRaw] = git(p, 'rev-parse', '--show-toplevel', '--git-common-dir').split('\n');
  const working = real(top);
  const common = path.resolve(p, commonRaw);
  const canonical = path.basename(common) === '.git' ? real(path.dirname(common)) : working;
  return { working, canonical };
}

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-roots-')));
});
afterEach(() => { fs.rmSync(base, { recursive: true, force: true }); });

function mainRepo(): string {
  const repo = path.join(base, 'repo');
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.ts'), 'export const a = 1;\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  return repo;
}

describe('findCheckoutRoots (filesystem only)', () => {
  it('main checkout: working = canonical = the repo, same as git', () => {
    const repo = mainRepo();
    const r = findCheckoutRoots(repo)!;
    expect(r).toEqual({ working: repo, canonical: repo });
    expect(r).toEqual(viaGit(repo));
  });

  it('a subdirectory resolves to the repo root', () => {
    const repo = mainRepo();
    const sub = path.join(repo, 'src', 'deep');
    expect(findCheckoutRoots(sub)).toEqual({ working: repo, canonical: repo });
    expect(findCheckoutRoots(sub)).toEqual(viaGit(sub));
  });

  it('a linked worktree: working = the worktree, canonical = the main checkout, same as git', () => {
    const repo = mainRepo();
    const wt = path.join(base, 'wt1');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
    fs.mkdirSync(path.join(wt, 'sub'));
    for (const p of [wt, path.join(wt, 'sub')]) {
      expect(findCheckoutRoots(p)).toEqual({ working: wt, canonical: repo });
      expect(findCheckoutRoots(p)).toEqual(viaGit(p));
    }
  });

  it('a worktree without a commondir file falls back to the worktrees/<name> layout', () => {
    const repo = mainRepo();
    const wt = path.join(base, 'wt2');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat2', wt);
    const gitdir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(wt, '.git'), 'utf-8'))![1];
    fs.rmSync(path.join(gitdir, 'commondir'));
    expect(findCheckoutRoots(wt)).toEqual({ working: wt, canonical: repo });
  });

  it('a relative gitdir in the .git file is resolved against the worktree', () => {
    const repo = mainRepo();
    const wt = path.join(base, 'wt3');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat3', wt);
    const abs = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(wt, '.git'), 'utf-8'))![1];
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.relative(wt, abs)}\n`);
    expect(findCheckoutRoots(wt)).toEqual({ working: wt, canonical: repo });
  });

  it('a non-git directory has no roots', () => {
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    expect(findCheckoutRoots(plain)).toBeNull();
    expect(codemapDirsNoGit(plain)).toBeNull();
  });

  it('codemapDirs spawns no process for a main checkout, a subdirectory or a worktree', () => {
    const repo = mainRepo();
    const wt = path.join(base, 'wt4');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat4', wt);
    gitCalls.n = 0;
    const main = codemapDirs(repo);
    codemapDirs(path.join(repo, 'src'));
    const linked = codemapDirs(wt);
    expect(gitCalls.n).toBe(0);
    // Same layout as before: shared keyed by canonical, local by working root.
    expect(main.shared).toBe(path.join(os.homedir(), '.origin', 'codemap', sha16(repo)));
    expect(main.local).toBe(path.join(main.shared, 'wt', sha16(repo)));
    expect(linked.shared).toBe(main.shared);
    expect(linked.local).toBe(path.join(main.shared, 'wt', sha16(wt)));
    expect(linked.workingRoot).toBe(wt);
  });

  it('memoises by input path: the second call reads no filesystem', () => {
    const repo = mainRepo();
    const first = findCheckoutRoots(repo);
    fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true });
    expect(findCheckoutRoots(repo)).toBe(first);
  });
});

describe('hooks run no git for the code map', () => {
  it('maybeSpawnCodeMapBuild spawns nothing for a non-git directory and writes no marker', () => {
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    const spawnFn = vi.fn(() => ({ unref() {} }));
    gitCalls.n = 0;
    maybeSpawnCodeMapBuild(plain, 1_000_000, spawnFn as any);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(gitCalls.n).toBe(0);
    expect(fs.existsSync(path.join(os.homedir(), '.origin', 'codemap', sha16(plain)))).toBe(false);
  });

  it('maybeSpawnCodeMapBuild and the session-start context run no git in a real checkout', () => {
    const repo = mainRepo();
    const spawnFn = vi.fn(() => ({ unref() {} }));
    gitCalls.n = 0;
    maybeSpawnCodeMapBuild(repo, 1_000_000, spawnFn as any);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(buildCodeMapContext(repo)).toBeNull(); // no summary yet: a miss, still no git
    expect(buildCodeMapContext(path.join(base, 'plain'))).toBeNull();
    expect(gitCalls.n).toBe(0);
    fs.rmSync(codemapDirs(repo).shared, { recursive: true, force: true });
  });
});
