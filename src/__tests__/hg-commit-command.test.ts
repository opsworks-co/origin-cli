// OR-70 R10: the shell commands that make a Mercurial commit (hg-commit-command.ts).
import { describe, it, expect } from 'vitest';
import path from 'path';
import { commandMakesHgCommit, hgCommitInvocations } from '../hg-commit-command.js';
import { commandMakesCommit } from '../commit-command-in-flight.js';

describe('commandMakesHgCommit', () => {
  it('recognises hg commits, with wrappers and repository options', () => {
    for (const c of [
      'hg commit -m x', 'hg ci', 'hg com -m x', 'hg commit --amend -m y', 'cd sub && hg commit -m x',
      'HGPLAIN=1 hg commit -m x', 'env HGPLAIN=1 hg ci -m x', 'hg -R ../r commit -m x', 'hg --cwd ../r ci',
      'hg --config ui.username=A commit -m x', '/usr/local/bin/hg commit -m x', 'bash -lc "hg commit -m x"',
      'hg add a.py; hg commit -m "a; b"',
    ]) {
      expect(commandMakesHgCommit(c), c).toBe(true);
    }
  });

  it('ignores other hg commands and text that merely mentions a commit', () => {
    for (const c of ['hg log', 'hg status', 'hg co default', 'hg log -m commit', 'echo "hg commit"', 'hg help commit', 'git commit -m x', 'hg config ui']) {
      expect(commandMakesHgCommit(c), c).toBe(false);
    }
  });

  it('follows cd, -R and --cwd to the directory the commit runs in', () => {
    expect(hgCommitInvocations('cd sub && hg commit -m x', '/w/r')).toEqual([{ dir: '/w/r/sub' }]);
    expect(hgCommitInvocations('hg -R ../other commit', '/w/r')).toEqual([{ dir: path.resolve('/w/other') }]);
    expect(hgCommitInvocations('hg -R../other ci', '/w/r')).toEqual([{ dir: path.resolve('/w/other') }]);
    expect(hgCommitInvocations('hg --repository=/x/y ci', '/w/r')).toEqual([{ dir: '/x/y' }]);
    expect(hgCommitInvocations('hg -R x --cwd /a commit', '/w/r')).toEqual([{ dir: '/a/x' }]);
  });

  it('leaves the Git rule alone', () => {
    expect(commandMakesCommit('hg commit -m x')).toBe(false);
    expect(commandMakesCommit('git commit -m x')).toBe(true);
  });
});
