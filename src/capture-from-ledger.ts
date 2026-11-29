// Stage 2: reading a turn's capture out of the write journal.
//
// Stages 0 and 1 established the two halves. Stage 0 measured that 21% of
// stored turns contradict themselves and gave us a gate. Stage 1 made the
// journal record content, so a turn's before-state and after-state are both
// known exactly. This is the part that USES them.
//
// THE PRECEDENCE RULE, and it is the whole design: a turn's capture comes from
// the ledger or from the legacy reconstruction, NEVER from a blend of the two.
//
// Blending is the disease. `keepRicherTurnCapture` merges a fresh capture with
// a stored one and settles disagreements with
//
//     const diff = curDiff.length >= priorDiff.length ? curDiff : priorDiff;
//
// — the longer STRING wins, because nothing in that pipeline knows which is
// right. Adding the ledger as one more opinion in that vote would produce a
// fourth reconstruction and the same class of bug. So when the journal marked
// this turn, its answer is the answer; when it did not, this module returns
// null and the caller keeps today's behaviour untouched. There is no middle.
//
// Everything here is CONSISTENT BY CONSTRUCTION. `filesChanged` is derived from
// the diff that is actually emitted, and the line counts are counted off that
// same text, so the three cannot disagree — which is four of stage 0's six
// violation classes made unreachable rather than fixed.
import {
  fencesInTurn,
  turnFileChanges,
  turnSpan,
  type JournalEntry,
  type JournalFence,
} from './write-journal.js';
import { discardedWorkForTurn } from './discarded-work.js';
import { recoverJournalTurns } from './recover-journal-turns.js';
import { getSnapshot } from './write-journal-store.js';
import { localTurnForServerRow } from './turn-index.js';
import { contentionCoversTurn } from './checkout-contention.js';
import { InheritedTooLarge } from './inherited-window-baseline.js';
import { renderFileDiff, withGitLineEndings, type FileDiffInput } from './write-journal-diff.js';
import { fitDiffToBudget } from './diff-budget.js';
import { MAX_PROMPT_DIFF_LEN } from './git-capture.js';
import type { TurnObservation } from './resolve-turn.js';

/**
 * How far a file's mtime may sit BEFORE its turn's mark and still be that
 * turn's write.
 *
 * A turn's first write lands milliseconds after the mark, and those two
 * timestamps do not come from the same clock: `markTurn` reads `Date.now()`,
 * while an inode's mtime is stamped by the kernel's COARSE realtime clock,
 * which only advances on a timer tick. On Linux that rounds backwards by a few
 * milliseconds, so a file genuinely written 1 ms after the mark can report an
 * mtime a few ms before it. `new-agent-day-one.test.ts` fails exactly that way
 * on the Linux runner while passing on Windows — a real hazard, found by CI
 * rather than reasoned about in advance.
 *
 * 60s is four orders of magnitude above that skew and four below the case this
 * rule exists for, where the phantoms' mtimes were four WEEKS old. Anything
 * inside the band is treated as the turn's own work, because a missed phantom
 * costs a few lines and a dropped real write costs the user their turn.
 */
export const PHANTOM_MTIME_SLACK_MS = 60_000;

/**
 * How close to a checkout's fence a file's last write must sit to be git's own
 * rewrite rather than the agent's edit. The fence and the rewrites race (the
 * hook writes the fence after git has written the tree; the watcher reports
 * a burst once its 250 ms debounce closes), so the two can land in either
 * order, but within a second or so of each other; an agent's edit comes
 * later by orders of magnitude.
 */
export const CHECKOUT_REWRITE_SLACK_MS = 10_000;

/** How the before-state of each file was obtained. */
export type BeforeSource = 'ledger' | 'baseline' | 'absent' | 'unavailable';

export interface LedgerFile {
  file: string;
  before: string | null;
  after: string | null;
  beforeSource: BeforeSource;
}

export interface LedgerCapture {
  turnId: string;
  /** Files with a rendered diff section. Derived FROM the diff, never beside it. */
  filesChanged: string[];
  diff: string;
  linesAdded: number;
  linesRemoved: number;
  /**
   * Files this turn provably changed whose content could not be retrieved.
   *
   * Reported, never dropped and never silently listed without a diff: the
   * caller passes this through as its own field so the row stays internally
   * consistent while still saying the file changed.
   */
  contentUnavailable: string[];
  /** Files the turn wrote and then restored — real work, zero net change. */
  netZero: string[];
  /** True when every file resolved on both sides. */
  complete: boolean;
  /**
   * Files whose last journaled copy was not their content at the turn's end:
   * the watcher missed a later write, and the after-state was taken from the
   * turn's end instead. See LedgerCaptureDeps.endState.
   */
  missedWrites?: string[];
}

/** A file's content where the turn ended — see LedgerCaptureDeps.endState. */
export interface TurnEndState {
  /** The file's bytes there; null when it was absent or could not be read. */
  read: (file: string) => string | null;
  /**
   * When that state was taken (ms). A record the journal made after it is
   * newer than it — a turn re-opened after its Stop — and the journal stands.
   * Omitted for the working tree, which is always now.
   */
  at?: number;
}

export interface LedgerCaptureDeps {
  entries: readonly JournalEntry[];
  turnId: string;
  snapshotDir: string;
  /**
   * Commit whose tree holds the before-state for a file this turn is the first
   * to write. A per-prompt SHADOW is the right value — it reflects the working
   * tree, dirt included, at the turn's start, where HEAD would miss anything
   * uncommitted and make the turn claim someone else's edits.
   */
  baselineSha?: string | null;
  /**
   * The PREVIOUS turn's baseline, for a file this turn reclaimed from ahead
   * of its own mark (TurnFileChange.reclaimed). This turn's own baseline was
   * cut after that write and already contains it; the state the write really
   * changed is the tree as the previous turn found it.
   */
  priorBaselineSha?: string | null;
  /** Injected so the rules are testable without a repository. */
  readAtRev?: (sha: string, file: string) => string | null;
  /**
   * Which of these paths git IGNORES. Batched, because it is one question about
   * a whole turn rather than a question per write.
   *
   * The watcher records every write it observes, including generated files —
   * `packages/cli/src/build-info.ts` is written by the build on its way past
   * and is gitignored, so it can never appear in a commit. Left in, it inflates
   * the turn's file count and manufactures a turn-vs-commit gap that has no
   * cause to find. Observed on session 1ea7a947, whose ledger capture listed it
   * alongside four real files.
   *
   * Omit to keep every observed write, which is the right default for a caller
   * with no repo to ask.
   */
  ignoredFiles?: (files: string[]) => Set<string>;
  /**
   * Before-states for files the turn INHERITED rather than wrote — see
   * inherited-window-baseline.ts.
   *
   * A `gh pr checkout`, `git pull`, `git rebase` or `git merge` rewrites files
   * on disk, and the watcher records each rewrite as a write of whichever turn
   * happened to be open. The bytes it saw arrive are real; WHOSE work they are
   * is the question, and against the turn's own baseline the answer comes back
   * "the turn's" for an entire pull request. Measured against what the
   * inherited commit left, a file the turn merely received cancels to netZero
   * and one it edited on top reports that edit alone.
   *
   * Consulted BEFORE the journal's own previous snapshot: that snapshot holds
   * the state before the turn's first write of the file, which for a checkout
   * is the pre-checkout content — the same stale answer in a closer voice.
   */
  beforeOverrides?: Map<string, string | null>;
  /**
   * An inherited before-state with the work the turn STARTED with merged in
   * (inheritedWithStartDirt), or null to keep it. The inherited commit knows
   * nothing of an earlier turn's uncommitted work, so a rebase that replays it
   * over an upstream change to the same file billed it to this turn
   * (690e594c turn 1).
   */
  startDirt?: (file: string, started: string, inherited: string) => string | null;
  /**
   * The `beforeOverrides` entries that are EXACT: the bytes a stopped merge
   * or pick left in the file, recorded as git wrote them (TODO 1de72a6e).
   * `startDirt` is not laid over these — git refuses to move a file the turn
   * started with dirty, and a conflicted text is not a base to merge into.
   */
  exactBefore?: ReadonlySet<string>;
  /**
   * The tree where the turn ended: its turn-end shadow, or the working tree
   * while it is still open. A file whose last journaled copy differs from it
   * lost a write to the watcher — FSEvents drops events under load — and the
   * ledger would bill the turn for a state the file only passed through.
   * Session 588bb84a: two python writes to codex.ts 25 s apart, the second
   * never journaled, and the turn read +51/-8 against a commit of +53/-8. A
   * turn that does not commit has no commit patch to put that right, so the
   * after-state is taken from here instead. Omit to trust the journal.
   */
  endState?: TurnEndState;
}

/**
 * The file's content at the turn's end, when the journal's last copy of it is
 * not that content — or null when the journal's copy stands.
 */
function contentTheJournalMissed(c: { file: string; lastAt?: number }, journaled: string, end: TurnEndState): string | null {
  // The journal saw a write after the end state was taken: it is the newer.
  if (typeof end.at === 'number' && typeof c.lastAt === 'number' && c.lastAt > end.at) return null;
  let atEnd: string | null = null;
  try { atEnd = end.read(c.file); } catch { return null; }
  // Absent at the end is not evidence of a missed write: the shadow leaves
  // out what git ignores, and a missed delete is another question.
  if (typeof atEnd !== 'string' || atEnd === journaled) return null;
  // A shadow is a commit, so git's own filters stand between it and the
  // bytes on disk: line endings normalised on the way in, an LFS pointer in
  // place of the content. Neither is a write.
  if (atEnd.replace(/\r\n/g, '\n') === journaled.replace(/\r\n/g, '\n')) return null;
  if (atEnd.startsWith('version https://git-lfs.github.com/spec/')) return null;
  return atEnd;
}

/**
 * Build a turn's capture from the journal, or return null.
 *
 * Null means "this turn is not in the ledger" — no mark, so no claim. The
 * caller must then fall back wholesale rather than treating an empty result as
 * "the turn wrote nothing", which is the mistake that produced empty turn cards
 * for real work.
 */
export function captureTurnFromLedger(deps: LedgerCaptureDeps): LedgerCapture | null {
  const { entries, turnId, snapshotDir } = deps;
  if (turnSpan(entries, turnId) === null) return null;

  let changes = turnFileChanges(entries, turnId);
  // Generated files never reach a commit, so counting them as the turn's work
  // only creates a discrepancy the reader cannot resolve.
  if (deps.ignoredFiles && changes.length > 0) {
    try {
      const ignored = deps.ignoredFiles(changes.map((c) => c.file));
      if (ignored.size > 0) changes = changes.filter((c) => !ignored.has(c.file));
    } catch { /* an unanswerable question keeps every write */ }
  }
  // PHANTOM WRITES. `fs.watch(recursive)` on Windows fires for files whose
  // bytes never changed, and the journal records an event as a write. Session
  // bd3c110a turn 2 took seven of them in one second — .claude/launch.json,
  // dev.sh, docker-start.sh, fly.dev.toml, fly.toml, pnpm-workspace.yaml,
  // stop.sh — whose mtimes on disk were from the previous MONTH. Nothing wrote
  // them. Each was the turn's first sighting, so `beforeHash` was null; with no
  // baseline to answer, `before` stayed null and renderFileDiff emitted the
  // WHOLE FILE as an add. A turn that ran `git commit`, `gh pr create` and a
  // version bump — one edited file — was recorded as 11 files, +684/-0. The
  // zero deletions are the signature: whole files billed as new.
  //
  // The file's own mtime settles it. A write that happened during this turn has
  // an mtime at or after the turn's mark; one from last month did not happen
  // here, whatever the watcher reported. Dropped outright rather than named in
  // `contentUnavailable`, because there is nothing to report — the file did not
  // change, so a row saying it did would be the same lie in a quieter voice.
  //
  // Strictly evidence-driven, in both directions: a record with NO mtime (every
  // journal written before the field existed) is not evidence of anything and
  // passes through untouched, so old journals behave exactly as they did.
  const turnStartedAt = (() => {
    const mark = entries[turnSpan(entries, turnId)!.start - 1];
    return mark && mark.kind === 'turn' ? mark.at : null;
  })();
  if (turnStartedAt !== null) {
    const stale = changes.filter(
      (c) => typeof c.mtime === 'number'
        && c.mtime < turnStartedAt - PHANTOM_MTIME_SLACK_MS
        && !c.deleted,
    );
    if (stale.length > 0) {
      const staleFiles = new Set(stale.map((c) => c.file));
      changes = changes.filter((c) => !staleFiles.has(c.file));
    }
  }

  const resolved: LedgerFile[] = [];
  const contentUnavailable: string[] = [];
  const netZero: string[] = [];
  const missedWrites: string[] = [];
  let complete = true;
  // Checkouts inside the turn, by time — see the round-trip rule below.
  const checkoutsAt = fencesInTurn(entries, turnId)
    .filter((f) => f.from && f.to && f.from !== f.to)
    .map((f) => f.at);

  for (const c of changes) {
    // AFTER. A delete has no after-state, which is different from empty.
    let after: string | null = null;
    if (!c.deleted) {
      after = getSnapshot(snapshotDir, c.afterHash);
      if (after === null) {
        // We know it changed and to exactly which state; we just do not hold
        // the bytes. Say that, rather than dropping it or listing it bare.
        contentUnavailable.push(c.file);
        complete = false;
        continue;
      }
      if (deps.endState) {
        const missed = contentTheJournalMissed(c, after, deps.endState);
        if (missed !== null) { after = missed; missedWrites.push(c.file); }
      }
    }

    // BEFORE. The ledger's own previous snapshot first — that is the whole
    // point, and it is what makes a turn unable to inherit its predecessor's
    // work. Only a file this turn saw FIRST needs git at all.
    let before: string | null = null;
    let beforeSource: BeforeSource = 'absent';
    const inherited = deps.beforeOverrides;
    if (inherited && inherited.has(c.file)) {
      // The turn found this file already holding the inherited commit's bytes.
      // Whatever the journal or the baseline says about an earlier state
      // describes work that is not this turn's to claim.
      before = inherited.get(c.file) ?? null;
      if (before !== null) beforeSource = 'baseline';
      if (before !== null && deps.startDirt && !deps.exactBefore?.has(c.file)) {
        let atStart: string | null = null;
        if (c.beforeHash) atStart = getSnapshot(snapshotDir, c.beforeHash);
        else if (!c.reclaimed && deps.baselineSha && deps.readAtRev) atStart = deps.readAtRev(deps.baselineSha, c.file);
        const merged = atStart !== null ? deps.startDirt(c.file, atStart, before) : null;
        if (merged !== null) before = merged;
      }
      // A ROUND TRIP through a checkout. A rebase (cherry-pick, `git checkout -`,
      // a stash pop) checks out `to` and then puts the turn's own bytes back;
      // the override above then measures the file from `to`'s bytes and bills
      // the turn for work it did not do. Session c085f0af turn 17, 2026-09-26:
      // `git rebase --onto origin/main` of turn 16's commit, and row 17 carried
      // turn 16's whole diff (+48/-4) as its own. A file whose last write sits
      // at the checkout AND whose final bytes are the ones the turn started
      // with — the ledger's earlier snapshot, else the baseline — ended the
      // turn unchanged. An edit that restores the original minutes later is
      // still the turn's: it is not at the checkout.
      if (after !== null && typeof c.lastAt === 'number'
        && checkoutsAt.some((at) => Math.abs((c.lastAt as number) - at) <= CHECKOUT_REWRITE_SLACK_MS)) {
        let started: string | null = null;
        if (c.beforeHash) started = getSnapshot(snapshotDir, c.beforeHash);
        else if (!c.reclaimed && deps.baselineSha && deps.readAtRev) started = deps.readAtRev(deps.baselineSha, c.file);
        if (started !== null && started === after) {
          netZero.push(c.file);
          resolved.push({ file: c.file, before: after, after, beforeSource: c.beforeHash ? 'ledger' : 'baseline' });
          continue;
        }
      }
    } else if (c.beforeHash) {
      before = getSnapshot(snapshotDir, c.beforeHash);
      if (before === null) {
        contentUnavailable.push(c.file);
        complete = false;
        continue;
      }
      beforeSource = 'ledger';
    } else if ((c.reclaimed ? (deps.priorBaselineSha || deps.baselineSha) : deps.baselineSha) && deps.readAtRev) {
      // One precise blob read for one file — O(files this turn touched), not
      // the whole-tree diff the legacy path takes. This is why the ledger scales
      // to a large repo: cost follows the work, not the checkout.
      const at = (c.reclaimed ? (deps.priorBaselineSha || deps.baselineSha) : deps.baselineSha) as string;
      const fromGit = deps.readAtRev(at, c.file);
      if (fromGit !== null) { before = fromGit; beforeSource = 'baseline'; }
      // A null read is the normal answer for a file the turn CREATED: it did
      // not exist at the baseline. `before` stays null and the diff renders as
      // a creation.
    }

    // A before-state that came from git is in git's line endings; the journal
    // copy is the working file's. Two journal copies are compared as written.
    if (beforeSource === 'baseline') after = withGitLineEndings(before, after);

    if (before !== null && after !== null && before === after) netZero.push(c.file);
    resolved.push({ file: c.file, before, after, beforeSource });
  }

  const inputs: FileDiffInput[] = resolved.map((r) => ({ file: r.file, before: r.before, after: r.after }));
  const sections = inputs.map((i) => ({ file: i.file, text: renderFileDiff(i) }));

  // Fit to the wire/storage budget at FILE boundaries. The old path sliced the
  // string at 200 KB, which cuts mid-hunk and yields a diff `git apply` refuses
  // — a corrupt capture rather than a smaller one. Anything dropped is NAMED
  // below, so the row still says the file changed.
  const budgeted = fitDiffToBudget(sections.map((s) => s.text).join(''), MAX_PROMPT_DIFF_LEN);
  const diff = budgeted.diff;
  for (const f of budgeted.omittedFiles) {
    if (!contentUnavailable.includes(f)) contentUnavailable.push(f);
  }
  if (budgeted.truncated) complete = false;

  // filesChanged is read back OFF the emitted diff. Deriving it separately is
  // how a row ends up naming files its own diff does not contain.
  const filesChanged = sections
    .filter((s) => s.text && !budgeted.omittedFiles.includes(s.file))
    .map((s) => s.file);

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) linesAdded++;
    else if (line.startsWith('-') && !line.startsWith('---')) linesRemoved++;
  }

  return {
    turnId,
    filesChanged,
    diff,
    linesAdded,
    linesRemoved,
    contentUnavailable: [...new Set(contentUnavailable)],
    netZero,
    complete,
    ...(missedWrites.length > 0 ? { missedWrites } : {}),
  };
}

/**
 * Should this capture be used in place of the legacy reconstruction?
 *
 * A ledger capture that resolved NOTHING is not evidence that the turn did
 * nothing — a watcher that never started, a platform with no recursive watch,
 * or a session predating snapshots all look identical to a chat-only turn from
 * here. In that case say no and let the old path answer, exactly as before.
 *
 * A capture with real content is trusted outright, including when some files
 * were unretained: those are reported separately and do not make the files it
 * DID resolve any less exact.
 */
export function ledgerCaptureIsUsable(cap: LedgerCapture | null): cap is LedgerCapture {
  if (!cap) return false;
  return cap.filesChanged.length > 0 || cap.contentUnavailable.length > 0 || cap.netZero.length > 0;
}

// ─── Applying the ledger to a set of mappings ───────────────────────────────

/** The pieces of session state the ledger needs. Kept structural so the three
 *  producers (Stop, the heartbeat, the transcript watcher) can all pass their
 *  own state object without a shared concrete type. */
export interface LedgerSessionState {
  writeJournalPath?: string;
  writeSnapshotDir?: string;
  /** LOCAL-numbered: index L is this launch's turn L. */
  promptTurnIds?: string[];
  /** LOCAL-numbered, like the ids. */
  promptShadows?: Array<{ promptIndex: number; shadowSha: string; promptStartedAt?: number; cutAfterTurnStart?: boolean }>;
  /** LOCAL-numbered: the tree Stop saw when it closed turn L. */
  turnEndShadows?: Array<{ promptIndex: number; shadowSha: string; capturedAt?: string }>;
  sessionStartShadowSha?: string | null;
  prePromptSha?: string | null;
  headShaAtStart?: string | null;
  /** Server row of this launch's turn 0 — see turn-index.ts. */
  promptIndexBase?: number | null;
  /**
   * True once this journal has observed another session in its working tree.
   * A journal observes bytes, not processes, so contested records must never
   * become admissible merely because that peer later exits.
   */
  ledgerContended?: boolean;
  /**
   * Rivals this session has seen in its working tree, and when each was first
   * seen gone — see contentionCoversTurn. `ledgerContended` answers for the
   * turn in flight only; these answer for every earlier turn.
   */
  contendingSessionIds?: string[];
  contenderGoneAt?: Record<string, number>;
  /** LOCAL-numbered submit time of each turn (ISO). */
  promptSubmittedAt?: string[];
}

/** A per-turn mapping, as each producer builds it before sending. */
export interface LedgerApplicableMapping {
  promptIndex: number;
  filesChanged?: unknown;
  diff?: string;
  uncommittedDiff?: string | null;
  /** Set together with the diff — see the note in `applyLedgerToMappings`. */
  linesAdded?: number;
  linesRemoved?: number;
  contentUnavailableFiles?: string[];
  /** Provenance, sent on the wire. See utils/diff-provenance.ts on the server. */
  diffSource?: 'ledger' | 'turn-window';
  /** Internal marker for callers that must suppress their own re-derivation. */
  ledgerOwned?: boolean;
  /** Marks an EMPTY row carries; a fill here contradicts them (chat-only-flag.ts). */
  chatOnly?: boolean;
  turnWindowCaptured?: boolean;
  /**
   * Files the turn wrote and put back before it ended — see discarded-work.ts.
   * Sent on the wire; an explicit [] says the turn measured and found none.
   */
  discardedFiles?: string[];
}

export interface ApplyLedgerDeps {
  /** Read the whole ordered journal. Injected so this module does no IO itself. */
  readEntries: (journalPath: string) => JournalEntry[];
  /** `git show <sha>:<file>`, scoped to the tree the session writes in. */
  readAtRev?: (sha: string, file: string) => string | null;
  /** Batched "does git ignore this?" — see LedgerCaptureDeps.ignoredFiles. */
  ignoredFiles?: (files: string[]) => Set<string>;
  /**
   * A file's bytes in the working tree, null when absent. The end state of
   * the newest turn while it has no turn-end shadow (LedgerCaptureDeps.endState).
   */
  readWorkingFile?: (file: string) => string | null;
  /**
   * Per-turn before-states for files the turn inherited from a checkout, pull,
   * rebase or merge that landed inside its window. Injected because answering
   * it needs the repo, and this module does no IO of its own.
   */
  inheritedBefore?: (baselineSha: string, localTurn: number) => Map<string, string | null>;
  /** LedgerCaptureDeps.startDirt, for the turn whose baseline is `baselineSha`. */
  startDirt?: (baselineSha: string, file: string, started: string, inherited: string) => string | null;
  /**
   * Per-turn before-states for the files a STOPPED merge, rebase pick,
   * cherry-pick or revert left in the tree (file → the bytes git left), see
   * gitLeftBeforeStatesForTurn. They win over `inheritedBefore` file by file:
   * the operation left the file after any commit it checked out.
   */
  leftByGit?: (baselineSha: string | null, localTurn: number) => Map<string, string>;
  /** `git diff --name-only <from> <to>` — what a checkout between them rewrote. */
  changedFilesBetween?: (from: string, to: string) => string[];
  /** Optional trace hook; never throws. */
  log?: (event: string, data: Record<string, unknown>) => void;
  /** What the ledger found for each row — see resolve-turn.ts. */
  observe?: (promptIndex: number, observation: TurnObservation) => void;
  /**
   * Files the turn's own hands wrote, on authoring evidence (see
   * authoredFilesForTurn). Absent, the turn's discarded work is not decided.
   */
  authoredFiles?: (serverRow: number, localTurn: number) => ReadonlySet<string>;
  /** Files in the commits the turn made; null when a commit could not be read. */
  committedFiles?: (serverRow: number, localTurn: number) => ReadonlySet<string> | null;
  /**
   * Files a stash made since `sinceMs` holds at bytes the turn wrote (file →
   * the hashes the journal recorded for it in the turn) — see stashed-work.ts.
   * Null when git could not be asked.
   */
  stashedFiles?: (sinceMs: number, written: ReadonlyMap<string, ReadonlySet<string>>) => ReadonlySet<string> | null;
}

/**
 * Before-states for the files a checkout INSIDE the turn rewrote, read off the
 * journal's fences.
 *
 * A fence names the two heads of one checkout. A file that differs between
 * them could not have been dirty when the checkout ran (git refuses), so from
 * that moment it held `to`'s bytes: a file the turn only received cancels to
 * netZero against them, and one it went on to edit reports that edit alone.
 * A later fence overrides an earlier one, file by file.
 *
 * Only `files` — what the turn's own records name — are read, so the cost
 * follows the turn and not the size of the branch switch.
 *
 * `unresolved` says some checkout could not be read this way: a fence written
 * before the heads were recorded, or no repository to ask. The caller must
 * then have another answer for those rewrites or stand down.
 */
export function fenceBeforeStates(
  fences: readonly JournalFence[],
  files: readonly string[],
  deps: Pick<ApplyLedgerDeps, 'readAtRev' | 'changedFilesBetween'>,
): { before: Map<string, string | null>; unresolved: boolean } {
  const before = new Map<string, string | null>();
  let unresolved = false;
  const written = new Set(files);
  for (const fence of fences) {
    if (!fence.from || !fence.to) { unresolved = true; continue; }
    // `git checkout -b <new>`: HEAD did not move, so no file did.
    if (fence.from === fence.to) continue;
    if (!deps.changedFilesBetween || !deps.readAtRev) { unresolved = true; continue; }
    try {
      for (const file of deps.changedFilesBetween(fence.from, fence.to)) {
        if (written.has(file)) before.set(file, deps.readAtRev(fence.to, file));
      }
    } catch { unresolved = true; }
  }
  return { before, unresolved };
}

/**
 * The turn's put-back files a stash made during the turn holds at bytes the
 * turn wrote (stashed-work.ts). The hashes come from the turn's own journal
 * records, so the answer is about THIS turn's writes and not the file's.
 * Empty without a turn mark or without a recorded hash; null when git could
 * not be asked.
 */
function heldInTurnStashes(
  entries: readonly JournalEntry[],
  turnId: string,
  files: readonly string[],
  stashedFiles: NonNullable<ApplyLedgerDeps['stashedFiles']>,
): ReadonlySet<string> | null {
  const span = turnSpan(entries, turnId);
  const mark = span ? entries[span.start - 1] : undefined;
  if (!span || !mark || mark.kind !== 'turn') return new Set();
  const wanted = new Set(files);
  const written = new Map<string, Set<string>>();
  for (let i = span.start; i < span.end; i++) {
    const e = entries[i];
    if (e.kind !== 'write' || e.gone || !e.hash || !wanted.has(e.file)) continue;
    const set = written.get(e.file) || new Set<string>();
    set.add(e.hash);
    written.set(e.file, set);
  }
  if (written.size === 0) return new Set();
  return stashedFiles(mark.at, written);
}

/**
 * Where turn `local` ended: the shadow Stop cut when it closed the turn, else —
 * for the newest turn, which no Stop has closed yet — the working tree.
 * Undefined when neither can be read.
 */
function turnEndState(
  state: LedgerSessionState,
  local: number,
  newest: boolean,
  deps: Pick<ApplyLedgerDeps, 'readAtRev' | 'readWorkingFile'>,
): TurnEndState | undefined {
  const end = state.turnEndShadows?.find((ps) => ps.promptIndex === local);
  if (end?.shadowSha) {
    if (!deps.readAtRev) return undefined;
    const at = end.capturedAt ? Date.parse(end.capturedAt) : NaN;
    const readAtRev = deps.readAtRev;
    return { read: (file) => readAtRev(end.shadowSha, file), ...(Number.isFinite(at) ? { at } : {}) };
  }
  return newest && deps.readWorkingFile ? { read: deps.readWorkingFile } : undefined;
}

/**
 * Replace each turn's capture with the ledger's, where the ledger has one.
 *
 * THE PRECEDENCE RULE: a mapping is replaced WHOLESALE or left completely
 * alone. It is never merged with what the producer reconstructed, because
 * merging reconstructions is the defect this rewrite exists to remove —
 * `keepRicherTurnCapture` settles disagreements with
 * `curDiff.length >= priorDiff.length`, and adding the ledger to that vote
 * would make a fourth opinion rather than an answer.
 *
 * Shared by all three producers deliberately. Stop, the heartbeat and the
 * transcript watcher each built their own per-turn capture independently, and
 * every one of those is a separate chance to apply the ledger slightly
 * differently — which is how the pipeline acquired fourteen producers in the
 * first place.
 *
 * Returns how many mappings it replaced. Never throws: the new path must never
 * break a capture the old one could still produce.
 */
export function applyLedgerToMappings(
  state: LedgerSessionState,
  mappings: LedgerApplicableMapping[],
  deps: ApplyLedgerDeps,
): number {
  const declined = (pm: LedgerApplicableMapping, reason: string) =>
    deps.observe?.(pm.promptIndex, { source: 'ledger', outcome: 'declined', reason });
  try {
    const journalPath = state.writeJournalPath;
    const snapshotDir = state.writeSnapshotDir;
    if (!journalPath || !snapshotDir || !Array.isArray(mappings)) return 0;
    if (state.ledgerContended) {
      deps.log?.('ledger declined: another live session shares this working tree', {});
      for (const pm of mappings) {
        if (pm && Number.isInteger(pm.promptIndex)) declined(pm, 'another live session shares this working tree');
      }
      return 0;
    }
    const recorded = deps.readEntries(journalPath);
    if (recorded.length === 0) return 0;
    const { entries, turnIds } = recoverJournalTurns(recorded, state);

    let replaced = 0;
    for (const pm of mappings) {
      if (!pm || !Number.isInteger(pm.promptIndex)) continue;
      // The mapping is a SERVER row; ids and shadows are numbered by this
      // launch. Resolve once, or a resumed conversation's rows find no id
      // (row 21 → `promptTurnIds[21]`) while the row of a turn from before
      // the resume (row 0 → `promptTurnIds[0]`) borrows this launch's first
      // turn — prod 8a626742.
      const local = localTurnForServerRow(pm.promptIndex, state.promptIndexBase);
      if (local === null) {
        deps.log?.('ledger declined: row predates this launch', { promptIndex: pm.promptIndex });
        declined(pm, 'row predates this launch');
        continue;
      }
      const turnId = turnIds[local];
      if (typeof turnId !== 'string' || !turnId) {
        deps.log?.('ledger declined: turn has no id', { promptIndex: pm.promptIndex });
        declined(pm, 'turn has no id');
        continue;
      }
      // `ledgerContended` is judged for the turn in flight. A later Stop, once
      // the rival is gone, would otherwise rebuild a turn the rival DID cover
      // from records that hold the rival's writes. Prod 208f153c turn 27: the
      // rival's test edit and version bump went out as the turn's +110/-23.
      // Same per-turn rule as the shadow pass (prefer-shadow-range.ts).
      const submitted = state.promptSubmittedAt?.[local];
      if (contentionCoversTurn(state, submitted ? Date.parse(submitted) : undefined)) {
        deps.log?.('ledger declined: another live session shared this working tree during the turn', { promptIndex: pm.promptIndex, turnId });
        declined(pm, 'another live session shared this working tree during the turn');
        continue;
      }

      // A per-prompt SHADOW, not HEAD: it reflects the working tree including
      // anything already dirty when the turn began, so a file this turn is the
      // first to touch is diffed against what was really there rather than
      // against the last commit — which would credit the turn with someone
      // else's uncommitted edits.
      //
      // Unless that shadow was cut AFTER the turn began writing (Cursor
      // adopting an unannounced prompt, the Codex heartbeat noticing one): it
      // already holds the turn's first edit, which then reads as unchanged and
      // the turn resolves to nothing (TODO f7406e7e). The baseline is only read
      // for a file with no journal history this session — one nothing changed
      // while the journal recorded — so any EARLIER tree holds its real
      // starting bytes: the previous turn's end, its start, the session's.
      const own = state.promptShadows?.find((ps) => ps.promptIndex === local);
      const shadow = own?.cutAfterTurnStart
        ? (state.turnEndShadows?.find((ps) => ps.promptIndex === local - 1)?.shadowSha
          || state.promptShadows?.find((ps) => ps.promptIndex === local - 1)?.shadowSha
          || state.sessionStartShadowSha
          || state.headShaAtStart)
        : own?.shadowSha;
      const baselineSha = shadow || state.prePromptSha || state.headShaAtStart || null;
      // For a write reclaimed from ahead of this turn's mark: the tree as the
      // previous turn found it. Same fallbacks — a session with no shadows
      // still reads its first turn against the session start.
      const priorShadow = state.promptShadows?.find((ps) => ps.promptIndex === local - 1)?.shadowSha;
      const priorBaselineSha = priorShadow || state.headShaAtStart || state.prePromptSha || null;

      let beforeOverrides: Map<string, string | null> | undefined;
      if (deps.inheritedBefore && baselineSha) {
        try {
          const m = deps.inheritedBefore(baselineSha, local);
          if (m && m.size > 0) beforeOverrides = m;
        } catch (err) {
          // Measured from its own baseline, every unread inherited file would
          // read as the turn's work. Leave the turn to the other producers.
          if (err instanceof InheritedTooLarge) {
            deps.log?.('ledger declined: the turn inherited more files than can be read', { promptIndex: pm.promptIndex, turnId, files: err.files });
            declined(pm, 'the turn inherited more files than can be read');
            continue;
          }
          /* unanswerable: the turn keeps the baseline it always had */
        }
      }
      // A checkout inside the turn. The inherited before-states above are the
      // fuller answer where they exist (they also see a pull or a merge, and
      // anything that landed after the checkout), so they win file by file;
      // the fences cover what they decline — a turn that committed on the
      // branch it then left — and the producers that cannot ask them at all.
      const fences = fencesInTurn(entries, turnId);
      if (fences.length > 0) {
        const fenced = fenceBeforeStates(fences, turnFileChanges(entries, turnId).map((c) => c.file), deps);
        if (fenced.unresolved && !beforeOverrides) {
          // The span holds a checkout's rewrites and nothing here can tell
          // them from the turn's own writes. Wholesale or not at all.
          deps.log?.('ledger declined: a checkout inside the turn could not be read', { promptIndex: pm.promptIndex, turnId });
          declined(pm, 'a checkout inside the turn could not be read');
          continue;
        }
        if (fenced.before.size > 0) beforeOverrides = new Map([...fenced.before, ...(beforeOverrides || [])]);
      }
      // What a STOPPED merge or pick left in a file is the state the turn's
      // write to it changed — after any commit the operation checked out, so
      // over the inherited answer for that file (TODO 1de72a6e).
      let exactBefore: Set<string> | undefined;
      if (deps.leftByGit) {
        try {
          const left = deps.leftByGit(baselineSha, local);
          if (left && left.size > 0) {
            beforeOverrides = new Map([...(beforeOverrides || []), ...left]);
            exactBefore = new Set(left.keys());
          }
        } catch { /* unanswerable: the turn keeps the before-states above */ }
      }
      const cap = captureTurnFromLedger({
        entries, turnId, snapshotDir, baselineSha, priorBaselineSha,
        readAtRev: deps.readAtRev, ignoredFiles: deps.ignoredFiles, beforeOverrides, exactBefore,
        endState: turnEndState(state, local, local === turnIds.length - 1, deps),
        startDirt: deps.startDirt && baselineSha
          ? (file, started, inherited) => deps.startDirt!(baselineSha, file, started, inherited)
          : undefined,
      });
      if (!ledgerCaptureIsUsable(cap)) {
        // A silent fallback is indistinguishable from a working ledger that
        // saw a chat-only turn. Say which it was.
        deps.log?.(cap ? 'ledger declined: turn is marked but resolved nothing' : 'ledger declined: turn is not marked in the journal', {
          promptIndex: pm.promptIndex, turnId,
        });
        declined(pm, cap ? 'turn is marked but resolved nothing' : 'turn is not marked in the journal');
        continue;
      }

      pm.filesChanged = cap.filesChanged;
      pm.diff = cap.diff;
      // Cleared to the EMPTY STRING, not undefined. The ledger diff already
      // describes everything the turn wrote, committed or not, so leaving the
      // producer's working-tree diff beside it would count the same lines
      // twice — but `undefined` does not clear it: JSON.stringify DROPS an
      // undefined key, the field arrives absent, and the server's
      // "preserve existing on absent" rule keeps the stale value forever. An
      // explicit empty string is what the server reads as "cleared".
      pm.uncommittedDiff = '';
      // Counts move WITH the content they describe. The heartbeat and the
      // transcript watcher both set these from their own reconstruction before
      // this runs, and leaving them would produce exactly the mosaic stage 0
      // reports as `line_counts_disagree_with_diff`: numbers from one capture
      // over a diff from another.
      pm.linesAdded = cap.linesAdded;
      pm.linesRemoved = cap.linesRemoved;
      // Set on the MAPPING, not just at one call site: the producers build
      // their wire payloads by spreading `...pm`, so provenance that lives
      // anywhere else silently fails to travel.
      pm.diffSource = 'ledger';
      pm.ledgerOwned = true;
      // The marks of the row this replaces. `chatOnly` says the row shows
      // nothing; `turnWindowCaptured` says its content is the shadow window's.
      // Both were set by the shadow pass blanking this row at an earlier Stop
      // and both are false of the row now (c085f0af row 16: chatOnly beside
      // 3 files and +48/-4 for a day). The window pass runs after this one
      // and re-marks a row it fills or blanks itself.
      delete pm.chatOnly;
      delete pm.turnWindowCaptured;
      if (cap.contentUnavailable.length > 0) pm.contentUnavailableFiles = cap.contentUnavailable;
      if (cap.missedWrites) {
        deps.log?.('journal missed a write: after-state taken from the turn end', {
          promptIndex: pm.promptIndex, turnId, files: cap.missedWrites,
        });
      }
      // What the turn wrote and put back. Decided only by a producer that can
      // say what the turn authored (Stop); left as it stands otherwise, so a
      // later re-send cannot clear a verdict an earlier Stop reached.
      if (deps.authoredFiles) {
        const discarded = discardedWorkForTurn(
          // Not a file whose after-state came from the turn's end: the bytes
          // the turn last wrote are the ones the journal missed, so no stash
          // or commit can be checked for them, and "put back" is unproven.
          cap.missedWrites ? cap.netZero.filter((f) => !cap.missedWrites!.includes(f)) : cap.netZero,
          deps.authoredFiles(pm.promptIndex, local),
          // Held elsewhere: in a commit of the turn, or in a stash it made.
          () => {
            const committed = deps.committedFiles ? deps.committedFiles(pm.promptIndex, local) : new Set<string>();
            if (committed === null || !deps.stashedFiles) return committed;
            const held = heldInTurnStashes(entries, turnId, cap.netZero, deps.stashedFiles);
            return held === null ? null : new Set([...committed, ...held]);
          },
        );
        if (discarded !== null) {
          pm.discardedFiles = discarded;
          if (discarded.length > 0) {
            deps.log?.('turn put its own writes back before it ended', {
              promptIndex: pm.promptIndex, turnId, files: discarded,
            });
          }
        }
      }
      replaced++;
      deps.observe?.(pm.promptIndex, {
        source: 'ledger', outcome: 'applied',
        files: [...cap.filesChanged], diff: cap.diff, added: cap.linesAdded, removed: cap.linesRemoved,
        contentUnavailable: [...cap.contentUnavailable],
      });
      deps.log?.('turn capture taken from the write journal', {
        promptIndex: pm.promptIndex,
        turnId,
        inherited: beforeOverrides?.size ?? 0,
        files: cap.filesChanged.length,
        unavailable: cap.contentUnavailable.length,
        netZero: cap.netZero.length,
        complete: cap.complete,
      });
    }
    return replaced;
  } catch (err: unknown) {
    deps.log?.('ledger capture failed, keeping the reconstructed mappings', { err: String(err) });
    return 0;
  }
}
