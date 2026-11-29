import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { upgradeReport, issueRunsInFlight, selfUpgrade, upgradeFailureLine, type SelfUpgradeDeps } from '../runner-self-upgrade.js';

function deps(over: Partial<SelfUpgradeDeps> = {}): SelfUpgradeDeps {
  return { enabled: () => true, current: () => '0.20261117.2323', latest: async () => '0.20261118.210', inFlight: () => [], upgrade: () => ({ status: 0, output: '' }), ...over };
}

describe('selfUpgrade', () => {
  it('runs the upgrade when a newer CLI is out, and reports the version now on disk', async () => {
    let onDisk = '0.20261117.2323';
    const upgrade = vi.fn(() => { onDisk = '0.20261118.210'; return { status: 0, output: '✓ Now running 0.20261118.210!' }; });
    expect(await selfUpgrade(deps({ current: () => onDisk, upgrade }))).toEqual({ kind: 'upgraded', from: '0.20261117.2323', to: '0.20261118.210' });
    expect(upgrade).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the CLI is current, or newer than the release (a local build)', async () => {
    const upgrade = vi.fn(() => ({ status: 0, output: '' }));
    expect(await selfUpgrade(deps({ latest: async () => '0.20261117.2323', upgrade }))).toEqual({ kind: 'current' });
    expect(await selfUpgrade(deps({ latest: async () => '0.20261101.1', upgrade }))).toEqual({ kind: 'current' });
    expect(upgrade).not.toHaveBeenCalled();
  });

  it('does nothing when the machine opted out, or the server cannot say what is newest', async () => {
    const upgrade = vi.fn(() => ({ status: 0, output: '' }));
    const latest = vi.fn(async () => '0.20261118.210');
    expect(await selfUpgrade(deps({ enabled: () => false, latest, upgrade }))).toEqual({ kind: 'off' });
    expect(latest).not.toHaveBeenCalled();
    expect(await selfUpgrade(deps({ latest: async () => null, upgrade }))).toMatchObject({ kind: 'unknown' });
    expect(await selfUpgrade(deps({ latest: async () => { throw new Error('offline'); }, upgrade }))).toMatchObject({ kind: 'unknown' });
    expect(await selfUpgrade(deps({ current: () => null, upgrade }))).toMatchObject({ kind: 'unknown' });
    expect(upgrade).not.toHaveBeenCalled();
  });

  it('is a failure when the upgrade exits 0 but the binary on disk did not move', async () => {
    expect(await selfUpgrade(deps({ upgrade: () => ({ status: 0, output: '⚠ npm install succeeded but the active origin binary was not updated.\n' }) })))
      .toEqual({ kind: 'failed', from: '0.20261117.2323', to: '0.20261118.210', why: '⚠ npm install succeeded but the active origin binary was not updated.' });
    expect(await selfUpgrade(deps({ upgrade: () => ({ status: 1, output: 'npm ERR! EACCES: permission denied\n\n' }) })))
      .toMatchObject({ kind: 'failed', why: 'npm ERR! EACCES: permission denied' });
  });

  it('upgradeFailureLine strips colour and falls back to the exit status', () => {
    expect(upgradeFailureLine(1, '\u001b[31m  boom\u001b[0m\n')).toBe('boom');
    expect(upgradeFailureLine(3, '')).toBe('origin upgrade exited 3');
    expect(upgradeFailureLine(null, '')).toBe('origin upgrade could not start');
  });

  it('upgradeFailureLine names the error, not the "try manually" hint after it (origin-review-runners, 2026-11-23)', () => {
    const out = (...l: string[]) => l.join('\n') + '\n';
    expect(upgradeFailureLine(1, out('  Upgrading: 0.20261123.450 → 0.20261123.1637', '  Downloading...', '  Installing...', '\u001b[31m  npm error code EACCES\u001b[0m', '\u001b[31m\n  Upgrade failed. Try manually:\u001b[0m', '\u001b[90m    npm i -g https://getorigin.io/cli/origin-cli-latest.tgz\n\u001b[0m')))
      .toBe('npm error code EACCES');
    expect(upgradeFailureLine(1, out('  Permission denied. Please run manually with elevated permissions:', '    sudo npm install -g https://getorigin.io/cli/origin-cli-latest.tgz', '  Upgrade failed. Try manually:', '    npm i -g https://getorigin.io/cli/origin-cli-latest.tgz')))
      .toBe('Permission denied. Please run manually with elevated permissions');
    expect(upgradeFailureLine(0, out('  ⚠ npm install succeeded but the active origin binary was not updated.', '    This usually means origin was installed with a different Node/npm.', '  Try one of these:', '    npm i -g https://getorigin.io/cli/origin-cli-latest.tgz', "    # Or if using nvm, make sure you're on the right Node version first")))
      .toBe('⚠ npm install succeeded but the active origin binary was not updated.');
    // Only a hint: it is still better than nothing.
    expect(upgradeFailureLine(1, 'npm i -g https://getorigin.io/cli/origin-cli-latest.tgz\n')).toBe('npm i -g https://getorigin.io/cli/origin-cli-latest.tgz');
  });
});

describe('an upgrade waits for issue runs', () => {
  it('does not upgrade while an issue run is going, and does not even look when nothing newer is out', async () => {
    const upgrade = vi.fn(() => ({ status: 0, output: '' }));
    const inFlight = vi.fn(() => ['ori-f50c']);
    expect(await selfUpgrade(deps({ inFlight, upgrade }))).toEqual({ kind: 'waiting', from: '0.20261117.2323', to: '0.20261118.210', runs: ['ori-f50c'] });
    expect(upgrade).not.toHaveBeenCalled();
    inFlight.mockClear();
    expect(await selfUpgrade(deps({ latest: async () => '0.20261117.2323', inFlight, upgrade }))).toEqual({ kind: 'current' });
    expect(inFlight).not.toHaveBeenCalled();
  });

  it('issueRunsInFlight: a run whose supervisor is alive, also after its agent exited; not an ended, stale or broken one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-runs-'));
    const now = Date.parse('2026-11-18T04:00:00Z');
    const rec = (name: string, r: Record<string, unknown>) => fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(r));
    const log = path.join(dir, 'publishing.log');
    fs.writeFileSync(log, '[origin] agent exited with code 0\n');
    rec('going', { shortId: 'ori-1', pid: 101, startedAt: '2026-11-18T03:30:00Z', timeoutMin: 120 });
    // The agent is done, the supervisor is still pushing and opening the pull request.
    rec('publishing', { shortId: 'ori-2', pid: 102, startedAt: '2026-11-18T03:00:00Z', timeoutMin: 120, log });
    rec('ended', { shortId: 'ori-3', pid: 103, startedAt: '2026-11-18T03:50:00Z', timeoutMin: 120 });
    // Past its limit: pid 104 now belongs to something else.
    rec('recycled', { shortId: 'ori-4', pid: 104, startedAt: '2026-11-17T20:00:00Z', timeoutMin: 120 });
    rec('no-limit', { shortId: 'ori-5', pid: 105, startedAt: '2026-11-17T10:00:00Z', timeoutMin: 0 });
    rec('no-limit-old', { shortId: 'ori-6', pid: 106, startedAt: '2026-11-16T10:00:00Z', timeoutMin: 0 });
    rec('never-spawned', { shortId: 'ori-7', pid: 0, startedAt: '2026-11-18T03:59:00Z' });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{not json');
    fs.writeFileSync(path.join(dir, 'going.log'), 'not a record');
    const alive = (pid: number) => pid !== 103;
    expect(issueRunsInFlight(dir, alive, now).sort()).toEqual(['ori-1', 'ori-2', 'ori-5']);
    expect(issueRunsInFlight(path.join(dir, 'missing'), alive, now)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('what the hello says about upgrading', () => {
  it('names why a runner is not current, and nothing once it is', () => {
    expect(upgradeReport({ kind: 'current' })).toBeNull();
    expect(upgradeReport({ kind: 'upgraded', from: '1', to: '2' })).toBeNull();
    expect(upgradeReport({ kind: 'failed', from: '1', to: '2', why: 'EACCES' })).toEqual({ state: 'failed', to: '2', why: 'EACCES' });
    expect(upgradeReport({ kind: 'waiting', from: '1', to: '2', runs: ['rct-1'] })).toEqual({ state: 'waiting', to: '2', why: 'Waiting for the issue run on rct-1 to end.' });
    expect(upgradeReport({ kind: 'off' })?.state).toBe('off');
    expect(upgradeReport({ kind: 'unknown', why: 'Could not reach the server to check for a newer CLI.' })).toEqual({ state: 'unknown', why: 'Could not reach the server to check for a newer CLI.' });
  });

  it('says which part of the check it could not do', async () => {
    const base = { enabled: () => true, inFlight: () => [], upgrade: () => ({ status: 0, output: '' }) };
    expect(await selfUpgrade({ ...base, current: () => null, latest: async () => '2' })).toEqual({ kind: 'unknown', why: 'Cannot read the installed CLI version.' });
    expect(await selfUpgrade({ ...base, current: () => '1', latest: async () => null })).toEqual({ kind: 'unknown', why: 'Could not reach the server to check for a newer CLI.' });
  });
});
