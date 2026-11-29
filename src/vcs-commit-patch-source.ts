// ---------------------------------------------------------------------------
// Origin CLI — the commit-patch reads of a line projection for Mercurial and
// Subversion (OR-70, D2)
// ---------------------------------------------------------------------------
// projectCommitLineClaims (attribution-line-ranges.ts) is VCS-neutral; it asks
// a CommitPatchSource for a revision's parents, its `-U0` patch in Git's
// `diff --git` form, the paths it got from another path, and file texts. The
// Git source is there; these are the other two. Nothing here is used for Git.
//
// Mercurial: `hg diff --git` already prints Git's form, with the renames and
// copies Mercurial RECORDED (`rename from` / `copy from`). A path removed in
// the same changeset without being a recorded source may be the far side of an
// unrecorded rename (`mv` + `hg addremove`), so then every add degrades.
//
// Subversion: the source reads the SERVER over the repository root URL, so
// every path is repository-root relative (`trunk/src/a.py`) — what RhodeCode
// shows (D4). `svn diff --git` prints a move or a copy as a plain add; the
// paths a revision got by copying (a file, or a directory such as a branch)
// are read from `svn log -v` and degrade with `possible_rename`.
//
// Every call: HGPLAIN with no user configuration, or the C locale; bounded by
// what is left of the projection deadline; failure is null or a throw, never a
// guess. Nothing is logged here.
// ---------------------------------------------------------------------------

import { spawnSync } from 'child_process';
import { checkDeadline, gitTimeoutMs, type CommitPatchSource, type ProjectionDeadline } from './attribution-line-ranges.js';
import { hgEnv, hgRequiresArgs } from './hg-attribution.js';
import { SVN_REVISION, svnEnv } from './svn-attribution.js';

const HG_NODE = /^[0-9a-f]{40}$/;
const NULL_NODE = '0'.repeat(40);
const MAX_BUFFER = 32 * 1024 * 1024;

function run(
  cmd: 'hg' | 'svn',
  args: string[],
  opts: { cwd?: string; env: NodeJS.ProcessEnv; deadline: ProjectionDeadline | undefined; capMs: number },
): string | null {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd, env: opts.env, encoding: 'utf-8', timeout: gitTimeoutMs(opts.deadline, opts.capMs),
    maxBuffer: MAX_BUFFER, shell: false, windowsHide: true,
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    // Out of the whole budget is a timeout, not an unreadable revision.
    checkDeadline(opts.deadline);
    return null;
  }
  return r.stdout;
}

// ── Mercurial ────────────────────────────────────────────────────

/** The projection reads of the Mercurial repository at `hgRoot`. Paths are root-relative. */
export function hgCommitPatchSource(hgRoot: string): CommitPatchSource {
  const hg = (args: string[], deadline: ProjectionDeadline | undefined, capMs: number) =>
    run('hg', ['--noninteractive', ...hgRequiresArgs(hgRoot), ...args], { cwd: hgRoot, env: hgEnv(), deadline, capMs });

  // One `hg log` answers both the parents and the renames of a changeset.
  const meta = new Map<string, { parents: string[]; dels: string[]; copySources: Set<string> } | null>();
  const readMeta = (rev: string, deadline: ProjectionDeadline | undefined) => {
    if (meta.has(rev)) return meta.get(rev)!;
    let value: { parents: string[]; dels: string[]; copySources: Set<string> } | null = null;
    const out = hg(['log', '-r', rev, '-T', '{p1node} {p2node}\\n{file_dels|json}\\n{file_copies|json}\\n'], deadline, 10_000);
    if (out !== null) {
      try {
        const [nodes, dels, copies] = out.split('\n');
        const parents = nodes.trim().split(/\s+/).filter((n) => HG_NODE.test(n) && n !== NULL_NODE);
        const delList = JSON.parse(dels);
        const copyMap = JSON.parse(copies);
        if (Array.isArray(delList) && copyMap && typeof copyMap === 'object') {
          value = {
            parents,
            dels: delList.filter((d: unknown): d is string => typeof d === 'string'),
            copySources: new Set(Object.values(copyMap).filter((s): s is string => typeof s === 'string')),
          };
        }
      } catch { value = null; }
    }
    meta.set(rev, value);
    return value;
  };

  return {
    vcs: 'hg',
    isRevision: (id) => HG_NODE.test(id || ''),
    parents: (rev, deadline) => readMeta(rev, deadline)?.parents ?? null,
    patch(rev, _parents, _paths, deadline) {
      // The whole changeset: a recorded rename or copy is printed only when
      // both of its sides are in the diff. `-c` diffs a merge against p1.
      const out = hg(['diff', '--git', '-U', '0', '-c', rev], deadline, 15_000);
      if (out === null) throw new Error('hg diff failed');
      return out;
    },
    renameTargets(_parent, rev, deadline) {
      const m = readMeta(rev, deadline);
      if (!m) return null;
      // A removal that is no recorded rename's source: an add may be its far side.
      if (m.dels.some((d) => !m.copySources.has(d))) return null;
      return new Set<string>();
    },
    fileText(rev, p, deadline) {
      if (!HG_NODE.test(rev) || !p) return null;
      // `path:` — a literal path, never a glob or a regexp.
      return hg(['cat', '-r', rev, '--', `path:${p}`], deadline, 10_000);
    },
  };
}

// ── Subversion ───────────────────────────────────────────────────

/** `<root>/<path>@<rev>`, each path segment URI-encoded. */
function svnUrl(reposRootUrl: string, p: string, rev: string): string {
  const root = reposRootUrl.replace(/\/+$/, '');
  const enc = p ? '/' + p.split('/').map((s) => encodeURIComponent(s)).join('/') : '';
  return `${root}${enc}@${rev}`;
}

/**
 * `svn diff --git` in the exact form parseCommitPatch reads: no `Index:`
 * banner, no `\t(revision N)` label, `(nonexistent)` as /dev/null, and a
 * binary file's "Cannot display" note as Git's binary line.
 */
export function normalizeSvnGitDiff(text: string): string {
  const lines = (text || '').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('Index: ') && /^={20,}$/.test(lines[i + 1] ?? '')) { i++; continue; }
    const side = /^(---|\+\+\+) (.*)\t\((?:revision \d+|nonexistent|working copy)\)$/.exec(l);
    if (side) {
      out.push(/\(nonexistent\)$/.test(l) ? `${side[1]} /dev/null` : `${side[1]} ${side[2]}`);
      continue;
    }
    if (l.startsWith('Cannot display: file marked as a binary type')) { out.push('Binary files differ'); continue; }
    out.push(l);
  }
  return out.join('\n');
}

interface SvnChangedPath { action: string; path: string; copyFrom: string | null }

/** The changed paths of `svn log -v --xml` (repository-root relative, no leading slash). */
export function parseSvnLogPaths(xml: string): SvnChangedPath[] | null {
  if (!/<log>/.test(xml || '')) return null;
  const out: SvnChangedPath[] = [];
  const ent = (s: string) => s.replace(/&(amp|lt|gt|quot|apos);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as any)[e]);
  for (const m of xml.matchAll(/<path\b([^>]*)>([^<]*)<\/path>/g)) {
    const attrs = m[1];
    const action = /\baction="([A-Z])"/.exec(attrs)?.[1];
    if (!action) return null;
    const from = /\bcopyfrom-path="([^"]*)"/.exec(attrs)?.[1];
    out.push({ action, path: ent(m[2]).replace(/^\/+/, ''), copyFrom: from ? ent(from).replace(/^\/+/, '') : null });
  }
  return out;
}

/** The projection reads of the Subversion repository at `reposRootUrl`. Paths are repository-root relative. */
export function svnCommitPatchSource(reposRootUrl: string): CommitPatchSource {
  const svn = (args: string[], deadline: ProjectionDeadline | undefined, capMs: number) =>
    run('svn', ['--non-interactive', ...args], { env: svnEnv(), deadline, capMs });

  return {
    vcs: 'svn',
    isRevision: (id) => SVN_REVISION.test(id || ''),
    // Subversion history is linear: N's parent is N-1, and r1 starts from nothing.
    parents: (rev) => (SVN_REVISION.test(rev) ? (rev === '1' ? [] : [String(Number(rev) - 1)]) : null),
    patch(rev, _parents, _paths, deadline) {
      const out = svn(['diff', '--git', '--ignore-properties', '-x', '-U0', '-c', rev, svnUrl(reposRootUrl, '', rev)], deadline, 15_000);
      if (out === null) throw new Error('svn diff failed');
      return normalizeSvnGitDiff(out);
    },
    renameTargets(_parent, rev, deadline) {
      const xml = svn(['log', '-v', '--xml', '-r', rev, svnUrl(reposRootUrl, '', rev)], deadline, 10_000);
      const paths = xml === null ? null : parseSvnLogPaths(xml);
      if (!paths) return null;
      const copied = paths.filter((p) => p.copyFrom !== null).map((p) => p.path);
      const sources = new Set(paths.filter((p) => p.copyFrom !== null).map((p) => p.copyFrom as string));
      // A deletion that is no copy's source: an add may be an unrecorded move.
      if (paths.some((p) => p.action === 'D' && !sources.has(p.path))) return null;
      // A copied file, or any path under a copied directory (a branch, a tag).
      return { has: (p: string) => copied.some((c) => p === c || p.startsWith(`${c}/`)) };
    },
    fileText(rev, p, deadline) {
      if (!SVN_REVISION.test(rev) || !p) return null;
      return svn(['cat', svnUrl(reposRootUrl, p, rev)], deadline, 10_000);
    },
  };
}

// ── shared reads ─────────────────────────────────────────────────

/**
 * The same source with each revision's patch read once (OR-108): the line
 * projection and `revision.diff_stats` both need it, and for Subversion it is
 * a server round trip. A failed read is not cached.
 */
export function withMemoizedPatch(source: CommitPatchSource): CommitPatchSource {
  const patches = new Map<string, string>();
  return {
    ...source,
    patch(rev, parents, paths, deadline) {
      const hit = patches.get(rev);
      if (hit !== undefined) return hit;
      const out = source.patch(rev, parents, paths, deadline);
      if (typeof out === 'string') patches.set(rev, out);
      return out;
    },
  };
}
