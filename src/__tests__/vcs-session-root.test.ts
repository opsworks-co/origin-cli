// OR-70 R8: a Claude Code session in a Mercurial clone or a Subversion working
// copy must get session state at that root, so the hg commit hook and the svn
// commit capture can find it. Real hg/svn in a temp dir, no mocked state.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const has = (bin: string) => spawnSync(bin, ['--version'], { encoding: 'utf-8' }).status === 0;
const HG = has('hg');
const SVN = has('svn') && has('svnadmin');

let tmp: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'or70-r8-')));
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  process.env.HOME = path.join(tmp, 'home');
  process.env.USERPROFILE = process.env.HOME;
  fs.mkdirSync(process.env.HOME, { recursive: true });
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf-8', env: { ...process.env, HGPLAIN: '1', HGRCPATH: '' } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
}

function hgClone(): string {
  const root = path.join(tmp, 'hgrepo');
  fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
  run('hg', ['init'], root);
  return root;
}

function svnWc(): string {
  const repo = path.join(tmp, 'svnrepo');
  run('svnadmin', ['create', repo], tmp);
  const url = `file://${repo}`;
  run('svn', ['mkdir', '-q', '-m', 'layout', `${url}/trunk`], tmp);
  const wc = path.join(tmp, 'wc');
  run('svn', ['checkout', '-q', `${url}/trunk`, wc], tmp);
  fs.mkdirSync(path.join(wc, 'pkg'), { recursive: true });
  return wc;
}

function stateFor(repoPath: string, vcs?: 'hg' | 'svn') {
  return {
    sessionId: `sess-${vcs || 'git'}`,
    claudeSessionId: `claude-${vcs || 'git'}`,
    startedAt: new Date().toISOString(),
    prompts: [],
    repoPath,
    ...(vcs && { vcs }),
    status: 'RUNNING',
    lastActivityAt: new Date().toISOString(),
  } as any;
}

describe('findNonGitVcsRoot', () => {
  it.skipIf(!HG)('finds the Mercurial root from a subdirectory', async () => {
    const { findNonGitVcsRoot } = await import('../vcs-root.js');
    const root = hgClone();
    expect(findNonGitVcsRoot(path.join(root, 'src', 'deep'))).toEqual({ vcs: 'hg', root });
  });

  it.skipIf(!SVN)('finds the root of a working copy checked out from ^/trunk', async () => {
    const { findNonGitVcsRoot } = await import('../vcs-root.js');
    const wc = svnWc();
    expect(findNonGitVcsRoot(path.join(wc, 'pkg'))).toEqual({ vcs: 'svn', root: wc });
  });

  it('is null for a directory under no VCS and inside a Git repository', async () => {
    const { findNonGitVcsRoot } = await import('../vcs-root.js');
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    expect(findNonGitVcsRoot(plain)).toBeNull();
    const git = path.join(tmp, 'gitrepo');
    fs.mkdirSync(path.join(git, '.git'), { recursive: true });
    fs.mkdirSync(path.join(git, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(tmp, '.svn'), { recursive: true }); // a WC above the Git repo does not win
    expect(findNonGitVcsRoot(path.join(git, 'sub'))).toBeNull();
  });

  it.skipIf(!HG || !SVN)('agrees with findHgRoot and findSvnWorkingCopy', async () => {
    const { findNonGitVcsRoot } = await import('../vcs-root.js');
    const { findHgRoot } = await import('../hg-attribution.js');
    const { findSvnWorkingCopy } = await import('../svn-attribution.js');
    const root = hgClone();
    const wc = svnWc();
    expect(findNonGitVcsRoot(path.join(root, 'src'))?.root).toBe(findHgRoot(path.join(root, 'src')));
    expect(findNonGitVcsRoot(path.join(wc, 'pkg'))?.root).toBe(findSvnWorkingCopy(path.join(wc, 'pkg')));
  });
});

describe('findStateForHook in a Mercurial clone / Subversion working copy', () => {
  it.skipIf(!HG)('finds the session stored at the hg root from a subdirectory', async () => {
    const { saveSessionState } = await import('../session-state.js');
    const { findStateForHook } = await import('../commands/hooks.js');
    const root = hgClone();
    saveSessionState(stateFor(root, 'hg'), root);
    const found = findStateForHook(path.join(root, 'src', 'deep'), 'claude-hg', 'claude-code');
    expect(found?.state.sessionId).toBe('sess-hg');
    expect(found?.state.repoPath).toBe(root);
    expect(found?.state.vcs).toBe('hg');
  });

  it.skipIf(!SVN)('finds the session stored at the svn working-copy root from a subdirectory', async () => {
    const { saveSessionState } = await import('../session-state.js');
    const { findStateForHook } = await import('../commands/hooks.js');
    const wc = svnWc();
    saveSessionState(stateFor(wc, 'svn'), wc);
    const found = findStateForHook(path.join(wc, 'pkg'), 'claude-svn', 'claude-code');
    expect(found?.state.sessionId).toBe('sess-svn');
    expect(found?.state.vcs).toBe('svn');
  });

  it('finds nothing for a directory under no VCS', async () => {
    const { findStateForHook } = await import('../commands/hooks.js');
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    expect(findStateForHook(plain, 'claude-none', 'claude-code')).toBeNull();
  });

  it('keeps the Git lookup: the session at the git root is found, without vcs', async () => {
    const { saveSessionState } = await import('../session-state.js');
    const { findStateForHook } = await import('../commands/hooks.js');
    const git = path.join(tmp, 'gitrepo');
    fs.mkdirSync(path.join(git, 'sub'), { recursive: true });
    run('git', ['init', '-q'], git);
    saveSessionState(stateFor(git), git);
    const found = findStateForHook(path.join(git, 'sub'), 'claude-git', 'claude-code');
    expect(found?.state.sessionId).toBe('sess-git');
    expect(found?.state.vcs).toBeUndefined();
  });
});
