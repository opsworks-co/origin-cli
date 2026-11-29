import { describe, it, expect, vi } from 'vitest';
import {
  cloneWithOriginAccess, credentialFields, originAccessCloneArgs, repoAskedFor, runnerGitCredential, runnerHelperCommand,
} from '../runner-git-access.js';

const HELPER = "!'/usr/bin/node' '/opt/origin/dist/index.js' runner-git-credential";

describe('cloneWithOriginAccess', () => {
  it("clones with the machine's own access and asks Origin for nothing when that works", () => {
    const git = vi.fn(() => ({ status: 0, stderr: '' }));
    expect(cloneWithOriginAccess(git, 'git@github.com:acme/api.git', '/r/acme/api', HELPER)).toEqual({ status: 0, stderr: '', viaOrigin: false });
    expect(git.mock.calls).toEqual([[['clone', '--quiet', 'git@github.com:acme/api.git', '/r/acme/api']]]);
  });

  it("retries a GitHub repo over https with Origin's helper written into the clone", () => {
    const git = vi.fn()
      .mockReturnValueOnce({ status: 128, stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n' })
      .mockReturnValueOnce({ status: 0, stderr: '' });
    expect(cloneWithOriginAccess(git, 'git@github.com:acme/api.git', '/r/acme/api', HELPER)).toEqual({ status: 0, stderr: '', viaOrigin: true });
    expect(git.mock.calls[1][0]).toEqual([
      'clone', '--quiet',
      '-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, '-c', 'credential.useHttpPath=true',
      'https://github.com/acme/api.git', '/r/acme/api',
    ]);
  });

  it('says both refusals when Origin cannot read it either', () => {
    const git = vi.fn()
      .mockReturnValueOnce({ status: 128, stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled\n" })
      .mockReturnValueOnce({ status: 128, stderr: "remote: Repository not found.\nfatal: repository 'https://github.com/acme/api.git/' not found\n" });
    const r = cloneWithOriginAccess(git, 'https://github.com/acme/api.git', '/r/acme/api', HELPER);
    expect(r.status).toBe(128);
    expect(r.viaOrigin).toBe(false);
    expect(r.stderr).toBe("fatal: could not read Username for 'https://github.com': terminal prompts disabled — and with Origin's access: fatal: repository 'https://github.com/acme/api.git/' not found");
  });

  it("retries a repo on another https host, at the same URL, with Origin's helper", () => {
    const git = vi.fn()
      .mockReturnValueOnce({ status: 128, stderr: "fatal: could not read Username for 'https://code.rhodecode.com': terminal prompts disabled\n" })
      .mockReturnValueOnce({ status: 0, stderr: '' });
    const url = 'https://code.rhodecode.com/internal/rhodecode-enterprise-ee.git';
    expect(cloneWithOriginAccess(git, url, '/r/internal/rhodecode-enterprise-ee', HELPER)).toEqual({ status: 0, stderr: '', viaOrigin: true });
    expect(git.mock.calls[1][0]).toEqual([
      'clone', '--quiet',
      '-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, '-c', 'credential.useHttpPath=true',
      url, '/r/internal/rhodecode-enterprise-ee',
    ]);
  });

  it('says the refusal once when Origin has nothing for that host either', () => {
    const git = vi.fn(() => ({ status: 128, stderr: "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled\n" }));
    expect(cloneWithOriginAccess(git, 'https://gitlab.com/acme/api.git', '/r/acme/api', HELPER)).toEqual({
      status: 128, stderr: "fatal: could not read Username for 'https://gitlab.com': terminal prompts disabled", viaOrigin: false,
    });
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('does not retry a repo that is neither on GitHub nor at an https URL', () => {
    const git = vi.fn(() => ({ status: 128, stderr: 'fatal: Authentication failed\n' }));
    expect(cloneWithOriginAccess(git, 'git@gitlab.com:acme/api.git', '/r/acme/api', HELPER)).toMatchObject({ status: 128, viaOrigin: false });
    expect(cloneWithOriginAccess(git, 'http://code.rhodecode.com/internal/x.git', '/r/internal/x', HELPER)).toMatchObject({ status: 128, viaOrigin: false });
    expect(git).toHaveBeenCalledTimes(2);
  });

  it('the clone options reset other helpers first, so no keychain answers before or stores the token after', () => {
    expect(originAccessCloneArgs(HELPER)).toEqual(['-c', 'credential.helper=', '-c', `credential.helper=${HELPER}`, '-c', 'credential.useHttpPath=true']);
    expect(runnerHelperCommand({ node: "/n o'de", entry: 'C:\\origin\\index.js' })).toBe("!'/n o'\\''de' 'C:/origin/index.js' runner-git-credential");
  });
});

describe('runnerGitCredential', () => {
  const ask = (path: string, extra = '') => `protocol=https\nhost=github.com\npath=${path}\n${extra}\n`;
  // Built at run time so no secret scanner reads it as a real token.
  const TOKEN = ['ghs', 'readtoken'.padEnd(36, '0')].join('_');

  it('answers a github.com repo with the token Origin gave for exactly that repo', async () => {
    const out: string[] = [];
    const token = vi.fn(async () => TOKEN);
    await runnerGitCredential('get', { stdin: ask('acme/api.git'), out: (s) => out.push(s), token });
    expect(token).toHaveBeenCalledWith('acme/api');
    expect(out.join('')).toBe(`username=x-access-token\npassword=${TOKEN}\n`);
  });

  it('answers another https host with the login and token Origin holds for that server', async () => {
    const out: string[] = [];
    const token = vi.fn(async () => ({ token: TOKEN, username: 'origin-bot' }));
    await runnerGitCredential('get', { stdin: 'protocol=https\nhost=Code.RhodeCode.com\npath=internal/rhodecode-enterprise-ee.git\n\n', out: (s) => out.push(s), token });
    expect(token).toHaveBeenCalledWith('internal/rhodecode-enterprise-ee', 'code.rhodecode.com');
    expect(out.join('')).toBe(`username=origin-bot\npassword=${TOKEN}\n`);
  });

  it('stays silent when Origin has nothing for the host, or its answer could break out of a line', async () => {
    const out: string[] = [];
    const io = (answer: unknown) => ({ stdin: 'protocol=https\nhost=gitlab.com\npath=acme/api.git\n\n', out: (s: string) => out.push(s), token: vi.fn(async () => answer as never) });
    await runnerGitCredential('get', io(null));
    await runnerGitCredential('get', io({ token: TOKEN, username: 'a\nhost=evil.example.com' }));
    await runnerGitCredential('get', io({ token: 'a\nb', username: 'x' }));
    expect(out).toEqual([]);
  });

  it('stays silent for plain http, a request without a path, a path that is no repo, and store / erase', async () => {
    const out: string[] = [];
    const token = vi.fn(async () => TOKEN);
    const io = (stdin: string) => ({ stdin, out: (s: string) => out.push(s), token });
    await runnerGitCredential('get', io('protocol=http\nhost=code.rhodecode.com\npath=acme/api.git\n\n'));
    await runnerGitCredential('get', io('protocol=https\nhost=code.rhodecode.com\npath=../etc\n\n'));
    await runnerGitCredential('get', io('protocol=http\nhost=github.com\npath=acme/api.git\n\n'));
    await runnerGitCredential('get', io('protocol=https\nhost=github.com\n\n'));
    await runnerGitCredential('get', io(ask('acme/api/extra')));
    await runnerGitCredential('store', io(ask('acme/api.git', 'username=x\npassword=y')));
    await runnerGitCredential('erase', io(ask('acme/api.git')));
    expect(token).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('stays silent when Origin has no token, or the call fails', async () => {
    const out: string[] = [];
    await runnerGitCredential('get', { stdin: ask('acme/api.git'), out: (s) => out.push(s), token: async () => null });
    await runnerGitCredential('get', { stdin: ask('acme/api.git'), out: (s) => out.push(s), token: async () => { throw new Error('404'); } });
    await runnerGitCredential('get', { stdin: ask('acme/api.git'), out: (s) => out.push(s), token: async () => 'a\nhost=evil.example' });
    expect(out).toEqual([]);
  });

  it('reads git\'s fields up to the blank line', () => {
    expect(credentialFields('protocol=https\r\nhost=github.com\r\npath=a/b.git\r\n\r\nignored=1\n')).toEqual({ protocol: 'https', host: 'github.com', path: 'a/b.git' });
    expect(repoAskedFor({ protocol: 'https', host: 'GitHub.com', path: '/acme/api' })).toBe('acme/api');
    expect(repoAskedFor({ protocol: 'https', host: 'github.com', path: '../etc' })).toBeNull();
  });
});
