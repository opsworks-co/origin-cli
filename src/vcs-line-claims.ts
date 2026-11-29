// ---------------------------------------------------------------------------
// Origin CLI — line claims of a Mercurial changeset or Subversion revision
// (OR-70, D3/D4)
// ---------------------------------------------------------------------------
// The Git writer's path (attribution-line-claims.ts) with three differences:
//
//   • the binding: the hg `commit` hook and the `svn commit` tool call attest
//     the RUNNING turn, as Git's post-commit does, into `vcsCommitTurns`. The
//     window of turns is the session's — "since this session's previous
//     commit", Git, hg or svn;
//   • the reads: a CommitPatchSource for hg or svn (vcs-commit-patch-source.ts);
//   • the paths: the live ledger stores paths relative to the session's
//     directory; a record names them relative to the hg root, or to the svn
//     REPOSITORY root (`trunk/src/a.py`, D4). An edit whose path cannot be
//     translated is left out — never guessed.
//
// Never throws: any failure is a commit-level record (not_evaluated/degraded).
// ---------------------------------------------------------------------------

import path from 'path';
import type { CommitPatchSource } from './attribution-line-ranges.js';
import type { LineClaimDecisions } from './attribution-note.js';
import {
  VCS_LINE_CLAIM_BUDGET_MS,
  editCapturesFromLiveLedger,
  lineClaimsForCommits,
  type SessionEditCapture,
} from './attribution-line-claims.js';
import type { PromptEdit } from './prompt-capture/types.js';
import type { SessionState } from './session-state.js';

type VcsState = Pick<SessionState, 'activeTurn' | 'commitTurns' | 'vcsCommitTurns' | 'promptTurnIds' | 'promptIndexBase' | 'liveEdits' | 'repoPath' | 'agentSlug'>;

/**
 * Record that the running turn made `id`. Only an OPEN turn attests (the tool
 * capture of this turn opened it); a commit between prompts attests nothing,
 * and then has no line claims. True when an entry was added.
 */
export function attestVcsCommitTurn(state: VcsState, vcs: 'hg' | 'svn', id: string, now: Date = new Date()): boolean {
  const turnId = state.activeTurn?.turnId;
  if (!turnId || !id) return false;
  const list = (state.vcsCommitTurns ??= []);
  if (list.some((c) => c?.vcs === vcs && c.id === id)) return false;
  list.push({ vcs, id, turnId, at: now.toISOString(), via: 'post-commit' });
  if (list.length > 200) state.vcsCommitTurns = list.slice(-200);
  return true;
}

/**
 * A mapper from a ledger path (relative to `sessionDir`) to one relative to
 * `root`, under `prefix` ('' for hg; `trunk/` for a svn checkout of ^/trunk).
 * Null for a path outside `root`.
 */
export function rootRelativePathMapper(sessionDir: string, root: string, prefix = ''): (file: string) => string | null {
  const base = path.resolve(root);
  return (file) => {
    if (typeof file !== 'string' || !file) return null;
    const abs = path.resolve(sessionDir, file.replace(/\\/g, '/'));
    const rel = path.relative(base, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return prefix + rel.split(path.sep).join('/');
  };
}

/** Captures with every edit's path translated; an edit with a path that does not translate is dropped. */
export function mapCapturePaths(caps: readonly SessionEditCapture[], map: (file: string) => string | null): SessionEditCapture[] {
  return caps.map((c) => ({
    ...c,
    edits: c.edits.flatMap((e): PromptEdit[] => {
      const file = map(e.file);
      if (file === null) return [];
      if (e.oldPath === undefined) return [{ ...e, file }];
      const oldPath = map(e.oldPath);
      return oldPath === null ? [] : [{ ...e, file, oldPath }];
    }),
  }));
}

/**
 * The line-claim decision for one hg/svn revision this session just made. The
 * caller attests the turn first (attestVcsCommitTurn); this only reads.
 */
export function vcsLineClaims(
  state: VcsState,
  input: { vcs: 'hg' | 'svn'; id: string; root: string; source: CommitPatchSource; mapPath: (file: string) => string | null; budgetMs?: number; now?: () => number },
): LineClaimDecisions {
  try {
    const view = {
      promptTurnIds: state.promptTurnIds,
      promptIndexBase: state.promptIndexBase,
      commitTurns: [
        ...(state.commitTurns ?? []),
        ...(state.vcsCommitTurns ?? []).map((c) => ({ sha: c.id, turnId: c.turnId, at: c.at, via: c.via })),
      ],
    };
    return lineClaimsForCommits(
      input.root, state.agentSlug, view as any, [input.id],
      () => mapCapturePaths(editCapturesFromLiveLedger(state), input.mapPath),
      { source: input.source, budgetMs: input.budgetMs ?? VCS_LINE_CLAIM_BUDGET_MS, ...(input.now && { now: input.now }) },
    );
  } catch {
    return {};
  }
}
