// OR-51: Mercurial attribution — capture at `hg commit`, publish to Origin,
// and read back through `origin export --format=json <range>`.
//
// Mercurial has no git-notes equivalent, so the canonical v1 record of a
// changeset lives in Origin (ADR OR-50). Nothing here touches Git: the Git
// capture (post-commit.ts) and the Git export are unchanged.
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { readRecord } from './attribution-record.js';
import { buildAttributionRecordForCommit, sessionPromptCount, type LineClaimDecisions, type RevisionDiffStats } from './attribution-note.js';
import { stripUrlCredentials } from './vcs-root.js';
import { sessionIsRunningCommitHere, type CommitCommandInFlight } from './commit-command-in-flight.js';
import { rootRelativePathMapper } from './vcs-line-claims.js';
import { AttributionExportError, type AttributionExport, validateExportRange } from './attribution-export.js';
import type { HgRecordJournal } from './hg-record-journal.js';

/** The read grant a RhodeCode host signs for one export (never logged, never in argv). */
export const READ_GRANT_ENV = 'ORIGIN_RHODECODE_READ_GRANT';
/** Origin's URL for that read; falls back to the login's API URL. */
export const READ_API_URL_ENV = 'ORIGIN_RHODECODE_API_URL';
export const MAX_LOOKUP_REVISIONS = 500;
const HG_TIMEOUT_MS = 120_000;
const LOOKUP_TIMEOUT_MS = 30_000;
const HG_NODE = /^[0-9a-f]{40}$/;

/** The root of the Mercurial repository `cwd` is in, or null — also null inside a Git repository. */
export function findHgRoot(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    try {
      if (fs.statSync(path.join(dir, '.hg')).isDirectory()) return dir;
    } catch { /* not here */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Mercurial without user or system configuration, extensions or prompts. */
export function hgEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, HGPLAIN: '1', HGRCPATH: '' };
}

/**
 * `--config` flags for the bundled extensions a repository requires. With
 * HGRCPATH empty no extension is on, and Mercurial refuses a repository whose
 * `.hg/requires` or `.hg/store/requires` names `largefiles` or `lfs` (RhodeCode supports largefiles).
 * Any other unknown requirement is left to fail with Mercurial's own message.
 */
export function hgRequiresArgs(repoPath: string): string[] {
  const root = findHgRoot(repoPath) ?? repoPath;
  // With `share-safe` (the default since Mercurial 6.1) the store's own
  // requirements, largefiles and lfs among them, are in .hg/store/requires.
  const requires: string[] = [];
  for (const file of [path.join(root, '.hg', 'requires'), path.join(root, '.hg', 'store', 'requires')]) {
    try {
      requires.push(...fs.readFileSync(file, 'utf-8').split('\n').map((l) => l.trim()));
    } catch { /* no such file */ }
  }
  const args: string[] = [];
  for (const ext of ['largefiles', 'lfs']) {
    if (requires.includes(ext)) args.push('--config', `extensions.${ext}=`);
  }
  return args;
}

/** One side of a range as a revset: the name quoted, its `^`/`~n` suffixes kept as operators. */
function revsetSide(side: string): string {
  const m = /^(.*?)((?:[\^~][0-9]*)*)$/.exec(side)!;
  if (!m[1]) throw new AttributionExportError('usage', `Unsupported range side "${side}".`);
  return `"${m[1]}"${m[2]}`;
}

/**
 * A validated export range as a Mercurial revset with Git's meaning:
 * `X` → `::X`, `A..B` → `only(B, A)`, `A...B` → `only(A, B) + only(B, A)`.
 */
export function rangeToRevset(range: string): string {
  validateExportRange(range);
  const sym = /\.{3}/.test(range) ? '...' : /\.{2}/.test(range) ? '..' : null;
  if (!sym) return `::${revsetSide(range)}`;
  const [a, b] = range.split(sym);
  if (!a || !b) throw new AttributionExportError('usage', `Unsupported range "${range}": both sides are required.`);
  const A = revsetSide(a);
  const B = revsetSide(b);
  return sym === '..' ? `only(${B}, ${A})` : `only(${A}, ${B}) + only(${B}, ${A})`;
}

/** Full nodes of `range`, oldest first. */
export function listHgRangeRevisions(repoPath: string, range: string): string[] {
  const revset = rangeToRevset(range);
  const r = spawnSync('hg', ['--noninteractive', ...hgRequiresArgs(repoPath), 'log', '-r', `sort(${revset}, rev)`, '-T', '{node}\\n'], {
    cwd: repoPath, env: hgEnv(), encoding: 'utf-8', timeout: HG_TIMEOUT_MS, shell: false,
  });
  if (r.error || r.status !== 0) {
    const detail = (r.stderr || '').trim().split('\n')[0] || (r.error ? String(r.error.message) : `exit status ${r.status}`);
    throw new AttributionExportError('git', `hg could not resolve the range "${range}": ${detail}`);
  }
  return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

/** `repo_id` of a grant's payload. Unverified — Origin verifies; this only names the repository asked about. */
export function grantRepoId(grant: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(grant.split('.')[1] || '', 'base64url').toString('utf-8'));
    return Number.isSafeInteger(payload?.repo_id) && payload.repo_id > 0 ? payload.repo_id : null;
  } catch {
    return null;
  }
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/** What one read of hg/svn records from Origin needs: the grant, its repository and the API. */
export interface ReadGrantContext {
  grant: string;
  repoId: number;
  apiUrl: string;
}

/**
 * The read grant of the environment, or an `AttributionExportError('usage')`:
 * `noGrant` when none is set, a grant without `repo_id`, or no API URL.
 */
export function readGrantContext(
  env: NodeJS.ProcessEnv,
  noGrant: string,
  apiUrlFallback?: () => string | undefined,
): ReadGrantContext {
  const grant = env[READ_GRANT_ENV];
  if (!grant) throw new AttributionExportError('usage', noGrant);
  const repoId = grantRepoId(grant);
  if (!repoId) throw new AttributionExportError('usage', `${READ_GRANT_ENV} is not a read grant.`);
  const apiUrl = (env[READ_API_URL_ENV] || apiUrlFallback?.() || '').replace(/\/+$/, '');
  if (!apiUrl) throw new AttributionExportError('usage', `${READ_API_URL_ENV} is not set.`);
  return { grant, repoId, apiUrl };
}

/**
 * One `revisions:lookup` of at most MAX_LOOKUP_REVISIONS revisions: the raw
 * record Origin holds for each revision id that has one (unvalidated — the
 * caller reads it through `readRecord`). Throws `AttributionExportError
 * ('origin-api')` when Origin refuses or cannot be reached.
 */
export async function fetchRevisionRecords(
  ctx: ReadGrantContext,
  vcs: 'hg' | 'svn',
  revisionIds: readonly string[],
  opts: { repoUuid?: string; fetchImpl?: FetchLike } = {},
): Promise<Map<string, unknown>> {
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init) as any);
  let body: any;
  try {
    const res = await doFetch(`${ctx.apiUrl}/api/rhodecode/attribution/revisions:lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant: ctx.grant, repoId: ctx.repoId, vcs, ...(opts.repoUuid !== undefined && { repoUuid: opts.repoUuid }), revisionIds,
      }),
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!res.ok) throw new AttributionExportError('origin-api', `Origin refused the attribution read (HTTP ${res.status}).`);
    body = await res.json();
  } catch (err) {
    if (err instanceof AttributionExportError) throw err;
    throw new AttributionExportError('origin-api', 'Origin could not be reached for the attribution read.');
  }
  const byRevision = new Map<string, unknown>();
  for (const item of Array.isArray(body?.records) ? body.records : []) {
    if (typeof item?.revisionId === 'string') byRevision.set(item.revisionId, item.record);
  }
  return byRevision;
}

/**
 * The canonical v1 records of `range` in a Mercurial repository, read from
 * Origin with the RhodeCode host's read grant. The same shape and skip rules
 * as the Git export; one grant covers one lookup of at most 500 revisions.
 */
export async function exportHgAttributionRecords(
  repoPath: string,
  range: string,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; apiUrlFallback?: () => string | undefined; listRevisions?: typeof listHgRangeRevisions } = {},
): Promise<AttributionExport> {
  const env = opts.env ?? process.env;
  validateExportRange(range);
  const ctx = readGrantContext(env, 'Mercurial attribution is read through RhodeCode: this repository has no Git notes to export.', opts.apiUrlFallback);

  const result: AttributionExport = { records: [], skipped: [] };
  const nodes = (opts.listRevisions ?? listHgRangeRevisions)(repoPath, range);
  if (nodes.length === 0) return result;
  if (nodes.length > MAX_LOOKUP_REVISIONS) {
    throw new AttributionExportError('usage', `The range has ${nodes.length} revisions; at most ${MAX_LOOKUP_REVISIONS} can be read at once.`);
  }

  const byNode = await fetchRevisionRecords(ctx, 'hg', nodes, { fetchImpl: opts.fetchImpl });
  for (const node of nodes) {
    if (!byNode.has(node)) continue;
    const read = readRecord(byNode.get(node));
    if (read.status === 'unsupported') {
      result.skipped.push({ sha: node, reason: 'unsupported', message: `unsupported schema_version ${read.version}` });
    } else if (read.status === 'invalid') {
      result.skipped.push({ sha: node, reason: 'invalid', message: 'the attribution record fails validation' });
    } else if (read.record.revision?.vcs !== 'hg' || read.record.revision?.id !== node) {
      result.skipped.push({ sha: node, reason: 'revision-mismatch', message: 'the attribution record names another revision' });
    } else {
      result.records.push(read.status === 'projected' ? read.record : structuredClone(read.record));
    }
  }
  return result;
}

// ── capture: the Mercurial `commit` hook ──────────────────────────

export interface HgLiveSession {
  sessionId: string;
  syncedSessionId?: string;
  status?: string;
  repoPath?: string;
  agentSlug?: string;
  model?: string;
  startedAt?: string;
  /** OR-70 R10: the `hg commit` this session announced at pre-tool-use (hg-commit-command.ts). */
  commitCommandInFlight?: CommitCommandInFlight | null;
  lastClosedTurnIndex?: number;
  /** OR-70 R12: the open turn and its ledger, for a lone session's file evidence. */
  activeTurn?: { index: number } | null;
  liveEdits?: Array<{ promptIndex: number; edits?: Array<{ file: string }> }>;
  pendingWrites?: Array<{ file: string }>;
  /** OR-108: the session's prompts so far, for `session.prompt_count`. */
  prompts?: unknown[];
  promptIndexBase?: number;
}

export interface HgSessionPick {
  session: HgLiveSession | null;
  /** Live sessions working inside the root. */
  live: number;
  why: string;
}

/**
 * Files the session's OPEN turn has written or is writing (its live ledger
 * and pending write claims), as the session recorded them — relative to its
 * repoPath. Empty when no turn is open. The same reading as Git's
 * inFlightEditedFiles (commands/hooks/post-commit.ts), kept here so the hg
 * hook does not load the Git post-commit module.
 */
export function openTurnLedgerFiles(s: HgLiveSession): string[] {
  const open = s.activeTurn;
  if (!open || !Number.isInteger(open.index)) return [];
  if (Number.isInteger(s.lastClosedTurnIndex) && open.index <= (s.lastClosedTurnIndex as number)) return [];
  const out = new Set<string>();
  for (const block of s.liveEdits || []) {
    if (!block || block.promptIndex !== open.index) continue;
    for (const e of block.edits || []) if (e && typeof e.file === 'string' && e.file) out.add(e.file);
  }
  for (const w of s.pendingWrites || []) if (w && typeof w.file === 'string' && w.file) out.add(w.file);
  return [...out];
}

/** Does the session's open turn hold one of the changeset's files (root-relative, `/`-separated)? */
function openTurnHoldsChangesetFile(s: HgLiveSession, root: string, changesetFiles: readonly string[]): boolean {
  if (changesetFiles.length === 0) return false;
  const wanted = new Set(changesetFiles);
  const toRoot = rootRelativePathMapper(s.repoPath || root, root);
  return openTurnLedgerFiles(s).some((f) => {
    const rel = toRoot(f);
    return rel !== null && wanted.has(rel);
  });
}

/**
 * The live session that made this commit, or null with the reason. Never a
 * guess: a live session is not proof — a person commits in the same clone
 * while the agent's window stays open (Ревью №14: a human changeset went out
 * as the agent's, "via only live session").
 *
 * A session inside `hgRoot` owns the commit when
 *  (a) its `hg commit` claim is live for THIS root at the hook's time
 *      (`sessionIsRunningCommitHere`, with `findHgRoot` for the tree), or
 *  (b) only for a lone live session, with no claim from anyone: its turn is
 *      OPEN and that turn's ledger holds a file of this changeset — a commit
 *      by a script the recognizer does not see.
 * Exactly one claimant wins; several prove nothing. No staged-file rule:
 * Mercurial has no staging area.
 *
 * `changesetFiles` is called only when (b) is weighed.
 */
export function pickHgSession(
  sessions: HgLiveSession[],
  hgRoot: string,
  now: number = Date.now(),
  hgRootOf: (dir: string) => string | null = findHgRoot,
  changesetFiles: () => string[] = () => [],
): HgSessionPick {
  const root = path.resolve(hgRoot);
  const inside = sessions.filter((s) => {
    if (!s || s.status === 'ENDED' || !s.repoPath) return false;
    const p = path.resolve(s.repoPath);
    return p === root || p.startsWith(root + path.sep);
  });
  const live = inside.length;
  if (live === 0) return { session: null, live, why: 'no live session in this repository' };
  const claimants = inside.filter((s) => sessionIsRunningCommitHere(s, root, hgRootOf, now, now));
  if (claimants.length === 1) return { session: claimants[0], live, why: 'commit command in flight' };
  if (claimants.length > 1) return { session: null, live, why: 'several sessions announced a commit here' };
  if (live > 1) return { session: null, live, why: 'no session announced a commit here' };
  const only = inside[0];
  let files: string[] = [];
  try { files = changesetFiles(); } catch { files = []; }
  if (openTurnHoldsChangesetFile(only, root, files)) {
    return { session: only, live, why: "open turn's ledger holds a changeset file" };
  }
  return { session: null, live, why: 'the only live session did not announce a commit here' };
}

/** Root-relative paths of the files changeset `node` touched (`hg status --change`), or [] when hg cannot say. */
export function hgChangesetFiles(hgRoot: string, node: string): string[] {
  if (!HG_NODE.test(node)) return [];
  const r = spawnSync('hg', ['--noninteractive', ...hgRequiresArgs(hgRoot), 'status', '--change', node, '-mardn'], {
    cwd: hgRoot, env: hgEnv(), encoding: 'utf-8', timeout: 30_000, shell: false,
  });
  if (r.error || r.status !== 0) return [];
  return (r.stdout || '').split('\n').map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean);
}

// ── OR-71: rewritten changesets ───────────────────────────────────

/** Extras core Mercurial writes on a rewritten changeset, naming its predecessor(s). */
export const HG_REWRITE_SOURCE_EXTRAS: readonly string[] = ['amend_source', 'rebase_source', 'histedit_source'];
/** The extra `hg graft` writes, naming the grafted changeset. */
export const HG_GRAFT_SOURCE_EXTRA = 'source';

/**
 * A changeset's extras (`key=value`); `'unknown'` when the repository no
 * longer has the node (Mercurial runs the commit hook after the command's
 * lock is released — after a strip that may have removed it); null when hg
 * cannot say.
 */
export function hgChangesetExtras(hgRoot: string, node: string): Record<string, string> | 'unknown' | null {
  if (!HG_NODE.test(node)) return null;
  const r = spawnSync('hg', ['--noninteractive', '--hidden', ...hgRequiresArgs(hgRoot), 'log', '-r', node, '-T', '{join(extras, "\\x1f")}'], {
    cwd: hgRoot, env: hgEnv(), encoding: 'utf-8', timeout: 30_000, shell: false,
  });
  if (r.error) return null;
  if (r.status !== 0) return /unknown revision/i.test(r.stderr || '') ? 'unknown' : null;
  return parseHgExtras(r.stdout || '');
}

/** `key=value` items separated by \x1f, as the `extras` template keyword joins them. */
export function parseHgExtras(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of text.split('\x1f')) {
    const eq = item.indexOf('=');
    if (eq > 0) out[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
  }
  return out;
}

/**
 * The full nodes the named extras point at (histedit lists several, comma-separated).
 * Amend keeps the extras it found, histedit keeps an old `amend_source`, so a
 * changeset can name an older version of itself too (E1); a caller takes them all.
 */
export function hgSourcesFromExtras(extras: Record<string, string> | null, keys: readonly string[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    for (const v of (extras?.[key] ?? '').split(',')) {
      const node = v.trim().toLowerCase();
      if (HG_NODE.test(node)) out.add(node);
    }
  }
  return [...out];
}

/**
 * How a new changeset came about: `rewrite` (amend/rebase/histedit — carried
 * at `txnclose`), `graft` (only the graft extra — carried at `post-graft`), or
 * null for a plain commit.
 */
export function hgRewriteKind(extras: Record<string, string> | null): 'rewrite' | 'graft' | null {
  if (hgSourcesFromExtras(extras, HG_REWRITE_SOURCE_EXTRAS).length > 0) return 'rewrite';
  if (hgSourcesFromExtras(extras, [HG_GRAFT_SOURCE_EXTRA]).length > 0) return 'graft';
  return null;
}

/** `hg paths default` without credentials (`user:token@`), or null. */
export function hgDefaultPath(hgRoot: string): string | null {
  const r = spawnSync('hg', ['--noninteractive', ...hgRequiresArgs(hgRoot), 'paths', 'default'], {
    cwd: hgRoot, env: hgEnv(), encoding: 'utf-8', timeout: 10_000, shell: false,
  });
  const out = r.status === 0 ? (r.stdout || '').trim() : '';
  return out ? stripUrlCredentials(out) : null;
}

/** OR-71: keep a published or queued record in the journal; never throws. */
function keepRecord(journal: HgRecordJournal | undefined, root: string, node: string, record: unknown): void {
  try { journal?.write(root, node, record as Record<string, any>); } catch { /* never fail the hook */ }
}

export interface HgHookDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  loggedIn: () => boolean;
  liveSessions: () => HgLiveSession[];
  defaultPath: (hgRoot: string) => string | null;
  cliVersion: () => string;
  publish: (payload: Record<string, unknown>) => Promise<unknown>;
  isRetriable: (err: unknown) => boolean;
  enqueue: (sessionId: string, payload: Record<string, unknown>, err: unknown) => void;
  drain: () => Promise<unknown>;
  log: (event: string, message: string, data?: unknown) => void;
  now: () => Date;
  /**
   * OR-70: attest the session's running turn for `node` and project its line
   * claims (vcs-line-claims.ts). Absent, or anything it throws: commit-level.
   */
  lineClaims?: (session: HgLiveSession, node: string, hgRoot: string) => LineClaimDecisions | undefined;
  /** OR-108 (D2): the changeset's own line counts (against p1). Absent, or anything it throws: none. */
  diffStats?: (node: string, hgRoot: string) => RevisionDiffStats | null | undefined;
  /** OR-70 R12: the changeset's root-relative files; default `hg status --change`. */
  changesetFiles?: (hgRoot: string, node: string) => string[];
  /** OR-71: where a published or queued record is kept for a later rewrite. Absent: not kept. */
  journal?: HgRecordJournal;
  /** OR-71: the changeset's extras; default `hgChangesetExtras`. */
  extras?: (hgRoot: string, node: string) => Record<string, string> | 'unknown' | null;
}

/**
 * `origin hooks hg-commit`, run by Mercurial's `commit` hook (after the
 * commit; it cannot undo it). Never throws and never writes to stdout. Returns
 * what it did, for tests and the debug log.
 */
export async function runHgCommitHook(deps: HgHookDeps): Promise<string> {
  try {
    const node = (deps.env.HG_NODE || '').toLowerCase();
    if (!HG_NODE.test(node)) return 'no-node';
    if (!deps.loggedIn()) return 'not-logged-in';
    const root = findHgRoot(deps.cwd);
    if (!root) return 'not-hg';
    const filesOf = deps.changesetFiles ?? hgChangesetFiles;
    const pick = pickHgSession(deps.liveSessions(), root, deps.now().getTime(), findHgRoot, () => filesOf(root, node));
    const session = pick.session;
    // OR-71: the commit hook also runs for changesets rebase and graft write
    // (and histedit on older hg). A live session did not make those: never
    // attribute them to it. They are carried by `hg-rewrite` — at `txnclose`
    // for amend/rebase/histedit (E1-2), at `post-graft` for a graft (R1) —
    // never here. The extras cost an `hg log`, so they are read only when a
    // session would get this record; a person's commit pays nothing.
    if (session) {
      let read: Record<string, string> | 'unknown' | null = null;
      try { read = (deps.extras ?? hgChangesetExtras)(root, node); } catch { read = null; }
      if (read === 'unknown') {
        // Gone by the time the hook ran: a temporary revision a rewrite stripped.
        deps.log('hg-commit', 'gone', { node });
        return 'gone';
      }
      if (hgRewriteKind(read)) {
        deps.log('hg-commit', 'rewrite', { node });
        return 'rewrite';
      }
    }
    if (!session) {
      deps.log('hg-commit', 'no-session', { live: pick.live, why: pick.why });
      return 'no-session';
    }
    const repoUrl = deps.defaultPath(root);
    if (!repoUrl) return 'no-remote';
    const sessionId = session.syncedSessionId || session.sessionId;
    let lineClaims: LineClaimDecisions | undefined;
    try { lineClaims = deps.lineClaims?.(session, node, root); } catch { lineClaims = undefined; }
    let diffStats: RevisionDiffStats | null | undefined;
    try { diffStats = deps.diffStats?.(node, root); } catch { diffStats = undefined; }
    const built = buildAttributionRecordForCommit(node, {
      sessionId, agentId: session.agentSlug, modelId: session.model, sessionStartedAt: session.startedAt,
      promptCount: sessionPromptCount(session),
      ...(diffStats && { diffStatsBySha: { [node.toLowerCase()]: diffStats } }),
      ...(lineClaims && { lineClaims }),
    } as any, { recordedAt: deps.now(), producerVersion: deps.cliVersion(), vcs: 'hg' });
    if (!('record' in built) || !built.record) {
      deps.log('hg-commit', 'no record', { reason: (built as any).reason });
      return 'no-record';
    }
    // No `sessionId` key at the top: an older CLI replaying an unknown queue
    // kind must not be able to read this payload as a session end.
    const payload = { repoUrl, vcs: 'hg', revisionId: node, record: built.record, clientCapturedAt: deps.now().toISOString() };
    try {
      await deps.publish(payload);
    } catch (err) {
      if (!deps.isRetriable(err)) {
        deps.log('hg-commit', 'publish refused', { status: (err as any)?.status });
        return 'refused';
      }
      deps.enqueue(sessionId, payload, err);
      keepRecord(deps.journal, root, node, built.record);
      return 'queued';
    }
    keepRecord(deps.journal, root, node, built.record);
    await deps.drain().catch(() => undefined);
    deps.log('hg-commit', 'published', { sessionId, via: pick.why });
    return 'published';
  } catch (err) {
    try { deps.log('hg-commit', 'hook error', { message: (err as Error)?.message }); } catch { /* never */ }
    return 'error';
  }
}

// ── install into .hg/hgrc ─────────────────────────────────────────

export const HG_HOOK_NAME = 'commit.origin';
/** OR-71: the `txnclose` hook that carries a record across amend, rebase and histedit. */
export const HG_REWRITE_HOOK_NAME = 'txnclose.origin';
/** OR-71 R1: the `post-graft` command hook that carries a record to a graft. */
export const HG_GRAFT_HOOK_NAME = 'post-graft.origin';
const HG_HOOK_NAMES = [HG_HOOK_NAME, HG_REWRITE_HOOK_NAME, HG_GRAFT_HOOK_NAME];

function hookCommand(originCommand: string[], sub: string): string {
  const quoted = originCommand.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`));
  return [...quoted, 'hooks', sub].join(' ');
}

/** The `[hooks] commit.origin = …` line Origin owns, for `originCommand` (absolute paths, quoted as needed). */
export function hgHookLine(originCommand: string[]): string {
  return `${HG_HOOK_NAME} = ${hookCommand(originCommand, 'hg-commit')}`;
}

/** OR-71: the `[hooks] txnclose.origin = …` line. */
export function hgRewriteHookLine(originCommand: string[]): string {
  return `${HG_REWRITE_HOOK_NAME} = ${hookCommand(originCommand, 'hg-rewrite')}`;
}

/** OR-71 R1: the `[hooks] post-graft.origin = …` line (the same `hg-rewrite` command). */
export function hgGraftHookLine(originCommand: string[]): string {
  return `${HG_GRAFT_HOOK_NAME} = ${hookCommand(originCommand, 'hg-rewrite')}`;
}

const hookKeyRe = (name: string) => new RegExp(`^\\s*${name.replace('.', '\\.')}\\s*=`);

/** hgrc text with one of Origin's hook lines set (added once, replaced if stale); everything else kept. */
export function withHgHook(hgrc: string, line: string): string {
  const lines = hgrc.split('\n');
  const name = HG_HOOK_NAMES.find((n) => hookKeyRe(n).test(line)) ?? HG_HOOK_NAME;
  const keyRe = hookKeyRe(name);
  let section = '';
  let hooksAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const sec = /^\s*\[([^\]]+)\]\s*$/.exec(lines[i]);
    if (sec) { section = sec[1].trim(); if (section === 'hooks' && hooksAt < 0) hooksAt = i; continue; }
    if (section === 'hooks' && keyRe.test(lines[i])) {
      lines[i] = line;
      return lines.join('\n');
    }
  }
  if (hooksAt >= 0) {
    lines.splice(hooksAt + 1, 0, line);
    return lines.join('\n');
  }
  const base = hgrc.length === 0 || hgrc.endsWith('\n') ? hgrc : `${hgrc}\n`;
  return `${base}${base ? '\n' : ''}[hooks]\n${line}\n`;
}

/** hgrc text with all of Origin's hook lines (commit, txnclose, post-graft, in that order). */
export function withHgHooks(hgrc: string, originCommand: string[]): string {
  // Each new line goes right under `[hooks]`, so the last one set comes first.
  const lines = [hgGraftHookLine(originCommand), hgRewriteHookLine(originCommand), hgHookLine(originCommand)];
  return lines.reduce((text, line) => withHgHook(text, line), hgrc);
}

/** hgrc text without Origin's hook lines; other hooks and sections untouched. */
export function withoutHgHook(hgrc: string): string {
  const keyRes = HG_HOOK_NAMES.map(hookKeyRe);
  let section = '';
  return hgrc.split('\n').filter((l) => {
    const sec = /^\s*\[([^\]]+)\]\s*$/.exec(l);
    if (sec) { section = sec[1].trim(); return true; }
    return !(section === 'hooks' && keyRes.some((re) => re.test(l)));
  }).join('\n');
}

/** Install or refresh Origin's hooks in `<root>/.hg/hgrc`. Idempotent. */
export function installHgHook(root: string, originCommand: string[]): boolean {
  const file = path.join(root, '.hg', 'hgrc');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const after = withHgHooks(before, originCommand);
  if (after !== before) fs.writeFileSync(file, after);
  return after !== before;
}

/** Remove Origin's hooks from `<root>/.hg/hgrc`. */
export function removeHgHook(root: string): boolean {
  const file = path.join(root, '.hg', 'hgrc');
  if (!fs.existsSync(file)) return false;
  const before = fs.readFileSync(file, 'utf-8');
  const after = withoutHgHook(before);
  if (after !== before) fs.writeFileSync(file, after);
  return after !== before;
}

/** The command that runs this CLI, as absolute paths (node + entry script). */
export function originCommandForHook(): string[] {
  return [process.execPath, path.resolve(process.argv[1] || '')];
}
