import { spawnSync } from 'child_process';
import { git, gitDetailed, gitOrNull } from './utils/exec.js';
import { isOriginAutoManagedPath, shouldIgnoreFile, stripIgnoredSectionsFromDiff, trimDiffText } from './ignore-patterns.js';
import { combineApplyableTurnDiff } from './applyable-turn-diff.js';
import { mergeOwnDiff } from './history-backfill.js';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

const HEX = /^[a-fA-F0-9]+$/;

// Unique temp-index path. `pid + Date.now()` was not unique: two shadows created
// inside the same millisecond in one process reuse the same GIT_INDEX_FILE and
// corrupt each other's tree (one of them then reports the other's contents, or
// fails outright). Reproducible by running the git-heavy test suites in
// parallel. The counter makes it collision-free within a process, the pid across
// processes.
let tmpIndexSeq = 0;
export function tmpIndexPath(prefix: string): string {
  tmpIndexSeq += 1;
  return path
    .join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${tmpIndexSeq}.idx`)
    .replace(/\\/g, '/');
}

/**
 * A commit message as the server needs to receive it: subject AND body.
 *
 * The body is not decoration. Origin's own prepare-commit-msg hook writes
 * `Origin-Session: <id> | <Agent> | <N prompts>` into it precisely so a
 * commit's owner travels WITH the commit — and the API's ownership guards
 * (commitNamesOtherSession, used on the FK path, the display list and the
 * injected-commit sweep) all read that trailer off `Commit.message`.
 *
 * Both CLI writers of that column sent `--format=%s`, the subject alone. So
 * every CLI-captured commit reached the server trailerless, and each guard's
 * "no trailer — most commits have none — leave it alone" branch waved it
 * through. The guards were never wrong; the evidence had been discarded one
 * layer upstream. Session b05c4b43 shows the result: 35058c5d, trailered
 * `Origin-Session: 59a0fa03-dc5`, rendered on a DIFFERENT session's timeline
 * and badged a turn that had written nothing. Commits arriving by webhook kept
 * their full message, which is why only local, concurrent-agent commits — the
 * exact case the trailer exists for — were affected.
 *
 * Truncation keeps the TAIL. Trailers are the last lines of a message, so
 * head-truncating a long one would reintroduce the same blindness for the same
 * reason.
 */
export function capCommitMessage(raw: string, limit = 8000): string {
  const msg = (raw || '').trim();
  if (msg.length <= limit) return msg;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${msg.slice(0, head)}\n…\n${msg.slice(-tail)}`;
}

// ─── Types ─────────────────────────────────────────────────────────────────

export interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  filesChanged: string[];
  // Per-commit line counts (computed via --numstat). The API leaves a Commit
  // row's additions/deletions NULL unless a provider (GitHub/GitLab) backfill
  // runs — which never happens for local repos or RUNNING sessions, so commit
  // pages showed no line stats and "AI authored" had nothing to aggregate.
  // Sending them here lets the API populate the row at ingest time.
  linesAdded: number;
  linesRemoved: number;
  // The part of linesAdded/linesRemoved that was ALREADY uncommitted in the
  // working tree when this session started — work a previous session (or the
  // user) left behind and this commit swept up. Absent when it could not be
  // proven; see the computation for what "proven" means. Never a guess: the
  // number exists to explain a commit total that exceeds what the session
  // authored, and an invented one would explain it wrongly.
  preSessionLinesAdded?: number;
  preSessionLinesRemoved?: number;
  // Per-commit unified patch (`git show <sha>`). The API stores this on the
  // Commit row so blame + the Full Session Diff can source committed lines
  // from git truth. Without it, LOCAL-repo commits (never pushed, so the
  // provider patch-backfill can't reach them) and mid-session commits on a
  // RUNNING session land with `patch: null`, forcing the blame view into
  // fragile reconstruction that duplicated/inflated lines (session 4f36ee1c
  // `colors` rendered 14 lines for a 9-line file). Capped like the session
  // diff; omitted when empty or oversize.
  patch?: string;
  // Committer time (epoch ms). Lets the Codex rollout watcher scope commits to
  // the thread that actually authored them: its cumulative headShaAtStart..HEAD
  // walk otherwise sweeps in commits a DIFFERENT concurrent thread made in the
  // same repo, and an older still-running thread then steals a newer session's
  // commit (Windows-only — Mac uses hooks). Omitted if git can't report it.
  committedAt?: number;
}

export interface GitCaptureResult {
  headBefore: string;
  headAfter: string;
  commitShas: string[];     // Real commit SHAs created during session
  commitDetails: CommitInfo[]; // Per-commit metadata
  diff: string;             // Combined committed + uncommitted (capped at MAX_DIFF_SIZE)
  committedDiff: string;    // Committed changes only (sha..sha)
  uncommittedDiff: string;  // Uncommitted changes only (staged + unstaged + untracked)
  diffTruncated: boolean;
  linesAdded: number;
  linesRemoved: number;
  /**
   * Single unified diff of `working tree vs headBefore's tree`. When
   * headBefore is a "shadow commit" (created by createShadowCommit and
   * NOT an ancestor of HEAD), the legacy `committedDiff + uncommittedDiff`
   * pair produces self-canceling text. Use `workingTreeDiff` instead in
   * that case — it's always the clean "what changed between baseline
   * tree and current working tree" view.
   */
  workingTreeDiff: string;
  /**
   * True when headBefore is an Origin SHADOW commit, so callers should prefer
   * `workingTreeDiff` over the `committedDiff + uncommittedDiff` pair.
   *
   * This used to be computed as "headBefore is not an ancestor of HEAD", which
   * is necessary but not sufficient: a `git checkout` onto a branch cut before
   * the baseline leaves headBefore a perfectly real commit that is also not an
   * ancestor. Treating that as a shadow put the capture on the tree-to-tree
   * path and credited the turn with the whole branch delta — another agent's
   * commit, on a turn that only read files (session a6ad8379). It is now
   * decided by the shadow's own author identity; the divergence case
   * re-baselines `workingTreeDiff` to HEAD instead.
   */
  baselineIsShadow: boolean;
}

// ─── Constants ─────────────────────────────────────────────────────────────

export const MAX_DIFF_SIZE = 500_000; // 500KB max diff size

/**
 * Author identity stamped on every shadow commit `createShadowCommit` writes.
 *
 * Load-bearing beyond cosmetics: it is how a baseline that is not an ancestor
 * of HEAD is told apart from a real commit left behind by a `git checkout`.
 * Change it in one place only — `createShadowCommit` sets it from here.
 */
export const SHADOW_IDENTITY_EMAIL = 'shadow@origin.local';

/**
 * Maximum byte length for a single per-prompt diff in payloads sent to the
 * API (PATCH /api/mcp/session/:id `promptChanges[].diff` /
 * `.uncommittedDiff`, plus the equivalent endpoints under /session/end and
 * /commits/ingest's per-prompt blocks).
 *
 * MUST match the API's per-prompt cap in apps/api/src/routes/mcp.ts:~1540
 * (`.slice(0, 200_000)` on each incoming `pc.diff` / `pc.uncommittedDiff`).
 * If the CLI sends a SMALLER slice than the API would store we silently
 * drop bytes the API would have happily accepted — a hard-to-spot
 * truncation that was capping every per-prompt diff at 100KB across nine
 * call sites before this constant existed.
 *
 * Bumping requires a coordinated update on the API side first; bumping
 * down here is safe (API just stores less).
 */
export const MAX_PROMPT_DIFF_LEN = 200_000;

// ─── Main Function ─────────────────────────────────────────────────────────

/**
 * Capture real git state at session end:
 * - Current HEAD SHA
 * - New commits created since headBefore
 * - Full unified diff (committed + uncommitted changes)
 */
/**
 * Context ladder for `fullContext` captures.
 *
 * `--unified=2000` renders whole files so AI Blame can attribute every line
 * without "N lines hidden" gaps. That costs ~25x the bytes of a normal diff,
 * so a session that touches a few dozen files blows MAX_DIFF_SIZE and used to
 * be stored as a raw byte `slice()` — cut mid-hunk, malformed, and silently
 * missing every file past the cut.
 *
 * Fidelity is now negotiated instead of assumed: try full context, and only if
 * the result would not fit, re-run with less. Reducing context drops SURROUNDING
 * lines, never CHANGED ones, so line counts and file coverage stay exact — the
 * degradation is confined to how much of the file blame can render.
 *
 * Small sessions (the overwhelming majority) still get full context and are
 * unaffected; only the captures that would have been corrupted pay anything.
 */
const CONTEXT_LADDER = [2000, 25, 3] as const;

/**
 * Run a git diff at the best context that fits the byte budget.
 * `pre`/`post` bracket where the --unified flag belongs in the argv.
 */
export interface LineTotals { added: number; removed: number }

/**
 * Line totals from `git … --numstat`, summed over the files the diff layer
 * would keep (stripIgnoredSectionsFromDiff drops lock files, dist, Origin's
 * own bookkeeping — numstat skips the same paths so the two agree).
 *
 * The diff TEXT is capped (MAX_DIFF_SIZE, and 200KB again on the server), and
 * counting `+`/`-` lines of a capped diff under-reports exactly on the
 * sessions that matter: commit 7f310b6b (683KB) read +1561/-892 for git's
 * +1959/-1249, and the session header read +1612/-927 for a 146-file range.
 * numstat is one line per file whatever the change size, so it never has to
 * be capped. Returns null when git fails, so a caller can fall back to the
 * text count rather than report 0.
 *
 * `args` is the full argument list after `git`, already carrying `--numstat`.
 */
export function numstatTotals(
  args: string[],
  gitOpts: Parameters<typeof git>[1],
  customPatterns?: string[],
): LineTotals | null {
  const rows = numstatByFile(args, gitOpts, customPatterns);
  return rows ? sumLineTotals(rows) : null;
}

export interface FileLineTotals extends LineTotals { file: string }

/** One numstat row per kept file (ignored paths dropped); null when git fails. */
export function numstatByFile(
  args: string[],
  gitOpts: Parameters<typeof git>[1],
  customPatterns?: string[],
  includeIgnored = false,
): FileLineTotals[] | null {
  let out: string;
  try {
    out = git(args, gitOpts);
  } catch {
    return null;
  }
  const rows: FileLineTotals[] = [];
  for (const ln of out.split('\n')) {
    const parts = ln.split('\t');
    if (parts.length < 3) continue;
    // Renames print as "old => new" or "{a => b}/x"; the new path decides.
    const file = parts.slice(2).join('\t').replace(/^.*=> /, '').replace(/[{}]/g, '');
    if (!includeIgnored && shouldIgnoreFile(file, customPatterns)) continue;
    // git counts a context file whole, Origin's managed block included. Only
    // its diff section can say which lines are the agent's; see
    // contextFileRowsFromDiff.
    if (!includeIgnored && isOriginAutoManagedPath(file)) continue;
    const a = Number(parts[0]);
    const r = Number(parts[1]);
    rows.push({ file, added: Number.isFinite(a) ? a : 0, removed: Number.isFinite(r) ? r : 0 });
  }
  return rows;
}

/**
 * A commit's own line totals, as git counts them (`git show --stat`).
 *
 * A MERGE needs its own path. Bare `diff-tree` prints nothing for a commit
 * with two parents, and "nothing" parsed as zero rows — so the merge's Commit
 * row stored +0/-0 under a diff that showed its resolution, and the session
 * accumulator's per-commit fallback added zero. `--cc --numstat` is no
 * better: its counts fall back to the first-parent view, which is the whole
 * absorbed branch (the overshoot #1488 removed from the header). What a merge
 * authored is its resolution — the files that differ from EVERY parent,
 * counted against the first — the definition `mergeOwnDiff` uses for its
 * content. `--cc --name-only` lists exactly those files; the count is then a
 * plain numstat over them. Only a commit whose bare numstat is silent pays
 * the two extra spawns.
 */
export function commitLineCounts(repoPath: string, sha: string): LineTotals | null {
  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 16 * 1024 * 1024 };
  // Commit metadata describes everything Git recorded, including lockfiles
  // and generated files. Authored-diff filtering belongs to numstatTotals and
  // the patch layer, not the timeline's "commit total".
  // `-M`: plumbing `diff-tree` does not detect renames (porcelain `git show`
  // does), so a moved-and-edited file counted as a whole delete plus a whole
  // add — 3714563d (a 36-line edit to a moved script) stored +128/−112.
  const rows = numstatByFile(['diff-tree', '--no-commit-id', '--numstat', '-M', '-r', '--root', sha], gitOpts, undefined, true);
  if (!rows) return null;
  if (rows.length > 0) return sumLineTotals(rows);
  // Silent: a merge, or a commit that changed nothing. Ask which.
  let resolved: string[];
  try {
    resolved = git(['diff-tree', '--no-commit-id', '-r', '--cc', '--name-only', sha], gitOpts)
      .split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return null;
  }
  if (resolved.length === 0) return { added: 0, removed: 0 };
  const resolution = numstatByFile(['diff', '--numstat', `${sha}^1`, sha, '--', ...resolved], gitOpts);
  return resolution ? sumLineTotals(resolution) : null;
}

function addLineTotals(base: LineTotals, rows: LineTotals[]): LineTotals {
  const extra = sumLineTotals(rows);
  return { added: base.added + extra.added, removed: base.removed + extra.removed };
}

function sumLineTotals(rows: LineTotals[]): LineTotals {
  const totals = { added: 0, removed: 0 };
  for (const r of rows) {
    totals.added += r.added;
    totals.removed += r.removed;
  }
  return totals;
}

/** Every line of an untracked file is an addition; binary files count 0. */
function untrackedLineTotals(repoPath: string, files: string[], customPatterns?: string[]): LineTotals {
  const totals = { added: 0, removed: 0 };
  for (const file of files) {
    if (shouldIgnoreFile(file, customPatterns) || isOriginAutoManagedPath(file)) continue;
    try {
      const buf = fs.readFileSync(path.join(repoPath, file));
      if (buf.includes(0)) continue;
      const text = buf.toString('utf-8');
      if (!text) continue;
      totals.added += text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    } catch { /* unreadable — leave it out */ }
  }
  return totals;
}

function diffWithinBudget(
  pre: string[],
  post: string[],
  gitOpts: Parameters<typeof git>[1],
  fullContext: boolean,
): string {
  if (!fullContext) return trimDiffText(git([...pre, ...post], gitOpts));
  let out = '';
  for (const u of CONTEXT_LADDER) {
    out = trimDiffText(git([...pre, `--unified=${u}`, ...post], gitOpts));
    if (out.length <= MAX_DIFF_SIZE) return out;
  }
  return out;
}

/**
 * Drop whole `diff --git` sections until the text fits, instead of slicing
 * bytes mid-hunk. A short-but-valid diff can be parsed; a byte-cut one
 * mis-parses and poisons every downstream surface.
 *
 * Returns '' when not even one section fits — matching the commit-patch path's
 * existing rule that no patch beats a malformed one.
 */
function truncateToWholeSections(diffText: string, max: number): string {
  if (diffText.length <= max) return diffText;
  const kept: string[] = [];
  let size = 0;
  for (const part of diffText.split(/^(?=diff --git )/m)) {
    if (!part.trim()) continue;
    if (size + part.length > max) break;
    kept.push(part);
    size += part.length;
  }
  return trimDiffText(kept.join(''));
}

/** Tracked + untracked paths that differ from HEAD. */
function filesDirtyVsHead(gitOpts: Parameters<typeof git>[1]): Set<string> {
  const names = new Set<string>();
  try {
    const t = git(['diff', '--name-only', 'HEAD'], gitOpts).trim();
    for (const f of t.split('\n').filter(Boolean)) names.add(f);
  } catch { /* shallow / missing HEAD */ }
  try {
    const u = git(['ls-files', '--others', '--exclude-standard'], gitOpts).trim();
    for (const f of u.split('\n').filter(Boolean)) names.add(f);
  } catch { /* ls-files failed */ }
  return names;
}

/** Keep `diff --git` sections whose path is in `allow`. */
function keepDiffPaths(diff: string, allow: Set<string>): string {
  if (!diff || allow.size === 0) return '';
  const kept: string[] = [];
  for (const part of diff.split(/(?=^diff --git )/m)) {
    if (!part.trim()) continue;
    const match = part.match(/^diff --git a\/(.*?) b\//);
    if (match && match[1] && !allow.has(match[1])) continue;
    kept.push(part);
  }
  return kept.join('').trim();
}

/** What the server needs to build a Commit row for one sha, in the wire shape post-commit sends. */
export interface CommitDetailWire {
  sha: string;
  message?: string;
  author?: string;
  filesChanged?: string[];
  linesAdded?: number;
  linesRemoved?: number;
  patch?: string;
  committedAt?: string | number;
}

const gitShowOpts = (repoPath: string) => ({ cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 });

/**
 * One commit's unified patch (`git show`), or undefined when empty, oversize,
 * a merge, or the object is missing. Used to fill a Commit row that landed
 * files-only because post-commit's PATCH died before the network call
 * (session e24477e2: local `commitTurns` via post-commit, dashboard pill
 * "5 files" with no hunks).
 *
 * Standard context, not `--unified=2000`: the Commit row needs git's own
 * hunks, and the full-file walk is what made Stop miss the PATCH entirely.
 * Merges are skipped: `git show <merge>` emits an unparseable `--cc` diff and
 * the first-parent view is the whole absorbed branch; post-commit owns those
 * through mergeOwnDiff. Trailing newlines only are stripped — a `.trim()`
 * would eat a trailing blank context line and mis-anchor the last hunk.
 */
export function patchForCommitSha(repoPath: string, sha: string): string | undefined {
  if (!sha || !HEX.test(sha)) return undefined;
  try {
    const parents = git(['rev-list', '--parents', '-n', '1', sha], gitShowOpts(repoPath)).trim().split(/\s+/);
    if (parents.length > 2) return undefined;
    const raw = git(['show', '--format=', sha], gitShowOpts(repoPath));
    const patch = stripIgnoredSectionsFromDiff(raw).replace(/\n+$/, '');
    if (!patch.trim() || patch.length > MAX_DIFF_SIZE) return undefined;
    return patch;
  } catch {
    return undefined;
  }
}

/**
 * Subject, author, date, files and numstat for one sha — so a rescued Commit
 * row is a real row. The server keeps a finite line count as the truth and
 * never re-counts a row that has a patch, so sending 0/0 here would freeze
 * the pill at +0/−0; absent fields let it count from the patch instead.
 */
export function commitMetaForSha(repoPath: string, sha: string): Omit<CommitDetailWire, 'sha' | 'patch'> | null {
  if (!sha || !HEX.test(sha)) return null;
  try {
    const head = git(['show', '--no-patch', '--format=%s%x1f%an%x1f%cI', sha], gitShowOpts(repoPath))
      .replace(/\n+$/, '').split('\x1f');
    const numstat = git(['show', '--numstat', '--format=', sha], gitShowOpts(repoPath));
    const filesChanged: string[] = [];
    let linesAdded = 0;
    let linesRemoved = 0;
    for (const line of numstat.split('\n')) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (!m) continue;
      filesChanged.push(m[3]);
      if (m[1] !== '-') linesAdded += Number(m[1]);
      if (m[2] !== '-') linesRemoved += Number(m[2]);
    }
    return {
      message: head[0] || '',
      author: head[1] || '',
      committedAt: head[2] || undefined,
      filesChanged,
      linesAdded,
      linesRemoved,
    };
  } catch {
    return null;
  }
}

/** Two shas name the same commit when one abbreviates the other. */
export function sameSha(a: string, b: string): boolean {
  const x = (a || '').toLowerCase();
  const y = (b || '').toLowerCase();
  return !!x && !!y && (x.startsWith(y) || y.startsWith(x));
}

/**
 * Ensure every commitDetails entry carries a patch, and add any attested
 * shas the range walk missed as full rows (subject, author, date, numstat,
 * patch). Mutates nothing; returns a new array. A sha that yields no patch
 * (merge, missing object, oversize) is left out.
 */
export function fillMissingCommitPatches(
  repoPath: string,
  details: CommitDetailWire[],
  extraShas: string[] = [],
): CommitDetailWire[] {
  const out: CommitDetailWire[] = details.map((d) => {
    if ((d.patch || '').trim()) return d;
    const patch = patchForCommitSha(repoPath, d.sha);
    return patch ? { ...d, patch } : d;
  });
  for (const sha of extraShas) {
    if (!sha || !HEX.test(sha) || out.some((d) => sameSha(d.sha, sha))) continue;
    const patch = patchForCommitSha(repoPath, sha);
    if (!patch) continue;
    const meta = commitMetaForSha(repoPath, sha);
    out.push({ sha, patch, ...(meta || {}) });
  }
  return out;
}

export function captureGitState(
  repoPath: string,
  headBefore: string | null,
  opts?: {
    committedOnly?: boolean;
    // When true, run git diff with `--unified=99999` so the produced diff
    // contains the entire file as context — gives AI Blame the full file
    // to render with line-level attribution instead of "N lines hidden"
    // gaps between hunks. Bigger payload (capped by MAX_DIFF_SIZE), so
    // callers should only opt in for session-level snapshots, not the
    // per-prompt deltas that fire on every heartbeat.
    fullContext?: boolean;
    /**
     * The tree to measure a commit's INHERITED work against, when that is not
     * `headBefore`.
     *
     * The pre-session split (#1387) asks what a commit swept up that was
     * already dirty when the session began, so it has to be measured against a
     * tree that HELD that dirt — a baseline shadow commit. The hook path passes
     * exactly that as `headBefore`, so it needed no second argument. The Codex
     * watcher does not: it passes the session's HEAD sha, and a commit sitting
     * directly on that HEAD measures its own parent against itself, which is
     * empty by construction. Every Codex session therefore recorded +0/-0 —
     * "this session started clean" — no matter how dirty the tree was.
     *
     * kotleta f20f04c5 measured 0/0 from `369f4a82` (the session's HEAD) and
     * +83/-15 from `d8de1d6c` (its first prompt's shadow), against a commit
     * whose total exceeded the session's own work by exactly that.
     *
     * Only ever narrows what is measured; when absent, behaviour is unchanged.
     */
    preSessionBaseline?: string | null;
    /**
     * Build per-commit details (message, counts, patch — about eight git
     * processes each, the patch at full context) only for commits this
     * accepts. `commitShas` still lists every commit in range; the rest just
     * carry no entry in `commitDetails`. Stop's session snapshot keeps only
     * the details of commits the session owns, so building them for every
     * other commit in `session-start..HEAD` was work thrown away on every
     * Stop (see the caller in hooks/stop.ts). Absent = every commit, as before.
     */
    commitDetailsFor?: (sha: string) => boolean;
    /**
     * Skip `committedDiff` (the whole `baseline..HEAD` diff) and its numstat.
     * For a caller that rebuilds the committed side itself: Stop's session
     * snapshot replaces it with the session's own commits, so the range diff
     * — 432 KB at full context on a day-old session — was discarded unread.
     */
    skipCommittedDiff?: boolean;
    /**
     * 'files': each commit's entry carries only its sha and `filesChanged`
     * (a merge's resolution files, as in full mode) — no message, author,
     * time, counts, pre-session split or patch. One batched `git log` instead
     * of about eight processes per commit. For callers that read nothing
     * else: Stop's session file list (sessionFilesAcrossRepos) spent 9.9 of
     * 10.5 s building full details for 22 commits and read only file names.
     */
    commitDetailsLevel?: 'full' | 'files';
  },
): GitCaptureResult {
  const gitOpts = {
    cwd: repoPath,
    timeoutMs: 15_000,
    maxBuffer: 10 * 1024 * 1024, // 10MB buffer for large diffs
  };
  // Bounded "large context" instead of unlimited. 2000 lines covers a
  // typical full source file but caps the worst case so a giant generated
  // file (lock file, fixture, build artifact) doesn't blow up
  // MAX_DIFF_SIZE and truncate mid-hunk into a malformed diff that the
  // UI parser then chokes on. AI Blame still gets full-file rendering
  // for all reasonable source files.
  const wantFullContext = !!opts?.fullContext;

  // 1. Get current HEAD
  const headAfter = gitOrNull(['rev-parse', 'HEAD'], gitOpts);
  if (!headAfter || !HEX.test(headAfter)) {
    return emptyResult(headBefore || '');
  }

  const safeBefore = headBefore && HEX.test(headBefore) ? headBefore : headAfter;

  // 2. Find commits created during session (between headBefore and headAfter)
  let commitShas: string[] = [];
  if (safeBefore !== headAfter) {
    try {
      // `--reverse` → OLDEST-first (chronological). git log defaults to
      // newest-first, but the server's commit→prompt back-attribution
      // (mcp.ts: "insertion order ... mirrors committedAt") assumes the SHAs
      // arrive oldest-first and walks them in reverse to land the latest commit
      // on the latest turn. Sending newest-first double-reverses that, swapping
      // which commit attaches to which prompt whenever a single capture carries
      // more than one commit (e.g. Copilot's agentStop covering two committed
      // turns: "add 5"→"Add 6", "add 6"→"Add 5"). The server can't re-sort — it
      // stamps committedAt=now() and has no real per-commit time — so the
      // chronological order must come from here.
      const log = git(
        ['log', '--reverse', '--format=%H', `${safeBefore}..${headAfter}`],
        gitOpts,
      ).trim();
      commitShas = log ? log.split('\n').filter(Boolean) : [];
    } catch {
      // If headBefore is no longer reachable (e.g. rebase), just record headAfter
      commitShas = [headAfter];
    }
  } else if (!headBefore || !HEX.test(headBefore)) {
    commitShas = commitsSinceUnbornHead(headAfter, gitOpts);
  }

  // 3. Capture per-commit metadata (message, author, files changed)
  const commitDetails: CommitInfo[] = [];
  // Files-only: every commit's name list and parents in ONE process. No
  // renames, so a rename lists both paths exactly as `diff-tree --name-only`
  // (the full path below) does; a merge prints no names here and is resolved
  // per commit through mergeOwnDiff, as in full mode.
  const filesOnly = opts?.commitDetailsLevel === 'files';
  const batchedFiles = new Map<string, { parents: number; files: string[] }>();
  if (filesOnly && commitShas.length > 0) {
    try {
      const out = git(['log', '--no-renames', '--name-only', '--format=%x00%H %P', `${safeBefore}..${headAfter}`], gitOpts);
      for (const block of out.split('\0').slice(1)) {
        const [head, ...rest] = block.split('\n');
        const [sha, ...parents] = head.trim().split(' ').filter(Boolean);
        if (sha) batchedFiles.set(sha, { parents: parents.length, files: rest.map((l) => l.trim()).filter(Boolean) });
      }
    } catch { /* fall back to the per-commit path below */ }
  }
  for (const sha of commitShas) {
    if (!HEX.test(sha)) continue;
    if (opts?.commitDetailsFor && !opts.commitDetailsFor(sha)) continue;
    const batched = filesOnly ? batchedFiles.get(sha) : undefined;
    if (batched) {
      let files = batched.files;
      if (batched.parents > 1) {
        try {
          const merge = mergeOwnDiff(repoPath, sha);
          if (merge) files = merge.filesChanged;
        } catch { /* keep the batched list */ }
      }
      commitDetails.push({ sha, message: '', author: '', filesChanged: files, linesAdded: 0, linesRemoved: 0 });
      continue;
    }
    try {
      // %B — subject AND body. `%s` was the subject alone, which threw away the
      // `Origin-Session:` trailer our own prepare-commit-msg hook had just
      // written into the body. See capCommitMessage for what that cost.
      const message = capCommitMessage(git(['log', '-1', '--format=%B', sha], gitOpts));
      const author = git(['log', '-1', '--format=%an', sha], gitOpts).trim();
      // Committer time in epoch SECONDS (%ct) → ms. Used to scope commits to the
      // authoring thread (see CommitInfo.committedAt / codex-watch).
      let committedAt: number | undefined;
      try {
        const ct = Number(git(['log', '-1', '--format=%ct', sha], gitOpts).trim());
        if (Number.isFinite(ct) && ct > 0) committedAt = ct * 1000;
      } catch { /* leave undefined — scoping falls back to keeping the commit */ }
      const filesRaw = git(
        // --root: a root commit (a repo's first) otherwise lists nothing.
        ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha],
        gitOpts,
      ).trim();
      // Don't filter filesChanged through shouldIgnoreFile — this list is the
      // commit's metadata answer to "which files did this commit touch" and
      // drives Commit.fileCount on the dashboard. Hiding lock files / dist /
      // generated entries here makes the UI report fewer files than git
      // actually shows. Diff-content filtering still happens at the patch
      // layer (stripIgnoredSectionsFromDiff), which is the right place to
      // hide bookkeeping changes without lying about file counts.
      let filesChanged = filesRaw ? filesRaw.split('\n').filter(Boolean) : [];
      // Per-commit line counts from --numstat ("added<TAB>removed<TAB>path"
      // per file; binary files report "-"). Summed across files.
      let cAdded = 0;
      let cRemoved = 0;
      try {
        const numstat = git(
          // -M: see commitLineCounts — without it a rename counts whole.
          ['diff-tree', '--root', '--no-commit-id', '--numstat', '-M', '-r', sha],
          gitOpts,
        ).trim();
        for (const ln of numstat.split('\n')) {
          const parts = ln.split('\t');
          if (parts.length < 2) continue;
          const a = Number(parts[0]);
          const r = Number(parts[1]);
          if (Number.isFinite(a)) cAdded += a;
          if (Number.isFinite(r)) cRemoved += r;
        }
      } catch { /* numstat failed (e.g. root commit edge) — leave 0 */ }
      // How much of this commit was ALREADY in the working tree when the
      // session started.
      //
      // `git commit -a` sweeps up whatever is dirty, including work a PREVIOUS
      // session left uncommitted, and the commit's own total then describes two
      // sessions at once. Session 38bcb56c committed +223/-16 while authoring
      // +97/-20; the other +144/-14 was the previous Codex session's last turn,
      // never committed, sitting in the tree when this one opened. The page had
      // no way to say so — the read side can compare a turn against the commit,
      // but only the CLI can see what the tree held before either.
      //
      // Measured against the SESSION BASELINE (a shadow commit when the tree
      // started dirty, which is exactly when this happens): the part of the
      // commit's own files that had already changed between its parent and that
      // baseline. Proven, never inferred — computed ONLY when the commit sits
      // directly on pre-session history (its parent is an ancestor of the
      // baseline). A later commit in the same session has a parent the baseline
      // never saw, and diffing across that pair reports reversals as though
      // they were inherited, so those report nothing at all.
      let preAdded: number | null = null;
      let preRemoved: number | null = null;
      // The pathspec is the commit's file list; a commit touching hundreds of
      // files would build a command line Windows rejects outright, and a
      // silently truncated pathspec would UNDER-report the inherited part —
      // the direction that makes a session look like it wrote more than it did.
      const pathspecBytes = filesChanged.reduce((n, f) => n + f.length + 1, 0);
      // The baseline is the tree the session STARTED from, which is only
      // `safeBefore` when the caller had nothing better. A caller holding a
      // shadow of the dirty tree passes it; measuring against a bare HEAD sha
      // can only ever answer "clean", because a commit on that HEAD has it as
      // its own parent. See opts.preSessionBaseline.
      const preBase = opts?.preSessionBaseline && HEX.test(opts.preSessionBaseline)
        ? opts.preSessionBaseline
        : safeBefore;
      if (preBase !== headAfter && filesChanged.length > 0 && pathspecBytes <= 8000) {
        try {
          const parent = gitOrNull(['rev-parse', `${sha}^`], gitOpts);
          if (parent && HEX.test(parent)
            && gitDetailed(['merge-base', '--is-ancestor', parent, preBase], gitOpts).status === 0) {
            const pre = git(
              ['diff', '--numstat', parent, preBase, '--', ...filesChanged],
              gitOpts,
            ).trim();
            let pa = 0;
            let pr = 0;
            for (const ln of pre.split('\n')) {
              const parts = ln.split('\t');
              if (parts.length < 2) continue;
              const a = Number(parts[0]);
              const r = Number(parts[1]);
              if (Number.isFinite(a)) pa += a;
              if (Number.isFinite(r)) pr += r;
            }
            // A clean start legitimately measures zero, and that is worth
            // saying — "nothing was inherited" is an answer, not a gap.
            preAdded = pa;
            preRemoved = pr;
          }
        } catch { /* unprovable — report nothing rather than a guess */ }
      }
      // A merge's first-parent patch includes the absorbed branch. Send only
      // its resolution, just as post-commit does; otherwise the API sees an
      // empty file list/0 counts beside a nonempty patch and recounts inherited
      // lines as authored work. Keep metadata uncapped when the patch is large.
      let patch = '';
      try {
        const merge = mergeOwnDiff(repoPath, sha);
        if (merge) {
          filesChanged = merge.filesChanged;
          const counts = filesChanged.length > 0
            ? numstatByFile(['diff', '--numstat', merge.baseline || `${sha}^1`, sha, '--', ...filesChanged], gitOpts, undefined, true)
            : [];
          if (counts) {
            const totals = sumLineTotals(counts);
            cAdded = totals.added;
            cRemoved = totals.removed;
          }
        }
        const raw = merge ? merge.diff
          : diffWithinBudget(['show', '--format='], [sha], gitOpts, wantFullContext);
        patch = stripIgnoredSectionsFromDiff(raw);
        if (patch.length > MAX_DIFF_SIZE) patch = '';
      } catch { /* show failed — leave patch empty, API falls back */ }
      commitDetails.push({
        sha, message, author, filesChanged, linesAdded: cAdded, linesRemoved: cRemoved,
        ...(patch && { patch }),
        ...(committedAt != null && { committedAt }),
        ...(preAdded != null && preRemoved != null
          && { preSessionLinesAdded: preAdded, preSessionLinesRemoved: preRemoved }),
      });
    } catch {
      // If we can't get details for a commit, include it with minimal info
      commitDetails.push({ sha, message: '', author: '', filesChanged: [], linesAdded: 0, linesRemoved: 0 });
    }
  }

  // 3b. Decide what the baseline IS before any diff is built from it.
  let baselineIsShadow = false;
  // The baseline is on a DIFFERENT line of history than HEAD — the agent ran
  // `git checkout`/`reset` onto another branch mid-turn.
  let baselineDiverged = false;
  if (safeBefore && safeBefore !== headAfter) {
    try {
      // Is baseline an ancestor of HEAD?
      const ancestorRes = gitDetailed(['merge-base', '--is-ancestor', safeBefore, headAfter], gitOpts);
      if (ancestorRes.status !== 0) {
        // NOT an ancestor. This was read as "therefore a shadow commit", and
        // that is only one of the two ways it happens:
        //
        //   1. a real shadow — `createShadowCommit` builds a dangling
        //      commit-tree over the working tree, which is on no branch and so
        //      can never be an ancestor of HEAD. Diffing base tree → cur tree
        //      is exactly right for it.
        //   2. HEAD MOVED. `git checkout <other-branch>` leaves the baseline a
        //      perfectly real commit that simply sits on another line. Any diff
        //      taken from it then reports THE ENTIRE BRANCH DELTA as the turn's
        //      authored work.
        //
        // Case 2 is what session a6ad8379 hit. Turn 6 read three files and
        // merged a PR — it authored nothing — and was credited +229/-9 across
        // 3 files, which is byte-for-byte another agent's commit that a
        // `git checkout` had brought into the tree. Turn 5 showed -443 against
        // commits totalling -22. `verify-capture` reported ZERO contradictions
        // for the session, because the row's counts agree with its diff: the
        // diff itself is what is wrong, which no self-consistency check can see.
        //
        // The discriminator is authorship, not reachability: every shadow this
        // module writes is stamped with a fixed internal identity, and nothing
        // else in a repo carries it. That is one cheap subprocess, where
        // "is this commit on any ref" is O(refs) on a hook path.
        const baseAuthor = gitOrNull(['log', '-1', '--format=%ae', safeBefore], gitOpts);
        baselineIsShadow = baseAuthor === SHADOW_IDENTITY_EMAIL;
        if (baselineIsShadow) {
          // A shadow is only meaningful while the real commit it snapshots is
          // still on HEAD's history. A branch switch after a dirty turn leaves
          // a perfectly valid Origin shadow whose *parent* is on the abandoned
          // branch. Comparing that shadow tree to the new branch turns every
          // earlier PR difference into this prompt's diff.
          const shadowParent = gitOrNull(['rev-parse', `${safeBefore}^`], gitOpts);
          const parentStillOnHead = !!shadowParent
            && gitDetailed(['merge-base', '--is-ancestor', shadowParent, headAfter], gitOpts).status === 0;
          if (!parentStillOnHead) baselineIsShadow = false;
        }
        baselineDiverged = !baselineIsShadow;
      }
    } catch {
      baselineIsShadow = false;
      baselineDiverged = false;
    }
  }
  // A divergent range cannot identify commits authored by this turn: git log
  // A..B lists every commit on B's branch that A never contained. Commit hooks
  // carry real authorship; returning this speculative range lets Stop attach a
  // whole branch's files to the current prompt.
  if (baselineDiverged) {
    commitShas = [];
    commitDetails.length = 0;
  }
  // A diverged baseline cannot answer "what did this turn write": the branch it
  // names is not the branch in the tree, so ANY range or diff taken from it
  // hands back the whole divergence. Compare against HEAD instead — genuinely
  // uncommitted edits are kept, and the branch delta is not this turn's work.
  // Commits the turn actually made are captured by the commit path, not here.
  //
  // This has to govern `committedDiff` as much as `workingTreeDiff`. The first
  // cut of this fix re-based only the latter, and Stop does not read the
  // latter unless the baseline is a shadow — it reads
  // `committedDiff + uncommittedDiff`, and `committedDiff` was still
  // `<baseline>..HEAD`, i.e. the other branch's commits. The unit test was
  // green on the field the consumer never looked at.
  const workingTreeBase = baselineDiverged ? headAfter : safeBefore;

  // 4. Build diffs: committedDiff (sha..sha), uncommittedDiff (working tree),
  //    diff (combined for backwards compat)
  let committedDiff = '';
  let uncommittedDiff = '';
  let diffTruncated = false;
  // numstat beside each diff, so the counts survive the text cap.
  let committedStat: LineTotals | null = null;
  let uncommittedStat: LineTotals | null = null;
  let workingTreeStat: LineTotals | null = null;

  try {
    // Committed changes since session start. From `workingTreeBase`, not the
    // raw baseline: on a diverged baseline that range is the OTHER branch's
    // commits, and this is the field Stop reads for a non-shadow baseline.
    if (workingTreeBase !== headAfter && !opts?.skipCommittedDiff) {
      committedDiff = diffWithinBudget(['diff'], [`${workingTreeBase}..${headAfter}`], gitOpts, wantFullContext);
      committedStat = numstatTotals(['diff', '--numstat', `${workingTreeBase}..${headAfter}`], gitOpts);
    }

    // Capture uncommitted changes (staged + unstaged + untracked)
    if (!opts?.committedOnly) {
      uncommittedDiff = diffWithinBudget(['diff'], ['HEAD'], gitOpts, wantFullContext);
      uncommittedStat = numstatTotals(['diff', '--numstat', 'HEAD'], gitOpts);
      // Also capture new untracked files as diff
      try {
        const untracked = git(
          ['ls-files', '--others', '--exclude-standard'],
          gitOpts,
        ).trim();
        if (untracked) {
          if (uncommittedStat) {
            const u = untrackedLineTotals(repoPath, untracked.split('\n').filter(Boolean));
            uncommittedStat = { added: uncommittedStat.added + u.added, removed: uncommittedStat.removed + u.removed };
          }
          for (const file of untracked.split('\n').filter(Boolean)) {
            // git diff --no-index exits 1 on diff; use gitDetailed to capture
            // stdout regardless of status. Pass the file path as a positional
            // arg — no shell, no quoting required.
            const r = gitDetailed(['diff', '--no-index', '/dev/null', file], gitOpts);
            const out = (r.stdout || '').trim();
            if (out) {
              uncommittedDiff = uncommittedDiff ? uncommittedDiff + '\n' + out : out;
            }
          }
        }
      } catch {
        // ls-files failed — skip untracked
      }
    }

    // Enforce size limits
    if (committedDiff.length > MAX_DIFF_SIZE) {
      committedDiff = truncateToWholeSections(committedDiff, MAX_DIFF_SIZE);
      diffTruncated = true;
    }
    if (uncommittedDiff.length > MAX_DIFF_SIZE) {
      uncommittedDiff = truncateToWholeSections(uncommittedDiff, MAX_DIFF_SIZE);
      diffTruncated = true;
    }
  } catch {
    // git diff can fail on shallow clones, detached HEAD issues, etc.
  }

  // Combined `diff` is filled AFTER ignore-stripping — concatenating here
  // stored two sections for a file that was committed and then edited further
  // (acd825ed). The working-tree view is the applyable patch.

  // Single "working tree vs baseline" diff — clean even when baseline is
  // a shadow commit not in HEAD's ancestry. Use this in callers that
  // store the diff per-prompt for AI blame.
  let workingTreeDiff = '';
  // `baselineIsShadow`, `baselineDiverged` and `workingTreeBase` are decided
  // above step 4, because `committedDiff` needs them too — see there.
  try {
    if (safeBefore && baselineIsShadow) {
      // SHADOW baseline (a session-start / per-prompt working-tree snapshot):
      // use a TREE-TO-TREE diff so PRE-EXISTING UNTRACKED files a prior session
      // left in the tree (already captured in the shadow) CANCEL OUT. Plain
      // `git diff <shadow>` would instead show them as spurious DELETIONS — the
      // shadow tracks them, but the real index doesn't — and the untracked
      // re-append would double them. Mirrors captureAgyDiff (writeWorkingTree +
      // baseTree..curTree), the mechanism that already handles this for agy.
      const baseTree = gitOrNull(['rev-parse', `${safeBefore}^{tree}`], gitOpts);
      const curTree = writeWorkingTree(repoPath, gitOpts);
      if (baseTree && HEX.test(baseTree) && curTree && HEX.test(curTree)) {
        workingTreeDiff = diffWithinBudget(['diff'], [baseTree, curTree], gitOpts, wantFullContext);
        workingTreeStat = numstatTotals(['diff', '--numstat', baseTree, curTree], gitOpts);
      }
    } else if (workingTreeBase) {
      // Real-commit baseline (clean start): `git diff <commit>` compares working
      // tree to the commit's tree (staged + unstaged); untracked appended below.
      // `workingTreeBase` is HEAD rather than the recorded baseline when the two
      // are on different branches — see the divergence note above.
      workingTreeDiff = diffWithinBudget(['diff'], [workingTreeBase], gitOpts, wantFullContext);
      if (!opts?.committedOnly) {
        try {
          const untracked = git(['ls-files', '--others', '--exclude-standard'], gitOpts).trim();
          if (untracked) {
            for (const file of untracked.split('\n').filter(Boolean)) {
              const r = gitDetailed(['diff', '--no-index', '/dev/null', file], gitOpts);
              const out = (r.stdout || '').trim();
              if (out) workingTreeDiff = workingTreeDiff ? workingTreeDiff + '\n' + out : out;
            }
          }
        } catch { /* skip */ }
      }
    }
    if (workingTreeDiff.length > MAX_DIFF_SIZE) {
      workingTreeDiff = truncateToWholeSections(workingTreeDiff, MAX_DIFF_SIZE);
      diffTruncated = true;
    }
  } catch {
    workingTreeDiff = '';
  }

  // Strip diff sections targeting ignored files (lock files, generated
  // dirs, Origin's own AGENTS.md / GEMINI.md / .windsurfrules). These
  // contribute noise to the per-prompt blame view — AGENTS.md alone shows
  // up as 13+ "AI-attributed" lines on every Codex turn because Origin
  // rewrites it as bookkeeping, not agent output.
  committedDiff = stripIgnoredSectionsFromDiff(committedDiff);
  uncommittedDiff = stripIgnoredSectionsFromDiff(uncommittedDiff);
  workingTreeDiff = stripIgnoredSectionsFromDiff(workingTreeDiff);

  // When the baseline is a session-start (or per-prompt) working-tree SHADOW,
  // the honest UNCOMMITTED half is the change since that shadow among files
  // that are still dirty vs HEAD — not `git diff HEAD`, which re-surfaces
  // files a PRIOR turn left in the tree.
  //
  // Two producers hit the same lie:
  //   • d0a25d8d — a read-only prompt captured +149 of pre-existing untracked
  //     because they were dirty vs HEAD and the shadow never rewrote the field.
  //   • 06a44883 prompt 3 — stash, `git checkout -b` from a newer main, restore.
  //     `git log shadow..HEAD` listed the checked-out history, so the old
  //     `commitShas.length === 0` gate refused to rewrite, and `git diff HEAD`
  //     stored the previous turn's whole patch as this turn's uncommitted work.
  //
  // Diffing the dirty paths against the shadow cancels content that has not
  // moved since the turn started (the restored stash) and keeps a real edit
  // (a version bump, a line this turn actually typed). Gating on "no SHAs
  // in shadow..HEAD" is wrong once HEAD has moved. Applies to every agent
  // that anchors on a shadow via captureGitState; Antigravity has its own
  // tree-to-tree captureAgyDiff.
  if (baselineIsShadow && !opts?.committedOnly) {
    // Intersect the shadow→worktree view with files that are still dirty vs
    // HEAD. Tree-to-tree already cancels blobs that have not moved since the
    // shadow (the restored stash). Files that match HEAD (the checked-out
    // line's own commits) are not dirty and drop out. What remains is this
    // turn's uncommitted work.
    //
    // Scope note: this narrows `uncommittedDiff` ONLY. #1556 made
    // `workingTreeDiff` the single source of both the shadow-baseline `diff`
    // and its line counts, so narrowing that here reaches far past this bug —
    // it silently re-cut the worktree-bootstrap header (+5 against +1 of work)
    // and dropped commits the post-commit hook had stamped. The field this
    // defect is about is the uncommitted half, and that is the field it fixes.
    const dirty = filesDirtyVsHead(gitOpts);
    uncommittedDiff = keepDiffPaths(workingTreeDiff, dirty);
    uncommittedStat = null;
  }

  // Combined `diff` is one applyable patch. Concatenating committedDiff +
  // uncommittedDiff stored two `diff --git` sections for a file that was
  // committed and then edited further (acd825ed). workingTreeDiff is the
  // net vs the baseline. `committedOnly` keeps the committed range alone —
  // that flag exists so a caller asking for commits does not pick up dirt.
  let diff = '';
  if (opts?.committedOnly) {
    diff = committedDiff;
  } else if (baselineIsShadow) {
    // committedDiff against a shadow is reverse-direction text (files the
    // shadow staged that HEAD does not track show up as deletions). The
    // tree-to-tree working view is the applyable patch — including empty,
    // which is a read-only turn over pre-existing untracked files.
    diff = workingTreeDiff;
  } else if (workingTreeDiff.trim()) {
    diff = combineApplyableTurnDiff({
      committedDiff,
      uncommittedDiff,
      workingTreeDiff,
    });
  } else {
    diff = combineApplyableTurnDiff({ committedDiff, uncommittedDiff });
  }

  // Count lines added/removed — from numstat where it ran, from the diff
  // text only as a fallback: the text is capped, numstat is not.
  const countText = (d: string): LineTotals => {
    const t = { added: 0, removed: 0 };
    for (const line of d.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) t.added++;
      if (line.startsWith('-') && !line.startsWith('---')) t.removed++;
    }
    return t;
  };
  let linesAdded = 0;
  let linesRemoved = 0;
  // Combined view counts: workingTreeDiff is the net, so summing committed +
  // uncommitted double-counts a file present in both. Shadow committedDiff
  // is reverse-direction text and must never be counted.
  const countSrc: Array<[string, LineTotals | null]> =
    opts?.committedOnly
      ? [[committedDiff, committedStat]]
      : (baselineIsShadow || workingTreeDiff)
        ? [[workingTreeDiff, workingTreeStat]]
        : [[committedDiff, committedStat], [uncommittedDiff, uncommittedStat]];
  for (const [d, stat] of countSrc) {
    if (!d && !stat) continue;
    // numstat leaves context files out (numstatByFile); the diff kept only
    // their agent lines, so those are counted from the text.
    const t = stat ? addLineTotals(stat, contextFileRowsFromDiff([], d)) : countText(d);
    linesAdded += t.added;
    linesRemoved += t.removed;
  }

  return {
    headBefore: safeBefore,
    headAfter,
    commitShas,
    commitDetails,
    diff,
    committedDiff,
    uncommittedDiff,
    diffTruncated,
    linesAdded,
    linesRemoved,
    workingTreeDiff,
    baselineIsShadow,
  };
}

/**
 * Get list of files with uncommitted changes (staged + unstaged).
 * Used to snapshot the dirty working tree before a prompt starts.
 */
export function getDirtyFiles(repoPath: string): string[] {
  try {
    const gitOpts = { cwd: repoPath, timeoutMs: 5_000 };
    // Tracked files with changes (staged + unstaged)
    const tracked = git(['diff', '--name-only', 'HEAD'], gitOpts).trim();
    // Untracked files
    const untracked = git(['ls-files', '--others', '--exclude-standard'], gitOpts).trim();
    const files = [
      ...(tracked ? tracked.split('\n').filter(Boolean) : []),
      ...(untracked ? untracked.split('\n').filter(Boolean) : []),
    ];
    return files;
  } catch {
    return [];
  }
}

/**
 * Create a "shadow commit" that captures the current working-tree state
 * (HEAD + staged + unstaged + untracked) as a real commit object.
 *
 * Returns the SHA of the new commit, or null on failure.
 *
 * This is used to anchor `prePromptSha` at a per-prompt baseline so that
 * the diff for the NEXT prompt is computed against "the state at end of
 * the previous prompt" — not against the last real HEAD, which would
 * incorrectly include any uncommitted-then-later-committed work from the
 * previous prompt.
 *
 * The shadow commit is kept alive via `refs/origin/shadow/<tag>` so git
 * GC can't prune it before the next STOP.
 *
 * NOTE: This does NOT modify the user's working tree, branch, or index.
 * It writes to a private temp index file, never to .git/index.
 */
export function createShadowCommit(repoPath: string, tag: string): string | null {
  try {
    const gitOpts = { cwd: repoPath, timeoutMs: 10_000, maxBuffer: 10 * 1024 * 1024 };

    const headSha = gitOrNull(['rev-parse', 'HEAD'], gitOpts);
    if (!headSha || !HEX.test(headSha)) return null;

    // Use a private index file so we don't touch .git/index.
    // The temp index starts as a copy of HEAD's tree.
    // Forward slashes: Git-for-Windows can mishandle a backslash GIT_INDEX_FILE.
    const tmpIndex = tmpIndexPath('origin-shadow');
    // A guaranteed committer identity. `git commit-tree` (step 5) FAILS with
    // "committer identity unknown" when the box has no user.name/user.email
    // configured — the root cause of shadow-commit failure on fresh Windows
    // installs, which then made the session diff fall back to `git diff HEAD`
    // and sweep in every pre-existing dirty file (the "+91 should be +2" bug).
    // These are internal objects, never pushed, so a fixed identity is safe.
    const shadowIdentity = {
      GIT_AUTHOR_NAME: 'Origin', GIT_AUTHOR_EMAIL: SHADOW_IDENTITY_EMAIL,
      GIT_COMMITTER_NAME: 'Origin', GIT_COMMITTER_EMAIL: SHADOW_IDENTITY_EMAIL,
    };
    const indexOpts = { ...gitOpts, env: { ...process.env, ...shadowIdentity, GIT_INDEX_FILE: tmpIndex } };

    try {
      // 1. Seed the temp index with HEAD's tree
      git(['read-tree', 'HEAD'], indexOpts);

      // 2. Stage all changes from the working tree (tracked changes +
      //    deletions) into the temp index.
      // A partial index cannot serve as proof of a complete turn boundary.
      git(['add', '-A', '--', '.'], indexOpts);

      // 3. write-tree against the temp index
      const treeSha = git(['write-tree'], indexOpts).trim();
      if (!HEX.test(treeSha)) return null;

      // 4. Skip if the tree is identical to HEAD's (nothing dirty —
      //    caller should normally avoid calling us in that case, but
      //    we double-check so we never create no-op shadow commits)
      const headTree = gitOrNull(['rev-parse', `${headSha}^{tree}`], gitOpts);
      if (headTree === treeSha) return null;

      // 5. commit-tree with HEAD as parent. Pass the fixed identity so this
      //    never fails on a box without user.name/user.email configured.
      const commitRes = gitDetailed(
        ['commit-tree', treeSha, '-p', headSha, '-m', `origin shadow ${tag} ${new Date().toISOString()}`],
        { ...gitOpts, env: { ...process.env, ...shadowIdentity } },
      );
      if (commitRes.status !== 0) return null;
      const shadowSha = (commitRes.stdout || '').trim();
      if (!HEX.test(shadowSha)) return null;

      // 6. Keep it reachable so git GC doesn't prune it before next STOP
      try {
        git(['update-ref', `refs/origin/shadow/${tag}`, shadowSha], gitOpts);
      } catch { /* non-fatal — commit object still exists in objects/, GC won't run immediately */ }

      return shadowSha;
    } finally {
      try { fs.unlinkSync(tmpIndex); } catch { /* ignore */ }
    }
  } catch {
    return null;
  }
}

export const TURN_TREES_REF = 'refs/origin/turn-trees';

/**
 * Keep a turn's end-of-turn tree reachable so "Restore this turn" still finds
 * it months later. The tree comes from `git stash create`, a dangling commit,
 * and the only other holder is the session's snapshot branch, which
 * session-end condenses (metadata only) and deletes, so git gc prunes the
 * code. Each pin appends one commit to a single chain ref; a tree equal to the
 * tip's is skipped. Compare-and-swap on the ref, so concurrent sessions in
 * the same repo don't drop each other's pins. Best effort: returns false on
 * any failure and never throws.
 */
export function pinTurnTree(repoPath: string, treeSha: string | null | undefined): boolean {
  if (!treeSha || !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(treeSha)) return false;
  const gitOpts = { cwd: repoPath, timeoutMs: 10_000 };
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Origin', GIT_AUTHOR_EMAIL: SHADOW_IDENTITY_EMAIL,
    GIT_COMMITTER_NAME: 'Origin', GIT_COMMITTER_EMAIL: SHADOW_IDENTITY_EMAIL,
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const tip = gitOrNull(['rev-parse', '--verify', '--quiet', `${TURN_TREES_REF}^{commit}`], gitOpts);
    if (tip && gitOrNull(['rev-parse', `${tip}^{tree}`], gitOpts) === treeSha) return true;
    const made = gitDetailed(
      ['commit-tree', '--no-gpg-sign', treeSha, ...(tip ? ['-p', tip] : []), '-m', 'origin turn tree'],
      { ...gitOpts, env },
    );
    const sha = made.status === 0 ? made.stdout.trim() : '';
    if (!HEX.test(sha)) return false;
    // Old value '' = the ref must not exist yet.
    const moved = gitDetailed(['update-ref', TURN_TREES_REF, sha, tip ?? ''], gitOpts);
    if (moved.status === 0) return true;
  }
  return false;
}

/**
 * A commit whose tree is every one of `tips` merged — the tree a turn started
 * from when it inherited more than one line (checked a branch out, then merged
 * main into it). See `widenToEveryInheritedLine`.
 *
 * Deterministic: fixed identity, the newest tip's date, parents in the given
 * order — so each Stop that asks gets the same sha back rather than a new
 * object. Conflicted paths take `conflictSide`'s version (see
 * `lineTheTurnStoodOn`). Null when a conflict has no side to take, or git is
 * too old for `merge-tree --write-tree` (2.38); callers keep their
 * single-commit answer.
 */
export function commitCombiningTips(repoPath: string, tips: string[], conflictSide: string | null = null): string | null {
  if (tips.length < 2 || !tips.every((t) => HEX.test(t))) return null;
  const gitOpts = { cwd: repoPath, timeoutMs: 10_000, maxBuffer: 10 * 1024 * 1024 };
  try {
    const newest = Math.max(...(gitOrNull(['show', '-s', '--format=%ct', ...tips], gitOpts) || '')
      .split('\n').map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0));
    if (!Number.isFinite(newest)) return null;
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Origin', GIT_AUTHOR_EMAIL: SHADOW_IDENTITY_EMAIL,
      GIT_COMMITTER_NAME: 'Origin', GIT_COMMITTER_EMAIL: SHADOW_IDENTITY_EMAIL,
      GIT_AUTHOR_DATE: `${newest} +0000`, GIT_COMMITTER_DATE: `${newest} +0000`,
    };
    let acc = tips[0];
    for (const next of tips.slice(1)) {
      const merged = mergeTreeOf(repoPath, acc, next, gitOpts);
      if (!merged) return null;
      let tree = merged.tree;
      if (!merged.clean) {
        // A conflict is resolved to the side the turn stood on: the turn's own
        // merge authored the resolution, measured against that side.
        if (!conflictSide || !HEX.test(conflictSide)) return null;
        if (merged.conflicted.length === 0) return null;
        const resolved = treeWithInheritedFiles(tree, new Map(merged.conflicted.map((f) => [f, conflictSide])), gitOpts);
        if (!resolved) return null;
        tree = resolved;
      }
      const commit = gitDetailed(
        ['commit-tree', '--no-gpg-sign', tree, '-p', acc, '-p', next, '-m', 'origin inherited lines'],
        { ...gitOpts, env },
      );
      const sha = (commit.stdout || '').trim();
      if (commit.status !== 0 || !HEX.test(sha)) return null;
      acc = sha;
    }
    return acc;
  } catch {
    return null;
  }
}

/**
 * A commit whose tree is `base` with each named file taken from the commit it
 * came from — the tree a turn started from when its inherited lines could not
 * be MERGED (see `widenToEveryInheritedLine`), assembled file by file instead.
 *
 * `commitCombiningTips` asks git to merge whole lines, and git says no on a
 * conflict with no side to take, and on any git older than
 * `merge-tree --write-tree` (2.38). The answer per file (`inheritedFileSources`)
 * needs neither: every file it proves has one source, so placing each one is
 * an index write, not a merge.
 *
 * Deterministic like `commitCombiningTips` — fixed identity, the newest
 * source's date, parent `base` — so each Stop that asks gets the same sha.
 * Null when a file cannot be placed; callers keep their single-commit answer.
 */
export function commitWithInheritedFiles(repoPath: string, base: string, sources: Map<string, string>): string | null {
  if (!HEX.test(base) || sources.size === 0) return null;
  const gitOpts = { cwd: repoPath, timeoutMs: 10_000, maxBuffer: 10 * 1024 * 1024 };
  try {
    const revs = [...new Set(sources.values())];
    if (!revs.every((r) => HEX.test(r))) return null;
    const newest = Math.max(...(gitOrNull(['show', '-s', '--format=%ct', ...revs], gitOpts) || '')
      .split('\n').map((l) => Number(l.trim())).filter((n) => Number.isFinite(n) && n > 0));
    if (!Number.isFinite(newest)) return null;
    const baseTree = gitOrNull(['rev-parse', `${base}^{tree}`], gitOpts);
    if (!baseTree || !HEX.test(baseTree.trim())) return null;
    const tree = treeWithInheritedFiles(baseTree.trim(), sources, gitOpts);
    if (!tree) return null;
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Origin', GIT_AUTHOR_EMAIL: SHADOW_IDENTITY_EMAIL,
      GIT_COMMITTER_NAME: 'Origin', GIT_COMMITTER_EMAIL: SHADOW_IDENTITY_EMAIL,
      GIT_AUTHOR_DATE: `${newest} +0000`, GIT_COMMITTER_DATE: `${newest} +0000`,
    };
    const commit = gitDetailed(
      ['commit-tree', '--no-gpg-sign', tree, '-p', base, '-m', 'origin inherited files'],
      { ...gitOpts, env },
    );
    const sha = (commit.stdout || '').trim();
    return commit.status === 0 && HEX.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The tree git itself produces merging `a` and `b`, without touching the
 * working tree, index or refs — conflict markers included — and the paths it
 * could not merge.
 *
 * The one place Origin asks git "what would this merge be":
 *   - mergeOwnDiff (history-backfill.ts) credits a merge only where it differs
 *     from this tree; a file both branches changed in different places was
 *     merged by git, not resolved by whoever ran the merge.
 *   - commitCombiningTips names the tree a turn inherited from several lines,
 *     and replaces the `conflicted` paths with the side the turn stood on.
 *
 * A conflict exits 1 and still writes the tree, so `clean: false` is an answer,
 * not a failure. Null when git cannot say — a git older than 2.38 has no
 * `merge-tree --write-tree` — so callers keep their previous answer.
 */
export function mergeTreeOf(
  repoPath: string,
  a: string,
  b: string,
  gitOpts: { cwd?: string; timeoutMs?: number; maxBuffer?: number } = {},
): { tree: string; clean: boolean; conflicted: string[] } | null {
  try {
    // -z: tree NUL, each conflicted path NUL, then an empty field.
    const out = gitDetailed(
      ['merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', a, b],
      { ...gitOpts, cwd: repoPath },
    );
    if (out.status !== 0 && out.status !== 1) return null;
    const fields = (out.stdout || '').split('\0');
    const tree = (fields[0] || '').trim();
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tree)) return null;
    const conflicted: string[] = [];
    if (out.status === 1) {
      for (const f of fields.slice(1)) { if (!f) break; conflicted.push(f); }
    }
    return { tree, clean: out.status === 0, conflicted };
  } catch {
    return null;
  }
}

export interface AgyDiffResult {
  diff: string;            // unified diff of agy's work since the baseline
  filesChanged: string[];  // files agy actually touched (pre-existing dirt excluded)
  linesAdded: number;
  linesRemoved: number;
}

/**
 * Capture ONLY the changes `agy` made since a per-conversation baseline.
 *
 * agy exposes no per-prompt git baseline and no session-start event, so the
 * naive `git diff HEAD` sweeps in everything dirty in the tree — including
 * uncommitted edits and untracked files that existed BEFORE the agy session
 * (the bug behind "the diff is wrong": a stray `test.txt` / unrelated edits
 * showing up as the agent's work).
 *
 * `baselineSha` is a shadow commit (createShadowCommit) — or the session-start
 * HEAD when the tree was clean — snapshotting the pre-existing working tree.
 * Diffing against it means:
 *   - tracked edits that predate the session are in the baseline tree → excluded
 *   - untracked files present at baseline are in the baseline tree → excluded
 *     from the untracked append (the key leak this fixes)
 * Only files that exist now but NOT in the baseline are treated as agy-created.
 */
export function captureAgyDiff(repoPath: string, baselineSha: string | null): AgyDiffResult {
  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 };
  const empty: AgyDiffResult = { diff: '', filesChanged: [], linesAdded: 0, linesRemoved: 0 };
  // No baseline → we CANNOT tell the agent's work apart from pre-existing dirt,
  // so return empty rather than falling back to `git diff HEAD` (which dumps the
  // whole dirty tree and mis-attributes pre-existing changes to a read-only
  // turn). A clean-start session records its baseline as the session-start HEAD
  // sha, so the caller still passes a real sha in that case — only the
  // genuinely-unset case lands here.
  if (!baselineSha || !HEX.test(baselineSha)) return empty;
  const base = baselineSha;

  // Resolve the baseline TREE (the shadow's snapshot of the pre-existing tree;
  // a bare HEAD sha resolves to its own tree).
  const baseTree = gitOrNull(['rev-parse', `${base}^{tree}`], gitOpts);
  if (!baseTree || !HEX.test(baseTree)) return empty;

  // Snapshot the CURRENT working tree (tracked + untracked) as a tree object,
  // then diff tree-to-tree. This is the only way to get a clean delta: a plain
  // `git diff <shadow>` compares the index to the shadow tree, so pre-existing
  // untracked files (in the shadow tree, absent from the index) surface as
  // spurious deletions. Tree-to-tree cancels anything identical in both.
  const curTree = writeWorkingTree(repoPath, gitOpts);
  if (!curTree) return empty;

  return diffTreeToTree(baseTree, curTree, gitOpts);
}

/** Tree-to-tree delta shared by the working-tree and shadow-range captures. */
function diffTreeToTree(
  baseTree: string,
  targetTree: string,
  gitOpts: { cwd: string; timeoutMs: number; maxBuffer: number },
  unified = 2000,
  requireComplete = false,
): AgyDiffResult {
  let diff = '';
  const files = new Set<string>();
  try {
    diff = trimDiffText(git(['diff', `--unified=${unified}`, baseTree, targetTree], gitOpts));
    const names = git(['diff', '--name-only', baseTree, targetTree], gitOpts).trim();
    if (names) for (const f of names.split('\n').filter(Boolean)) files.add(f);
  } catch (err) { if (requireComplete) throw err; }

  diff = stripIgnoredSectionsFromDiff(diff);
  if (requireComplete && diff.length > MAX_DIFF_SIZE) throw new Error('Turn window exceeds capture budget');
  if (diff.length > MAX_DIFF_SIZE) diff = diff.slice(0, MAX_DIFF_SIZE);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) linesAdded++;
    else if (line.startsWith('-') && !line.startsWith('---')) linesRemoved++;
  }
  // Keep only files whose hunks survived stripIgnoredSectionsFromDiff (drops
  // Origin's own AGENTS.md / GEMINI.md bookkeeping from the count too).
  const filesChanged = [...files].filter(f => diff.includes(`b/${f}`));
  return { diff, filesChanged, linesAdded, linesRemoved };
}

/**
 * The delta between two per-prompt shadow baselines — i.e. exactly one
 * COMPLETED turn's work.
 *
 * The per-prompt shadow for prompt N snapshots the tree at the START of prompt
 * N, so `shadow[i] → shadow[i+1]` brackets turn i precisely. The watcher's other
 * capture (captureAgyDiff, baseline → CURRENT tree) can only ever describe the
 * turn still in flight; once a turn is superseded its work is unrecoverable
 * from the working tree alone, which is why stale/empty captures on earlier
 * turns used to be permanent (session 1ffc5f67 needed a manual repair).
 *
 * Returns empty when either shadow is missing or the two resolve to the SAME
 * tree — the latter happens when the watcher discovers several prompts in one
 * poll and stamps them all with the same baseline. Empty means "we genuinely
 * don't know", and callers must leave existing data alone rather than zero it.
 */
export function captureShadowRangeDiff(
  repoPath: string,
  fromSha: string | null,
  toSha: string | null,
): AgyDiffResult {
  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 };
  const empty: AgyDiffResult = { diff: '', filesChanged: [], linesAdded: 0, linesRemoved: 0 };
  if (!fromSha || !toSha || !HEX.test(fromSha) || !HEX.test(toSha) || fromSha === toSha) return empty;

  const fromTree = gitOrNull(['rev-parse', `${fromSha}^{tree}`], gitOpts);
  const toTree = gitOrNull(['rev-parse', `${toSha}^{tree}`], gitOpts);
  if (!fromTree || !toTree || !HEX.test(fromTree) || !HEX.test(toTree)) return empty;
  if (fromTree === toTree) return empty;

  return diffTreeToTree(fromTree, toTree, gitOpts);
}

/**
 * Why a per-turn shadow window produced a given answer.
 *
 * `captureShadowRangeDiff` collapses "same sha", "same tree", "git failed"
 * and "not a shadow" into one empty result, and its callers treat empty as
 * unknown — leave the stored capture alone. That is right for the watcher
 * (several prompts stamped with one baseline). It is wrong for a question
 * turn whose two shadows are different objects over the same tree: the
 * window is EMPTY, leftover `HEAD..worktree` dirt is not this turn's work,
 * and leaving the dump would republish it.
 *
 * Callers that must tell those apart use this. `toSha === null` means the
 * current working tree (the turn still in flight).
 *
 * Default hunk context is git's 3, not `--unified=2000`. The 2000-line form
 * is for blame replay; the turn card needs a real hunk header (`@@ -820,6`)
 * so a mid-file insert is not rendered as `@@ -1,6` of a 6-line fragment.
 */
export type ShadowWindowStatus =
  | 'unavailable'
  | 'not-shadow'
  | 'identical-sha'
  | 'empty'
  | 'changed';

export interface ShadowWindowCapture extends AgyDiffResult {
  status: ShadowWindowStatus;
}

const EMPTY_WINDOW: AgyDiffResult = { diff: '', filesChanged: [], linesAdded: 0, linesRemoved: 0 };

export function captureShadowWindow(
  repoPath: string,
  fromSha: string | null,
  toSha: string | null,
  opts?: { unified?: number; completeBaseline?: boolean },
): ShadowWindowCapture {
  const none = (status: ShadowWindowStatus): ShadowWindowCapture => ({ status, ...EMPTY_WINDOW });
  if (!fromSha || !HEX.test(fromSha)) return none('unavailable');
  if (toSha && !HEX.test(toSha)) return none('unavailable');
  if (toSha && fromSha === toSha && !opts?.completeBaseline) return none('identical-sha');

  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 };
  const author = gitOrNull(['log', '-1', '--format=%ae', fromSha], gitOpts);
  if (!author) return none('unavailable');
  if (author !== SHADOW_IDENTITY_EMAIL && !opts?.completeBaseline) return none('not-shadow');

  const fromTree = gitOrNull(['rev-parse', `${fromSha}^{tree}`], gitOpts);
  if (!fromTree || !HEX.test(fromTree)) return none('unavailable');

  const toTree = toSha
    ? gitOrNull(['rev-parse', `${toSha}^{tree}`], gitOpts)
    : writeWorkingTree(repoPath, gitOpts);
  if (!toTree || !HEX.test(toTree)) return none('unavailable');
  // Tree object ids, not paths — raw identity is the question. // path-compare-ok
  if (fromTree === toTree) return none('empty'); // path-compare-ok

  const unified = opts?.unified ?? 3;
  try {
    const cap = diffTreeToTree(fromTree, toTree, gitOpts, unified, true);
    return { status: 'changed', ...cap };
  } catch { return none('unavailable'); }
}

/**
 * Write the current working tree (HEAD + staged + unstaged + untracked) to the
 * git object store as a tree object via a private temp index, WITHOUT touching
 * .git/index or the user's working tree. Returns the tree SHA, or null.
 */
function writeWorkingTree(repoPath: string, gitOpts: { cwd: string; timeoutMs: number; maxBuffer: number }): string | null {
  const tmpIndex = tmpIndexPath('origin-agy-tree');
  const indexOpts = { ...gitOpts, env: { ...process.env, GIT_INDEX_FILE: tmpIndex } };
  try {
    git(['read-tree', 'HEAD'], indexOpts);
    git(['add', '-A', '--', '.'], indexOpts);
    const tree = git(['write-tree'], indexOpts).trim();
    return HEX.test(tree) ? tree : null;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(tmpIndex); } catch { /* ignore */ }
  }
}

/**
 * True when `relPath` must not be passed to `git show <sha>:<path>`.
 *
 * A leading `./` or `../` (or a later `..` segment) would make git resolve
 * against cwd rather than the repo root; an absolute / Windows-drive path is
 * never valid in this form. Hidden repo paths (`.github/…`, `.gitignore`)
 * are ordinary tree entries and must be readable — `startsWith('.')` used
 * to reject them, so a checkout rewrite of `.github/workflows/test.yml`
 * (session 9a1ef9e3 turn 3) was billed as a 312-line creation.
 */
export function isUnsafeGitShowPath(relPath: string): boolean {
  if (!relPath) return true;
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) return true;
  const parts = relPath.split(/[/\\]/);
  if (parts[0] === '.' || parts[0] === '..') return true;
  if (parts.includes('..')) return true;
  return false;
}

/**
 * Is `out` what `git show <rev>:<path>` prints for a DIRECTORY?
 *
 * The command succeeds on a tree and prints `tree <rev>:<path>`, a blank line
 * and the entry names, which a caller asking for a file's content would take
 * for the file. Session 9ead5013 turn 3: the journal saw the folder
 * `docker/actions/bootstrap` vanish, its before-state came back as that
 * listing, and the turn was recorded deleting a 5-line file made of it.
 */
export function isGitShowTreeListing(out: string, rev: string, relPath: string): boolean {
  return out.startsWith(`tree ${rev}:${relPath}\n\n`);
}

/**
 * Read a repo-relative file's content as of a commit/tree sha (shadow commits
 * included — they're ordinary objects kept reachable by a ref).
 *
 * Used to anchor Codex `apply_patch` hunks and as the before-state for ledger
 * / inherited-window capture. Returns null on any failure (unsafe path, path
 * absent at that rev, bad sha, binary blowup) — callers must degrade
 * gracefully rather than emit a guessed position.
 *
 * `relPath` must be relative to the repo ROOT and use forward slashes, which is
 * what `git show <sha>:<path>` expects.
 */
export function readFileAtRev(repoPath: string, sha: string, relPath: string, opts: { timeoutMs?: number } = {}): string | null {
  if (!sha || !HEX.test(sha) || isUnsafeGitShowPath(relPath)) return null;
  try {
    const out = git(['show', `${sha}:${relPath}`], {
      cwd: repoPath, timeoutMs: opts.timeoutMs ?? 10_000, maxBuffer: 10 * 1024 * 1024,
    });
    return isGitShowTreeListing(out, sha, relPath) ? null : out;
  } catch {
    return null;
  }
}

/**
 * `git merge-file` of three texts: `ours` and `theirs` both changed `base`.
 * Null on a conflict or any failure (binary content, a read error), so a caller
 * can keep the answer it had.
 */
export function mergeFileContents(repoPath: string, base: string, ours: string, theirs: string): string | null {
  let dir = '';
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-merge-file-'));
    const p = (name: string, text: string) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
    const res = gitDetailed(['merge-file', '-p', p('ours', ours), p('base', base), p('theirs', theirs)], {
      cwd: repoPath, timeoutMs: 10_000, maxBuffer: 10 * 1024 * 1024, allowNonZeroExit: true,
    });
    return res.status === 0 ? res.stdout : null;
  } catch {
    return null;
  } finally {
    if (dir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/**
 * A file a tree move brought in, with the work the turn STARTED with laid on
 * top — what the turn would have ended with had it written nothing to it.
 *
 * Inherited-file measuring takes a file's before-state from the commit a
 * rebase, pull or checkout brought in, so what the move carried is not billed
 * as the turn's. That commit knows nothing of work sitting uncommitted when the
 * turn began. When a turn commits an earlier turn's work and rebases it over an
 * upstream change to the same file, the replay puts that work back, and against
 * the upstream bytes it reads as this turn's. Session 690e594c turn 1
 * (2026-09-27) committed turn 0's +26 in user-prompt-submit.ts, rebased onto a
 * main where #1937 had also edited the file, and was billed turn 0's lines; the
 * files main left alone were fine, because for them start == end.
 *
 * `baselineSha` is the turn's shadow: HEAD then, plus the dirt, as a commit
 * whose parent is that HEAD. Null — keep the inherited bytes — when the turn
 * started clean on this file, the start is unreadable, or the merge conflicts.
 */
export function inheritedWithStartDirt(
  repoPath: string,
  baselineSha: string | null | undefined,
  file: string,
  started: string | null,
  inherited: string | null,
): string | null {
  if (!baselineSha || !HEX.test(baselineSha) || started === null || inherited === null) return null;
  return startDirtOnInherited(repoPath, shadowHeadOf(repoPath, baselineSha), file, started, inherited);
}

/**
 * inheritedWithStartDirt for one capture pass: each baseline's HEAD is looked
 * up once, not once per inherited file.
 */
export function startDirtReader(repoPath: string): (baselineSha: string, file: string, started: string, inherited: string) => string | null {
  const heads = new Map<string, string | null>();
  return (baselineSha, file, started, inherited) => {
    if (!HEX.test(baselineSha)) return null;
    if (!heads.has(baselineSha)) heads.set(baselineSha, shadowHeadOf(repoPath, baselineSha));
    return startDirtOnInherited(repoPath, heads.get(baselineSha) ?? null, file, started, inherited);
  };
}

/** inheritedWithStartDirt, for a caller that already knows the shadow's HEAD. */
export function startDirtOnInherited(
  repoPath: string,
  head: string | null,
  file: string,
  started: string | null,
  inherited: string | null,
): string | null {
  if (!head || started === null || inherited === null) return null;
  const base = readFileAtRev(repoPath, head, file);
  if (base === null || base === started) return null;
  if (inherited === base) return started;
  return mergeFileContents(repoPath, base, started, inherited);
}

/** The HEAD a shadow commit was cut on; null when `sha` is not a shadow. */
export function shadowHeadOf(repoPath: string, sha: string): string | null {
  if (!HEX.test(sha)) return null;
  const opts = { cwd: repoPath, timeoutMs: 10_000 };
  const subject = gitOrNull(['show', '-s', '--format=%s', sha], opts);
  if (!subject || !/^origin shadow /.test(subject)) return null;
  const head = gitOrNull(['rev-parse', '--verify', '-q', `${sha}^1`], opts);
  return head && HEX.test(head) ? head : null;
}

/** Write `content` as a blob; its id, or null. */
export function writeBlob(repoPath: string, content: string): string | null {
  try {
    const res = gitDetailed(['hash-object', '-w', '--stdin'], { cwd: repoPath, timeoutMs: 10_000, input: content });
    const id = res.stdout.trim();
    return res.status === 0 && HEX.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Files whose content differs between two commits — what a checkout from one
 * to the other rewrites on disk. Throws when git cannot answer, so a caller
 * can tell "nothing changed" from "could not ask".
 */
export function changedFilesBetween(repoPath: string, from: string, to: string): string[] {
  if (!HEX.test(from) || !HEX.test(to)) throw new Error('not a commit id');
  return git(['diff', '--name-only', '--no-renames', '-z', from, to, '--'], {
    cwd: repoPath, timeoutMs: 10_000, maxBuffer: 10 * 1024 * 1024,
  }).split('\0').filter(Boolean);
}

/**
 * Repo-relative paths whose content differs between a shadow commit and the
 * CURRENT working tree (tracked + untracked). Answers "what has this session
 * actually touched since it started".
 *
 * Callers must NOT hand-roll this as `git diff <shadow> --name-only`. That form
 * compares the shadow commit against the INDEX, and a pre-existing untracked
 * file lives in the shadow tree but not in the index — so git reports it as a
 * deletion and it looks "touched" when nothing changed. Snapshotting the
 * worktree as a tree and diffing tree-to-tree cancels anything identical in
 * both. Same reasoning as captureAgyDiff above.
 *
 * Returns [] on any failure — callers treat that as "no touch signal" and fall
 * back to their commit-based signal.
 */
export function filesChangedSinceShadow(repoPath: string, shadowSha: string): string[] {
  return filesChangedSinceShadowOrNull(repoPath, shadowSha) || [];
}

/**
 * `filesChangedSinceShadow`, but a read that FAILED is null rather than [].
 * A caller that subtracts on this answer ("unchanged since the turn began, so
 * not the turn's") must not read a git timeout as "nothing changed".
 */
export function filesChangedSinceShadowOrNull(repoPath: string, shadowSha: string): string[] | null {
  if (!shadowSha || !HEX.test(shadowSha)) return null;
  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 };
  const baseTree = gitOrNull(['rev-parse', `${shadowSha}^{tree}`], gitOpts);
  if (!baseTree || !HEX.test(baseTree)) return null;
  const curTree = writeWorkingTree(repoPath, gitOpts);
  if (!curTree) return null;
  try {
    // --no-renames: with git's default rename detection a moved file is listed
    // under its NEW path only, while a `diff --git a/old b/new` section is
    // keyed by the old one — so a caller matching sections against this list
    // dropped the turn's `git mv`. Both paths moved; list both.
    return git(['diff', '--name-only', '--no-renames', baseTree, curTree], gitOpts)
      .trim().split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * One prompt's share of a commit: the diff between that prompt's baseline
 * shadow and the commit, restricted to the commit's files.
 *
 * A commit's own stat is the wrong number to show against a prompt. Take a file
 * created untracked with 10 lines by prompt 2, then extended by 5 and committed
 * by prompt 3: git reports the commit as +15 (the whole file is new to git), so
 * crediting the raw commit stat makes prompt 3 look like it wrote 15 lines. The
 * prompt's baseline shadow already holds the 10-line version, so
 * baseline->commit is the +5 it actually contributed.
 *
 * Tree-to-tree, not `git diff <shadow> <commit>`, for the usual reason: the
 * shadow stages untracked files, so comparing against anything index-based
 * turns pre-existing untracked content into phantom deletions.
 *
 * Returns null when there is no usable baseline or the diff can't be computed —
 * callers then fall back to the commit's own stat, i.e. today's behaviour.
 */
export function commitDiffScopedToPrompt(
  repoPath: string,
  baselineSha: string | null | undefined,
  commitSha: string,
  files: string[],
  maxDiffSize = MAX_DIFF_SIZE,
  /**
   * file → the inherited commit whose version of it the turn started from
   * (`inheritedFileSources`). Those files are measured from that commit instead
   * of the baseline: a file a checkout brought in is not the turn's creation.
   */
  inheritedFrom?: Map<string, string> | null,
  /**
   * The size context steps down to fit, when smaller than `maxDiffSize`. Only
   * context: whole files are still cut at `maxDiffSize`, so a patch that cannot
   * fit even at the narrowest context keeps every section it did before.
   */
  contextBudget = maxDiffSize,
): { diff: string; linesAdded: number; linesRemoved: number; files: string[]; diffTruncated: boolean } | null {
  if (!baselineSha || !HEX.test(baselineSha) || !HEX.test(commitSha)) return null;
  if (baselineSha === commitSha) return null;
  const gitOpts = { cwd: repoPath, timeoutMs: 15_000, maxBuffer: 10 * 1024 * 1024 };
  // A MERGE cannot be scoped this way. Its tree contains the whole branch it
  // absorbed, so baseline→merge credits the turn with every commit that came
  // in with it — and with no pathspec to hold it back there is nothing between
  // that and the turn claiming another PR's work (prod f7881a6e turn 3, +84/-20
  // of a file the session never opened). A merge's own contribution is its
  // conflict resolution; mergeOwnDiff is what answers that, and callers that
  // want it ask for it directly.
  const parentCount = (gitOrNull(['rev-list', '--parents', '-n', '1', commitSha], gitOpts)
    || '').trim().split(/\s+/).length - 1;
  if (parentCount > 1 && files.length === 0) return null;
  let baseTree = gitOrNull(['rev-parse', `${baselineSha}^{tree}`], gitOpts);
  const commitTree = gitOrNull(['rev-parse', `${commitSha}^{tree}`], gitOpts);
  if (!baseTree || !commitTree || !HEX.test(baseTree) || !HEX.test(commitTree)) return null;
  // An unbuildable tree keeps the baseline — today's answer, not a worse one.
  if (inheritedFrom && inheritedFrom.size > 0) {
    baseTree = treeWithInheritedFiles(baseTree, inheritedFrom, gitOpts) || baseTree;
  }
  // Tree object ids, not paths — raw identity is the question. // path-compare-ok
  if (baseTree === commitTree) return { diff: '', linesAdded: 0, linesRemoved: 0, files: [], diffTruncated: false }; // path-compare-ok
  try {
    const pathspec = files.length ? ['--', ...files] : [];
    // The file list and the line counts come from numstat, which is one row
    // per file whatever the change size. The TEXT is what gets capped: a
    // 120-file turn at full-file context is 3.3MB, and a byte-slice at
    // MAX_DIFF_SIZE kept the first 22 files and counted only those — which
    // is how session 29b32c38 turn 1 was sent as 22 files / +794 after the
    // range itself was already right. Context steps down before anything is
    // dropped, and what is dropped is whole sections, never half a hunk.
    const gitRows = numstatByFile(['diff', '--numstat', baseTree, commitTree, ...pathspec], gitOpts);
    let diff = '';
    let diffTruncated = false;
    for (const u of CONTEXT_LADDER) {
      diff = stripIgnoredSectionsFromDiff(git(['diff', `--unified=${u}`, baseTree, commitTree, ...pathspec], gitOpts));
      if (diff.length <= Math.min(maxDiffSize, contextBudget)) break;
    }
    if (diff.length > maxDiffSize) {
      diff = truncateToWholeSections(diff, maxDiffSize);
      diffTruncated = true;
    }
    // A context file Origin also writes (CLAUDE.md, AGENTS.md, …) counts
    // only the agent's lines the diff kept.
    const rows = gitRows && contextFileRowsFromDiff(gitRows, diff);
    let linesAdded = 0;
    let linesRemoved = 0;
    if (rows) {
      for (const r of rows) { linesAdded += r.added; linesRemoved += r.removed; }
    } else {
      for (const line of diff.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) linesAdded++;
        else if (line.startsWith('-') && !line.startsWith('---')) linesRemoved++;
      }
    }
    const named = rows ? rows.map((r) => r.file) : pathsInDiffText(diff);
    return { diff, linesAdded, linesRemoved, files: named, diffTruncated };
  } catch {
    return null;
  }
}

/**
 * Numstat rows plus a row for each Origin context file (CLAUDE.md, AGENTS.md,
 * …) that `diff` kept a section for, counted from that section: the agent's
 * lines only. numstatByFile leaves these files out because git's count for
 * them includes Origin's managed block.
 */
function contextFileRowsFromDiff(rows: FileLineTotals[], diff: string): FileLineTotals[] {
  const out = [...rows];
  for (const part of diff.split(/^(?=diff --git )/m)) {
    const m = part.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    if (!m || !isOriginAutoManagedPath(m[2])) continue;
    let added = 0;
    let removed = 0;
    for (const line of part.split('\n')) {
      if (line.startsWith('+') && !line.startsWith('+++')) added++;
      else if (line.startsWith('-') && !line.startsWith('---')) removed++;
    }
    out.push({ file: m[2], added, removed });
  }
  return out;
}

/**
 * `baseTree` with each named file replaced by its version at the given commit
 * (removed when absent there), written through a private temp index — never
 * .git/index. Null when any entry cannot be placed.
 */
function treeWithInheritedFiles(
  baseTree: string,
  sources: Map<string, string>,
  gitOpts: { cwd: string; timeoutMs: number; maxBuffer: number },
): string | null {
  // Tree paths are repo-root relative; update-index resolves against cwd.
  const top = gitOrNull(['rev-parse', '--show-toplevel'], gitOpts);
  if (!top) return null;
  const rootOpts = { ...gitOpts, cwd: top };
  const tmpIndex = tmpIndexPath('origin-inherited-tree');
  const indexOpts = { ...rootOpts, env: { ...process.env, GIT_INDEX_FILE: tmpIndex } };
  try {
    git(['read-tree', baseTree], indexOpts);
    for (const [file, rev] of sources) {
      if (isUnsafeGitShowPath(file)) return null;
      // `blob:<id>`: content no commit holds (inheritedWithStartDirt). It
      // keeps the mode the base tree gives the file.
      const blob = /^blob:([a-fA-F0-9]+)$/.exec(rev);
      if (blob) {
        const mode = git(['ls-tree', '--full-tree', '-z', baseTree, '--', file], rootOpts).match(/^(\d{6}) blob /)?.[1] || '100644';
        git(['update-index', '--add', '--cacheinfo', `${mode},${blob[1]},${file}`], indexOpts);
        continue;
      }
      if (!HEX.test(rev)) return null;
      const entry = git(['ls-tree', '--full-tree', '-z', rev, '--', file], rootOpts);
      const m = entry.match(/^(\d{6}) blob ([a-fA-F0-9]+)\t/);
      if (m) git(['update-index', '--add', '--cacheinfo', `${m[1]},${m[2]},${file}`], indexOpts);
      else if (!entry.trim()) git(['update-index', '--force-remove', '--', file], indexOpts);
      else return null;
    }
    const tree = git(['write-tree'], indexOpts).trim();
    return HEX.test(tree) ? tree : null;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(tmpIndex); } catch { /* ignore */ }
  }
}

/** The paths a unified diff names, in order, without duplicates. */
function pathsInDiffText(diff: string): string[] {
  const out: string[] = [];
  for (const m of (diff || '').matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    if (m[2] && !out.includes(m[2])) out.push(m[2]);
  }
  return out;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/** More than this reachable from HEAD and a missing baseline is not an unborn start. */
export const UNBORN_START_MAX_COMMITS = 20;

/**
 * The commits of a range whose start had no HEAD at all: the session (or turn)
 * began before the repo's first commit, so there was no sha to record, and
 * every commit now reachable from HEAD was made since. `safeBefore` used to
 * fall back to HEAD itself, the range came out empty and the agent's first
 * commit was never recorded — session 7383ad5a, Codex's root commit 60f4002
 * shown as "uncommitted". Capped: a baseline lost some other way must not
 * hand the session a repo's whole history. Oldest first, like the range path.
 */
function commitsSinceUnbornHead(headAfter: string, gitOpts: Parameters<typeof git>[1]): string[] {
  try {
    const count = Number(git(['rev-list', '--count', headAfter], gitOpts).trim());
    if (!Number.isFinite(count) || count > UNBORN_START_MAX_COMMITS) return [];
    const log = git(['log', '--reverse', '--format=%H', headAfter], gitOpts).trim();
    return log ? log.split('\n').filter(Boolean) : [];
  } catch {
    return [];
  }
}

function emptyResult(headBefore: string): GitCaptureResult {
  return {
    headBefore,
    headAfter: headBefore,
    commitShas: [],
    commitDetails: [],
    diff: '',
    committedDiff: '',
    uncommittedDiff: '',
    diffTruncated: false,
    linesAdded: 0,
    linesRemoved: 0,
    workingTreeDiff: '',
    baselineIsShadow: false,
  };
}

/**
 * Which of `files` does git ignore, asked in ONE call.
 *
 * `git check-ignore --stdin` answers a whole list at once, so this costs one
 * process per capture rather than one per observed write — the watcher sees
 * writes constantly and must never shell out on that path.
 *
 * Returns an EMPTY set on any failure, so an unanswerable question keeps every
 * file. Dropping a file the agent really wrote is far worse than keeping a
 * generated one: the first is work that vanishes, the second is a line item a
 * reader can dismiss.
 */
export function gitIgnoredFiles(repoPath: string, files: readonly string[]): Set<string> {
  const out = new Set<string>();
  if (!repoPath || files.length === 0) return out;
  try {
    const res = spawnSync(
      'git',
      ['-C', repoPath, 'check-ignore', '--stdin'],
      { input: files.join('\n'), encoding: 'utf-8', timeout: 10_000, windowsHide: true },
    );
    // Exit 0 = some ignored, 1 = none ignored, anything else = a real failure.
    if (res.error || (res.status !== 0 && res.status !== 1)) return out;
    for (const line of String(res.stdout || '').split('\n')) {
      const f = line.trim();
      if (f) out.add(f);
    }
  } catch { /* keep everything */ }
  return out;
}
