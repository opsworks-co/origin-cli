/**
 * refs/notes/origin and a RhodeCode-governed remote (OR-108, D5).
 *
 * Pushing refs/notes/origin sends its whole history, not just the current
 * notes. A clone holding notes written before governance (prompts, edits)
 * would put them back on a server that was cleaned, and the RhodeCode plugin
 * cannot see refs/notes/* on push. So, before refs/notes/origin goes to a
 * governed remote:
 *
 *   - governedNotesPushCheck walks the history about to leave and refuses the
 *     push when any note in it holds a key the governed allow-list does not
 *     (note-scrub.ts). It is cheap on the hot path: the last tip proven clean
 *     is kept in `<git-common-dir>/origin/governed-notes-clean.json`, and only
 *     the objects added since that tip are read; a tip found dirty is kept
 *     there too, so pushing it again is one file read. In pre-push the walk
 *     is bounded by the hook's remaining budget, and running out of it means
 *     `unreadable` — the notes stay home. History is never rewritten here;
 *     the message names `origin notes scrub`.
 *   - foldUnrelatedGovernedNotes handles a remote whose notes were replaced by
 *     a parentless scrubbed commit: instead of `git notes merge` (a merge
 *     commit whose second parent drags the old history back), it builds ONE
 *     commit on top of the REMOTE tip that adds only this clone's notes the
 *     remote lacks, each filtered to the allow-list.
 */

import fs from 'fs';
import path from 'path';
import { gitDetailed, gitIdentityEnv } from './utils/exec.js';
import { governedNoteBodyIsClean, governedScrubNoteBody, serializeScrubbedNote } from './note-scrub.js';
import { objectTypes, readBlobs, type GitRunner } from './commands/scrub-notes.js';
import { isGovernedRemote, resolveRemoteUrl } from './rhodecode-governance.js';

export const NOTES_REF = 'refs/notes/origin';
const CLEAN_MARKER = 'governed-notes-clean.json';

function runnerFor(repoPath: string): GitRunner {
  return (args, opts = {}) => gitDetailed(args, {
    cwd: repoPath, input: opts.input, encoding: opts.encoding, env: opts.env,
    timeoutMs: opts.timeoutMs ?? 30_000, maxBuffer: 256 * 1024 * 1024,
  });
}

function revParse(git: GitRunner, rev: string): string | null {
  const r = git(['rev-parse', '--verify', '--quiet', rev]);
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function markerPath(git: GitRunner, repoPath: string): string | null {
  const r = git(['rev-parse', '--git-common-dir']);
  if (r.status !== 0 || !r.stdout.trim()) return null;
  return path.join(path.resolve(repoPath, r.stdout.trim()), 'origin', CLEAN_MARKER);
}

const SHA_RE = /^[0-9a-f]{40,64}$/;

/** `tip`: the last tip proven clean. `dirtyTip`/`dirty`: the last tip found dirty, and how many versions. */
interface NotesMarker { tip: string | null; dirtyTip: string | null; dirty: number }

function readMarker(file: string | null): NotesMarker {
  const none: NotesMarker = { tip: null, dirtyTip: null, dirty: 0 };
  if (!file) return none;
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const dirty = Number.isSafeInteger(v?.dirty) && v.dirty > 0 ? v.dirty : 0;
    return {
      tip: typeof v?.tip === 'string' && SHA_RE.test(v.tip) ? v.tip : null,
      dirtyTip: dirty && typeof v?.dirtyTip === 'string' && SHA_RE.test(v.dirtyTip) ? v.dirtyTip : null,
      dirty,
    };
  } catch {
    return none;
  }
}

function writeMarker(file: string, marker: NotesMarker): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      tip: marker.tip, ...(marker.dirtyTip && { dirtyTip: marker.dirtyTip, dirty: marker.dirty }), at: new Date().toISOString(),
    }) + '\n');
  } catch { /* the next check walks the history again */ }
}

/** Remember `tip` as proven clean for a governed remote. Best-effort. */
export function markGovernedNotesClean(repoPath: string, tip: string, git: GitRunner = runnerFor(repoPath)): void {
  const file = markerPath(git, repoPath);
  if (file) writeMarker(file, { tip, dirtyTip: null, dirty: 0 });
}

/** Below this much budget left, the walk is not started: it could not finish. */
const MIN_WALK_BUDGET_MS = 250;

export type GovernedNotesCheck =
  | { status: 'not-governed' | 'no-notes' | 'clean' }
  | { status: 'dirty'; dirty: number; tip: string }
  | { status: 'unreadable'; reason: string };

export interface GovernedNotesCheckOptions {
  /** Absolute deadline (ms, on `now`'s clock) the walk must finish by; pre-push passes its budget. */
  deadline?: number;
  now?: () => number;
}

/**
 * May this clone's refs/notes/origin history go to `remote`? Only a governed
 * remote is checked. Every note blob reachable from the tip and not from the
 * last tip proven clean is read; one that is not provably clean (a disallowed
 * key, not JSON, missing) makes the history dirty. Both verdicts are kept for
 * the tip, so the same tip is never walked twice. Past `deadline` the answer
 * is `unreadable` (nothing is remembered).
 */
export function governedNotesPushCheck(
  repoPath: string,
  remote: string,
  baseGit: GitRunner = runnerFor(repoPath),
  opts: GovernedNotesCheckOptions = {},
): GovernedNotesCheck {
  const now = opts.now ?? Date.now;
  const deadline = opts.deadline;
  let outOfTime = false;
  const left = () => (deadline === undefined ? Infinity : deadline - now());
  // Every call fits in what is left of the budget; one that cannot start, or
  // ends past the deadline, marks the whole answer as out of time.
  const git: GitRunner = deadline === undefined ? baseGit : (args, o = {}) => {
    const remaining = left();
    if (remaining <= 0) { outOfTime = true; return { stdout: '', stderr: 'out of time', status: 1 }; }
    const r = baseGit(args, { ...o, timeoutMs: Math.max(1, Math.min(o.timeoutMs ?? 30_000, Math.floor(remaining))) });
    if (left() <= 0) outOfTime = true;
    return r;
  };
  const timedOut = (): GovernedNotesCheck => ({ status: 'unreadable', reason: 'out of time checking the notes history' });
  try {
    if (!isGovernedRemote(repoPath, resolveRemoteUrl(repoPath, remote))) return { status: 'not-governed' };
    const tip = revParse(git, `${NOTES_REF}^{commit}`);
    if (!tip) return outOfTime ? timedOut() : { status: 'no-notes' };
    const marker = markerPath(git, repoPath);
    const known = readMarker(marker);
    const cleanTip = known.tip;
    if (cleanTip === tip) return { status: 'clean' };
    if (known.dirtyTip === tip) return { status: 'dirty', dirty: known.dirty, tip };
    if (left() < MIN_WALK_BUDGET_MS) return timedOut();
    const incremental = !!cleanTip && git(['merge-base', '--is-ancestor', cleanTip, tip]).status === 0;
    const walk = git(['rev-list', '--objects', '--missing=print', tip, ...(incremental ? [`^${cleanTip}`] : [])], { timeoutMs: 60_000 });
    if (outOfTime) return timedOut();
    if (walk.status !== 0) return { status: 'unreadable', reason: 'could not walk the notes history' };
    const listed = new Set<string>();
    let missing = 0;
    for (const line of walk.stdout.split('\n')) {
      if (!line) continue;
      if (line.startsWith('?')) { missing++; continue; }
      listed.add(line.split(' ')[0]);
    }
    const blobs: string[] = [];
    for (const [sha, type] of objectTypes(git, [...listed])) {
      if (type === null) missing++;
      else if (type === 'blob') blobs.push(sha);
    }
    let dirty = missing;
    for (const body of readBlobs(git, blobs).values()) if (!governedNoteBodyIsClean(body)) dirty++;
    // A starved read looks like a missing or unreadable blob: never a verdict.
    if (outOfTime) return timedOut();
    if (dirty > 0) {
      if (marker) writeMarker(marker, { tip: cleanTip, dirtyTip: tip, dirty });
      return { status: 'dirty', dirty, tip };
    }
    if (marker) writeMarker(marker, { tip, dirtyTip: null, dirty: 0 });
    return { status: 'clean' };
  } catch (err) {
    return { status: 'unreadable', reason: (err as Error)?.message || 'error' };
  }
}

/** The one line a refused notes push prints. */
export function governedNotesRefusalMessage(remote: string, dirty: number): string {
  return `Origin: refs/notes/origin was not pushed to ${remote}: ${dirty} note version${dirty === 1 ? '' : 's'} in its history `
    + 'hold prompts or edits, and this RhodeCode repository governs prompts. Run `origin notes scrub` '
    + `(see \`origin notes scrub --help\`), then push again.`;
}

/** Note path → blob sha of a notes commit's tree, keyed by the annotated object. */
function notesByTarget(git: GitRunner, commit: string): Map<string, { path: string; blob: string; mode: string }> | null {
  const r = git(['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (r.status !== 0) return null;
  const out = new Map<string, { path: string; blob: string; mode: string }>();
  for (const line of r.stdout.split('\0').filter(Boolean)) {
    const tab = line.indexOf('\t');
    const [mode, type, blob] = line.slice(0, tab).split(' ');
    const p = line.slice(tab + 1);
    const target = p.replace(/\//g, '');
    if (type !== 'blob' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(target)) return null; // not ours to judge
    out.set(target, { path: p, blob, mode });
  }
  return out;
}

export type GovernedFoldResult = 'related' | 'folded' | 'unchanged' | 'not-governed' | 'failed';

/**
 * When refs/notes/origin and `staging` (the fetched remote notes) share no
 * history and the remote is governed: rebuild the local ref as the remote tip
 * plus this clone's notes the remote lacks, filtered to the allow-list. The
 * remote's own notes win for every commit both annotate. Anything else is
 * `related` (the caller merges as before) or `not-governed`.
 */
export function foldUnrelatedGovernedNotes(
  repoPath: string,
  remote: string,
  staging: string,
  git: GitRunner = runnerFor(repoPath),
): GovernedFoldResult {
  try {
    if (!isGovernedRemote(repoPath, resolveRemoteUrl(repoPath, remote))) return 'not-governed';
    const local = revParse(git, `${NOTES_REF}^{commit}`);
    const theirs = revParse(git, `${staging}^{commit}`);
    if (!local || !theirs || local === theirs) return 'related';
    if (git(['merge-base', local, theirs]).status === 0) return 'related';

    const mine = notesByTarget(git, local);
    const remoteNotes = notesByTarget(git, theirs);
    if (!mine || !remoteNotes) return 'failed';
    const add = [...mine.entries()].filter(([target]) => !remoteNotes.has(target));
    if (add.length === 0) {
      // Nothing of ours to keep: take the remote history as it is.
      return git(['update-ref', '-m', 'origin: adopt governed remote notes', NOTES_REF, theirs, local]).status === 0 ? 'folded' : 'failed';
    }
    const bodies = readBlobs(git, [...new Set(add.map(([, e]) => e.blob))]);
    const env = gitIdentityEnv(repoPath);
    const ident = git(['var', 'GIT_COMMITTER_IDENT'], { env });
    if (ident.status !== 0 || !ident.stdout.trim()) return 'failed';
    const tmp = `refs/origin-scrub/fold-${process.pid}-${Date.now()}`;
    const message = `Fold local Origin notes onto governed ${remote} notes\n\nAdds ${add.length} note(s) from ${local}, filtered for a RhodeCode-governed repository.\n`;
    const parts: Buffer[] = [];
    const put = (t: string) => parts.push(Buffer.from(t, 'utf8'));
    put(`commit ${tmp}\ncommitter ${ident.stdout.trim()}\ndata ${Buffer.byteLength(message)}\n${message}from ${theirs}\n`);
    for (const [target, e] of add) {
      const body = bodies.get(e.blob);
      if (body == null) continue; // unreadable here: left out, never guessed
      const scrubbed = governedScrubNoteBody(body);
      if (scrubbed.status === 'blocked') continue;
      const text = scrubbed.status === 'clean' ? body : serializeScrubbedNote(scrubbed.scrubbed);
      put(`M 100644 inline ${target}\ndata ${Buffer.byteLength(text)}\n${text}\n`);
    }
    put('\ndone\n');
    try {
      const r = git(['fast-import', '--quiet', '--done'], { input: Buffer.concat(parts), env, timeoutMs: 60_000 });
      if (r.status !== 0) return 'failed';
      const built = revParse(git, tmp);
      if (!built) return 'failed';
      return git(['update-ref', '-m', 'origin: fold onto governed remote notes', NOTES_REF, built, local]).status === 0 ? 'folded' : 'failed';
    } finally {
      git(['update-ref', '-d', tmp]);
    }
  } catch {
    return 'failed';
  }
}
