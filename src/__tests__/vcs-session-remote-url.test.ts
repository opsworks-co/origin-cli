// OR-70 R9: a session in a Mercurial clone or a Subversion working copy tells
// the server its remote (hg `paths.default`, svn repository root), without
// credentials, so the server routes it to the org whose RhodeCode serves the
// repository — not to a `local` row in the personal org. Real hg/svn/git in a
// temp dir; only the network (api) and the account config are stubbed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const startSession = vi.fn(async (_body: Record<string, unknown>) => ({ sessionId: 'srv-r9' }));
vi.mock('../api.js', async (orig) => {
  const real = (await orig()) as any;
  // Every other api call the hook makes resolves to an empty answer.
  const api = new Proxy({ startSession } as Record<string, unknown>, {
    get: (t, k) => (k in t ? t[k as string] : async () => ({})),
  });
  return { ...real, api };
});
vi.mock('../config.js', async (orig) => ({
  ...((await orig()) as object),
  isConnectedMode: vi.fn(() => true),
  loadConfig: vi.fn(() => ({ apiKey: 'k', apiUrl: 'http://127.0.0.1:9' })),
  loadAgentConfig: vi.fn(() => ({ machineId: 'machine-r9', hostname: 'h', detectedTools: [], orgId: 'o' })),
  saveAgentConfig: vi.fn(),
}));

const has = (bin: string) => spawnSync(bin, ['--version'], { encoding: 'utf-8' }).status === 0;
const HG = has('hg');
const SVN = has('svn') && has('svnadmin');

let tmp: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;

beforeEach(() => {
  startSession.mockClear();
  // The hook prints its context payload to stdout; not under test here.
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'or70-r9-')));
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  process.env.HOME = path.join(tmp, 'home');
  process.env.USERPROFILE = process.env.HOME;
  fs.mkdirSync(process.env.HOME, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function run(cmd: string, args: string[], cwd: string) {
  const r = spawnSync(cmd, args, {
    cwd, encoding: 'utf-8',
    env: { ...process.env, HGPLAIN: '1', HGRCPATH: '', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
}

function hgClone(defaultPath?: string): string {
  const root = path.join(tmp, 'hgrepo');
  fs.mkdirSync(root, { recursive: true });
  run('hg', ['init'], root);
  if (defaultPath) fs.writeFileSync(path.join(root, '.hg', 'hgrc'), `[paths]\ndefault = ${defaultPath}\n`);
  return root;
}

function svnWc(): { wc: string; reposRoot: string } {
  const repo = path.join(tmp, 'svnrepo');
  run('svnadmin', ['create', repo], tmp);
  const url = `file://${repo}`;
  run('svn', ['mkdir', '-q', '-m', 'layout', `${url}/trunk`], tmp);
  const wc = path.join(tmp, 'wc');
  run('svn', ['checkout', '-q', `${url}/trunk`, wc], tmp);
  return { wc, reposRoot: url };
}

async function sessionStartIn(cwd: string): Promise<Record<string, any>> {
  const { handleSessionStart } = await import('../commands/hooks/session-start.js');
  await handleSessionStart({ cwd, session_id: `claude-${path.basename(cwd)}`, hook_event_name: 'SessionStart', source: 'startup' }, 'claude-code');
  expect(startSession).toHaveBeenCalledTimes(1);
  return startSession.mock.calls[0][0] as Record<string, any>;
}

describe('stripUrlCredentials', () => {
  it('drops user and token, keeps everything else', async () => {
    const { stripUrlCredentials } = await import('../vcs-root.js');
    expect(stripUrlCredentials('http://user:tok@host/repo')).toBe('http://host/repo');
    expect(stripUrlCredentials('https://dev@code.example.com:8443/g/r?x=1')).toBe('https://code.example.com:8443/g/r?x=1');
    expect(stripUrlCredentials('svn+ssh://rc@host/repos')).toBe('svn+ssh://host/repos');
    expect(stripUrlCredentials('http://host/a@b')).toBe('http://host/a@b');
    expect(stripUrlCredentials('/local/clone')).toBe('/local/clone');
  });
});

describe('session-start reports the remote of an hg clone / svn working copy', () => {
  it.skipIf(!HG)('(а) hg: paths.default without credentials', async () => {
    const root = hgClone('http://user:tok@host/repo');
    const body = await sessionStartIn(root);
    expect(body.repoPath).toBe(root);
    expect(body.repoUrl).toBe('http://host/repo');
  }, 30_000);

  it.skipIf(!SVN)('(б) svn: the repository root, not the checked-out ^/trunk', async () => {
    const { wc, reposRoot } = svnWc();
    const body = await sessionStartIn(wc);
    expect(body.repoPath).toBe(wc);
    expect(body.repoUrl).toBe(reposRoot);
  }, 30_000);

  it.skipIf(!HG)('(в) hg without paths.default: no repoUrl, the session is still started', async () => {
    const root = hgClone();
    const body = await sessionStartIn(root);
    expect(body.repoPath).toBe(root);
    expect(body.repoUrl).toBeUndefined();
  }, 30_000);

  it('(г) git: the origin remote, as before', async () => {
    const root = path.join(tmp, 'gitrepo');
    fs.mkdirSync(root, { recursive: true });
    run('git', ['init', '-q'], root);
    run('git', ['remote', 'add', 'origin', 'https://dev@code.example.com/acme/app.git'], root);
    const body = await sessionStartIn(root);
    expect(body.repoUrl).toBe('https://dev@code.example.com/acme/app.git');
  }, 30_000);
});

describe('ensureServerSession promotes an hg session with its remote', () => {
  it.skipIf(!HG)('re-registering a local- hg session sends paths.default without credentials', async () => {
    const root = hgClone('https://rc:secret@code.example.com/or70-hg');
    const { ensureServerSession } = await import('../commands/hooks.js');
    const state = {
      sessionId: 'local-hg', claudeSessionId: 'c', startedAt: '', prompts: ['hi'], repoPath: root, vcs: 'hg',
      headShaAtStart: null, headShaAtLastStop: null, prePromptSha: null, branch: null,
    } as any;
    expect(await ensureServerSession(state, root, 'claude-code', 'test')).toBe(true);
    expect(startSession.mock.calls[0][0].repoUrl).toBe('https://code.example.com/or70-hg');
  }, 30_000);
});

describe('hgDefaultPath (the hg commit hook\'s remote)', () => {
  it.skipIf(!HG)('publishes no credentials either', async () => {
    const root = hgClone('http://user:tok@host/repo');
    const { hgDefaultPath } = await import('../hg-attribution.js');
    expect(hgDefaultPath(root)).toBe('http://host/repo');
  });
});
