// ---------------------------------------------------------------------------
// Origin CLI — `origin export --format=line-claims <revision>` for Mercurial
// and Subversion (OR-70, D5/D6/D8)
// ---------------------------------------------------------------------------
// The same `origin-line-claims/1` document as the Git export
// (attribution-line-claims-export.ts), with `revision: {vcs: 'hg'|'svn', id}`,
// and the same proof: a target line carries a claim only when the VCS's blame
// names a source line, the valid canonical record of exactly that revision
// claims it, and every optimal alignment pins it (reanchorFileClaims — reused,
// never redone here). Every other line is `unresolved`, never "human".
//
// NOT OFFLINE. An hg/svn record lives only in Origin (OR-50), so the export
// makes ONE `revisions:lookup` with the RhodeCode read grant
// (ORIGIN_RHODECODE_READ_GRANT / ORIGIN_RHODECODE_API_URL) for every source
// revision its blames name. No grant or URL is a usage error before anything
// is read; Origin refusing or unreachable fails the whole export
// (`records_unavailable`) — never a document without claims.
//
//   1. anchor     hg: `hg status --change N -m -a` (a merge: the paths that
//                 differ from BOTH parents, like Git's combined diff);
//                 svn (server repository only): the files `svn log -v -r N`
//                 lists as added, modified or replaced
//   2. blame      per file, on its own budget (REANCHOR_BUDGET_MS):
//                 hg — `hg annotate -n -c -l -f -T json` gives revision, line
//                      and path of each line's origin directly;
//                 svn — `svn blame -g --xml` gives only the revision (with
//                      -g, the revision on the branch a merge brought the
//                      line from, and that branch's path), so the
//                      source line comes from the alignment of that revision's
//                      text onto the target (line-alignment.ts); a target line
//                      no optimal alignment pins is `ambiguous_alignment`
//   3. copies     hg and svn blame follow a COPY of a file, Git does not ("a
//                 copy belongs to the commit that made it"). A line whose
//                 origin path is reached through a copy that kept its source
//                 is `copied_origin`; a rename (copy + delete of the source in
//                 the same revision) and a svn directory copy (a branch) are
//                 followed. One history read per file whose origins changed
//                 path: `hg log -r follow(path, N)` / `svn log -v`.
//   4. records    one lookup for every source revision (≤ MAX_LOOKUP_REVISIONS;
//                 more fails every file `too_many_sources`, never "human")
//   5. resolve    reanchorFileClaims; identities and fingerprints from the
//                 same records (`origin-record-fingerprint/1` of the record)
//
// The document carries what the Git one carries and nothing more: no text,
// prompt, session id or author. Nothing is logged here.
// ---------------------------------------------------------------------------

import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import { AttributionExportError } from './attribution-export.js';
import {
  MAX_FILE_LINES,
  ProjectionTimeout,
  checkDeadline,
  createProjectionDeadline,
  gitTimeoutMs,
  isCanonicalRepoPath,
  type ProjectionDeadline,
} from './attribution-line-ranges.js';
import {
  MAX_ALIGNED_SOURCES,
  REANCHOR_BUDGET_MS,
  claimIdentityInRecord,
  linesOf,
  reanchorFileClaims,
  recordSourceOf,
  recordViewReason,
  type BlameOrigin,
  type ContributionIdentity,
  type FileReanchorFailure,
  type FileReanchorResult,
  type ReanchoredLineClaim,
  type SourceRecordView,
} from './attribution-line-reanchor.js';
import {
  LineClaimsExportError,
  MAX_OUTPUT_BYTES,
  byBytes,
  fileEntry,
  lineClaimsDocument,
  parseMaxPaths,
  serializeLineClaims,
  type LineClaimsDocument,
  type LineClaimsExportOptions,
  type LineClaimsFile,
} from './attribution-line-claims-export.js';
import { recordFingerprint } from './attribution-record-fingerprint.js';
import {
  MAX_LOOKUP_REVISIONS,
  fetchRevisionRecords,
  hgEnv,
  hgRequiresArgs,
  readGrantContext,
  type FetchLike,
  type ReadGrantContext,
} from './hg-attribution.js';
import { SVN_REVISION, readSvnServerRepo, svnEnv } from './svn-attribution.js';
import { mandatoryAlignment } from './line-alignment.js';

const HG_NODE = /^[0-9a-f]{40}$/;
const MAX_BUFFER = 64 * 1024 * 1024;
/** Cap of one whole-repository read (anchor paths, verification). */
const READ_CAP_MS = 60_000;

export type LineClaimsVcs = 'hg' | 'svn';

export interface VcsLineClaimsExportOptions extends LineClaimsExportOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  apiUrlFallback?: () => string | undefined;
  /** Test seam: the budget of one file's own work (blame, then alignment). Default REANCHOR_BUDGET_MS. */
  fileBudgetMs?: number;
  /** Test seam: the clock of those budgets. */
  now?: () => number;
  /** Test seam: called before every hg/svn subprocess, with its arguments. */
  beforeRead?: (cmd: 'hg' | 'svn', args: readonly string[]) => void;
}

type BeforeRead = VcsLineClaimsExportOptions['beforeRead'];

// ── process helpers ──────────────────────────────────────────────

class ReadFailed extends Error {}

/** stdout of one hg/svn call; ReadFailed when it fails, ProjectionTimeout when the budget ran out. */
function run(
  cmd: 'hg' | 'svn',
  args: string[],
  opts: { cwd?: string; deadline: ProjectionDeadline | undefined; capMs: number; encoding?: BufferEncoding; beforeRead?: BeforeRead },
): string {
  opts.beforeRead?.(cmd, args);
  checkDeadline(opts.deadline);
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd, env: cmd === 'hg' ? hgEnv() : svnEnv(), encoding: opts.encoding ?? 'utf-8',
    timeout: gitTimeoutMs(opts.deadline, opts.capMs), maxBuffer: MAX_BUFFER, shell: false, windowsHide: true,
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    checkDeadline(opts.deadline);
    throw new ReadFailed(cmd);
  }
  return r.stdout;
}

/** NUL-terminated names, read as bytes, each strict UTF-8 — or the export fails, redacted. */
function decodeNulPaths(raw: string, what: string): string[] {
  const bytes = Buffer.from(raw, 'latin1');
  const bad = () => new LineClaimsExportError('git', `${what} lists a path that is not valid UTF-8.`);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0) throw bad();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) continue;
    if (i === start) throw bad();
    try { out.push(decoder.decode(bytes.subarray(start, i))); } catch { throw bad(); }
    start = i + 1;
  }
  return out;
}

const XML_ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : XML_ENTITY[e]);
}
const attr = (attrs: string, name: string) => {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs);
  return m ? xmlText(m[1]) : undefined;
};

// ── copies ───────────────────────────────────────────────────────

/** One copy a history read saw: `dest` got its content from `source`; `rename` when the source went away in the same revision. */
export interface CopyEvent { dest: string; source: string; rename: boolean }

/**
 * Every name the history of `targetPath` reaches through `events`, and
 * whether a COPY (not a rename) lies between it and the target. A name
 * reached both ways counts as copied: order-independent and fail-closed.
 */
export function namesThroughCopies(targetPath: string, events: readonly CopyEvent[]): Map<string, boolean> {
  const names = new Map<string, boolean>([[targetPath, false]]);
  for (let changed = true; changed;) {
    changed = false;
    for (const e of events) {
      if (!names.has(e.dest)) continue;
      const copied = names.get(e.dest)! || !e.rename;
      const before = names.get(e.source);
      const next = before === undefined ? copied : before || copied;
      if (before !== next) { names.set(e.source, next); changed = true; }
    }
  }
  return names;
}

/** Mark every origin whose path changed and was reached through a copy, or not reached at all. */
function markCopiedOrigins(origins: BlameOrigin[], targetPath: string, names: ReadonlyMap<string, boolean>): void {
  for (const o of origins) {
    if (o.reason !== undefined || o.sourcePath === null || o.sourcePath === targetPath) continue; // path-compare-ok
    if (names.get(o.sourcePath) !== false) o.reason = 'copied_origin';
  }
}

// ── Mercurial ────────────────────────────────────────────────────

/** `hg annotate -T json` of one file → origins with the target text's lines. Null when it does not frame. */
export function parseHgAnnotateJson(json: string, targetText: string): BlameOrigin[] | null {
  let parsed: any;
  try { parsed = JSON.parse(json); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 1 || !Array.isArray(parsed[0]?.lines)) return null;
  const target = linesOf(targetText);
  const out: BlameOrigin[] = [];
  for (const [k, l] of (parsed[0].lines as any[]).entries()) {
    if (typeof l?.node !== 'string' || !HG_NODE.test(l.node) || !Number.isSafeInteger(l.lineno) || l.lineno < 1
      || typeof l.path !== 'string' || typeof l.line !== 'string') return null;
    const content = l.line.endsWith('\n') ? l.line.slice(0, -1) : l.line;
    if (content !== target[k]) return null;
    out.push({
      targetLine: k + 1, sourceRevision: l.node, sourceLine: l.lineno,
      sourcePath: isCanonicalRepoPath(l.path) ? l.path : null, author: '', content, boundary: false,
    });
  }
  return out;
}

/** The copies of `hg log -T '{node}\t{file_copies|json}\t{file_dels|json}\n'`. Null when a line does not parse. */
export function parseHgCopyLog(out: string): CopyEvent[] | null {
  const events: CopyEvent[] = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [node, copiesJson, delsJson, extra] = line.split('\t');
    if (extra !== undefined || !HG_NODE.test(node ?? '')) return null;
    let copies: unknown;
    let dels: unknown;
    try { copies = JSON.parse(copiesJson); dels = JSON.parse(delsJson); } catch { return null; }
    if (!copies || typeof copies !== 'object' || Array.isArray(copies) || !Array.isArray(dels)) return null;
    const deleted = new Set(dels.filter((d): d is string => typeof d === 'string'));
    for (const [dest, source] of Object.entries(copies as Record<string, unknown>)) {
      if (typeof source !== 'string') return null;
      events.push({ dest, source, rename: deleted.has(source) });
    }
  }
  return events;
}

const revsetString = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

interface FileWork {
  path: string;
  /**
   * This file's own budget: started right before its blame, and restarted
   * for the resolution with what the blame left (`spentMs`). Neither other
   * files' work nor the records lookup counts against it.
   */
  deadline: ProjectionDeadline;
  /** Clock time the blame phase of this file took. */
  spentMs?: number;
  targetText: string | null;
  origins: BlameOrigin[] | null;
  result?: FileReanchorResult;
  /** svn: the file's name at each source revision, from its history. */
  nameAt?: (rev: number) => { name: string; copied: boolean } | null;
}

function failWork(w: FileWork, revision: string, failure: FileReanchorFailure): void {
  w.result = { target_revision: revision, target_path: w.path, status: 'failed', failure, claims: [], unresolved: [] };
}

function failOn(w: FileWork, revision: string, err: unknown, otherwise: FileReanchorFailure): void {
  if (err instanceof ProjectionTimeout) return failWork(w, revision, 'timeout');
  try { checkDeadline(w.deadline); } catch { return failWork(w, revision, 'timeout'); }
  failWork(w, revision, err instanceof ReadFailed ? otherwise : 'internal_error');
}

interface VcsAdapter {
  vcs: LineClaimsVcs;
  /** Throws LineClaimsExportError('git') when `revision` is not one of this repository's. */
  verify(revision: string): void;
  anchorPaths(revision: string): string[];
  /** Fills targetText and origins, or fails the file. */
  blame(w: FileWork, revision: string): void;
  /** svn: source lines from alignment, once records are known. */
  locate?(w: FileWork, revision: string, views: ReadonlyMap<string, SourceRecordView>): void;
  sourceText(rev: string, path: string, deadline: ProjectionDeadline): string | null;
  repoUuid?: string;
}

function hgAdapter(root: string, beforeRead?: BeforeRead): VcsAdapter {
  const hg = (args: string[], deadline: ProjectionDeadline | undefined, capMs: number, encoding?: BufferEncoding) =>
    run('hg', ['--noninteractive', ...hgRequiresArgs(root), ...args], { cwd: root, deadline, capMs, encoding, beforeRead });
  const status = (args: string[], revision: string) => {
    try {
      return decodeNulPaths(hg(['status', ...args, '-m', '-a', '-n', '-0'], undefined, READ_CAP_MS, 'latin1'), `hg status of ${revision}`);
    } catch (err) {
      if (err instanceof LineClaimsExportError) throw err;
      throw new LineClaimsExportError('git', `hg could not list the paths ${revision} changed.`);
    }
  };
  return {
    vcs: 'hg',
    verify(revision) {
      // ff…f is the working directory's pseudo-node and 00…0 the null
      // revision: neither is a changeset with a record.
      if (/^(?:f{40}|0{40})$/.test(revision)) throw new LineClaimsExportError('git', `${revision} is not a changeset of this repository.`);
      let out = '';
      try { out = hg(['log', '-r', `id(${revision})`, '-T', '{node}'], undefined, READ_CAP_MS); } catch { /* below */ }
      if (out.trim() !== revision) throw new LineClaimsExportError('git', `${revision} is not a changeset of this repository.`);
    },
    anchorPaths(revision) {
      let parents: string[];
      try {
        parents = hg(['log', '-r', `id(${revision})`, '-T', '{join(parents % "{node}", " ")}'], undefined, READ_CAP_MS)
          .trim().split(' ').filter(Boolean);
      } catch {
        throw new LineClaimsExportError('git', `hg could not read the parents of ${revision}.`);
      }
      const own = status(['--change', revision], revision);
      if (parents.length < 2) return own;
      // A merge: only what differs from EVERY parent (Git's combined diff).
      const second = new Set(status(['--rev', parents[1], '--rev', revision], revision));
      return own.filter((p) => second.has(p));
    },
    blame(w, revision) {
      try {
        w.targetText = hg(['cat', '-r', revision, '--', `path:${w.path}`], w.deadline, 15_000);
      } catch (err) { return failOn(w, revision, err, 'target_unreadable'); }
      let origins: BlameOrigin[] | null;
      try {
        origins = parseHgAnnotateJson(
          hg(['annotate', '-r', revision, '-n', '-c', '-l', '-f', '-T', 'json', '--', `path:${w.path}`], w.deadline, 15_000),
          w.targetText,
        );
      } catch (err) { return failOn(w, revision, err, 'blame_unreadable'); }
      if (!origins) return failWork(w, revision, 'blame_malformed');
      if (origins.some((o) => o.sourcePath !== null && o.sourcePath !== w.path)) { // path-compare-ok
        let events: CopyEvent[] | null;
        try {
          events = parseHgCopyLog(hg(['log', '-r', `follow(${revsetString(`path:${w.path}`)}, ${revsetString(revision)})`,
            '-T', '{node}\\t{file_copies|json}\\t{file_dels|json}\\n'], w.deadline, 15_000));
        } catch (err) { return failOn(w, revision, err, 'blame_unreadable'); }
        if (!events) return failWork(w, revision, 'blame_malformed');
        markCopiedOrigins(origins, w.path, namesThroughCopies(w.path, events));
      }
      w.origins = origins;
    },
    sourceText(rev, p, deadline) {
      try { return hg(['cat', '-r', rev, '--', `path:${p}`], deadline, 10_000); } catch (err) {
        if (err instanceof ProjectionTimeout) throw err;
        return null;
      }
    },
  };
}

// ── Subversion ───────────────────────────────────────────────────

/** One line of `svn blame -g --xml`: its revision, and where a merge brought it from. */
export interface SvnBlameLine {
  revision: string;
  /** `<merged>`: the revision and repository-root path (no leading slash) the line was merged from. */
  merged?: { revision: string; path: string };
}

/**
 * `svn blame [-g] --xml` → each line's revision, in order, and with `-g` its
 * `<merged>` origin. Null when it does not frame.
 */
export function parseSvnBlameXml(xml: string): SvnBlameLine[] | null {
  if (!/<blame>/.test(xml || '')) return null;
  const out: SvnBlameLine[] = [];
  const revOf = (s: string) => /<commit\b[^>]*\brevision="([0-9]+)"/.exec(s)?.[1];
  for (const m of xml.matchAll(/<entry\b([^>]*)>([\s\S]*?)<\/entry>/g)) {
    const n = Number(attr(m[1], 'line-number'));
    const merged = /<merged\b([^>]*)>([\s\S]*?)<\/merged>/.exec(m[2]);
    const rev = revOf(merged ? m[2].replace(merged[0], '') : m[2]);
    if (n !== out.length + 1 || !rev || !SVN_REVISION.test(rev)) return null;
    const line: SvnBlameLine = { revision: rev };
    if (merged) {
      const mRev = revOf(merged[2]);
      const mPath = attr(merged[1], 'path')?.replace(/^\/+/, '');
      if (!mRev || !SVN_REVISION.test(mRev) || !mPath) return null;
      line.merged = { revision: mRev, path: mPath };
    }
    out.push(line);
  }
  return out;
}

/** The effective `svn:mergeinfo` of a path: the node it is set on and that node's merge sources. */
export interface SvnMergeinfo {
  /** Repository-root path of the node carrying the property (the file itself, or a directory above it). */
  node: string;
  /** Merge source paths, repository-root relative (no leading slash). */
  sources: string[];
}

/**
 * The effective mergeinfo of `svn propget --show-inherited-props --xml
 * svn:mergeinfo URL@N`: the DEEPEST node that carries the property (the
 * node's own value overrides what it inherits). `rootUrl` is the repository
 * root URL the call used; a target outside it is ignored. Null when none.
 */
export function parseSvnMergeinfo(xml: string, rootUrl: string): SvnMergeinfo | null {
  if (!/<properties>/.test(xml || '')) return null;
  const root = rootUrl.replace(/\/+$/, '');
  let best: SvnMergeinfo | null = null;
  for (const t of xml.matchAll(/<target\b([^>]*)>([\s\S]*?)<\/target>/g)) {
    const url = attr(t[1], 'path');
    if (!url || (url !== root && !url.startsWith(`${root}/`))) continue;
    let node: string;
    try { node = url.slice(root.length + 1).split('/').map(decodeURIComponent).join('/'); } catch { continue; }
    const prop = /<(?:inherited_)?property\b[^>]*\bname="svn:mergeinfo"[^>]*>([^<]*)<\/(?:inherited_)?property>/.exec(t[2]);
    if (!prop) continue;
    const sources = xmlText(prop[1]).split('\n')
      .map((l) => l.trim()).filter(Boolean)
      .map((l) => l.slice(0, l.lastIndexOf(':')).replace(/^\/+/, ''))
      .filter(Boolean);
    if (!best || node.length > best.node.length) best = { node, sources };
  }
  return best;
}

/**
 * A line a merge brought from `mergedPath` keeps its claim only when that
 * path is THIS file in the merge source: `targetPath = R/T` where R is the
 * node the effective mergeinfo sits on (or the file itself, T empty), and
 * `mergedPath = S/T` for one of its sources S, with the same remainder T. A
 * file copied or renamed inside the branch, or one with the same name in
 * another directory, is not proven to be this file: `copied_origin`. No
 * mergeinfo: `copied_origin` too — fail closed.
 */
export function sameFileThroughMerge(targetPath: string, mergedPath: string, mergeinfo: SvnMergeinfo | null): boolean {
  if (!mergeinfo) return false;
  const R = mergeinfo.node;
  let T: string;
  if (targetPath === R) T = '';
  else if (R === '') T = targetPath;
  else if (targetPath.startsWith(`${R}/`)) T = targetPath.slice(R.length + 1);
  else return false;
  return mergeinfo.sources.some((S) => (T === '' ? mergedPath === S : mergedPath === (S === '' ? T : `${S}/${T}`)));
}

interface SvnLogEntry { revision: number; paths: { action: string; kind?: string; path: string; copyFrom: string | null }[] }

/** `svn log -v --xml`: each entry's revision and changed paths (repository-root relative). Null when it does not parse. */
export function parseSvnLogEntries(xml: string): SvnLogEntry[] | null {
  if (!/<log>/.test(xml || '')) return null;
  const out: SvnLogEntry[] = [];
  for (const e of xml.matchAll(/<logentry\b([^>]*)>([\s\S]*?)<\/logentry>/g)) {
    const revision = Number(attr(e[1], 'revision'));
    if (!Number.isSafeInteger(revision) || revision < 0) return null;
    const paths: SvnLogEntry['paths'] = [];
    for (const m of e[2].matchAll(/<path\b([^>]*)>([^<]*)<\/path>/g)) {
      const action = attr(m[1], 'action');
      if (!action) return null;
      const from = attr(m[1], 'copyfrom-path');
      paths.push({ action, kind: attr(m[1], 'kind'), path: xmlText(m[2]).replace(/^\/+/, ''), copyFrom: from ? from.replace(/^\/+/, '') : null });
    }
    out.push({ revision, paths });
  }
  return out;
}

/**
 * The name `targetPath` had at each earlier revision, from its `svn log -v`
 * history (newest first), and whether a file COPY lies between. A copy of the
 * file itself is a rename when the same revision deleted its source; a copy
 * of a directory above it (a branch, a tag, a moved directory) is followed.
 */
export function svnNameHistory(targetPath: string, entries: readonly SvnLogEntry[]): (rev: number) => { name: string; copied: boolean } | null {
  const segments: { from: number; name: string; copied: boolean }[] = [];
  let name = targetPath;
  let copied = false;
  for (const e of [...entries].sort((a, b) => b.revision - a.revision)) {
    const hit = e.paths
      .filter((p) => p.copyFrom !== null && (p.action === 'A' || p.action === 'R') && (name === p.path || name.startsWith(`${p.path}/`)))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!hit) continue;
    segments.push({ from: e.revision, name, copied });
    if (hit.path === name) {
      const deleted = e.paths.some((p) => p.action === 'D' && p.path === hit.copyFrom);
      if (!deleted) copied = true;
    }
    name = hit.copyFrom! + name.slice(hit.path.length);
  }
  segments.push({ from: 0, name, copied });
  return (rev) => segments.find((s) => rev >= s.from) ?? null;
}

function svnAdapter(repoPath: string, beforeRead?: BeforeRead): VcsAdapter {
  const { youngest, uuid } = readSvnServerRepo(repoPath);
  const rootUrl = pathToFileURL(repoPath).href.replace(/\/+$/, '');
  const url = (p: string, peg: string) => `${rootUrl}${p ? '/' + p.split('/').map(encodeURIComponent).join('/') : ''}@${peg}`;
  const svn = (args: string[], deadline: ProjectionDeadline | undefined, capMs: number) =>
    run('svn', ['--non-interactive', ...args], { deadline, capMs, beforeRead });
  const texts = new Map<string, string | null>();
  const readText = (rev: string, p: string, deadline: ProjectionDeadline): string | null => {
    const key = `${rev}\u0000${p}`;
    if (!texts.has(key)) {
      try { texts.set(key, svn(['cat', url(p, rev)], deadline, 10_000)); } catch (err) {
        if (err instanceof ProjectionTimeout) throw err;
        texts.set(key, null);
      }
    }
    return texts.get(key)!;
  };
  return {
    vcs: 'svn',
    repoUuid: uuid,
    verify(revision) {
      if (Number(revision) > youngest) {
        throw new LineClaimsExportError('git', `Revision ${revision} does not exist: the repository's youngest revision is ${youngest}.`);
      }
    },
    anchorPaths(revision) {
      let entries: SvnLogEntry[] | null = null;
      try { entries = parseSvnLogEntries(svn(['log', '-v', '--xml', '-r', revision, url('', revision)], undefined, READ_CAP_MS)); } catch { /* below */ }
      const entry = entries?.find((e) => String(e.revision) === revision);
      if (!entry) throw new LineClaimsExportError('git', `svn could not list the paths revision ${revision} changed.`);
      return [...new Set(entry.paths.filter((p) => p.kind === 'file' && (p.action === 'A' || p.action === 'M' || p.action === 'R')).map((p) => p.path))];
    },
    blame(w, revision) {
      let revs: SvnBlameLine[] | null;
      try {
        w.targetText = svn(['cat', url(w.path, revision)], w.deadline, 15_000);
      } catch (err) { return failOn(w, revision, err, 'target_unreadable'); }
      try {
        // -g: a line a `svn merge` brought keeps the revision that wrote it on
        // its branch, as Git and hg keep a merged commit's identity.
        revs = parseSvnBlameXml(svn(['blame', '-g', '--xml', url(w.path, revision)], w.deadline, 15_000));
      } catch (err) { return failOn(w, revision, err, 'blame_unreadable'); }
      const lines = linesOf(w.targetText);
      if (!revs) return failWork(w, revision, 'blame_malformed');
      if (revs.length !== lines.length) return failWork(w, revision, 'blame_mismatch');
      let entries: SvnLogEntry[] | null;
      try {
        entries = parseSvnLogEntries(svn(['log', '-v', '--xml', '-r', `${revision}:1`, url(w.path, revision)], w.deadline, 15_000));
      } catch (err) { return failOn(w, revision, err, 'blame_unreadable'); }
      if (!entries) return failWork(w, revision, 'blame_malformed');
      w.nameAt = svnNameHistory(w.path, entries);
      // The effective mergeinfo, read once and only when a line came from
      // another path through a merge (R6): it names the branch root.
      let mergeinfo: SvnMergeinfo | null | undefined;
      const mergeinfoOf = (): SvnMergeinfo | null => {
        if (mergeinfo === undefined) {
          try {
            mergeinfo = parseSvnMergeinfo(
              svn(['propget', '--show-inherited-props', '--xml', 'svn:mergeinfo', url(w.path, revision)], w.deadline, 15_000), rootUrl);
          } catch (err) {
            if (err instanceof ProjectionTimeout) throw err;
            mergeinfo = null;
          }
        }
        return mergeinfo;
      };
      // The source line is not known yet: `locate` sets it once the records
      // say which (revision, path) pairs are worth aligning.
      w.origins = revs.map((line, k) => {
        const rev = line.merged?.revision ?? line.revision;
        const at = w.nameAt!(Number(rev));
        // `-g` names a path for every line. The file's own history decides
        // when it agrees; a path a merge brought is checked on its own.
        let name: string | null = at?.name ?? null;
        let copied = !at || at.copied;
        if (line.merged && line.merged.path !== at?.name) {
          name = line.merged.path;
          copied = !sameFileThroughMerge(w.path, line.merged.path, mergeinfoOf());
        }
        const o: BlameOrigin = {
          targetLine: k + 1, sourceRevision: rev, sourceLine: k + 1,
          sourcePath: name !== null && isCanonicalRepoPath(name) ? name : null, author: '', content: lines[k], boundary: false,
        };
        if (copied) o.reason = 'copied_origin';
        return o;
      });
    },
    locate(w, revision, views) {
      const targetLines = linesOf(w.targetText!);
      const pairs = new Map<string, BlameOrigin[]>();
      for (const o of w.origins!) {
        if (o.reason !== undefined || o.sourcePath === null) continue;
        const view = views.get(o.sourceRevision) ?? { kind: 'no_record' as const };
        if (view.kind !== 'line_claims') { o.reason = recordViewReason(view); continue; }
        if (!view.byPath.has(o.sourcePath)) { o.reason = 'no_line_claim'; continue; }
        const key = `${o.sourceRevision}\u0000${o.sourcePath}`;
        pairs.set(key, [...(pairs.get(key) ?? []), o]);
      }
      if (pairs.size > MAX_ALIGNED_SOURCES) return failWork(w, revision, 'too_many_sources');
      try {
        for (const key of [...pairs.keys()].sort()) {
          checkDeadline(w.deadline);
          const members = pairs.get(key)!;
          const [rev, p] = key.split('\u0000');
          const text = rev === revision && p === w.path ? w.targetText! : readText(rev, p, w.deadline); // path-compare-ok
          if (text === null) { for (const o of members) o.reason = 'source_unreadable'; continue; }
          const sourceLines = linesOf(text);
          const toTarget = mandatoryAlignment(sourceLines, targetLines, { maxLines: MAX_FILE_LINES + 1, tick: () => checkDeadline(w.deadline) });
          const fromTarget = new Map<number, number>();
          toTarget.forEach((t, s) => { if (t !== undefined && t !== null && t >= 0) fromTarget.set(t, s); });
          for (const o of members) {
            const s = fromTarget.get(o.targetLine - 1);
            if (s === undefined) o.reason = 'ambiguous_alignment';
            else o.sourceLine = s + 1;
          }
        }
      } catch (err) {
        return failOn(w, revision, err, 'internal_error');
      }
    },
    sourceText: readText,
  };
}

// ── the export ───────────────────────────────────────────────────

/**
 * The `origin-line-claims/1` document of `revisionArg` in the Mercurial
 * repository at `root`, or the server-side Subversion repository at `root`
 * (never a working copy). Throws LineClaimsExportError: `usage` before
 * anything is read (bad id, no read grant or API URL), `git` when the
 * repository, the revision or its paths cannot be read, `records_unavailable`
 * when Origin refuses or cannot be reached. A file that cannot be resolved is
 * a `failed` entry, never an error of the whole.
 */
export async function exportVcsLineClaims(
  vcs: LineClaimsVcs,
  root: string,
  revisionArg: string,
  opts: VcsLineClaimsExportOptions = {},
): Promise<{ document: LineClaimsDocument; output: string }> {
  const revision = typeof revisionArg === 'string' ? revisionArg.toLowerCase() : '';
  if (vcs === 'hg' ? !HG_NODE.test(revision) : !SVN_REVISION.test(revision)) {
    throw new LineClaimsExportError('usage', vcs === 'hg'
      ? 'line-claims takes exactly one full 40-character Mercurial node, not a revset, number or abbreviation.'
      : 'line-claims takes exactly one Subversion revision number (no range, HEAD or leading zero).');
  }
  const maxPaths = parseMaxPaths(opts.maxPaths);
  const maxOutputBytes = opts.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  let ctx: ReadGrantContext;
  try {
    ctx = readGrantContext(opts.env ?? process.env,
      `${vcs === 'hg' ? 'Mercurial' : 'Subversion'} line claims are read through RhodeCode: set ORIGIN_RHODECODE_READ_GRANT.`,
      opts.apiUrlFallback);
  } catch (err) {
    if (err instanceof AttributionExportError) throw new LineClaimsExportError('usage', err.message);
    throw err;
  }

  let adapter: VcsAdapter;
  try {
    adapter = vcs === 'hg' ? hgAdapter(root, opts.beforeRead) : svnAdapter(root, opts.beforeRead);
  } catch (err) {
    if (err instanceof AttributionExportError) throw new LineClaimsExportError('git', err.message);
    throw err;
  }
  adapter.verify(revision);
  const paths = adapter.anchorPaths(revision);
  const doc = (status: LineClaimsDocument['status'], sources: Map<string, string>, files: LineClaimsFile[]) =>
    lineClaimsDocument(revision, status, sources, files, vcs);
  if (paths.length > maxPaths) {
    const over = doc('paths_over_limit', new Map(), []);
    return { document: over, output: serializeLineClaims(over) };
  }

  // 1. Blame every anchor file. Each file's budget counts only its own work,
  //    as in the Git export: one slow file cannot change another's result.
  const budget = opts.fileBudgetMs ?? REANCHOR_BUDGET_MS;
  const clock = opts.now ?? (() => performance.now());
  const work: FileWork[] = paths.map((p) => ({
    path: p, deadline: createProjectionDeadline(budget, clock), targetText: null, origins: null,
  }));
  for (const w of work) {
    if (!isCanonicalRepoPath(w.path)) failWork(w, revision, 'unsafe_path');
    else if (w.path.toLowerCase().endsWith('.ipynb')) failWork(w, revision, 'notebook');
    else {
      const start = clock();
      w.deadline = createProjectionDeadline(budget, clock);
      try { adapter.blame(w, revision); } catch (err) { failOn(w, revision, err, 'internal_error'); }
      w.spentMs = Math.max(0, clock() - start);
    }
  }

  // 2. One lookup for every source revision the blames name.
  const blamed = work.filter((w) => !w.result);
  const wanted = new Set<string>();
  for (const w of blamed) for (const o of w.origins!) if (o.reason === undefined) wanted.add(o.sourceRevision);
  const views = new Map<string, SourceRecordView>();
  const records = new Map<string, any>();
  if (wanted.size > MAX_LOOKUP_REVISIONS) {
    for (const w of blamed) failWork(w, revision, 'too_many_sources');
  } else if (wanted.size > 0) {
    const ids = [...wanted].sort(byBytes);
    let raw: Map<string, unknown>;
    try {
      raw = await fetchRevisionRecords(ctx, vcs, ids, { repoUuid: adapter.repoUuid, fetchImpl: opts.fetchImpl });
    } catch (err) {
      if (err instanceof AttributionExportError) throw new LineClaimsExportError('records_unavailable', err.message);
      throw err;
    }
    for (const id of ids) {
      const read = recordSourceOf(raw.get(id), vcs, id);
      views.set(id, read.view);
      if (read.record !== null) records.set(id, read.record);
    }
  }

  // 3. Resolve. Identities come from the same records the claims were proven on.
  const fingerprints = new Map<string, string | null>();
  const identityOf = (claim: ReanchoredLineClaim): ContributionIdentity | null => {
    const rev = claim.source_revision;
    const record = records.get(rev);
    const view = views.get(rev);
    if (record === undefined || view === undefined) return null;
    if (!fingerprints.has(rev)) fingerprints.set(rev, recordFingerprint(record));
    const id = claimIdentityInRecord(record, view, claim, fingerprints.get(rev)!);
    return id ? { ...id } : null;
  };
  for (const w of work) {
    if (w.result) continue;
    // The rest of this file's budget, counted from now: the lookup and the
    // files before it are not this file's time.
    w.deadline = createProjectionDeadline(Math.max(0, budget - (w.spentMs ?? 0)), clock);
    adapter.locate?.(w, revision, views);
    if (w.result) continue;
    w.result = reanchorFileClaims({
      vcs,
      targetRevision: revision,
      targetPath: w.path,
      targetText: w.targetText!,
      origins: w.origins!,
      sourceRecord: (rev) => views.get(rev) ?? { kind: 'no_record' },
      sourceText: (rev, p) => adapter.sourceText(rev, p, w.deadline),
      deadline: w.deadline,
    });
  }

  const sources = new Map<string, string>();
  const files: LineClaimsFile[] = [];
  for (const w of work) {
    const result = w.result!;
    const entry = fileEntry(w.path, { result, identityOf: (c) => (result.claims.includes(c) ? identityOf(c) : null) });
    for (const [rev, fp] of entry.sources) sources.set(rev, fp);
    files.push(entry.file);
  }
  files.sort((a, b) => byBytes(a.path, b.path));
  const complete = doc('complete', sources, files);
  const output = serializeLineClaims(complete);
  if (Buffer.byteLength(output, 'utf-8') > maxOutputBytes) {
    const over = doc('output_over_limit', new Map(), []);
    return { document: over, output: serializeLineClaims(over) };
  }
  return { document: complete, output };
}
