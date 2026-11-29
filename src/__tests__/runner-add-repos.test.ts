// Settings → Runners → Add repos on the runner's side (commands/runner-add-repos.ts
// and the hello in commands/review-runner.ts): the hello's `clone` list is
// cloned into ~/origin-runner, watched at once, reported in a second hello,
// remembered across restarts; a failed clone is reported as `cloneErrors`.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reviewRunnerCommand, askedRepos, type ReviewRunnerDeps, type RunnerHello, type HelloAnswer } from '../commands/review-runner.js';
import { cloneAskedRepos, gitComplaint, rememberedRepos, rememberRepo, type AddReposDeps } from '../commands/runner-add-repos.js';

function repoWithRemote(dir: string, remote: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const g = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  g('init', '-q', '-b', 'main');
  g('remote', 'add', 'origin', remote);
  return dir;
}

let tmp: string;
let app: string;
let lib: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-add-repos-'));
  app = repoWithRemote(path.join(tmp, 'app'), 'https://github.com/acme/app.git');
  lib = repoWithRemote(path.join(tmp, 'lib'), 'https://github.com/acme/lib.git');
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function fakeAddRepos(over: Partial<AddReposDeps> = {}) {
  const remembered: string[] = [];
  const gitCalls: string[][] = [];
  const deps: AddReposDeps = {
    dir: '/runner',
    isCheckout: () => false,
    mkdirp: () => {},
    git: (args) => { gitCalls.push(args); return { status: 0, stderr: '' }; },
    describe: (dir) => ({ path: dir, fullName: dir.split('/').slice(-2).join('/') }),
    remember: (dir) => remembered.push(dir),
    log: () => {},
    ...over,
  };
  return { deps, remembered, gitCalls };
}

describe('cloneAskedRepos', () => {
  it('clones what it does not watch into <dir>/<path>, remembers it, and goes by the server name', () => {
    const { deps, remembered, gitCalls } = fakeAddRepos({ describe: (dir) => ({ path: dir, fullName: 'acme/new' }) });
    const out = cloneAskedRepos(
      [{ name: 'acme/app', url: 'https://github.com/acme/app.git' }, { name: 'internal/new', url: 'https://rc.example.com/internal/new.git' }],
      new Set(['acme/app']),
      deps,
    );
    expect(gitCalls).toEqual([['clone', '--quiet', 'https://rc.example.com/internal/new.git', '/runner/internal/new']]);
    expect(out.added).toEqual([{ path: '/runner/internal/new', fullName: 'acme/new', names: ['acme/new', 'internal/new'] }]);
    expect(remembered).toEqual(['/runner/internal/new']);
    expect(out.errors).toEqual([]);
  });

  it("reports a clone that failed with git's error; fetches a folder that is already a checkout", () => {
    const failing = fakeAddRepos({ git: () => ({ status: 128, stderr: "Cloning into '/runner/acme/x'...\nfatal: Authentication failed\n" }) });
    expect(cloneAskedRepos([{ name: 'acme/x', url: 'https://github.com/acme/x.git' }], new Set(), failing.deps).errors)
      .toEqual([{ name: 'acme/x', error: "fatal: Authentication failed — and with Origin's access: fatal: Authentication failed" }]);
    expect(failing.remembered).toEqual([]);

    const there = fakeAddRepos({ isCheckout: () => true });
    expect(cloneAskedRepos([{ name: 'acme/x', url: 'https://github.com/acme/x.git' }], new Set(), there.deps).added).toHaveLength(1);
    expect(there.gitCalls).toEqual([['fetch', '--quiet', 'origin']]);

    const bad = fakeAddRepos();
    expect(cloneAskedRepos([{ name: 'acme/x', url: 'not a url' }], new Set(), bad.deps).errors[0].error).toMatch(/Not a git URL/);
  });

  it("keeps git's real complaint, not the access-rights boilerplate after it", () => {
    const tail = '\nPlease make sure you have the correct access rights\nand the repository exists.\n';
    expect(gitComplaint("Cloning into '/r/x'...\ngit@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n" + tail))
      .toBe('git@github.com: Permission denied (publickey). fatal: Could not read from remote repository.');
    expect(gitComplaint("Cloning into '/r/x'...\nfatal: could not read Username for 'https://github.com': terminal prompts disabled\n"))
      .toBe("fatal: could not read Username for 'https://github.com': terminal prompts disabled");
    expect(gitComplaint('')).toBe('unknown error');
  });

  it('remembers each path once, and forgets one that no longer exists', () => {
    const file = path.join(tmp, 'added.json');
    rememberRepo(app, file);
    rememberRepo(app, file);
    rememberRepo(path.join(tmp, 'gone'), file);
    expect(rememberedRepos(file)).toEqual([app]);
  });

  it('reads only well-formed clone entries from a hello', () => {
    expect(askedRepos({ clone: [{ name: 'a/b', url: 'https://x/a/b.git' }, { name: '', url: 'u' }, { name: 'c/d' }, 'x'] }))
      .toEqual([{ name: 'a/b', url: 'https://x/a/b.git' }]);
    expect(askedRepos(null)).toEqual([]);
  });
});

describe('the runner and Add repos', () => {
  function deps(hello: ReviewRunnerDeps['hello'], addRepos: AddReposDeps, remembered: string[] = []) {
    const lines: string[] = [];
    const d: ReviewRunnerDeps = {
      cwd: app,
      machineId: 'box',
      log: (l) => lines.push(l),
      claim: vi.fn(async () => ({ run: null })),
      runReview: vi.fn() as any,
      discover: () => [],
      sleep: async () => {},
      version: () => '1',
      exit: () => {},
      hello,
      addRepos,
      remembered: () => remembered,
    };
    return { d, lines };
  }
  // Hello's argument is mutated afterwards: keep a copy of each.
  const recorder = (answers: HelloAnswer[]) => {
    const sent: RunnerHello[] = [];
    const hello = vi.fn(async (data: RunnerHello) => { sent.push(structuredClone(data)); return answers.shift() ?? { slots: 0 }; });
    return { hello, sent };
  };

  it('clones what the hello asks for, watches it, and says so in a second hello at once', async () => {
    const { hello, sent } = recorder([{ slots: 0, clone: [{ name: 'acme/lib', url: 'https://github.com/acme/lib.git' }] }]);
    const add = fakeAddRepos({ describe: () => ({ path: lib, fullName: 'acme/lib' }) });
    const { d } = deps(hello, add.deps);
    await reviewRunnerCommand({ once: true, repo: [app] }, d);
    expect(sent.map((s) => s.repos)).toEqual([['acme/app'], ['acme/app', 'acme/lib']]);
    expect(sent[1]).not.toHaveProperty('cloneErrors');
  });

  it('reports a failed clone in the next hello, once', async () => {
    const { hello, sent } = recorder([{ slots: 0, clone: [{ name: 'acme/lib', url: 'https://github.com/acme/lib.git' }] }]);
    const add = fakeAddRepos({ git: () => ({ status: 128, stderr: 'fatal: repository not found' }) });
    const { d } = deps(hello, add.deps);
    await reviewRunnerCommand({ once: true, repo: [app] }, d);
    expect(sent[1].cloneErrors).toEqual([{ name: 'acme/lib', error: "fatal: repository not found — and with Origin's access: fatal: repository not found" }]);
    expect(sent[1].repos).toEqual(['acme/app']);
  });

  it('watches what Add repos cloned before, alongside --repo', async () => {
    const { hello, sent } = recorder([]);
    const { d } = deps(hello, fakeAddRepos().deps, [lib]);
    await reviewRunnerCommand({ once: true, repo: [app] }, d);
    expect(sent[0].repos).toEqual(['acme/app', 'acme/lib']);
  });
});
