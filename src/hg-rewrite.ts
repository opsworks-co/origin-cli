// OR-71: carry a Mercurial changeset's attribution record across history
// rewrites — amend, rebase (also `pull --rebase`), histedit, graft, and evolve
// operations through obsolescence markers.
//
// A rewrite gives the changeset a new node; its record stays on the old one.
// As OR-11 does for Git (history-rewrite.ts), the new changeset gets a
// commit-level copy of the predecessors' contribution identity, published to
// Origin like a record from the commit hook. The old record is left as it is
// (Origin has no delete, and the local journal is never cleaned here).
//
// Where the predecessor's record comes from: the local journal
// (hg-record-journal.ts) — Origin does not hand records back to this CLI. A
// rewrite in another clone is out of scope (OR-71 D5).
//
// Run by `[hooks] txnclose.origin = … hooks hg-rewrite` for the transactions
// in hg-rewrite-txn.ts, and by `[hooks] post-graft.origin` for a graft (R1).
// The commit hook carries nothing: it only refuses to give a rewritten
// changeset to a live session.
import { spawnSync } from 'child_process';
import { validateFull, ATTRIBUTION_RECORD_SCHEMA_VERSION } from './attribution-record.js';
import { ATTRIBUTION_RECORD_PRODUCER } from './attribution-note.js';
import { carryCommitLevelContributions } from './history-rewrite.js';
import { findHgRoot, hgEnv, hgRequiresArgs, parseHgExtras, hgSourcesFromExtras, HG_REWRITE_SOURCE_EXTRAS, HG_GRAFT_SOURCE_EXTRA } from './hg-attribution.js';
import type { HgRecordJournal } from './hg-record-journal.js';
import { hgRewriteTrigger } from './hg-rewrite-txn.js';

const HG_NODE = /^[0-9a-f]{40}$/;
/** At most this many rewritten changesets are looked at per transaction (the newest). */
export const MAX_REWRITE_CANDIDATES = 200;

// ── the carry rule ────────────────────────────────────────────────

export type CarryResult =
  | { record: Record<string, any> }
  | { reason: 'no-source-record' | 'conflicting-identity' | 'multi-session-fold' | 'no-session' | 'invalid'; detail?: string };

/**
 * The commit-level record `target` gets from its predecessors' records. Only
 * the contribution identity is carried (evidence, agent, model, actor,
 * session id; `started_at`/`reference_uri` when every copy agrees) — the rules
 * of OR-11's `rebuildRewrittenNote`, shared through
 * `carryCommitLevelContributions`. Origin takes exactly one session per
 * record, so predecessors from two sessions (a fold) carry nothing (OR-71 D3).
 * A source whose record is not a valid hg record of that very node is ignored.
 */
export function carryHgRecord(
  sources: ReadonlyArray<{ id: string; record: Record<string, any> | null }>,
  target: string,
  opts: { recordedAt: Date; producerVersion: string },
): CarryResult {
  const usable = sources.filter((s): s is { id: string; record: Record<string, any> } => {
    if (!s.record) return false;
    if (!validateFull(s.record).ok) return false;
    return s.record.revision?.vcs === 'hg' && s.record.revision?.id === s.id;
  });
  if (usable.length === 0) return { reason: 'no-source-record' };
  const carried = carryCommitLevelContributions(usable);
  if (carried.conflicts > 0) return { reason: 'conflicting-identity', detail: carried.warnings[0]?.detail };
  if (carried.contributions.length > 1) return { reason: 'multi-session-fold', detail: `${carried.contributions.length} contributions` };
  const only = carried.contributions[0];
  if (!only || typeof only.session?.id !== 'string') return { reason: 'no-session' };
  const record = {
    schema_version: ATTRIBUTION_RECORD_SCHEMA_VERSION,
    revision: { vcs: 'hg', id: target },
    attribution_level: 'commit',
    recorded_at: opts.recordedAt.toISOString(),
    producer: { name: ATTRIBUTION_RECORD_PRODUCER, version: opts.producerVersion },
    contributions: [only],
  };
  const checked = validateFull(record);
  if (!checked.ok) {
    const first = checked.schemaErrors[0]
      ? `${checked.schemaErrors[0].instancePath || '/'} ${checked.schemaErrors[0].message}`
      : `${checked.semanticErrors[0]?.rule} ${checked.semanticErrors[0]?.message}`;
    return { reason: 'invalid', detail: first };
  }
  return { record };
}

// ── publishing one carried record ─────────────────────────────────

export interface HgCarryDeps {
  defaultPath: (hgRoot: string) => string | null;
  cliVersion: () => string;
  publish: (payload: Record<string, unknown>) => Promise<unknown>;
  isRetriable: (err: unknown) => boolean;
  enqueue: (sessionId: string, payload: Record<string, unknown>, err: unknown) => void;
  log: (event: string, message: string, data?: unknown) => void;
  now: () => Date;
  journal: HgRecordJournal;
}

/**
 * Carry the records of `sourceNodes` to `node` and publish the result, the
 * way `runHgCommitHook` publishes (same payload, queue, no top-level
 * `sessionId`). Returns `carried`, `queued`, `already-carried`, `refused`,
 * `no-remote` or the carry rule's reason. Throws nothing it can catch.
 */
export async function carryHgChangeset(deps: HgCarryDeps, root: string, node: string, sourceNodes: readonly string[]): Promise<string> {
  if (!HG_NODE.test(node)) return 'no-node';
  if (deps.journal.read(root, node)) return 'already-carried';
  const sources = [...new Set(sourceNodes)].filter((s) => HG_NODE.test(s) && s !== node)
    .map((id) => ({ id, record: deps.journal.read(root, id) }));
  const built = carryHgRecord(sources, node, { recordedAt: deps.now(), producerVersion: deps.cliVersion() });
  if (!('record' in built)) {
    deps.log('hg-rewrite', built.reason, { node, sources: sources.map((s) => s.id), detail: built.detail });
    return built.reason;
  }
  const repoUrl = deps.defaultPath(root);
  if (!repoUrl) return 'no-remote';
  const record = built.record;
  const sessionId: string = record.contributions[0].session.id;
  const payload = { repoUrl, vcs: 'hg', revisionId: node, record, clientCapturedAt: deps.now().toISOString() };
  try {
    await deps.publish(payload);
  } catch (err) {
    if (!deps.isRetriable(err)) {
      // 403: the record names a session of another user. Not retried.
      deps.log('hg-rewrite', 'publish refused', { node, status: (err as any)?.status });
      return 'refused';
    }
    deps.enqueue(sessionId, payload, err);
    deps.journal.write(root, node, record);
    return 'queued';
  }
  deps.journal.write(root, node, record);
  deps.log('hg-rewrite', 'carried', { node, sessionId, from: sources.filter((s) => s.record).map((s) => s.id) });
  return 'carried';
}

// ── which changesets a transaction rewrote ────────────────────────

export interface HgRewriteCandidate {
  node: string;
  /** Predecessor nodes: the rewrite extras' values and, with obsmarkers, the closest predecessors. */
  sources: string[];
}

function hg(root: string, args: string[]): string | null {
  const r = spawnSync('hg', ['--noninteractive', '--hidden', ...hgRequiresArgs(root), ...args], {
    cwd: root, env: hgEnv(), encoding: 'utf-8', timeout: 60_000, shell: false,
  });
  return r.error || r.status !== 0 ? null : (r.stdout || '');
}

const idSet = (nodes: readonly string[]) => nodes.map((n) => `id('${n}')`).join(' + ');

/**
 * E1-3: drop the candidates that descend from a source — a temporary revision
 * a rewrite writes on top of the changeset it rewrites (histedit's
 * fold-temp-revision). Mercurial runs `txnclose` hooks after the command's
 * lock is released, so on hg 7.2 the strip has already removed it without
 * obsmarkers, and with obsmarkers it is obsolete; the rule stays as a guard.
 */
export function dropSourceDescendants(candidates: HgRewriteCandidate[], descendantsOfSources: ReadonlySet<string>): HgRewriteCandidate[] {
  return candidates.filter((c) => !descendantsOfSources.has(c.node));
}

export type HgRewriteMode = 'rewrite' | 'graft';

/**
 * Draft, visible changesets that a rewrite wrote: those with a rewrite extra
 * (amend_source, rebase_source, histedit_source — core hg, with or without
 * evolve) and, with obsmarkers, every successor of an obsolete changeset
 * (evolve's fold, split, metaedit…). In `graft` mode (post-graft, R1): those
 * with the graft extra `source`, which is their only source. Null when hg
 * cannot say.
 */
export function hgRewriteCandidates(root: string, mode: HgRewriteMode = 'rewrite'): HgRewriteCandidate[] | null {
  if (mode === 'graft') return hgGraftCandidates(root);
  const extrasRevset = HG_REWRITE_SOURCE_EXTRAS.map((k) => `extra(${k})`).join(' or ');
  const revset = `last(draft() - obsolete() and (${extrasRevset} or successors(obsolete())), ${MAX_REWRITE_CANDIDATES})`;
  const out = hg(root, ['log', '-r', revset, '-T', '{node}\\t{join(extras, "\\x1f")}\\t{join(predecessors % "{node}", " ")}\\n']);
  if (out === null) return null;
  const candidates: HgRewriteCandidate[] = [];
  for (const line of out.split('\n')) {
    const [node, extras = '', preds = ''] = line.split('\t');
    if (!HG_NODE.test(node || '')) continue;
    const sources = new Set(hgSourcesFromExtras(parseHgExtras(extras), HG_REWRITE_SOURCE_EXTRAS));
    for (const p of preds.split(' ')) if (HG_NODE.test(p)) sources.add(p);
    sources.delete(node);
    if (sources.size > 0) candidates.push({ node, sources: [...sources] });
  }
  const allSources = [...new Set(candidates.flatMap((c) => c.sources))];
  if (candidates.length === 0 || allSources.length === 0) return candidates;
  const desc = hg(root, ['log', '-r', `(${idSet(candidates.map((c) => c.node))}) and descendants(${idSet(allSources)})`, '-T', '{node}\\n']);
  if (desc === null) return null;
  return dropSourceDescendants(candidates, new Set(desc.split('\n').filter((n) => HG_NODE.test(n))));
}

function hgGraftCandidates(root: string): HgRewriteCandidate[] | null {
  const revset = `last(draft() - obsolete() and extra(${HG_GRAFT_SOURCE_EXTRA}), ${MAX_REWRITE_CANDIDATES})`;
  const out = hg(root, ['log', '-r', revset, '-T', '{node}\\t{join(extras, "\\x1f")}\\n']);
  if (out === null) return null;
  const candidates: HgRewriteCandidate[] = [];
  for (const line of out.split('\n')) {
    const [node, extras = ''] = line.split('\t');
    if (!HG_NODE.test(node || '')) continue;
    const sources = hgSourcesFromExtras(parseHgExtras(extras), [HG_GRAFT_SOURCE_EXTRA]).filter((s) => s !== node);
    if (sources.length > 0) candidates.push({ node, sources });
  }
  return candidates;
}

// ── the `txnclose` / `post-graft` hook ────────────────────────────

export interface HgRewriteDeps extends HgCarryDeps {
  env: NodeJS.ProcessEnv;
  cwd: string;
  loggedIn: () => boolean;
  drain: () => Promise<unknown>;
  /** Default `hgRewriteCandidates`. */
  candidates?: (hgRoot: string, mode: HgRewriteMode) => HgRewriteCandidate[] | null;
}

/**
 * `origin hooks hg-rewrite`, run by `[hooks] txnclose.origin` after every
 * transaction and by `[hooks] post-graft.origin` after `hg graft`. Only
 * amend/rebase/cleanup and post-graft are looked at; a candidate with a record
 * in the journal is skipped, so the several transactions of one command (and
 * a `graft --continue` after an interrupted graft) carry each changeset once
 * (E1-4). Never throws, never writes to
 * stdout; returns what it did (`<outcome>=<count>` pairs), for tests and the
 * debug log.
 */
export async function runHgRewriteHook(deps: HgRewriteDeps): Promise<string> {
  try {
    const txn = hgRewriteTrigger(deps.env);
    if (!txn) return 'not-rewrite-txn';
    if (!deps.loggedIn()) return 'not-logged-in';
    const root = findHgRoot(deps.cwd);
    if (!root) return 'not-hg';
    const candidates = (deps.candidates ?? hgRewriteCandidates)(root, txn === 'post-graft' ? 'graft' : 'rewrite');
    if (candidates === null) {
      deps.log('hg-rewrite', 'read failure', { txn });
      return 'read-failure';
    }
    const counts = new Map<string, number>();
    for (const c of candidates) {
      let outcome: string;
      try { outcome = await carryHgChangeset(deps, root, c.node, c.sources); } catch { outcome = 'error'; }
      counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
    }
    if (counts.has('carried')) await deps.drain().catch(() => undefined);
    const summary = [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${k}=${n}`).join(' ') || 'no-candidates';
    deps.log('hg-rewrite', 'done', { txn, summary });
    return summary;
  } catch (err) {
    try { deps.log('hg-rewrite', 'hook error', { message: (err as Error)?.message }); } catch { /* never */ }
    return 'error';
  }
}
