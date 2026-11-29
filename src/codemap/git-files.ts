/**
 * Git-side listing for the code map: which files (and blob shas) make up the
 * worktree and the default branch. Read-only; nothing here writes to git.
 */
import fs from 'fs';
import path from 'path';
import { git, gitDetailed, gitOrNull } from '../utils/exec.js';

export interface GitFile {
  relPath: string;
  /** Git blob sha. */
  sha: string;
}

const GIT_OPTS = { timeoutMs: 120_000, maxBuffer: 512 * 1024 * 1024 };
const BLOB_MODES = new Set(['100644', '100755']);

function nulList(out: string): string[] {
  return out.split('\0').filter(Boolean);
}

/** Hash files with git so the key matches what the index would store (filters included). */
function hashObjects(repoPath: string, relPaths: string[]): string[] {
  if (relPaths.length === 0) return [];
  const r = gitDetailed(['hash-object', '--stdin-paths'], {
    cwd: repoPath,
    input: relPaths.join('\n') + '\n',
    ...GIT_OPTS,
  });
  if (r.status !== 0) throw new Error(`git hash-object failed: ${r.stderr.trim()}`);
  return r.stdout.split('\n').filter(Boolean);
}

/** Tracked + modified + untracked (not ignored) regular files in the working tree, keyed by blob sha. */
export function listWorktreeFiles(repoPath: string): GitFile[] {
  const staged = nulList(git(['ls-files', '-s', '-z'], { cwd: repoPath, ...GIT_OPTS }));
  const byPath = new Map<string, string>();
  for (const entry of staged) {
    // "<mode> <sha> <stage>\t<path>"
    const tab = entry.indexOf('\t');
    const [mode, sha, stage] = entry.slice(0, tab).split(' ');
    if (stage !== '0' || !BLOB_MODES.has(mode)) continue;
    byPath.set(entry.slice(tab + 1), sha);
  }

  const dirty = new Set<string>([
    ...nulList(git(['ls-files', '-m', '-z'], { cwd: repoPath, ...GIT_OPTS })),
    ...nulList(git(['ls-files', '-o', '--exclude-standard', '-z'], { cwd: repoPath, ...GIT_OPTS })),
  ]);
  const toHash: string[] = [];
  for (const rel of dirty) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(path.join(repoPath, rel));
    } catch {
      byPath.delete(rel); // deleted from the worktree
      continue;
    }
    if (st.isFile()) toHash.push(rel);
    else byPath.delete(rel); // symlink, or a directory replaced the file
  }
  const shas = hashObjects(repoPath, toHash);
  toHash.forEach((rel, i) => byPath.set(rel, shas[i]));

  return [...byPath].map(([relPath, sha]) => ({ relPath, sha }));
}

/** origin/HEAD's branch, else main, else master. Null when none exists. */
export function resolveDefaultBranch(repoPath: string): { name: string; ref: string } | null {
  const head = gitOrNull(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { cwd: repoPath });
  if (head) {
    const verified = gitOrNull(['rev-parse', '--verify', '-q', `${head}^{commit}`], { cwd: repoPath });
    if (verified) return { name: head.replace(/^refs\/remotes\/origin\//, ''), ref: head };
  }
  for (const name of ['main', 'master']) {
    const ref = `refs/heads/${name}`;
    if (gitOrNull(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: repoPath })) return { name, ref };
  }
  return null;
}

export function listTreeFiles(repoPath: string, ref: string): GitFile[] {
  const out: GitFile[] = [];
  for (const entry of nulList(git(['ls-tree', '-r', '-z', ref], { cwd: repoPath, ...GIT_OPTS }))) {
    // "<mode> <type> <sha>\t<path>"
    const tab = entry.indexOf('\t');
    const [mode, type, sha] = entry.slice(0, tab).split(' ');
    if (type !== 'blob' || !BLOB_MODES.has(mode)) continue;
    out.push({ relPath: entry.slice(tab + 1), sha });
  }
  return out;
}

/**
 * Read blobs through one `git cat-file --batch` process. Output is decoded as
 * latin1 so each char is one byte (headers carry byte sizes), then re-decoded as
 * UTF-8 per blob. Missing blobs are omitted from the result.
 */
export function readBlobs(repoPath: string, shas: string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (shas.length === 0) return result;
  const r = gitDetailed(['cat-file', '--batch'], {
    cwd: repoPath,
    input: shas.join('\n') + '\n',
    encoding: 'latin1',
    ...GIT_OPTS,
  });
  if (r.status !== 0) throw new Error(`git cat-file failed: ${r.stderr.trim()}`);
  const out = r.stdout;
  let pos = 0;
  while (pos < out.length) {
    const nl = out.indexOf('\n', pos);
    if (nl < 0) break;
    const [sha, type, size] = out.slice(pos, nl).split(' ');
    if (type === 'missing' || size === undefined) {
      pos = nl + 1;
      continue;
    }
    const len = Number(size);
    if (type === 'blob') result.set(sha, Buffer.from(out.slice(nl + 1, nl + 1 + len), 'latin1').toString('utf8'));
    pos = nl + 1 + len + 1; // content + trailing LF
  }
  return result;
}
