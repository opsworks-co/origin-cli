// The write-journal ledger, for a producer that is not the Claude Code hook.
//
// Three producers used to know how to start a journal and apply it: the
// user-prompt-submit hook (a detached watcher, keyed on the session state),
// the transcript watcher (an in-process watcher, keyed on the session tag) and
// the heartbeat (read only — it never started one). Everyone else was on the
// legacy reconstruction: the Codex daemon never touched the ledger at all, and
// the Antigravity hook path short-circuits before the shared dispatcher, so
// neither of the two agents with the WORST evidence ever reached the module
// built for them.
//
// This file is the one place a long-lived producer (a daemon, a poll loop)
// asks for a journal and hands its rows to the ledger. The precedence rule is
// unchanged and lives in capture-from-ledger.ts: a row is replaced wholesale
// or left alone, never blended.
import { applyLedgerToMappings, type LedgerApplicableMapping } from './capture-from-ledger.js';
import {
  readJournalEntries, journalPathsForTag, journalRootSlug, startWriteJournal, markTurn,
  journalWatcherIsLive, type JournalWatcher,
} from './write-journal-watch.js';
import { turnIdsInJournal } from './write-journal.js';
import fs from 'fs';
import { changedFilesBetween, readFileAtRev, gitIgnoredFiles } from './git-capture.js';
import { debugLog } from './debug-log.js';
import { listActiveSessions, loadSessionState, type SessionState } from './session-state.js';
import { detectContention, detectLiveContention, contentionCoversTurn, livePeers, noteContendersBack, readContentionTaint } from './checkout-contention.js';
import type { TurnObservation } from './resolve-turn.js';

/**
 * Write-journal watchers this process is holding open, keyed by tag AND the
 * tree each one is recording — the same key the journal file itself uses.
 *
 * Held in-process by long-lived producers. The watcher itself owns its lease,
 * heartbeat, and cleanup, shared with the detached hook path.
 */
const journalWatchers = new Map<string, JournalWatcher>();
/** Bound the fleet: a box with dozens of stale transcripts must not open dozens
 *  of recursive watchers. Sessions past this simply keep the old behaviour. */
export const MAX_JOURNAL_WATCHERS = 12;

/**
 * Map key for one (tag, tree) pair.
 *
 * The slug is fixed-length hex, so the space separates the two halves
 * unambiguously and `stopJournalWatcher`'s tag-prefix sweep cannot match a
 * longer tag that merely starts with a shorter one.
 */
function watcherKey(tag: string, root: string): string {
  return `${tag} ${journalRootSlug(root)}`;
}

/** Test hook: release every in-process journal watcher this module holds. */
export function __stopAllJournalWatchers(): void {
  for (const key of [...journalWatchers.keys()]) stopWatcherByKey(key);
}

function stopWatcherByKey(key: string): void {
  const held = journalWatchers.get(key);
  if (!held) return;
  try { held.stop(); } catch { /* already gone */ }
  journalWatchers.delete(key);
}

/**
 * Release this session's in-process watcher(s).
 *
 * A tag is shared by every worktree opened from one conversation, so callers
 * must supply the tree their session owns.  A tag-wide stop is unsafe: ending
 * a stale rollout in tree A would silently stop the still-live recorder in
 * tree B and leave its remaining turns without observed-write evidence.
 */
export function stopJournalWatcher(tag: string, root: string): void {
  if (!tag || !root) return;
  stopWatcherByKey(watcherKey(tag, root));
}

/** How many in-process watchers are open right now. Exposed for tests. */
export function openJournalWatcherCount(): number {
  return journalWatchers.size;
}

/**
 * Make sure this session is journalling, and mark the turn now in flight.
 *
 * Marks only the NEWEST turn, and only once. An earlier turn that was never
 * marked cannot be appended correctly after the fact — its writes already
 * precede the end of the log. The reader can recover a missing boundary from
 * a recorded promptStartedAt; without that evidence it still falls back.
 *
 * The boundary here is POLL-BOUNDED, unlike the hook path where the mark is
 * written at prompt submit. A write landing between the real prompt and this
 * mark is attributed to the previous turn — the same soft edge the turn window
 * already has, so this is no worse on boundaries and exact on CONTENT, which is
 * the part the ledger is for.
 *
 * Never throws: the journal is an optimisation and must not break a poll.
 */
export function ensureInProcessJournal(
  tag: string,
  workRoot: string,
  turnIds: readonly string[],
): void {
  if (!tag || !workRoot) return;
  try {
    // Keyed by tree as well as tag — see journalPathsForTag. Deferring to a
    // lock held for a DIFFERENT tree is what made a session's every write
    // invisible; now that tree has its own journal and its own lock, so there
    // is nothing to defer to and nothing to contend with.
    const { journalPath, snapshotDir, lockPath } = journalPathsForTag(tag, workRoot);
    const key = watcherKey(tag, workRoot);
    // The hook path may already have a DETACHED watcher on this journal. Two
    // watchers would both append, doubling every record, so defer to it and
    // only contribute the turn mark below.
    if (!journalWatchers.has(key)
      && !journalWatcherIsLive(lockPath)
      && journalWatchers.size < MAX_JOURNAL_WATCHERS) {
      const w = startWriteJournal(workRoot, journalPath, { snapshotDir });
      // null = no recursive watch on this platform; leave the map empty so the
      // next poll can retry rather than caching the failure forever.
      if (w) {
        journalWatchers.set(key, w);
      }
    }
    const latest = turnIds[turnIds.length - 1];
    if (!latest) return;
    const marked = new Set(turnIdsInJournal(readJournalEntries(journalPath)));
    if (!marked.has(latest)) markTurn(journalPath, latest);
  } catch { /* the journal is an optimisation; never break the poll */ }
}

/** What a producer knows about its session that the ledger needs. */
export interface ProducerLedgerInputs {
  /** Session tag the journal is keyed on — the same derivation the hook path uses. */
  tag: string;
  /** Working tree the session writes in; where `git show` runs. */
  workRoot: string;
  /** `promptTurnIds[i]` is the identity of prompt i. */
  promptTurnIds: readonly string[];
  /** Per-prompt baseline: the tree at the START of prompt i, dirt included. */
  promptShadows?: ReadonlyArray<{ promptIndex: number; shadowSha: string; promptStartedAt?: number }>;
  /** Fallbacks when a prompt has no shadow of its own. */
  prePromptSha?: string | null;
  headShaAtStart?: string | null;
}

/**
 * A producer has only a journal tag, while the state store has the stable
 * session id needed by contention detection. A session with no state of its own
 * (the Codex daemon writes none, the transcript watcher only after its first
 * poll) is still asked about: every other session listed for the tree, and
 * every other Codex daemon thread in it (livePeers), is a possible rival, and a turn start lets one idle through that turn stand aside.
 * Once contention is observed, taint this journal for its remaining lifetime:
 * records already written during the collision cannot become attributable merely
 * because the peer exits before Stop runs.
 */
export function producerLedgerIsContended(tag: string, workRoot: string, turnStartMs?: number): boolean {
  if (!tag || !workRoot) return false;
  try {
    const { journalPath } = journalPathsForTag(tag, workRoot);
    const taintPath = `${journalPath}.contended`;
    const taint = readContentionTaint(taintPath);
    if (taint?.permanent) return true;
    const sessions = listActiveSessions(workRoot);
    const self = sessions.find((s) => s.sessionTag === tag);
    // Rivals cover the turn in flight only while they were not gone before it
    // began (contentionCoversTurn). Without our own state the taint stands.
    if (taint && !self) return true;
    if (self && contentionCoversTurn(self, self.currentTurnStartedAt, taint?.peers)) return true;
    // The watcher files Antigravity's own state under the bare tag, and the hook
    // under `agy-<tag>`: that file is this session, not a rival.
    const bareTag = tag.replace(/^agy-/, '');
    const report = self
      ? detectLiveContention(self, workRoot, sessions)
      : detectContention({ sessionId: '' }, workRoot, livePeers(workRoot, sessions.filter((s) => s.sessionTag !== bareTag), tag), Date.now(), turnStartMs);
    if (!report.contested) return false;
    // This is a correctness marker, not a lock: it deliberately survives the
    // peer's exit so contested records cannot be reclaimed on a later poll.
    try {
      fs.writeFileSync(taintPath, JSON.stringify({ at: Date.now(), peers: report.peers.map((p) => p.sessionId) }));
    } catch { /* current collision still declines this capture */ }
    return true;
  } catch {
    // The ledger is optional. An unreadable state store must not disable a
    // capture path that was already available before journals existed.
    return false;
  }
}

/** The hook and heartbeat already have their own state, so no tag lookup. */
export function stateLedgerIsContended(
  state: Pick<SessionState, 'sessionId' | 'sessionTag' | 'writeJournalPath' | 'contendingSessionIds' | 'contenderGoneAt' | 'currentTurnStartedAt'>,
  workRoot: string,
): boolean {
  if (!state.sessionId || !workRoot) return false;
  try {
    const tag = state.sessionTag || state.sessionId.slice(0, 12);
    const { journalPath: derivedJournalPath } = journalPathsForTag(tag, workRoot);
    const journalPath = state.writeJournalPath || derivedJournalPath;
    // An incomplete journal can never prove a turn; a rival's taint covers
    // only the turns it could have written into (contentionCoversTurn).
    const taint = readContentionTaint(`${journalPath}.contended`);
    if (taint?.permanent) return true;
    if (contentionCoversTurn(state, state.currentTurnStartedAt, taint?.peers)) return true;
    const report = detectLiveContention(state, workRoot);
    if (!report.contested) return false;
    try {
      fs.writeFileSync(`${journalPath}.contended`, JSON.stringify({ at: Date.now(), peers: report.peers.map((p) => p.sessionId) }));
    } catch { /* current collision still declines this capture */ }
    // Record them as rivals too, so the next prompt can see them go and later
    // turns are released — the taint alone has no one to clear it. A rival
    // stamped gone that is back covers turns again (noteContendersBack): the
    // turn window reads only these marks.
    const ids = new Set(state.contendingSessionIds || []);
    for (const p of report.peers) ids.add(p.sessionId);
    state.contendingSessionIds = [...ids];
    noteContendersBack(state, report.peers.map((p) => p.sessionId));
    return true;
  } catch { return false; }
}

/**
 * Replace each row's capture with the ledger's, where the ledger has one.
 *
 * A row the ledger owns is marked `authoritative`: a ledger capture IS the
 * complete per-turn answer, which is what that flag means to the server —
 * replace the row wholesale rather than fill gaps. `diffSource: 'ledger'`
 * travels on the wire; the internal `ledgerOwned` marker is stripped so a
 * watcher payload carries nothing the server does not know.
 *
 * Returns how many rows it replaced. Never throws.
 */
export function applyLedgerToProducerRows(
  inputs: ProducerLedgerInputs,
  rows: Array<LedgerApplicableMapping & Record<string, unknown>>,
  via: string,
  opts: { observe?: (promptIndex: number, observation: TurnObservation) => void } = {},
): number {
  const paths = journalPathsForTag(inputs.tag, inputs.workRoot);
  // Rows are numbered by the producer's own prompts, so each turn's start comes
  // from its shadow rather than the hook state's launch-numbered list.
  const startedAt = new Map((inputs.promptShadows || []).map((s) => [s.promptIndex, s.promptStartedAt]));
  const latestStart = startedAt.get(inputs.promptTurnIds.length - 1);
  // Hook-recorded rivals, for the turns before the one in flight. Read directly:
  // a session that ended is off the active list and its marks still hold.
  const marks = (() => {
    try { return loadSessionState(inputs.workRoot, inputs.tag); } catch { return null; }
  })();
  const state = {
    writeJournalPath: paths.journalPath,
    writeSnapshotDir: paths.snapshotDir,
    promptTurnIds: [...inputs.promptTurnIds],
    promptShadows: inputs.promptShadows ? [...inputs.promptShadows] : undefined,
    prePromptSha: inputs.prePromptSha ?? null,
    headShaAtStart: inputs.headShaAtStart ?? null,
    ledgerContended: producerLedgerIsContended(inputs.tag, inputs.workRoot, latestStart),
    contendingSessionIds: marks?.contendingSessionIds,
    contenderGoneAt: marks?.contenderGoneAt,
    promptSubmittedAt: inputs.promptTurnIds.map((_, i) => {
      const ms = startedAt.get(i);
      return ms ? new Date(ms).toISOString() : '';
    }),
  };
  const replaced = applyLedgerToMappings(state, rows, {
    readEntries: readJournalEntries,
    readAtRev: inputs.workRoot
      ? (sha, file) => readFileAtRev(inputs.workRoot, sha, file)
      : undefined,
    ignoredFiles: inputs.workRoot
      ? (files) => gitIgnoredFiles(inputs.workRoot, files)
      : undefined,
    // The watchers have no inherited before-states; the fence's two heads are
    // how a checkout's rewrites stay off their turns.
    changedFilesBetween: inputs.workRoot
      ? (from, to) => changedFilesBetween(inputs.workRoot, from, to)
      : undefined,
    log: (event, data) => debugLog('ledger', event, { via, ...data }),
    observe: opts.observe,
  });
  for (const row of rows) {
    if (!row.ledgerOwned) continue;
    delete row.ledgerOwned;
    row.authoritative = true;
  }
  if (replaced > 0) {
    debugLog('ledger', 'turns captured from the ledger this poll', { via, count: replaced, of: rows.length });
  }
  return replaced;
}

/**
 * The tag the HOOK path files a session under, given the watcher's tag.
 *
 * Every hook-driven agent stores its state at `.git/origin-session-<tag>.json`
 * with the bare tag (`agentSessionId.slice(0, 12)`). Antigravity's handler is
 * the exception: it prefixes `agy-`, and that prefixed tag is where its state
 * file, its minted turn ids and its journal all live. A watcher that reads the
 * bare tag for agy finds nothing, mints its own ids and marks its own journal —
 * two producers marking one tree under different names.
 */
export function hookStateTagFor(agentSlug: string, tag: string): string {
  if (agentSlug === 'antigravity' && !tag.startsWith('agy-')) return `agy-${tag}`;
  return tag;
}
