import fs from 'fs';
import path from 'path';

/** A Mercurial repository or a Subversion working copy a session can be tracked in. */
export type NonGitVcsRoot = { vcs: 'hg' | 'svn'; root: string };

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The Mercurial repository root or Subversion working-copy root `cwd` is in,
 * or null — also null inside a Git repository, which the Git paths own.
 *
 * Same walk as `findHgRoot` (hg-attribution.ts) and `findSvnWorkingCopy`
 * (svn-attribution.ts): up from `cwd`, stopping at the first `.git`, `.hg` or
 * `.svn`. Kept free of their imports because every agent hook calls it at
 * session start when no Git root is found.
 */
export function findNonGitVcsRoot(cwd: string): NonGitVcsRoot | null {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    if (isDir(path.join(dir, '.hg'))) return { vcs: 'hg', root: dir };
    if (isDir(path.join(dir, '.svn'))) return { vcs: 'svn', root: dir };
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * `url` without its userinfo (`user:token@`). Only for URLs with a scheme;
 * anything else (a local path, scp-style `host:path`) is returned as is.
 */
export function stripUrlCredentials(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1');
}

/**
 * The remote a session in a Mercurial repository or Subversion working copy
 * reports as `repoUrl`, so the server can route it like a Git remote: hg —
 * `hg paths default` (the hg commit hook's `defaultPath`), svn — the
 * repository root URL (what the svn commit capture publishes). Credentials
 * stripped. Null when there is none or it cannot be read; never throws.
 * The hg/svn modules are loaded only here, not on every hook's start.
 */
export async function nonGitVcsRemoteUrl(v: NonGitVcsRoot): Promise<string | null> {
  try {
    let url: string | null;
    if (v.vcs === 'hg') {
      url = (await import('./hg-attribution.js')).hgDefaultPath(v.root);
    } else {
      url = (await import('./svn-attribution.js')).svnWorkingCopyInfo(v.root)?.reposRootUrl ?? null;
    }
    return url ? stripUrlCredentials(url) : null;
  } catch {
    return null;
  }
}
