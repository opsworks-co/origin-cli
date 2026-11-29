/**
 * Line counts of ONE revision's own diff, for `revision.diff_stats` in the
 * canonical record (OR-108, D2).
 *
 * The counts are the revision's, never the session's: the legacy note's
 * `linesAdded` is a session sum and is wrong for any one commit. A merge is
 * counted against its first parent, a root commit against the empty tree.
 * Binary files carry no line counts and are left out. The value is a pure
 * function of the revision, so writing the same note again never changes it.
 */

import { execFileSync } from 'child_process';
import type { RevisionDiffStats } from './attribution-note.js';

/** Totals of `git diff-tree --numstat` output; binary entries (`-\t-\t…`) are skipped. */
export function diffStatsFromNumstat(text: string): RevisionDiffStats | null {
  let added = 0;
  let removed = 0;
  for (const line of (text || '').split('\n')) {
    if (!line) continue;
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(line);
    if (!m) return null;
    if (m[1] === '-' || m[2] === '-') continue;
    added += Number(m[1]);
    removed += Number(m[2]);
  }
  return Number.isSafeInteger(added) && Number.isSafeInteger(removed) ? { added, removed } : null;
}

/**
 * Totals of a patch in Git's `diff --git` form (what the hg and svn patch
 * sources return): `+`/`-` lines inside hunks, never the `+++`/`---` headers.
 */
export function diffStatsFromPatch(text: string): RevisionDiffStats | null {
  if (typeof text !== 'string') return null;
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
    else if (!line.startsWith(' ') && !line.startsWith('\\') && line !== '') inHunk = false;
  }
  return { added, removed };
}

/**
 * Line counts of each git commit's own diff, keyed by the full lowercase sha
 * as given. A commit git cannot read is left out (the record then has no
 * diff_stats), never guessed. Plumbing only, so user diff config (renames,
 * external drivers) cannot change the numbers.
 *
 * Every note write recounts all of a session's commits, so this is ONE
 * `git diff-tree --stdin` for any number of commits: a merge against its
 * first parent, a root against the empty tree, `--always` so an empty commit
 * still reports 0/0. A git too old for `--diff-merges` falls back to two
 * processes per commit.
 */
export function gitRevisionDiffStats(repoPath: string, shas: string[], timeoutMs = 5_000): Record<string, RevisionDiffStats> {
  const wanted = [...new Set(shas.map((raw) => (raw || '').toLowerCase()).filter((sha) => /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)))];
  if (wanted.length === 0) return {};
  const run = (args: string[], input?: string) => execFileSync('git', args, {
    cwd: repoPath, encoding: 'utf-8', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], input,
    timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024,
  });
  let batch: string | null = null;
  try {
    batch = run(['diff-tree', '--stdin', '-r', '--numstat', '--no-renames', '--no-ext-diff', '--root',
      '--diff-merges=first-parent', '--always'], wanted.join('\n') + '\n');
  } catch { /* old git or a hard failure: per-commit below */ }
  return batch !== null ? diffStatsFromBatch(batch, new Set(wanted)) : perCommitDiffStats(run, wanted);
}

/**
 * Split `diff-tree --stdin` output into per-commit totals. Each commit starts
 * with its sha alone on a line; an unreadable sha has no section at all.
 */
export function diffStatsFromBatch(text: string, wanted: Set<string>): Record<string, RevisionDiffStats> {
  const out: Record<string, RevisionDiffStats> = {};
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of (text || '').split('\n')) {
    const head = /^([0-9a-f]{40}|[0-9a-f]{64})(?: \(from [0-9a-f]+\))?$/.exec(line);
    if (head) {
      // A sha given twice is diffed once here; a repeated header keeps the first section.
      current = sections.has(head[1]) ? null : [];
      if (current) sections.set(head[1], current);
      continue;
    }
    if (current && line) current.push(line);
  }
  for (const [sha, lines] of sections) {
    if (!wanted.has(sha)) continue;
    const stats = diffStatsFromNumstat(lines.join('\n'));
    if (stats) out[sha] = stats;
  }
  return out;
}

function perCommitDiffStats(run: (args: string[]) => string, shas: string[]): Record<string, RevisionDiffStats> {
  const out: Record<string, RevisionDiffStats> = {};
  for (const sha of shas) {
    try {
      const parents = run(['rev-list', '--parents', '-n', '1', sha]).trim().split(/\s+/).slice(1);
      const numstat = parents.length > 0
        ? run(['diff-tree', '-r', '--numstat', '--no-renames', '--no-ext-diff', parents[0], sha])
        : run(['diff-tree', '-r', '--numstat', '--no-renames', '--no-ext-diff', '--root', '--no-commit-id', sha]);
      const stats = diffStatsFromNumstat(numstat);
      if (stats) out[sha] = stats;
    } catch { /* unreadable: no diff_stats for this commit */ }
  }
  return out;
}
