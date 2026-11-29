// A Start run's fix must leave the machine: Codex committed bd01843 for issue
// e31db5e2 in its worktree, nobody pushed it, and the issue waited "in
// progress" for a merge that could not happen (2026-10-13). After a clean run
// Origin pushes the branch and opens the pull request — never merges.
import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describePublish, githubRepoOf, httpsRemoteOf, openHostPullRequest, publishIssueBranch, pushFailure, pullRequestBody, tokenPushEnv, type Exec, type PublishInput } from '../issue-publish.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A clone of a bare "origin" whose default branch is main, on `branch` with `commits` new commits. */
function repo(branch: string, commits: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-publish-'));
  const bare = path.join(dir, 'remote.git');
  const work = path.join(dir, 'work');
  git(dir, 'init', '--bare', '-b', 'main', bare);
  git(dir, 'init', '-b', 'main', work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'base');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-u', 'origin', 'main');
  git(work, 'remote', 'set-head', 'origin', 'main');
  git(work, 'checkout', '-b', branch);
  for (let i = 0; i < commits; i++) {
    fs.writeFileSync(path.join(work, `f${i}.txt`), `${i}\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-m', `fix part ${i} (e31db5e2)`);
  }
  return { bare, work };
}

/** Real git (isolated config); `gh` answered by `ghAnswer`, its calls recorded. */
function execWith(ghAnswer: (args: string[]) => { ok: boolean; stdout: string; stderr?: string }, remoteUrl?: string) {
  const ghCalls: string[][] = [];
  const exec: Exec = (cmd, args, cwd) => {
    if (cmd === 'gh') { ghCalls.push(args); const r = ghAnswer(args); return { ok: r.ok, stdout: r.stdout, stderr: r.stderr ?? '' }; }
    // The remote is a local bare repo; pretend its URL is GitHub's when asked.
    if (remoteUrl && args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: remoteUrl, stderr: '' };
    try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
  };
  return { exec, ghCalls };
}

const input = (cwd: string, extra: Partial<PublishInput> = {}): PublishInput => ({
  cwd, branch: 'issue/e31db5e2-slug', shortId: 'e31db5e2', title: 'Обрізані slug-и', agent: 'codex', ...extra,
});

describe('publishIssueBranch', () => {
  it('pushes the branch and opens a pull request titled after its one commit', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, ghCalls } = execWith((args) => args[1] === 'list'
      ? { ok: true, stdout: '' }
      : { ok: true, stdout: 'https://github.com/o/r/pull/12' }, 'https://github.com/o/r.git');
    const out = publishIssueBranch(input(r.work), exec);
    expect(out).toEqual({ kind: 'pr', url: 'https://github.com/o/r/pull/12', created: true });
    expect(git(r.bare, 'rev-parse', 'refs/heads/issue/e31db5e2-slug')).toBe(git(r.work, 'rev-parse', 'HEAD'));
    const create = ghCalls.find((a) => a[1] === 'create')!;
    expect(create).toEqual(expect.arrayContaining(['--repo', 'o/r', '--base', 'main', '--head', 'issue/e31db5e2-slug', '--title', 'fix part 0 (e31db5e2)']));
    expect(ghCalls.some((a) => a.includes('merge'))).toBe(false);
  });

  it('reuses the pull request already open for the branch', () => {
    const r = repo('issue/e31db5e2-slug', 2);
    const { exec, ghCalls } = execWith(() => ({ ok: true, stdout: 'https://github.com/o/r/pull/9' }), 'git@github.com:o/r.git');
    expect(publishIssueBranch(input(r.work), exec)).toEqual({ kind: 'pr', url: 'https://github.com/o/r/pull/9', created: false });
    expect(ghCalls.map((a) => a[1])).toEqual(['list', 'list']);
  });

  it('does nothing when the branch head is already merged (a squash merge leaves its commit "beyond main")', () => {
    // #2855 merged mid-run; at the end the run opened #2856 on the same commit.
    const r = repo('issue/e31db5e2-slug', 1);
    const head = git(r.work, 'rev-parse', 'HEAD');
    const { exec, ghCalls } = execWith((args) => args.includes('merged') ? { ok: true, stdout: head } : { ok: true, stdout: '' }, 'https://github.com/o/r.git');
    expect(publishIssueBranch(input(r.work), exec)).toEqual({ kind: 'skipped', reason: 'issue/e31db5e2-slug has nothing beyond its merged pull request' });
    expect(() => git(r.bare, 'rev-parse', '--verify', 'refs/heads/issue/e31db5e2-slug')).toThrow();
    expect(ghCalls.some((a) => a[1] === 'create')).toBe(false);
  });

  it('still opens a pull request for commits made after the branch merged', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const mergedHead = git(r.work, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(r.work, 'later.txt'), 'later\n');
    git(r.work, 'add', '.');
    git(r.work, 'commit', '-m', 'follow-up after the merge');
    const { exec } = execWith((args) => args.includes('merged') ? { ok: true, stdout: mergedHead }
      : args[1] === 'list' ? { ok: true, stdout: '' } : { ok: true, stdout: 'https://github.com/o/r/pull/13' }, 'https://github.com/o/r.git');
    expect(publishIssueBranch(input(r.work), exec)).toEqual({ kind: 'pr', url: 'https://github.com/o/r/pull/13', created: true });
  });

  it('does nothing when the commits change no files (an agent that found the work already done)', () => {
    const r = repo('issue/e31db5e2-slug', 0);
    git(r.work, 'commit', '--allow-empty', '-m', 'chore: close e31db5e2 as already fixed');
    const { exec, ghCalls } = execWith(() => ({ ok: true, stdout: '' }), 'https://github.com/o/r.git');
    expect(publishIssueBranch(input(r.work), exec)).toEqual({ kind: 'skipped', reason: 'the commits on issue/e31db5e2-slug change no files' });
    expect(() => git(r.bare, 'rev-parse', '--verify', 'refs/heads/issue/e31db5e2-slug')).toThrow();
    expect(ghCalls).toEqual([]);
  });

  it('does nothing when the agent committed nothing', () => {
    const r = repo('issue/e31db5e2-slug', 0);
    const { exec, ghCalls } = execWith(() => ({ ok: true, stdout: '' }), 'https://github.com/o/r.git');
    const out = publishIssueBranch(input(r.work), exec);
    expect(out).toEqual({ kind: 'skipped', reason: 'no commits on issue/e31db5e2-slug beyond main' });
    expect(() => git(r.bare, 'rev-parse', '--verify', 'refs/heads/issue/e31db5e2-slug')).toThrow();
    expect(ghCalls).toEqual([]);
  });

  it('does nothing when the checkout left the issue branch', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    git(r.work, 'checkout', 'main');
    const { exec } = execWith(() => ({ ok: true, stdout: '' }));
    expect(publishIssueBranch(input(r.work), exec)).toEqual({ kind: 'skipped', reason: 'the checkout is on main, not issue/e31db5e2-slug' });
  });

  it('a review fix only pushes: its pull request updates', () => {
    const r = repo('fix/review', 1);
    const { exec, ghCalls } = execWith(() => ({ ok: true, stdout: '' }), 'https://github.com/o/r.git');
    const out = publishIssueBranch(input(r.work, { branch: 'fix/review', pullRequest: 41 }), exec);
    expect(out).toEqual({ kind: 'pushed', note: 'pushed fix/review; pull request #41 updates' });
    expect(ghCalls).toEqual([]);
  });

  it('pushes but says so when the repo is not on GitHub, or gh is unusable', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    expect(publishIssueBranch(input(r.work), execWith(() => ({ ok: true, stdout: '' })).exec).kind).toBe('pushed');
    const noGh = publishIssueBranch(input(r.work), execWith(() => ({ ok: false, stdout: '', stderr: 'gh: not found' }), 'https://github.com/o/r').exec);
    expect(noGh).toEqual({ kind: 'pushed', note: 'pushed issue/e31db5e2-slug; gh is missing or not signed in, so open its pull request by hand' });
  });
});

describe('helpers', () => {
  it('a failed push names what the host said, not the last line of git\'s advice', () => {
    const noAccess = 'ERROR: Permission to acme/app.git denied to build-bot.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n';
    expect(pushFailure(noAccess)).toBe('ERROR: Permission to acme/app.git denied to build-bot. fatal: Could not read from remote repository.');
    expect(pushFailure(' ! [rejected]        x -> x (fetch first)\nerror: failed to push some refs to \'o\'\nhint: Updates were rejected\n')).toBe("! [rejected]        x -> x (fetch first) error: failed to push some refs to 'o'");
    expect(pushFailure('something odd\n')).toBe('something odd');
    expect(pushFailure('')).toBe('no output');
  });

  it('githubRepoOf reads https and ssh remotes, and nothing else', () => {
    expect(githubRepoOf('https://github.com/dolobanko/upplabs.com.git')).toBe('dolobanko/upplabs.com');
    expect(githubRepoOf('git@github.com:o/r.git')).toBe('o/r');
    expect(githubRepoOf('https://gitlab.com/o/r.git')).toBeNull();
  });

  it('the body closes a GitHub issue and lists the commits', () => {
    const body = pullRequestBody({ cwd: '', branch: 'b', shortId: '42', title: 'T', agent: 'claude', hostIssue: { provider: 'github', number: 42 } }, ['x (abc1234)']);
    expect(body.startsWith('Fixes #42\n')).toBe(true);
    expect(body).toContain('- x (abc1234)');
  });

  it('describePublish is one line for the log and the Start dialog', () => {
    expect(describePublish({ kind: 'pr', url: 'https://github.com/o/r/pull/1', created: true })).toBe('Opened pull request https://github.com/o/r/pull/1');
    expect(describePublish({ kind: 'skipped', reason: 'no origin' })).toBe('Did not push: no origin');
  });
});

describe("Origin's push token (a machine runner's run)", () => {
  // Built at run time so no secret scanner reads it as a real token.
  const TOKEN = ['ghs', 'testtoken'.padEnd(36, '0')].join('_');
  const DENIED = 'ERROR: Permission to o/r.git denied to deploy key\nfatal: Could not read from remote repository.\n';

  /** Real git, but the machine's own push / gh can be made to fail; calls with an env are recorded. */
  function runnerExec(opts: { ownPush: boolean; ownGh: boolean; tokenPush?: boolean }) {
    const calls: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    const exec: Exec = (cmd, args, cwd, _t, env) => {
      calls.push({ cmd, args, env });
      if (cmd === 'gh') {
        if (!env && !opts.ownGh) return { ok: false, stdout: '', stderr: 'gh: To get started with GitHub CLI, please run:  gh auth login' };
        if (args[1] === 'create') return { ok: true, stdout: 'https://github.com/o/r/pull/7\n', stderr: '' };
        return { ok: true, stdout: '', stderr: '' };
      }
      if (args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: 'git@github.com:o/r.git', stderr: '' };
      if (args[0] === 'push' && args[1] === '-u' && !opts.ownPush) return { ok: false, stdout: '', stderr: DENIED };
      if (args[0] === 'push' && args[1] === 'https://github.com/o/r.git') {
        if (opts.tokenPush === false) return { ok: false, stdout: '', stderr: 'remote: Permission to o/r.git denied to origin[bot].\nfatal: unable to access' };
        // Stands in for GitHub: the bare remote takes the same refspec.
        try { return { ok: true, stdout: git(cwd, 'push', 'origin', args[2]), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
      }
      try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
    };
    return { exec, calls };
  }

  it('pushes and opens the pull request with the token when the machine has no access', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, calls } = runnerExec({ ownPush: false, ownGh: false });
    expect(publishIssueBranch(input(r.work, { pushToken: TOKEN }), exec)).toEqual({ kind: 'pr', url: 'https://github.com/o/r/pull/7', created: true });

    // The work is on the remote, and the checkout knows it.
    expect(git(r.bare, 'rev-parse', 'refs/heads/issue/e31db5e2-slug')).toBe(git(r.work, 'rev-parse', 'HEAD'));
    expect(git(r.work, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/issue/e31db5e2-slug');

    const tokenPush = calls.find((c) => c.cmd === 'git' && c.args[1] === 'https://github.com/o/r.git')!;
    expect(tokenPush.args).toEqual(['push', 'https://github.com/o/r.git', 'HEAD:refs/heads/issue/e31db5e2-slug']);
    expect(tokenPush.env).toEqual(tokenPushEnv(TOKEN));
    // After a token push gh goes straight to the token.
    const create = calls.filter((c) => c.cmd === 'gh' && c.args[1] === 'create');
    expect(create).toHaveLength(1);
    expect(create[0].env).toEqual({ GH_TOKEN: TOKEN, GITHUB_TOKEN: TOKEN });
    // The token is in no argument list.
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(TOKEN);
  });

  it("leaves the token alone when the machine's own access does the job", () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, calls } = runnerExec({ ownPush: true, ownGh: true });
    expect(publishIssueBranch(input(r.work, { pushToken: TOKEN }), exec)).toMatchObject({ kind: 'pr', created: true });
    expect(calls.some((c) => c.env)).toBe(false);
  });

  it('opens the pull request with the token when the machine can push but gh is not signed in', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, calls } = runnerExec({ ownPush: true, ownGh: false });
    expect(publishIssueBranch(input(r.work, { pushToken: TOKEN }), exec)).toEqual({ kind: 'pr', url: 'https://github.com/o/r/pull/7', created: true });
    expect(calls.some((c) => c.cmd === 'git' && c.env)).toBe(false);
  });

  it('says both refusals when the token cannot push either', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec } = runnerExec({ ownPush: false, ownGh: false, tokenPush: false });
    const out = publishIssueBranch(input(r.work, { pushToken: TOKEN }), exec);
    expect(out.kind).toBe('skipped');
    expect(describePublish(out)).toBe("Did not push: git push failed: ERROR: Permission to o/r.git denied to deploy key fatal: Could not read from remote repository. — and with Origin's token: remote: Permission to o/r.git denied to origin[bot]. fatal: unable to access");
  });

  it('is not used for a repo that is not on GitHub', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const calls: Array<Record<string, string> | undefined> = [];
    const exec: Exec = (cmd, args, cwd, _t, env) => {
      calls.push(env);
      if (args[0] === 'push') return { ok: false, stdout: '', stderr: DENIED };
      try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
    };
    expect(publishIssueBranch(input(r.work, { pushToken: TOKEN }), exec).kind).toBe('skipped');
    expect(calls.some(Boolean)).toBe(false);
  });

  /** Real git; the remote reads as `remoteUrl`; the machine's own push fails; pushes to an https URL land in the bare repo. */
  function hostExec(remoteUrl: string) {
    const calls: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    const exec: Exec = (cmd, args, cwd, _t, env) => {
      calls.push({ cmd, args, env });
      if (args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: remoteUrl, stderr: '' };
      if (args[0] === 'push' && args[1] === '-u') return { ok: false, stdout: '', stderr: "fatal: could not read Username for 'https://code.rhodecode.com': terminal prompts disabled\n" };
      if (args[0] === 'push' && /^https:/.test(args[1])) {
        try { return { ok: true, stdout: git(cwd, 'push', 'origin', args[2]), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
      }
      try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
    };
    return { exec, calls };
  }

  it("pushes a RhodeCode or GitLab repo as the runner bot, signed in as the bot's account on that host only", () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, calls } = hostExec('https://code.rhodecode.com/internal/rhodecode-enterprise-ee');
    const out = publishIssueBranch(input(r.work, { pushToken: { token: TOKEN, username: 'rc-bot', host: 'code.rhodecode.com' } }), exec);
    expect(out).toMatchObject({ kind: 'pushed', hostPr: { head: 'issue/e31db5e2-slug', base: 'main' } });
    expect((out as any).hostPr.title).toBeTruthy();
    expect((out as any).hostPr.body).toContain('Origin issue `e31db5e2`');
    expect(git(r.bare, 'rev-parse', 'refs/heads/issue/e31db5e2-slug')).toBe(git(r.work, 'rev-parse', 'HEAD'));
    const botPush = calls.find((c) => c.cmd === 'git' && c.env)!;
    expect(botPush.args).toEqual(['push', 'https://code.rhodecode.com/internal/rhodecode-enterprise-ee', 'HEAD:refs/heads/issue/e31db5e2-slug']);
    expect(botPush.env).toEqual(tokenPushEnv(TOKEN, 'code.rhodecode.com', 'rc-bot'));
    expect(JSON.stringify(calls.map((c) => c.args))).not.toContain(TOKEN);
  });

  it('a push that landed but reported a failure still counts as pushed, so the pull request opens (rct-1, 2026-11-23)', () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const calls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    // The machine's push is cut off with no output after the host took it; the bot's push then fails.
    const exec: Exec = (cmd, args, cwd, _t, env) => {
      calls.push({ args, env });
      if (args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: 'https://code.rhodecode.com/u/dolobanko/origin-vote-test', stderr: '' };
      if (args[0] === 'push' && args[1] === '-u') { git(cwd, 'push', 'origin', args[3]); return { ok: false, stdout: '', stderr: '' }; }
      if (args[0] === 'push') return { ok: false, stdout: '', stderr: "error: failed to push some refs to 'https://code.rhodecode.com/u/dolobanko/origin-vote-test.git'\n" };
      if (args[0] === 'ls-remote') { try { return { ok: true, stdout: git(cwd, 'ls-remote', 'origin', args[2]), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr) }; } }
      try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
    };
    const out = publishIssueBranch(input(r.work, { pushToken: { token: TOKEN, username: 'rc-bot', host: 'code.rhodecode.com' } }), exec);
    expect(out).toMatchObject({ kind: 'pushed', hostPr: { head: 'issue/e31db5e2-slug', base: 'main' } });
    // It asked the host with the bot's credential, which is what can read it.
    const ask = calls.find((c) => c.args[0] === 'ls-remote')!;
    expect(ask.args).toEqual(['ls-remote', 'https://code.rhodecode.com/u/dolobanko/origin-vote-test', 'refs/heads/issue/e31db5e2-slug']);
    expect(ask.env).toEqual(tokenPushEnv(TOKEN, 'code.rhodecode.com', 'rc-bot'));
  });

  it('a failed push whose branch is not on the host, or is there at another commit, is still a failure', () => {
    for (const remoteHas of ['', 'deadbeef']) {
      const r = repo('issue/e31db5e2-slug', 1);
      const exec: Exec = (cmd, args, cwd) => {
        if (args[0] === 'remote' && args[1] === 'get-url') return { ok: true, stdout: 'https://code.rhodecode.com/u/x/y', stderr: '' };
        if (args[0] === 'push') return { ok: false, stdout: '', stderr: 'error: failed to push some refs\n' };
        if (args[0] === 'ls-remote') return { ok: true, stdout: remoteHas ? `${remoteHas}\trefs/heads/issue/e31db5e2-slug` : '', stderr: '' };
        try { return { ok: true, stdout: git(cwd, ...args), stderr: '' }; } catch (e: any) { return { ok: false, stdout: '', stderr: String(e.stderr || e.message) }; }
      };
      expect(publishIssueBranch(input(r.work, { pushToken: { token: TOKEN, username: 'rc-bot', host: 'code.rhodecode.com' } }), exec)).toMatchObject({ kind: 'skipped' });
      expect(publishIssueBranch(input(r.work), exec)).toMatchObject({ kind: 'skipped' });
    }
  });

  it("never sends the bot's credential to a host it was not given for", () => {
    const r = repo('issue/e31db5e2-slug', 1);
    const { exec, calls } = hostExec('git@gitlab.evil.example:internal/x.git');
    expect(publishIssueBranch(input(r.work, { pushToken: { token: TOKEN, username: 'rc-bot', host: 'code.rhodecode.com' } }), exec).kind).toBe('skipped');
    expect(calls.some((c) => c.env)).toBe(false);
  });

  it('httpsRemoteOf turns https and ssh remotes into the https URL git pushes to', () => {
    expect(httpsRemoteOf('https://code.rhodecode.com/internal/ee')).toEqual({ host: 'code.rhodecode.com', url: 'https://code.rhodecode.com/internal/ee' });
    expect(httpsRemoteOf('https://user@Git.Acme.com/g/sub/p.git')).toEqual({ host: 'git.acme.com', url: 'https://git.acme.com/g/sub/p.git' });
    expect(httpsRemoteOf('git@gitlab.com:g/p.git')).toEqual({ host: 'gitlab.com', url: 'https://gitlab.com/g/p.git' });
    expect(httpsRemoteOf('ssh://git@gitlab.com:2222/g/p.git')).toEqual({ host: 'gitlab.com', url: 'https://gitlab.com/g/p.git' });
    for (const bad of ['/srv/repos/x.git', 'http://code.rhodecode.com/x', 'https://h/../x', 'file:///x']) expect(httpsRemoteOf(bad)).toBeNull();
  });

  it('tokenPushEnv carries the token as a github.com auth header, with no credential helper', () => {
    const env = tokenPushEnv(TOKEN);
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraheader');
    expect(Buffer.from(env.GIT_CONFIG_VALUE_0.replace('AUTHORIZATION: basic ', ''), 'base64').toString()).toBe(`x-access-token:${TOKEN}`);
    expect(env).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '' });
  });
});

describe('openHostPullRequest (GitLab / RhodeCode)', () => {
  const pushed = { kind: 'pushed' as const, note: 'pushed b; not a GitHub repo, so open its pull request by hand', hostPr: { head: 'issue/x', base: 'main', title: 'Fix x', body: 'Origin issue `x`' } };

  it('opens the pull request through Origin and reports its link', async () => {
    const open = vi.fn(async () => ({ url: 'https://code.rhodecode.com/internal/ee/pull-request/9' }));
    const draft = vi.fn(async () => ({ existingPr: null }));
    expect(await openHostPullRequest('r1', pushed, { draft, open })).toEqual({ kind: 'pr', url: 'https://code.rhodecode.com/internal/ee/pull-request/9', created: true });
    expect(draft).toHaveBeenCalledWith('r1', 'issue/x');
    expect(open).toHaveBeenCalledWith('r1', { head: 'issue/x', base: 'main', title: 'Fix x', body: 'Origin issue `x`', draft: false });
  });

  it('reuses the open pull request the branch already has', async () => {
    const open = vi.fn();
    const out = await openHostPullRequest('r1', pushed, { draft: async () => ({ existingPr: { url: 'https://gitlab.com/g/p/-/merge_requests/3' } }), open });
    expect(out).toEqual({ kind: 'pr', url: 'https://gitlab.com/g/p/-/merge_requests/3', created: false });
    expect(open).not.toHaveBeenCalled();
  });

  it('says why when Origin cannot open it, and leaves other results alone', async () => {
    const out = await openHostPullRequest('r1', pushed, { draft: async () => ({}), open: async () => { throw new Error('The branch issue/x is not on the Git server.'); } });
    expect(describePublish(out)).toBe('Pushed issue/x; Origin could not open its pull request (The branch issue/x is not on the Git server.), so open it by hand');
    const pr = { kind: 'pr' as const, url: 'u', created: true };
    expect(await openHostPullRequest('r1', pr, { draft: vi.fn(), open: vi.fn() })).toBe(pr);
    expect((await openHostPullRequest(null, pushed, { draft: vi.fn(), open: vi.fn() })).kind).toBe('pushed');
  });
});
