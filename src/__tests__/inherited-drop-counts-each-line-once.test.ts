/**
 * Dropping inherited files recounts the row from ONE field. The hook path
 * stores the combined text in `diff` and repeats the uncommitted half in
 * `uncommittedDiff`; summing the two after a drop doubled the row. Session
 * 1d908b75 turn 0 went from 2 files +82/-7 to 1 file +50/-2 over a stored diff
 * of +25/-1, and verify-capture graded it line_counts_disagree_with_diff.
 */
import { describe, it, expect } from 'vitest';
import { dropInheritedFilesFromTurns, rowLineCounts, type InheritedFilesRow } from '../drop-inherited-files.js';
import { verifyTurn } from '../capture-verify.js';

const section = (file: string, added: string[], removed: string[]) => [
  `diff --git a/${file} b/${file}`,
  `--- a/${file}`,
  `+++ b/${file}`,
  `@@ -1,${removed.length} +1,${added.length} @@`,
  ...removed.map((l) => `-${l}`),
  ...added.map((l) => `+${l}`),
  '',
].join('\n');

const state = {
  sessionId: '1d908b75-d0c8-4cdb-99b7-410e5aa2ddd4',
  repoPath: '/repo',
  prompts: ['fix the task status', 'next'],
  promptTurnIds: ['t_0', 't_1'],
  promptShadows: [{ promptIndex: 0, shadowSha: 'aaa' }, { promptIndex: 1, shadowSha: 'bbb' }],
} as any;

function dropB(row: InheritedFilesRow) {
  return dropInheritedFilesFromTurns(state, [row], {
    inheritedFiles: () => new Set(['b.ts']),
    authoredFiles: () => new Set(['a.ts']),
  });
}

describe('a row whose diff repeats in uncommittedDiff', () => {
  const own = section('a.ts', ['one', 'two'], ['old']);
  const inherited = section('b.ts', ['x', 'y', 'z'], []);

  it('keeps the counts of what is left, once', () => {
    const text = own + inherited;
    const row: InheritedFilesRow = {
      promptIndex: 0, filesChanged: ['a.ts', 'b.ts'], diff: text, uncommittedDiff: text, linesAdded: 5, linesRemoved: 1,
    } as any;
    expect(dropB(row)).toBe(1);
    expect(row.filesChanged).toEqual(['a.ts']);
    expect([row.linesAdded, row.linesRemoved]).toEqual([2, 1]);
    expect(verifyTurn(row as any).map((v) => v.code)).not.toContain('line_counts_disagree_with_diff');
  });

  it('counts uncommittedDiff when diff is empty', () => {
    expect(rowLineCounts({ diff: '', uncommittedDiff: own })).toEqual({ added: 2, removed: 1 });
    expect(rowLineCounts({ diff: own, uncommittedDiff: own })).toEqual({ added: 2, removed: 1 });
  });
});
