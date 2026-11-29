// OR-52: Subversion attribution — capture at `svn commit`, publish to Origin,
// and read back through `origin export --format=json <range>` in a server-side
// (FSFS) repository.
//
// Subversion is centralised: there is no local commit a hook could see before
// it is published. The revision number exists only once the server has taken
// the commit, and `svn commit` prints it. So capture happens in the agent's
// own tool hooks: pre-tool-use notes that the shell call is a `svn commit`
// (a claim, kept as a small file — never in the session state), post-tool-use
// reads "Committed revision N." off the call's output and publishes the
// canonical v1 record of revision N. The hook runs for the very session that
// committed, so no session is guessed. Nothing is installed into the working
// copy, and nothing here touches Git or Mercurial.
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readRecord } from './attribution-record.js';
import { buildAttributionRecordForCommit, sessionPromptCount, type LineClaimDecisions, type RevisionDiffStats } from './attribution-note.js';
import { AttributionExportError, type AttributionExport, validateExportRange } from './attribution-export.js';
import { COMMIT_COMMAND_TTL_MS, shellCommandParts } from './commit-command-in-flight.js';
import { MAX_LOOKUP_REVISIONS, READ_API_URL_ENV, READ_GRANT_ENV, fetchRevisionRecords, grantRepoId, readGrantContext, type FetchLike } from './hg-attribution.js';
import { isShellTool, shellCommandText } from './shell-write-capture.js';

const SVN_TIMEOUT_MS = 10_000;
const LOOKUP_TIMEOUT_MS = 30_000;
/** A revision number as the v1 contract writes it: decimal, no leading zeros, from 1. */
export const SVN_REVISION = /^[1-9][0-9]{0,9}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ── which shell commands commit ───────────────────────────────────

// Options of `svn` (global and `commit`) that take the NEXT word as their value.
const SVN_OPTS_WITH_VALUE = new Set([
  '-m', '--message', '-F', '--file', '--username', '--password', '--config-dir', '--config-option',
  '--depth', '--targets', '--cl', '--changelist', '--with-revprop', '--encoding', '--editor-cmd',
]);
const SVN_COMMIT_VERBS = new Set(['commit', 'ci']);

/** One `svn commit` in a command line: where the shell was, and the paths it names. */
export interface SvnCommitInvocation {
  /** The shell's directory when it runs, after any `cd` before it on the line. */
  cwd: string;
  /** The PATH arguments, resolved against `cwd`. */
  targets: string[];
  /** `-q` / `--quiet`: svn prints no "Committed revision N." line. */
  quiet?: true;
  /**
   * When the output may not name the revision (quiet, or a non-English
   * locale): the paths probed with `svn info -R` and the highest working
   * revision there BEFORE the commit. See captureSvnCommit.
   */
  probeTargets?: string[];
  preMaxRevision?: number;
}

function svnCommitArgs(args: string[]): { targets: string[]; quiet: boolean } | null {
  let verb: string | undefined;
  let quiet = false;
  const targets: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { if (verb) targets.push(...args.slice(i + 1)); break; }
    if (a === '-q' || a === '--quiet') { quiet = true; continue; }
    if (a.startsWith('-')) { if (SVN_OPTS_WITH_VALUE.has(a)) i++; continue; }
    if (verb === undefined) { verb = a; continue; }
    targets.push(a);
  }
  return verb !== undefined && SVN_COMMIT_VERBS.has(verb) ? { targets, quiet } : null;
}

function scan(command: string, startDir: string, depth: number, out: SvnCommitInvocation[]): string {
  const { words, program, SEP, WRAPPERS, SHELLS } = shellCommandParts;
  let dir = startDir;
  let cmd: string[] = [];
  const check = (): void => {
    let i = 0;
    for (;;) {
      while (i < cmd.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd[i])) i++; // LC_ALL=C svn …
      const prog = cmd[i] === undefined ? '' : program(cmd[i]);
      if (!WRAPPERS.has(prog)) break;
      i++;
      while (i < cmd.length && (cmd[i].startsWith('-') || /^\d+[smhd]?$/.test(cmd[i]))) i++;
    }
    if (i >= cmd.length) return;
    const prog = program(cmd[i]);
    const args = cmd.slice(i + 1);
    if (prog === 'cd' || prog === 'pushd') {
      const to = args.find((a) => !a.startsWith('-'));
      dir = to === undefined ? os.homedir() : path.resolve(dir, to.replace(/^~(?=$|\/)/, os.homedir()));
      return;
    }
    if (prog === 'svn') {
      const parsed = svnCommitArgs(args);
      if (parsed) {
        out.push({ cwd: dir, targets: parsed.targets.map((t) => path.resolve(dir, t)), ...(parsed.quiet ? { quiet: true as const } : {}) });
      }
      return;
    }
    // `bash -lc "svn commit …"` — the script is the word after the -c flag.
    if (SHELLS.has(prog) && depth < 3) {
      for (let j = 0; j < args.length; j++) {
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[j])) { if (args[j + 1]) scan(args[j + 1], dir, depth + 1, out); return; }
        if (!args[j].startsWith('-')) return;
      }
    }
  };
  for (const w of words(command)) {
    if (w === SEP) { check(); cmd = []; continue; }
    cmd.push(w);
  }
  check();
  return dir;
}

/**
 * Every `svn commit` / `svn ci` the command line runs, in order. Read as shell
 * words (the Git rule's splitter): `cd X && svn ci`, `/usr/bin/svn commit`,
 * `bash -c "svn commit …"` count; `svn status`, `svn log -m x`, `svn help
 * commit` and `echo "svn commit"` do not. Nothing is run.
 */
export function svnCommitInvocations(command: string, cwd: string): SvnCommitInvocation[] {
  if (!command || typeof command !== 'string') return [];
  const out: SvnCommitInvocation[] = [];
  scan(command, path.resolve(cwd || '/'), 0, out);
  return out;
}

/** Does this shell command run `svn commit`? Separate from the Git rule (commandMakesCommit). */
export function commandMakesSvnCommit(command: string): boolean {
  return svnCommitInvocations(command, '/').length > 0;
}

/**
 * The revision `svn commit` reported, from its output — only when exactly one
 * "Committed revision N." line is there. None: nothing was committed (an
 * empty commit prints nothing), the commit failed, or svn spoke another
 * language. Several: one command made several commits, and v1 does not guess
 * which edits went into which.
 */
export function parseCommittedRevision(output: string): { revision: string | null; matches: number } {
  const all = [...String(output || '').matchAll(/^Committed revision (\d+)\.\r?$/gm)].map((m) => m[1]);
  if (all.length !== 1) return { revision: null, matches: all.length };
  return { revision: SVN_REVISION.test(all[0]) ? all[0] : null, matches: 1 };
}

/** The text a tool call printed, across the shapes agents report it in. */
export function toolOutputText(input: Record<string, any>): string {
  const res = input?.tool_response ?? input?.toolResponse;
  if (typeof res === 'string') return res;
  if (!res || typeof res !== 'object') return '';
  const parts: string[] = [];
  for (const k of ['stdout', 'output', 'content', 'llmContent', 'returnDisplay']) {
    if (typeof res[k] === 'string') parts.push(res[k]);
  }
  return parts.join('\n');
}

// ── the working copy ──────────────────────────────────────────────

export interface SvnWcInfo {
  /** The working copy's root directory. */
  wcRoot: string;
  /** The repository root URL (`repos-root-url`), not the checked-out subdirectory's. */
  reposRootUrl: string;
  /** The repository UUID, lower-case. */
  reposUuid: string;
}

/** The C locale, no prompts: what this module parses must not change with the user's language. */
export function svnEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' };
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function xmlText(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return m ? m[1].replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => XML_ENTITIES[e]).trim() : null;
}

/**
 * `svn info` of a path in a working copy — local, no network. Null when it is
 * not in a working copy or svn is not installed.
 */
export function svnWorkingCopyInfo(target: string): SvnWcInfo | null {
  const r = spawnSync('svn', ['info', '--xml', '--non-interactive', '--', target], {
    env: svnEnv(), encoding: 'utf-8', timeout: SVN_TIMEOUT_MS, shell: false, windowsHide: true,
  });
  if (r.error || r.status !== 0 || !r.stdout) return null;
  const wcRoot = xmlText(r.stdout, 'wcroot-abspath');
  const reposRootUrl = xmlText(r.stdout, 'root');
  const reposUuid = (xmlText(r.stdout, 'uuid') || '').toLowerCase();
  if (!wcRoot || !reposRootUrl || !UUID.test(reposUuid)) return null;
  return { wcRoot, reposRootUrl, reposUuid };
}

/**
 * The repository path a working copy's root is checked out from, as a record
 * path prefix: `^/trunk` → `trunk/`, `^/` → ''. Local, no network. Null when
 * it cannot be read: the caller then writes no line claims (D4, never a guess).
 */
export function svnWcRepoPrefix(wcRoot: string): string | null {
  const r = spawnSync('svn', ['info', '--show-item', 'relative-url', '--non-interactive', '--', wcRoot], {
    env: svnEnv(), encoding: 'utf-8', timeout: SVN_TIMEOUT_MS, shell: false, windowsHide: true,
  });
  if (r.error || r.status !== 0) return null;
  const rel = (r.stdout || '').trim();
  if (!rel.startsWith('^/')) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(rel.slice(2)).replace(/\/+$/, ''); } catch { return null; }
  if (decoded.split('/').some((s) => s === '.' || s === '..') || decoded.includes('\0')) return null;
  return decoded ? `${decoded}/` : '';
}

/** The highest working revision under `targets` (`svn info -R`), or null. Local, no network. */
export type SvnRevisionProbe = (targets: string[]) => number | null;

export const svnMaxWorkingRevision: SvnRevisionProbe = (targets) => {
  if (targets.length === 0) return null;
  const r = spawnSync('svn', ['info', '--xml', '-R', '--non-interactive', '--', ...targets], {
    env: svnEnv(), encoding: 'utf-8', timeout: SVN_TIMEOUT_MS, shell: false, windowsHide: true, maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error || r.status !== 0 || !r.stdout) return null;
  let max: number | null = null;
  for (const m of r.stdout.matchAll(/<entry\b[^>]*?\brevision="(\d+)"/g)) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && (max === null || n > max)) max = n;
  }
  return max;
};

/**
 * Might `svn` print something other than English here? The hook's locale:
 * the first set of LC_ALL, LC_MESSAGES, LANG; unset, C, POSIX or en* is English.
 */
export function svnOutputMayBeTranslated(env: NodeJS.ProcessEnv = process.env): boolean {
  const locale = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find((v) => typeof v === 'string' && v.trim() !== '')?.trim();
  if (!locale) return false;
  return !/^(C|POSIX)([._@]|$)/.test(locale) && !/^en([_.@-]|$)/i.test(locale);
}

// ── the claim between pre- and post-tool-use ──────────────────────

/** A `svn commit` this session's shell call is running. One file per call. */
export interface SvnCommitClaim {
  at: string;
  sessionKey: string;
  toolCallId?: string;
  invocations: SvnCommitInvocation[];
}

export function svnClaimDir(): string {
  return path.join(os.homedir(), '.origin', 'svn-commit-claims');
}

function claimFile(dir: string, sessionKey: string, toolCallId: string | undefined): string {
  const h = crypto.createHash('sha256').update(`${sessionKey}\u0000${toolCallId || ''}`).digest('hex').slice(0, 32);
  return path.join(dir, `${h}.json`);
}

/** Record the claim. Claims older than the TTL are dropped on the way (a call that never reported back). */
export function writeSvnCommitClaim(dir: string, claim: SvnCommitClaim, now = Date.now()): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try {
      if (now - fs.statSync(path.join(dir, f)).mtimeMs > COMMIT_COMMAND_TTL_MS) fs.unlinkSync(path.join(dir, f));
    } catch { /* raced */ }
  }
  fs.writeFileSync(claimFile(dir, claim.sessionKey, claim.toolCallId), JSON.stringify(claim), { mode: 0o600 });
}

/** Take (read and remove) this call's claim, or null — none, someone else's, or older than the TTL. */
export function takeSvnCommitClaim(dir: string, sessionKey: string, toolCallId: string | undefined, now = Date.now()): SvnCommitClaim | null {
  const file = claimFile(dir, sessionKey, toolCallId);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  try { fs.unlinkSync(file); } catch { /* raced: still ours to read */ }
  try {
    const claim = JSON.parse(raw) as SvnCommitClaim;
    const at = Date.parse(claim?.at);
    if (claim?.sessionKey !== sessionKey || !Number.isFinite(at) || now - at > COMMIT_COMMAND_TTL_MS || at - now > 60_000) return null;
    if (!Array.isArray(claim.invocations) || claim.invocations.length === 0) return null;
    return claim;
  } catch {
    return null;
  }
}

// ── capture ───────────────────────────────────────────────────────

export interface SvnCaptureSession {
  sessionId: string;
  syncedSessionId?: string;
  agentSlug?: string;
  model?: string;
  startedAt?: string;
  /** OR-108: the session's prompts so far, for `session.prompt_count`. */
  prompts?: unknown[];
  promptIndexBase?: number;
}

export interface SvnCaptureDeps {
  loggedIn: () => boolean;
  wcInfo: (target: string) => SvnWcInfo | null;
  /** The `svn info -R` probe; svnMaxWorkingRevision when unset. */
  maxRevision?: SvnRevisionProbe;
  cliVersion: () => string;
  publish: (payload: Record<string, unknown>) => Promise<unknown>;
  isRetriable: (err: unknown) => boolean;
  enqueue: (sessionId: string, payload: Record<string, unknown>, err: unknown) => void;
  drain: () => Promise<unknown>;
  log: (event: string, message: string, data?: unknown) => void;
  now: () => Date;
  /**
   * OR-70: attest this call's turn for `revision` and project its line claims
   * (vcs-line-claims.ts). Absent, or anything it throws: commit-level.
   */
  lineClaims?: (revision: string, wc: SvnWcInfo) => LineClaimDecisions | undefined | Promise<LineClaimDecisions | undefined>;
  /** OR-108 (D2): the revision's own line counts. Absent, or anything it throws: none. */
  diffStats?: (revision: string, wc: SvnWcInfo) => RevisionDiffStats | null | undefined | Promise<RevisionDiffStats | null | undefined>;
}

/**
 * Publish the record of the revision a `svn commit` tool call made. Run from
 * post-tool-use with that call's claim and output. Never throws and never
 * writes to stdout; returns what it did, for tests and the debug log.
 */
export async function captureSvnCommit(
  claim: SvnCommitClaim,
  output: string,
  failed: boolean,
  session: SvnCaptureSession,
  deps: SvnCaptureDeps,
): Promise<string> {
  try {
    if (failed) return 'failed-call';
    if (claim.invocations.length !== 1) {
      deps.log('svn-commit', 'several svn commits in one call — not attributed', { invocations: claim.invocations.length });
      return 'several-commits';
    }
    if (!deps.loggedIn()) return 'not-logged-in';
    const inv = claim.invocations[0];
    const parsed = parseCommittedRevision(output);
    let revision = parsed.revision;
    if (parsed.matches > 1) {
      deps.log('svn-commit', 'several revisions in one call — not attributed', { matches: parsed.matches });
      return 'several-revisions';
    }
    // `svn commit -q`, or svn in another language: no line to read. The
    // commit raised the working revision of what it committed to N, and the
    // working copy cannot hold a revision newer than that without an update,
    // so a new maximum above the one before the call IS N. The same maximum
    // means nothing was committed.
    if (!revision && parsed.matches === 0 && Number.isSafeInteger(inv.preMaxRevision) && inv.probeTargets?.length) {
      const after = (deps.maxRevision ?? svnMaxWorkingRevision)(inv.probeTargets);
      if (after !== null && after > (inv.preMaxRevision as number) && SVN_REVISION.test(String(after))) {
        revision = String(after);
        deps.log('svn-commit', 'revision read from the working copy', { quiet: !!inv.quiet });
      }
    }
    if (!revision) return 'no-revision';
    let wc: SvnWcInfo | null = null;
    for (const target of [...inv.targets, inv.cwd]) {
      wc = deps.wcInfo(target);
      if (wc) break;
    }
    if (!wc) return 'not-svn';
    const sessionId = session.syncedSessionId || session.sessionId;
    let lineClaims: LineClaimDecisions | undefined;
    try { lineClaims = await deps.lineClaims?.(revision, wc); } catch { lineClaims = undefined; }
    let diffStats: RevisionDiffStats | null | undefined;
    try { diffStats = await deps.diffStats?.(revision, wc); } catch { diffStats = undefined; }
    const built = buildAttributionRecordForCommit(revision, {
      sessionId, agentId: session.agentSlug, modelId: session.model, sessionStartedAt: session.startedAt,
      promptCount: sessionPromptCount(session),
      ...(diffStats && { diffStatsBySha: { [revision]: diffStats } }),
      ...(lineClaims && { lineClaims }),
    } as any, { recordedAt: deps.now(), producerVersion: deps.cliVersion(), vcs: 'svn' });
    if (!('record' in built) || !built.record) {
      deps.log('svn-commit', 'no record', { reason: (built as any).reason });
      return 'no-record';
    }
    // No `sessionId` key at the top: an older CLI replaying an unknown queue
    // kind must not be able to read this payload as a session end.
    const payload = {
      repoUrl: wc.reposRootUrl, vcs: 'svn', revisionId: revision, repoUuid: wc.reposUuid,
      record: built.record, clientCapturedAt: deps.now().toISOString(),
    };
    try {
      await deps.publish(payload);
    } catch (err) {
      if (!deps.isRetriable(err)) {
        deps.log('svn-commit', 'publish refused', { status: (err as any)?.status });
        return 'refused';
      }
      deps.enqueue(sessionId, payload, err);
      return 'queued';
    }
    await deps.drain().catch(() => undefined);
    return 'published';
  } catch (err) {
    try { deps.log('svn-commit', 'capture error', { message: (err as Error)?.message }); } catch { /* never */ }
    return 'error';
  }
}

// ── the two tool-hook halves ──────────────────────────────────────

function toolCallIdOf(input: Record<string, any>): string | undefined {
  const id = input?.tool_call_id || input?.tool_use_id;
  return id ? String(id) : undefined;
}

/**
 * pre-tool-use: when this shell call runs `svn commit`, write its claim.
 * Returns how many commits the call runs (0: not a svn commit). No network.
 */
export function noteSvnCommitFromHook(
  sessionKey: string | undefined,
  input: Record<string, any>,
  opts: {
    claimDir: string;
    now?: Date;
    env?: NodeJS.ProcessEnv;
    maxRevision?: SvnRevisionProbe;
    wcInfo?: (target: string) => SvnWcInfo | null;
  },
): number {
  if (!sessionKey || !isShellTool(input?.tool_name || '')) return 0;
  const command = shellCommandText(input.tool_input || {});
  if (!/\bsvn\b/.test(command)) return 0;
  const invocations = svnCommitInvocations(command, input.cwd || process.cwd());
  if (invocations.length === 0) return 0;
  // Only when the output may not name the revision: an English `svn commit`
  // without -q prints it, and costs no `svn info -R` here.
  const translated = svnOutputMayBeTranslated(opts.env ?? process.env);
  if (invocations.length === 1) {
    for (const inv of invocations) {
      if (!inv.quiet && !translated) continue;
      try {
        const probeTargets = inv.targets.length > 0
          ? inv.targets
          : [(opts.wcInfo ?? svnWorkingCopyInfo)(inv.cwd)?.wcRoot].filter((t): t is string => !!t);
        const before = probeTargets.length ? (opts.maxRevision ?? svnMaxWorkingRevision)(probeTargets) : null;
        if (before !== null && Number.isSafeInteger(before)) {
          inv.probeTargets = probeTargets;
          inv.preMaxRevision = before;
        }
      } catch { /* no probe: the fallback just does not run */ }
    }
  }
  const toolCallId = toolCallIdOf(input);
  const now = opts.now ?? new Date();
  writeSvnCommitClaim(opts.claimDir, {
    at: now.toISOString(), sessionKey, ...(toolCallId ? { toolCallId } : {}), invocations,
  }, now.getTime());
  return invocations.length;
}

/**
 * post-tool-use (or its failure event): take this call's claim and, for a
 * call that succeeded, publish the revision it made. Null when the call
 * announced no svn commit; otherwise what captureSvnCommit did.
 */
export async function settleSvnCommitFromHook(
  session: SvnCaptureSession,
  input: Record<string, any>,
  failed: boolean,
  deps: SvnCaptureDeps & { claimDir: string },
): Promise<string | null> {
  if (!session?.sessionId) return null;
  const claim = takeSvnCommitClaim(deps.claimDir, session.sessionId, toolCallIdOf(input), deps.now().getTime());
  if (!claim) return null;
  return captureSvnCommit(claim, toolOutputText(input), failed, session, deps);
}

// ── export: a server-side (FSFS) repository ───────────────────────

/**
 * Is `dir` a Subversion repository on the server (not a working copy)? FSFS
 * keeps `format`, `db/current` (the youngest revision) and `db/uuid`; no
 * `svn` binary is needed to read them.
 */
export function isSvnServerRepo(dir: string): boolean {
  try {
    return fs.statSync(path.join(dir, 'format')).isFile()
      && fs.statSync(path.join(dir, 'db', 'current')).isFile()
      && fs.statSync(path.join(dir, 'db', 'uuid')).isFile()
      && !fs.existsSync(path.join(dir, '.git'))
      && !fs.existsSync(path.join(dir, '.hg'));
  } catch {
    return false;
  }
}

/** The root of the Subversion working copy `cwd` is in (a `.svn` directory), or null — also null inside Git or Mercurial. */
export function findSvnWorkingCopy(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, '.hg'))) return null;
    try {
      if (fs.statSync(path.join(dir, '.svn')).isDirectory()) return dir;
    } catch { /* not here */ }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** The youngest revision and the UUID of a server-side repository. */
export function readSvnServerRepo(dir: string): { youngest: number; uuid: string } {
  let current: string;
  let uuidText: string;
  try {
    current = fs.readFileSync(path.join(dir, 'db', 'current'), 'utf-8');
    uuidText = fs.readFileSync(path.join(dir, 'db', 'uuid'), 'utf-8');
  } catch (err: any) {
    throw new AttributionExportError('git', `could not read the Subversion repository: ${err?.message ?? err}`);
  }
  const youngest = Number((current.trim().split(/\s+/)[0]) || NaN);
  const uuid = (uuidText.split('\n')[0] || '').trim().toLowerCase();
  if (!Number.isSafeInteger(youngest) || youngest < 0 || !UUID.test(uuid)) {
    throw new AttributionExportError('git', 'the Subversion repository has no readable db/current or db/uuid.');
  }
  return { youngest, uuid };
}

/** One side of a range as a revision number: `N`, `N^` = N−1, `N~k` = N−k. Below 0 stays 0. */
function svnSide(side: string, range: string, youngest: number): number {
  const m = /^(0|[1-9][0-9]{0,9})((?:[\^~][0-9]*)*)$/.exec(side);
  if (!m) {
    throw new AttributionExportError('usage', `Unsupported range "${range}": a Subversion revision is a number (HEAD and names are not supported).`);
  }
  const base = Number(m[1]);
  if (base > youngest) {
    throw new AttributionExportError('usage', `Revision ${base} does not exist: the repository's youngest revision is ${youngest}.`);
  }
  let rev = base;
  for (const op of m[2].match(/[\^~][0-9]*/g) || []) {
    const n = op.length > 1 ? Number(op.slice(1)) : 1;
    // A revision has one parent: `^2` names nothing in Subversion.
    if (op[0] === '^' && n > 1) throw new AttributionExportError('usage', `Unsupported range "${range}": a Subversion revision has one parent.`);
    rev -= n;
  }
  return Math.max(rev, 0);
}

/**
 * The revisions of a validated range, oldest first, with Git's meaning on a
 * linear history: `X` → 1..X, `A..B` → (A, B], `A...B` the same. Pure.
 */
export function svnRangeRevisions(range: string, youngest: number): string[] {
  validateExportRange(range);
  const sym = /\.{3}/.test(range) ? '...' : /\.{2}/.test(range) ? '..' : null;
  let low = 0;
  let high: number;
  if (!sym) {
    high = svnSide(range, range, youngest);
  } else {
    const [a, b] = range.split(sym);
    if (!a || !b) throw new AttributionExportError('usage', `Unsupported range "${range}": both sides are required.`);
    low = svnSide(a, range, youngest);
    high = svnSide(b, range, youngest);
  }
  if (high <= low) return [];
  if (high - low > MAX_LOOKUP_REVISIONS) {
    throw new AttributionExportError('usage', `The range has ${high - low} revisions; at most ${MAX_LOOKUP_REVISIONS} can be read at once.`);
  }
  const out: string[] = [];
  for (let r = low + 1; r <= high; r++) out.push(String(r));
  return out;
}

/**
 * The canonical v1 records of `range` in a server-side Subversion repository,
 * read from Origin with the RhodeCode host's read grant and the repository's
 * UUID. The same shape and skip rules as the Git and Mercurial exports.
 */
export async function exportSvnAttributionRecords(
  repoPath: string,
  range: string,
  opts: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike; apiUrlFallback?: () => string | undefined } = {},
): Promise<AttributionExport> {
  const env = opts.env ?? process.env;
  validateExportRange(range);
  const ctx = readGrantContext(env, 'Subversion attribution is read through RhodeCode: this repository has no Git notes to export.', opts.apiUrlFallback);

  const { youngest, uuid } = readSvnServerRepo(repoPath);
  const result: AttributionExport = { records: [], skipped: [] };
  const revisions = svnRangeRevisions(range, youngest);
  if (revisions.length === 0) return result;

  const byRevision = await fetchRevisionRecords(ctx, 'svn', revisions, { repoUuid: uuid, fetchImpl: opts.fetchImpl });
  for (const rev of revisions) {
    if (!byRevision.has(rev)) continue;
    const read = readRecord(byRevision.get(rev));
    if (read.status === 'unsupported') {
      result.skipped.push({ sha: rev, reason: 'unsupported', message: `unsupported schema_version ${read.version}` });
    } else if (read.status === 'invalid') {
      result.skipped.push({ sha: rev, reason: 'invalid', message: 'the attribution record fails validation' });
    } else if (read.record.revision?.vcs !== 'svn' || read.record.revision?.id !== rev) {
      result.skipped.push({ sha: rev, reason: 'revision-mismatch', message: 'the attribution record names another revision' });
    } else {
      result.records.push(read.status === 'projected' ? read.record : structuredClone(read.record));
    }
  }
  return result;
}
