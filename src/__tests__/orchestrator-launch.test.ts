// The runner's launch of an orchestrator issue: the same CLI, `issue start
// --background --force`, in the checkout; exit 0 = started, with the output.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { issueRunArgv, launchArgv, launchOrchestratorRun, runIdentityEnv } from '../commands/orchestrator-launch.js';

const run = { id: 'r1', repoFullName: 'acme/app', shortId: 'ori-7', agent: 'codex' };

describe('orchestrator launch', () => {
  it('runs `issue start <id> --agent <a> --background --force` with this CLI', () => {
    expect(launchArgv(run, ['/usr/bin/node', '/opt/origin/bin/origin'])).toEqual([
      '/usr/bin/node', ['/opt/origin/bin/origin', 'issue', 'start', 'ori-7', '--agent', 'codex', '--background', '--force'],
    ]);
  });

  it("passes the run's repo id, so the issue is read from that repo and not the one the checkout routes to", () => {
    expect(launchArgv({ ...run, repoId: 'repo-9a17' }, ['/usr/bin/node', '/opt/origin/bin/origin'])[1]).toEqual(
      ['/opt/origin/bin/origin', 'issue', 'start', 'ori-7', '--agent', 'codex', '--background', '--force', '--repo-id', 'repo-9a17'],
    );
  });

  it('launches an issue run the Start menu queued with its repo and run id, so `issue start` reports that run', () => {
    expect(issueRunArgv({ id: 'run-5', repoId: 'repo-9', repoFullName: 'acme/app', shortId: 'app-3', agent: 'claude' }, ['/usr/bin/node', '/opt/origin/bin/origin'])).toEqual([
      '/usr/bin/node', ['/opt/origin/bin/origin', 'issue', 'start', 'app-3', '--agent', 'claude', '--background', '--force', '--repo-id', 'repo-9', '--run-id', 'run-5'],
    ]);
  });

  it('launches a race arm on the branch the server named, as a race arm', () => {
    expect(issueRunArgv({ id: 'run-6', repoId: 'repo-9', repoFullName: 'acme/app', shortId: 'app-3', agent: 'codex', branch: 'issue/app-3-x-codex-box', raceArm: true }, ['/usr/bin/node', '/o'])[1].slice(-3))
      .toEqual(['--branch', 'issue/app-3-x-codex-box', '--race-arm']);
    // A branch without raceArm (never sent) is not passed on.
    expect(issueRunArgv({ id: 'run-6', repoId: 'repo-9', repoFullName: 'acme/app', shortId: 'app-3', agent: 'codex', branch: 'x' }, ['/usr/bin/node', '/o'])[1]).not.toContain('--branch');
  });

  it('passes the model picked in the Start dialog as --model, and nothing when there is none', () => {
    const argv = issueRunArgv({ id: 'run-7', repoId: 'repo-9', repoFullName: 'acme/app', shortId: 'app-3', agent: 'claude', model: 'claude-opus-5-5' }, ['/usr/bin/node', '/o'])[1];
    expect(argv.slice(-2)).toEqual(['--model', 'claude-opus-5-5']);
    expect(issueRunArgv({ id: 'run-7', repoId: 'repo-9', repoFullName: 'acme/app', shortId: 'app-3', agent: 'claude' }, ['/usr/bin/node', '/o'])[1]).not.toContain('--model');
  });

  it('resolves ok with the output on exit 0, not ok on a non-zero exit, in the given folder', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-launch-'));
    const script = path.join(dir, 'fake-origin.js');
    fs.writeFileSync(script, "const a = process.argv.slice(2); console.log('cwd=' + process.cwd()); console.log(a.join(' ')); process.exit(a.includes('ori-bad') ? 3 : 0);");
    const ok = await launchOrchestratorRun(run, dir, [process.execPath, script]);
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain('issue start ori-7 --agent codex --background --force');
    expect(ok.output).toContain(`cwd=${fs.realpathSync(dir)}`);
    const bad = await launchOrchestratorRun({ ...run, shortId: 'ori-bad' }, dir, [process.execPath, script]);
    expect(bad.ok).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gives up on a launch that hangs past its time limit', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-launch-'));
    const script = path.join(dir, 'hang.js');
    fs.writeFileSync(script, 'setInterval(() => {}, 1000);');
    const r = await launchOrchestratorRun(run, dir, [process.execPath, script], process.env, 300);
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/gave up/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// rct-1 (2026-11-22): a repo added through Add repos is a fresh clone with no
// git identity; on a box with no global one the agent's commit failed.
describe('a run commits as the person who started it when the checkout has no identity', () => {
  const issue = { id: 'q1', repoId: 'repo-1', repoFullName: 'acme/app', shortId: 'rct-1', agent: 'claude', author: { name: 'Ada Lovelace', email: 'ada@example.com' } };

  it('sets author and committer from the starter when git has none', () => {
    const env = runIdentityEnv(issue, '/x', { PATH: '/bin' }, () => false);
    expect(env).toMatchObject({ PATH: '/bin', GIT_AUTHOR_NAME: 'Ada Lovelace', GIT_COMMITTER_NAME: 'Ada Lovelace', GIT_AUTHOR_EMAIL: 'ada@example.com', GIT_COMMITTER_EMAIL: 'ada@example.com' });
  });

  it("keeps the box's own identity", () => {
    const env = runIdentityEnv(issue, '/x', { PATH: '/bin' }, () => true);
    expect(env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(env.GIT_AUTHOR_EMAIL).toBeUndefined();
  });

  it('fills only the half git is missing', () => {
    const env = runIdentityEnv(issue, '/x', {}, (k) => k === 'user.name');
    expect(env.GIT_AUTHOR_NAME).toBeUndefined();
    expect(env.GIT_AUTHOR_EMAIL).toBe('ada@example.com');
  });

  it('leaves the env alone for an older server that sends no author', () => {
    const { author: _a, ...old } = issue;
    const base = { PATH: '/bin' };
    expect(runIdentityEnv(old, '/x', base, () => false)).toBe(base);
  });

  it('reads a real repo with no identity as unset', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-ident-'));
    const empty = path.join(dir, 'empty.gitconfig');
    fs.writeFileSync(empty, '');
    spawnSync('git', ['init', '-q', dir]);
    const env = runIdentityEnv(issue, dir, { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' });
    expect(env.GIT_AUTHOR_EMAIL).toBe('ada@example.com');
    spawnSync('git', ['-C', dir, 'config', 'user.email', 'box@example.com']);
    spawnSync('git', ['-C', dir, 'config', 'user.name', 'Box']);
    const env2 = runIdentityEnv(issue, dir, { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' });
    expect(env2.GIT_AUTHOR_EMAIL).toBeUndefined();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
