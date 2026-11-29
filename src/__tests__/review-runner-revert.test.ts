// The runner takes "Switch off" from the dashboard: it asks for a revert run,
// builds and pushes the branch in the matching checkout, and reports.
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  depsForRunnerMode, revertCycle, reviewRunnerCommand, type ClaimedRevertRun, type ReviewRunnerDeps, type WatchedCheckout,
} from '../commands/review-runner.js';
import type { RevertResult } from '../commands/revert-prompt.js';

const checkouts: WatchedCheckout[] = [{ path: '/work/app', fullName: 'acme/app', names: ['acme/app'] } as WatchedCheckout];
const run: ClaimedRevertRun = {
  id: 'run1', repoFullName: 'Acme/App',
  patch: { sessionId: 'abcd1234-0000', promptIndex: 2, promptTitle: 'add a total', diff: 'diff --git a/a b/a\n', files: ['a'], branchName: 'revert/abcd1234-prompt-3' },
};

function deps(over: Partial<ReviewRunnerDeps> = {}) {
  const logs: string[] = [];
  const claimRevert = vi.fn(async () => ({ run: run as ClaimedRevertRun | null }));
  const runRevert = vi.fn((): RevertResult => ({ ok: true, pushed: true, branch: run.patch.branchName, commitSha: 'c0ffee', message: 'ok' }));
  const reportRevert = vi.fn(async () => ({}));
  const d = { machineId: 'box', log: (l: string) => logs.push(l), claimRevert, runRevert, reportRevert, ...over } as unknown as ReviewRunnerDeps;
  return { d, logs, claimRevert, runRevert, reportRevert };
}

describe('revertCycle', () => {
  it('claims a revert run, runs it in the matching checkout and reports the pushed branch', async () => {
    const { d, claimRevert, runRevert, reportRevert } = deps();
    expect(await revertCycle(checkouts, d)).toBe('ran');
    expect(claimRevert).toHaveBeenCalledWith({ machineId: 'box', repos: ['acme/app'] });
    expect(runRevert).toHaveBeenCalledWith('/work/app', run.patch);
    expect(reportRevert).toHaveBeenCalledWith('run1', { machineId: 'box', ok: true, pushed: true, branch: 'revert/abcd1234-prompt-3', commitSha: 'c0ffee', message: 'ok' });
  });

  it('a conflict is reported with its files', async () => {
    const { d, reportRevert } = deps({ runRevert: () => ({ ok: false, conflicts: ['cart.ts'], message: 'Later changes overlap' }) } as Partial<ReviewRunnerDeps>);
    expect(await revertCycle(checkouts, d)).toBe('ran');
    expect(reportRevert).toHaveBeenCalledWith('run1', { machineId: 'box', ok: false, pushed: false, conflicts: ['cart.ts'], message: 'Later changes overlap' });
  });

  it('no checkout for the repo is reported as a failure, and nothing is run', async () => {
    const { d, runRevert, reportRevert } = deps();
    expect(await revertCycle([{ path: '/work/lib', fullName: 'acme/lib', names: ['acme/lib'] } as WatchedCheckout], d)).toBe('ran');
    expect(runRevert).not.toHaveBeenCalled();
    expect(reportRevert).toHaveBeenCalledWith('run1', { machineId: 'box', ok: false, pushed: false, message: 'This runner has no checkout of Acme/App.' });
  });

  it('a revert that throws is reported as a failure', async () => {
    const { d, reportRevert } = deps({ runRevert: () => { throw new Error('disk full'); } } as Partial<ReviewRunnerDeps>);
    expect(await revertCycle(checkouts, d)).toBe('ran');
    expect(reportRevert).toHaveBeenCalledWith('run1', { machineId: 'box', ok: false, pushed: false, message: 'disk full' });
  });

  it('nothing queued, an older server, or a report that fails: it never throws', async () => {
    expect(await revertCycle(checkouts, deps({ claimRevert: async () => ({ run: null }) } as Partial<ReviewRunnerDeps>).d)).toBe('idle');
    expect(await revertCycle(checkouts, deps({ claimRevert: async () => { throw new Error('404'); } } as Partial<ReviewRunnerDeps>).d)).toBe('idle');
    const failing = deps({ reportRevert: async () => { throw new Error('offline'); } } as Partial<ReviewRunnerDeps>);
    expect(await revertCycle(checkouts, failing.d)).toBe('ran');
    expect(failing.logs.join('\n')).toContain('could not report');
    // A runner with no revert wiring (tests, older builds) does nothing.
    expect(await revertCycle(checkouts, { machineId: 'box', log: () => {} } as unknown as ReviewRunnerDeps)).toBe('idle');
  });
});

describe('a claim the runner cannot use', () => {
  it('a run with no patch is reported as a failure instead of stopping the runner', async () => {
    const { d, runRevert, reportRevert } = deps({ claimRevert: async () => ({ run: { id: 'run9', repoFullName: 'acme/app' } as unknown as ClaimedRevertRun }) } as Partial<ReviewRunnerDeps>);
    expect(await revertCycle(checkouts, d)).toBe('ran');
    expect(runRevert).not.toHaveBeenCalled();
    expect(reportRevert).toHaveBeenCalledWith('run9', { machineId: 'box', ok: false, pushed: false, message: 'The server sent a revert with nothing to undo.' });
  });

  it('a refused claim (not just an older server) is said once in the log', async () => {
    const refused = Object.assign(new Error('This key belongs to another runner'), { status: 403 });
    const { d, logs } = deps({ claimRevert: async () => { throw refused; } } as Partial<ReviewRunnerDeps>);
    await revertCycle(checkouts, d);
    await revertCycle(checkouts, d);
    expect(logs.filter((l) => l.includes('This key belongs to another runner'))).toHaveLength(1);
    // An older server's 404 stays silent.
    const old = deps({ claimRevert: async () => { throw Object.assign(new Error('Not found'), { status: 404 }); } } as Partial<ReviewRunnerDeps>);
    await revertCycle(checkouts, old.d);
    expect(old.logs).toEqual([]);
  });
});

describe('modes', () => {
  it('--local-ci-only never asks for revert runs; the other modes keep them', () => {
    const { d } = deps();
    const only = depsForRunnerMode({ localCiOnly: true }, d);
    expect('deps' in only && only.deps.claimRevert).toBeUndefined();
    const noCi = depsForRunnerMode({ localCi: false }, d);
    expect('deps' in noCi && typeof noCi.deps.claimRevert).toBe('function');
    const all = depsForRunnerMode({}, d);
    expect('deps' in all && typeof all.deps.claimRevert).toBe('function');
  });
});

describe('origin review runner --once', () => {
  it('asks for a revert run first, then for the rest, in a real checkout', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-runner-revert-'));
    try {
      const repo = path.join(tmp, 'app');
      fs.mkdirSync(repo);
      const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
      g('init', '-q', '-b', 'main');
      g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
      g('add', '.'); g('commit', '-q', '-m', 'init');
      g('remote', 'add', 'origin', 'https://github.com/acme/app.git');

      const order: string[] = [];
      const { d, runRevert, reportRevert } = deps({
        cwd: repo,
        claim: async () => { order.push('review'); return { run: null }; },
        claimRevert: async (data: { repos: string[] }) => { order.push(`revert:${data.repos.join(',')}`); return { run }; },
        discover: () => [],
        sleep: async () => {},
        version: () => '1.0.0',
        exit: () => {},
      } as Partial<ReviewRunnerDeps>);
      await reviewRunnerCommand({ once: true, repo: [repo] }, d);
      expect(order).toEqual(['revert:acme/app', 'review']);
      expect(runRevert).toHaveBeenCalledWith(fs.realpathSync(repo), run.patch);
      expect(reportRevert).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('the running daemon', () => {
  function realCheckout() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-runner-revert-'));
    const repo = path.join(tmp, 'app');
    fs.mkdirSync(repo);
    const g = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
    g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n'); g('add', '.'); g('commit', '-q', '-m', 'init');
    g('remote', 'add', 'origin', 'https://github.com/acme/app.git');
    return { tmp, repo };
  }
  const tick = () => new Promise((r) => setImmediate(r));

  it('takes a revert while its only slot is busy on a long review', async () => {
    const { tmp, repo } = realCheckout();
    try {
      let finishReview: () => void = () => {};
      let version = '1';
      const reviewRun = { id: 'rev-1', prNumber: 1, repoFullName: 'acme/app', reviewerName: 'R' };
      let handed = false;
      let revertHanded = false;
      const { d, reportRevert } = deps({
        cwd: repo,
        claim: async () => { if (handed) return { run: null }; handed = true; return { run: reviewRun }; },
        runReview: () => new Promise((resolve) => { finishReview = () => resolve({ runId: 'rev-1', ok: true } as never); }),
        claimRevert: async () => { if (revertHanded) return { run: null }; revertHanded = true; return { run }; },
        discover: () => [],
        sleep: tick,
        version: () => version,
        exit: () => {},
      } as Partial<ReviewRunnerDeps>);
      const running = reviewRunnerCommand({ repo: [repo] }, d);
      for (let i = 0; i < 50 && reportRevert.mock.calls.length === 0; i++) await tick();
      // The review is still going; the revert was taken and reported all the same.
      expect(reportRevert).toHaveBeenCalledTimes(1);
      version = '2';
      finishReview();
      await running;
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a paused runner takes no revert', async () => {
    const { tmp, repo } = realCheckout();
    try {
      let version = '1';
      let helloes = 0;
      const { d, claimRevert } = deps({
        cwd: repo,
        claim: async () => ({ run: null }),
        hello: async () => { helloes++; return { slots: 0 }; },
        discover: () => [],
        sleep: async () => { await tick(); if (helloes > 0) version = '2'; },
        version: () => version,
        exit: () => {},
      } as Partial<ReviewRunnerDeps>);
      await reviewRunnerCommand({ repo: [repo] }, d);
      expect(claimRevert).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
