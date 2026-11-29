// Auto-answer: a background run that stopped on a question Origin answered
// with the agent's own guess starts again on the same machine.
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { autoRestartRun, restartArgs, AUTO_RESTART_TRIES, type AutoRestartDeps } from '../background-supervisor.js';

function record(extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-auto-restart-'));
  const log = path.join(dir, 'run.log');
  const file = path.join(dir, 'run.json');
  fs.writeFileSync(file, JSON.stringify({ shortId: 'ori-f50c', agent: 'claude', repoId: 'repo1', serverRunId: 'run1', worktree: dir, log, branch: 'issue/ori-f50c-labels', publish: true, timeoutMin: 90, ...extra }));
  return { file, log, dir };
}

function deps(answers: Array<{ restart: boolean; pending?: boolean; reason: string }>, status = 0) {
  const calls: { started: Array<{ args: string[]; cwd: string }>; asked: number } = { started: [], asked: 0 };
  const d: AutoRestartDeps = {
    ask: async () => answers[Math.min(calls.asked++, answers.length - 1)],
    start: (args, cwd) => { calls.started.push({ args, cwd }); return { status, output: status ? 'boom' : '' }; },
    sleep: async () => {},
  };
  return { d, calls };
}

describe('auto-restart of a background run', () => {
  it('starts the issue again with the same agent, branch and limits, resuming the session', () => {
    expect(restartArgs({ shortId: 'ori-f50c', agent: 'codex', repoId: 'r', branch: 'b', publish: false, timeoutMin: 0 })).toEqual([
      'issue', 'start', 'ori-f50c', '--agent', 'codex', '--background', '--force', '--no-preflight', '--repo-id', 'r', '--branch', 'b', '--no-publish', '--timeout', '0',
    ]);
  });

  it('waits for the outcome, then restarts in the run\'s worktree and says so in the log', async () => {
    const { file, log, dir } = record();
    const { d, calls } = deps([{ restart: false, pending: true, reason: 'wait' }, { restart: true, reason: 'auto' }]);
    expect(await autoRestartRun(file, d)).toBe(true);
    expect(calls.asked).toBe(2);
    expect(calls.started).toHaveLength(1);
    expect(calls.started[0].cwd).toBe(dir);
    expect(calls.started[0].args.slice(0, 3)).toEqual(['issue', 'start', 'ori-f50c']);
    expect(fs.readFileSync(log, 'utf-8')).toContain('starting ori-f50c again');
  });

  it('does nothing when Origin says no, or the outcome never comes in', async () => {
    const no = deps([{ restart: false, reason: 'a person answered' }]);
    expect(await autoRestartRun(record().file, no.d)).toBe(false);
    expect(no.calls.started).toHaveLength(0);

    const never = deps([{ restart: false, pending: true, reason: 'wait' }]);
    expect(await autoRestartRun(record().file, never.d)).toBe(false);
    expect(never.calls.asked).toBe(AUTO_RESTART_TRIES);
    expect(never.calls.started).toHaveLength(0);
  });

  it('skips a run Origin never recorded, and logs a restart that failed', async () => {
    const unrecorded = deps([{ restart: true, reason: 'auto' }]);
    expect(await autoRestartRun(record({ serverRunId: null }).file, unrecorded.d)).toBe(false);
    expect(unrecorded.calls.asked).toBe(0);

    const { file, log } = record();
    expect(await autoRestartRun(file, deps([{ restart: true, reason: 'auto' }], 1).d)).toBe(false);
    expect(fs.readFileSync(log, 'utf-8')).toContain('Could not start ori-f50c again: boom');
  });
});
