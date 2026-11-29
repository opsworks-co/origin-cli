// Who else is writing into this working tree right now.
//
// Everything else in capture narrows a guess. This is the one thing that
// cannot be narrowed: when two agents write into ONE checkout, no observation
// available to us says which of them wrote a given byte. Tool hooks cover the
// agent that has them, and the write journal covers the rest — but the journal
// records THAT a file changed, never WHICH process changed it, and no
// filesystem API on macOS or Windows reports the writing process without
// elevated privileges.
//
// So the honest move is not a better heuristic. It is to notice the situation,
// say so, and stop presenting contested attribution with the same confidence
// as uncontested attribution. A turn captured while three agents shared a tree
// is a different kind of claim from one captured alone, and until now the two
// rendered identically.
//
// The fix that removes the ambiguity entirely — one worktree per session — is
// something Origin can offer and assist with, but cannot impose: the agent is
// already running in a directory of the user's choosing, and a hook cannot
// relocate it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { listActiveSessions, sessionTagFor, type SessionState } from './session-state.js';
import { samePath } from './paths.js';

export interface ContentionPeer {
  sessionId: string;
  agentSlug?: string;
  /** Working tree the peer is writing in. */
  workTree: string;
}

export interface ContentionReport {
  /** True when at least one other live session shares this working tree. */
  contested: boolean;
  peers: ContentionPeer[];
}

export interface PeerSession {
  sessionId: string;
  agentSlug?: string;
  repoPath?: string;
  lastCwd?: string;
  status?: string;
  /** Epoch ms of the peer's last observed activity. */
  lastSeenMs?: number;
  /** See `neverRanATurn`. */
  neverRanATurn?: boolean;
  /** See `peerIdleSinceMs`. */
  idleSinceMs?: number;
}

/**
 * This launch of the session has not run a turn: no prompt, no open turn, no
 * recorded edit, no captured row.
 *
 * The Claude desktop app, reusing a worktree for a new conversation, first
 * RESUMES the conversation that last lived there — a SessionStart with
 * `source: resume` and nothing after it — and only then starts the new one.
 * Origin re-registers the old conversation (prompts: []), its state file is
 * fresh and not ENDED, and the new session's first prompt found "another live
 * session writing in this checkout". Session ad95e766 carried that mark from
 * its first prompt (14:09:34Z, peer 274a6cd2, resumed 14:06:56Z and never
 * prompted): ledger AND turn window declined on every Stop for three hours,
 * and every row came from the fallback path.
 *
 * A session that never ran a turn has written nothing, so it is not a rival
 * for any byte. The moment it takes a prompt it stops matching, and the live
 * check at the next capture sees it. Anything not provably this shape — a
 * state without a `prompts` array — still counts.
 */
export function neverRanATurn(state: {
  prompts?: unknown; activeTurn?: unknown; liveEdits?: unknown;
  completedPromptMappings?: unknown; writeTrees?: unknown;
}): boolean {
  if (!Array.isArray(state.prompts) || state.prompts.length > 0) return false;
  if (state.activeTurn) return false;
  const some = (v: unknown) => Array.isArray(v) && v.length > 0;
  return !some(state.liveEdits) && !some(state.completedPromptMappings) && !some(state.writeTrees);
}

/**
 * When the peer's last turn closed — only when it provably has none open now.
 *
 * Session 9c1b8c40 sat in its worktree RUNNING and idle: last Stop 01:25:32Z,
 * last own timestamp 01:26:10Z, `activeTurn: null`, never ended. Session
 * 3cadaee2 took its first prompt in the same tree at 01:32:27Z, six minutes
 * later — inside PEER_ACTIVE_WINDOW_MS — and recorded it as a rival. A peer
 * that is never ENDED is never stamped gone, so the mark covered every turn:
 * the ledger and the turn window declined, and turn 1 shipped only its one
 * Write-tool file while three shell-written ones (Repos.tsx −360) reached the
 * session header and no turn (`header_file_unclaimed_by_turns`).
 *
 * A peer whose Stop closed its last turn, with nothing opened since, writes
 * nothing until its next prompt — and that prompt stamps `currentTurnStartedAt`
 * and `activeTurn`, which bring it straight back. So "closed, and last seen
 * before our turn began" says it could not have written during our turn.
 * Anything not provably that shape — an open `activeTurn`, a prompt newer than
 * the close, a session whose hooks record no close — returns undefined and the
 * peer still counts.
 *
 * Nor is a Stop proof of quiet when the closing turn launched a background job
 * (`run_in_background`): the job keeps writing through the shared tree after
 * the Stop, and nothing it writes is stamped on the peer. No hook reports the
 * job's end, so a peer whose last turn launched one is never idle — it stays a
 * rival until PEER_ACTIVE_WINDOW_MS after its last own activity, like any peer
 * with a turn open. A job launched in an EARLIER turn and still writing after a
 * later turn's Stop is not seen; neither is a job that outlives that window.
 */
export function peerIdleSinceMs(state: Record<string, unknown>): number | undefined {
  if (state.activeTurn) return undefined;
  const ms = (v: unknown) => {
    const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const closed = ms(state.lastTurnClosedAt) ?? ms(state.lastStopAt);
  if (closed === undefined) return undefined;
  const opened = ms(state.currentTurnStartedAt);
  if (opened !== undefined && opened > closed) return undefined;
  if (Array.isArray(state.backgroundJobs)) {
    for (const j of state.backgroundJobs) {
      const t = ms((j as { at?: unknown } | null)?.at);
      // Launched by the closing turn — or by a turn whose start went unrecorded.
      if (t !== undefined && (opened === undefined || t >= opened)) return undefined;
    }
  }
  if (Array.isArray(state.promptSubmittedAt)) {
    for (const p of state.promptSubmittedAt) {
      const t = ms(p);
      if (t !== undefined && t > closed) return undefined;
    }
  }
  return closed;
}

/**
 * Was this peer idle for the whole of a turn that began at `turnStartMs`?
 *
 * True only when its last turn was closed (peerIdleSinceMs) AND nothing it
 * recorded is as new as the turn's start. A turn with no known start, or a
 * peer with no recorded activity, is never idle — unprovable stays a rival.
 */
export function peerIdleThroughTurn(p: Pick<PeerSession, 'idleSinceMs' | 'lastSeenMs'>, turnStartMs: number | null | undefined): boolean {
  if (typeof turnStartMs !== 'number' || !Number.isFinite(turnStartMs)) return false;
  if (typeof p.idleSinceMs !== 'number' || typeof p.lastSeenMs !== 'number') return false;
  return p.lastSeenMs < turnStartMs && p.idleSinceMs < turnStartMs;
}

/**
 * How recently a peer must have been seen to count as sharing the tree.
 *
 * A session that ended, or that has been idle for a long while, is not writing
 * anything now, and treating it as a rival would flag every repo that has ever
 * been used by two agents.
 */
export const PEER_ACTIVE_WINDOW_MS = 10 * 60 * 1000;

/**
 * Other live sessions writing into `workTree`.
 *
 * Deliberately conservative in one direction: a peer is only counted when we
 * can see it is recent AND in the same tree. Missing a peer costs a warning we
 * do not show; inventing one costs the user's trust in every warning after it.
 */
export function detectContention(
  self: Pick<SessionState, 'sessionId'>,
  workTree: string,
  peers: readonly PeerSession[],
  now: number = Date.now(),
  /** The turn being captured: a peer idle through all of it is no rival for it. */
  turnStartMs?: number | null,
): ContentionReport {
  const found: ContentionPeer[] = [];
  if (!workTree) return { contested: false, peers: found };

  for (const p of peers) {
    if (!p || !p.sessionId || p.sessionId === self.sessionId) continue;
    if (String(p.status || '').toUpperCase() === 'ENDED') continue;
    if (typeof p.lastSeenMs === 'number' && now - p.lastSeenMs > PEER_ACTIVE_WINDOW_MS) continue;
    if (p.neverRanATurn) continue;
    if (peerIdleThroughTurn(p, turnStartMs)) continue;

    // A peer contends only if it writes in the SAME tree. A sibling working in
    // its own worktree of the same repo is not a rival — that separation is
    // exactly the fix being recommended.
    const peerTree = p.lastCwd || p.repoPath || '';
    if (!peerTree || !samePath(peerTree, workTree)) continue;

    found.push({ sessionId: p.sessionId, agentSlug: p.agentSlug, workTree: peerTree });
  }
  return { contested: found.length > 0, peers: found };
}

/**
 * Re-check contention at the moment a capture is about to be claimed.
 *
 * The prompt hook records a historical list of rivals for the UI, but that
 * list cannot decide whether a later capture is safe: the other session may
 * have ended, or a new one may have started after the prompt.  Ledger capture
 * needs the live answer.  It is deliberately separate from the historical
 * note so callers can decline an unprovable claim without making the session
 * permanently ineligible for journal capture.
 */
export function detectLiveContention(
  self: Pick<SessionState, 'sessionId'> & { sessionTag?: string; currentTurnStartedAt?: number },
  workTree: string,
  sessions: readonly SessionState[] = listActiveSessions(workTree),
  now: number = Date.now(),
): ContentionReport {
  return detectContention(self, workTree, livePeers(workTree, sessions, self.sessionTag), now, self.currentTurnStartedAt);
}

/**
 * Every possible rival in `workTree`: the listed hook sessions, plus the Codex
 * daemon's threads that no listed session already stands for. `selfTag` is the
 * asking session's journal tag, so its own thread is not its rival.
 */
export function livePeers(workTree: string, sessions: readonly SessionState[], selfTag?: string): PeerSession[] {
  return [
    ...peerSessionsFrom(sessions),
    ...codexThreadPeers(workTree, {
      sessionIds: sessions.map((s) => s.sessionId),
      tags: [selfTag, ...sessions.map((s) => s.sessionTag)],
    }),
  ];
}

/** Where the Codex daemon keeps each thread's state — codex-watch.ts reads it from here. */
export function codexWatchStateDir(): string {
  return path.join(os.homedir(), '.origin', 'codex-watch');
}

/**
 * The Codex daemon's running threads in `workTree`, as peers.
 *
 * The daemon writes no session state file into the git dir — it keeps each
 * thread in `~/.origin/codex-watch/<threadId>.json` — so listActiveSessions
 * never lists it. Two threads sharing a checkout, or a hook session sharing one
 * with a thread, each took the tree for their own and claimed the other's
 * writes through the ledger.
 *
 * A thread whose tag or session id is in `skip` is left out: that is the asker
 * itself, or a Codex build whose hooks fire and already listed it. The daemon
 * records no turn close, so a thread is never idle (`idleSinceMs` unset): it
 * stays a rival until PEER_ACTIVE_WINDOW_MS after its last prompt or rollout
 * write.
 */
export function codexThreadPeers(
  workTree: string,
  skip: { sessionIds?: Iterable<string | undefined>; tags?: Iterable<string | undefined> } = {},
  dir: string = codexWatchStateDir(),
): PeerSession[] {
  if (!workTree) return [];
  const skipIds = new Set([...(skip.sessionIds || [])].filter(Boolean));
  const skipTags = new Set([...(skip.tags || [])].filter(Boolean));
  let entries: string[];
  try { entries = fs.readdirSync(dir).filter((e) => e.endsWith('.json')); } catch { return []; }
  const out: PeerSession[] = [];
  for (const entry of entries) {
    let t: Record<string, unknown>;
    try { t = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf-8')); } catch { continue; }
    if (!t || typeof t !== 'object' || typeof t.threadId !== 'string') continue;
    if (t.status !== 'RUNNING' || typeof t.sessionId !== 'string' || !t.sessionId) continue;
    const workRoot = typeof t.workRoot === 'string' ? t.workRoot : '';
    if (!workRoot || !samePath(workRoot, workTree)) continue;
    // codexJournalTag(threadId): the tag a hook-fired build of the same thread uses.
    const tag = sessionTagFor(undefined, t.threadId);
    if (skipTags.has(tag) || skipIds.has(t.sessionId)) continue;
    const seen: number[] = [];
    const note = (v: unknown) => {
      const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
      if (Number.isFinite(ms) && ms > 0) seen.push(ms);
    };
    note(t.lastRolloutMtime);
    if (Array.isArray(t.promptShadows)) {
      for (const s of t.promptShadows as Array<{ capturedAt?: unknown; promptStartedAt?: unknown } | null>) {
        note(s?.capturedAt);
        note(s?.promptStartedAt);
      }
    }
    out.push({
      sessionId: t.sessionId,
      agentSlug: 'codex',
      repoPath: workRoot,
      lastCwd: workRoot,
      status: 'RUNNING',
      lastSeenMs: seen.length ? Math.max(...seen) : undefined,
      neverRanATurn: t.promptCount === 0,
    });
  }
  return out;
}

/** The contention view of each listed session's state. */
export function peerSessionsFrom(sessions: readonly SessionState[]): PeerSession[] {
  return sessions.map((p) => ({
    sessionId: p.sessionId,
    agentSlug: p.agentSlug,
    repoPath: p.repoPath,
    lastCwd: p.lastCwd,
    status: p.status,
    lastSeenMs: peerLastActivityMs(p as unknown as Record<string, unknown>, (() => {
      try { return fs.statSync((p as SessionState & { __statePath?: string }).__statePath || '').mtimeMs; } catch { return undefined; }
    })()),
    neverRanATurn: neverRanATurn(p),
    idleSinceMs: peerIdleSinceMs(p as unknown as Record<string, unknown>),
  }));
}

/**
 * When a peer was last ACTIVE, from what it recorded about its own turns.
 *
 * The state file's mtime is not that. Anything that saves the file refreshes
 * it, and not everything that saves it is the session: post-commit stamps the
 * new `branch` on every session listed for the tree, so session 274a6cd2 —
 * whose last own activity was 14:06Z — had its state rewritten by its
 * neighbour's commits at 14:37Z and 16:03Z, and each rewrite made it "seen"
 * again for ten minutes. A dead session in a shared checkout stays a rival for
 * as long as the living one keeps committing.
 *
 * So: the newest timestamp the peer's OWN hooks wrote — a prompt, an open
 * turn, a Stop, an edit, a sub-agent, a write in a tree. A state that carries none
 * of them (agents whose producers do not record turn times) keeps the mtime,
 * exactly as before.
 */
export function peerLastActivityMs(state: Record<string, unknown>, mtimeMs: number | undefined): number | undefined {
  const seen: number[] = [];
  const note = (v: unknown) => {
    const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(ms) && ms > 0) seen.push(ms);
  };
  const each = (list: unknown, ...keys: string[]) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item && typeof item === 'object') for (const k of keys) note((item as Record<string, unknown>)[k]);
      else note(item);
    }
  };
  note(state.currentTurnStartedAt);
  note(state.lastTurnClosedAt);
  note(state.lastStopAt);
  note((state.activeTurn as { openedAt?: unknown } | null | undefined)?.openedAt);
  each(state.promptSubmittedAt);
  each(state.promptShadows, 'capturedAt');
  each(state.turnEndShadows, 'capturedAt');
  each(state.liveEdits, 'capturedAt');
  each(state.subagents, 'startedAt', 'endedAt');
  each(state.writeTrees, 'at');
  if (seen.length === 0) return mtimeMs;
  const own = Math.max(...seen);
  // Never later than the file says it was last written.
  return typeof mtimeMs === 'number' ? Math.min(own, mtimeMs) : own;
}

/** One line for the user, or null when there is nothing to say. */
export function contentionAdvice(report: ContentionReport): string | null {
  if (!report.contested) return null;
  const n = report.peers.length;
  const who = report.peers
    .map((p) => p.agentSlug || 'agent')
    .filter((v, i, a) => a.indexOf(v) === i)
    .join(', ');
  return `${n} other session${n === 1 ? '' : 's'} (${who}) ${n === 1 ? 'is' : 'are'} writing in this same checkout. `
    + 'File attribution between them cannot be proven — give each session its own '
    + 'git worktree to make it exact.';
}

/**
 * The marks that say "another session was writing in this tree".
 *
 * `contendingSessionIds` used to be permanent for the life of the session:
 * once any rival was seen, every later turn declined the exact capture paths.
 * That is right for turns that ran WHILE the rival was alive — their journal
 * records cannot be told apart — and wrong for turns that began after it was
 * gone. Session 90eca883 shared its first minutes with the previous
 * conversation in its worktree (f5556085, ended 16:31Z) and still declined the
 * ledger at every Stop seven hours later (TODO 650f6aa6).
 *
 * So each rival also gets `contenderGoneAt[id]` — the moment this session
 * first saw it no longer live — and the mark covers a turn only while some
 * rival was not provably gone before that turn started.
 */
export interface ContentionMarks {
  contendingSessionIds?: string[];
  contenderGoneAt?: Record<string, number>;
}

/**
 * Does a rival's presence cover the turn that started at `turnStartMs`?
 *
 * True when any recorded rival has no `goneAt`, or went after the turn began.
 * A turn with no known start is covered — unprovable stays declined.
 */
export function contentionCoversTurn(
  marks: ContentionMarks,
  turnStartMs: number | null | undefined,
  extraPeers: readonly string[] = [],
): boolean {
  const ids = [...new Set([...(marks.contendingSessionIds || []), ...extraPeers])];
  if (ids.length === 0) return false;
  if (typeof turnStartMs !== 'number' || !Number.isFinite(turnStartMs)) return true;
  return ids.some((id) => {
    const gone = marks.contenderGoneAt?.[id];
    return !(typeof gone === 'number' && gone <= turnStartMs);
  });
}

/**
 * Stamp `contenderGoneAt` for every recorded rival that is no longer live.
 *
 * `observedAt` is the time the absence is vouched for. The prompt hook passes
 * the turn's start, which it stamped milliseconds before looking: a rival
 * that is ENDED (or whose state is gone) at that check was not writing in the
 * gap. Any other caller must pass the time it actually looked. First
 * observation wins; a rival that comes back is a new contention, recorded as
 * such by the caller. Returns whether anything changed.
 */
export function noteContendersGone(
  marks: ContentionMarks,
  liveIds: ReadonlySet<string>,
  observedAt: number,
): boolean {
  let changed = false;
  for (const id of marks.contendingSessionIds || []) {
    if (liveIds.has(id)) continue;
    if (typeof marks.contenderGoneAt?.[id] === 'number') continue;
    (marks.contenderGoneAt ||= {})[id] = observedAt;
    changed = true;
  }
  return changed;
}

/**
 * A recorded rival seen contending again: forget that it was gone.
 *
 * `contenderGoneAt` is first-observation-wins, so without this a rival that
 * went idle (or was stamped gone) and later started working again would never
 * cover a turn again — the turn window reads only these marks. Dropping the
 * stamp re-covers every turn from the rival's first sighting, which declines
 * more than strictly needed and never less; the next turn that begins with the
 * rival idle stamps it gone again. Returns whether anything changed.
 */
export function noteContendersBack(marks: ContentionMarks, ids: Iterable<string>): boolean {
  let changed = false;
  for (const id of ids) {
    if (typeof marks.contenderGoneAt?.[id] !== 'number') continue;
    delete marks.contenderGoneAt[id];
    changed = true;
  }
  return changed;
}

/**
 * What a journal's `.contended` taint says.
 *
 * The live check writes `{ at, peers }` when it sees a rival at capture time;
 * those peers are rivals like any other and clear the same way. Any other
 * content — journal-lock.ts writes "journal mutation timed out" when the log
 * itself is incomplete — is permanent: that journal can never prove a turn.
 */
export function readContentionTaint(taintPath: string): { permanent: boolean; peers: string[] } | null {
  let raw: string;
  try { raw = fs.readFileSync(taintPath, 'utf-8'); } catch { return null; }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.peers) && parsed.peers.every((p: unknown) => typeof p === 'string') && parsed.peers.length > 0) {
      return { permanent: false, peers: parsed.peers };
    }
  } catch { /* not the peers shape */ }
  return { permanent: true, peers: [] };
}
