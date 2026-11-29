// OR-57: a CLI older than the server's line-attribution minimum keeps
// capturing (nothing is blocked) but writes commit-level notes. It says so —
// in the update banner, in doctor/status from the update-check cache, and in
// the session-start hook from the server's `cli.belowMinimum`. These pin the
// pure pieces and the cache: an old cache without `minVersion` still reads,
// and `autoUpdate false` means no network and no error.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  cachedLineAttributionNotice,
  checkForUpdate,
  formatLineAttributionNotice,
  formatUpdateBanner,
  getCurrentVersion,
  isBelowMinimum,
  lineAttributionNoticeFromStart,
} from '../version-check.js';
import { clearConfigCache } from '../config.js';

const originDir = () => path.join(os.homedir(), '.origin');
const cacheFile = () => path.join(originDir(), 'last-update-check.json');
const configFile = () => path.join(originDir(), 'config.json');

function writeCache(entry: Record<string, unknown>) {
  fs.mkdirSync(originDir(), { recursive: true });
  fs.writeFileSync(cacheFile(), JSON.stringify(entry));
}

describe('the notice text', () => {
  it('names both versions, the consequence and the fix on one line', () => {
    const line = formatLineAttributionNotice('0.20261016.1630', '0.20261017.2231');
    expect(line).toBe(
      'Origin CLI 0.20261016.1630 is older than 0.20261017.2231: your commits get commit-level (approximate) attribution. Run: origin upgrade',
    );
    expect(line).not.toContain('\n');
  });

  it('compares versions numerically and says nothing for unreadable ones', () => {
    expect(isBelowMinimum('0.20261017.2230', '0.20261017.2231')).toBe(true);
    expect(isBelowMinimum('0.20261017.924', '0.20261017.2231')).toBe(true);
    expect(isBelowMinimum('0.20261017.2231', '0.20261017.2231')).toBe(false);
    expect(isBelowMinimum('0.20261118.1430', '0.20261017.2231')).toBe(false);
    expect(isBelowMinimum('0.20261016.1630', undefined)).toBe(false);
    expect(isBelowMinimum(null, '0.20261017.2231')).toBe(false);
    expect(isBelowMinimum('junk', '0.20261017.2231')).toBe(false);
  });
});

describe('the session start response', () => {
  it('a belowMinimum flag with a readable minimum gives the notice', () => {
    expect(lineAttributionNoticeFromStart({ belowMinimum: true, minVersion: '0.20261017.2231' }, '0.20261016.1630'))
      .toBe(formatLineAttributionNotice('0.20261016.1630', '0.20261017.2231'));
  });

  it('anything else gives nothing', () => {
    for (const cli of [undefined, null, 'yes', {}, { belowMinimum: false, minVersion: '0.20261017.2231' },
      { belowMinimum: 'true', minVersion: '0.20261017.2231' }, { belowMinimum: true }, { belowMinimum: true, minVersion: 'x' }]) {
      expect(lineAttributionNoticeFromStart(cli, '0.20261016.1630')).toBeNull();
    }
  });
});

describe('the update banner', () => {
  it('adds the consequence only below the minimum', () => {
    const base = { current: '0.20261016.1630', latest: '0.20261118.1430', updateAvailable: true };
    expect(formatUpdateBanner({ ...base, minVersion: '0.20261017.2231' })).toContain('commit-level (approximate) attribution');
    expect(formatUpdateBanner(base)).not.toContain('commit-level');
    expect(formatUpdateBanner({ ...base, current: '0.20261018.1000', minVersion: '0.20261017.2231' })).not.toContain('commit-level');
  });
});

describe('the update-check cache', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fs.rmSync(cacheFile(), { force: true });
    fs.rmSync(configFile(), { force: true });
    clearConfigCache();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(cacheFile(), { force: true });
    fs.rmSync(configFile(), { force: true });
    clearConfigCache();
  });

  it('a cache written before OR-57 (no minVersion) still reads, with no minimum', async () => {
    writeCache({ latest: '99.99999999.9999', checkedAt: new Date().toISOString() });
    const r = await checkForUpdate();
    expect(r).toMatchObject({ latest: '99.99999999.9999', updateAvailable: true });
    expect(r).not.toHaveProperty('minVersion');
    expect(cachedLineAttributionNotice()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a cached minimum above this CLI gives the notice for doctor/status — even past the TTL, without network', () => {
    const current = getCurrentVersion()!;
    writeCache({ latest: '99.99999999.9999', checkedAt: '2020-01-01T00:00:00Z', minVersion: '99.99999999.9999' });
    expect(cachedLineAttributionNotice()).toBe(formatLineAttributionNotice(current, '99.99999999.9999'));
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a cached minimum at or below this CLI, or a junk one, gives nothing', () => {
    writeCache({ latest: '0.1.0', checkedAt: new Date().toISOString(), minVersion: '0.20261017.2231' });
    expect(cachedLineAttributionNotice('0.20261118.1430')).toBeNull();
    writeCache({ latest: '0.1.0', checkedAt: new Date().toISOString(), minVersion: 'soon' });
    expect(cachedLineAttributionNotice('0.20261016.1630')).toBeNull();
    fs.writeFileSync(cacheFile(), 'not json');
    expect(cachedLineAttributionNotice('0.20261016.1630')).toBeNull();
  });

  it('a fresh check stores the server minVersion in the cache', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({ version: '99.99999999.9999', downloadUrl: 'https://x/cli.tgz', minVersion: '0.20261017.2231' }),
    });
    const r = await checkForUpdate();
    expect(r?.minVersion).toBe('0.20261017.2231');
    expect(JSON.parse(fs.readFileSync(cacheFile(), 'utf-8')).minVersion).toBe('0.20261017.2231');
  });

  it('an older server without minVersion caches none', async () => {
    fetchSpy.mockResolvedValue({ ok: true, json: async () => ({ version: '99.99999999.9999' }) });
    const r = await checkForUpdate();
    expect(r).not.toHaveProperty('minVersion');
    expect(JSON.parse(fs.readFileSync(cacheFile(), 'utf-8'))).not.toHaveProperty('minVersion');
  });

  it('autoUpdate false: no network and no error', async () => {
    fs.mkdirSync(originDir(), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify({ autoUpdate: false }));
    clearConfigCache();
    await expect(checkForUpdate()).resolves.toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
