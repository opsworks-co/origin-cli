/**
 * OR-108 (D2, review R4): `revision.diff_stats` for N commits costs O(1) git
 * processes, not two per commit — every note write recounts all of a
 * session's commits under the session-event lock budget. The numbers are
 * the commit's own diff: a merge against its first parent, a root against the
 * empty tree, binary files left out, an empty commit 0/0, an unknown sha absent.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const execFileSync = vi.hoisted(() => ({ fn: null as unknown as ReturnType<typeof vi.fn> }));
vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>();
  execFileSync.fn = vi.fn(actual.execFileSync as any);
  return { ...actual, execFileSync: execFileSync.fn };
});

const cp = await import('child_process');
const { gitRevisionDiffStats, diffStatsFromBatch } = await import('../revision-diff-stats.js');

let repo: string;
const git = (...args: string[]) => (cp.execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }) as string).trim();
function commit(msg: string, files: Record<string, string | Buffer> = {}, allowEmpty = false): string {
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(repo, name), body);
  git('add', '-A');
  git('commit', '-q', ...(allowEmpty ? ['--allow-empty'] : []), '-m', msg);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-diff-stats-')));
  cp.execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  git('config', 'commit.gpgsign', 'false');
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('gitRevisionDiffStats', () => {
  it('counts each commit on its own, in one git process for any number of commits', () => {
    const root = commit('root', { 'f.txt': 'a\nb\n' });
    git('checkout', '-q', '-b', 'side');
    const side = commit('side', { 'g.txt': 'x\ny\nz\n' });
    git('checkout', '-q', 'main');
    const main1 = commit('m1', { 'f.txt': 'a\nB\nc\n' });
    git('merge', '-q', '--no-edit', 'side');
    const merge = git('rev-parse', 'HEAD');
    const bin = commit('bin', { 'bin.dat': Buffer.from([0, 1, 2, 0]), 'f.txt': 'a\nB\nc\nd\n' });
    const empty = commit('empty', {}, true);
    const unknown = 'f'.repeat(40);

    execFileSync.fn.mockClear();
    const stats = gitRevisionDiffStats(repo, [root, side, main1, merge, bin, empty, unknown, root.toUpperCase()]);
    expect(execFileSync.fn).toHaveBeenCalledTimes(1);
    expect(stats).toEqual({
      [root]: { added: 2, removed: 0 },
      [side]: { added: 3, removed: 0 },
      [main1]: { added: 2, removed: 1 },
      [merge]: { added: 3, removed: 0 }, // against the first parent: only what the side branch brought
      [bin]: { added: 1, removed: 0 }, // the binary file carries no line counts
      [empty]: { added: 0, removed: 0 },
    });
  });

  it('no valid sha: no git process at all', () => {
    execFileSync.fn.mockClear();
    expect(gitRevisionDiffStats(repo, ['', 'abc', 'not-a-sha'])).toEqual({});
    expect(execFileSync.fn).not.toHaveBeenCalled();
  });

  it('a git that rejects the batch falls back to per-commit counts with the same numbers', () => {
    const root = commit('root', { 'f.txt': 'a\nb\n' });
    const next = commit('next', { 'f.txt': 'a\n' });
    const actual = execFileSync.fn.getMockImplementation() as (...args: any[]) => any;
    execFileSync.fn.mockImplementation(((cmd: string, args: string[], o: any) => {
      if (args.includes('--stdin')) throw new Error("unknown option 'diff-merges'");
      return actual(cmd, args, o);
    }) as any);
    try {
      expect(gitRevisionDiffStats(repo, [root, next])).toEqual({
        [root]: { added: 2, removed: 0 },
        [next]: { added: 0, removed: 1 },
      });
    } finally {
      execFileSync.fn.mockImplementation(actual);
    }
  });
});

describe('diffStatsFromBatch', () => {
  it('splits sections by sha header, ignores unasked shas and keeps the first of a repeated header', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const text = `${a}\n1\t2\tx\n-\t-\tbin\n${b}\n3\t0\ty\n${a}\n9\t9\tz\n`;
    expect(diffStatsFromBatch(text, new Set([a]))).toEqual({ [a]: { added: 1, removed: 2 } });
  });
});
