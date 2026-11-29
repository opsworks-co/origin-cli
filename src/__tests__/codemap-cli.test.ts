import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { shouldSpawnCodeMapBuild, maybeSpawnCodeMapBuild } from '../codemap/background.js';
import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs } from '../codemap/cache.js';
import { renderOverview, renderFind, renderShow, NO_MAP_LINE, buildUploadLine } from '../commands/map.js';

const spawnMock = vi.hoisted(() => vi.fn((..._a: any[]) => ({ unref: () => {} })));
const ignored = vi.hoisted(() => ({ value: false }));
vi.mock('../ignore-repos.js', async (orig) => ({ ...((await orig()) as object), isRepoIgnored: () => ignored.value }));

let repo: string;
function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}
function write(rel: string, content: string): void {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function capture(fn: () => void): string {
  const out: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
  try { fn(); } finally { spy.mockRestore(); }
  return out.join('\n');
}

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-cli-')));
  git('init', '-q');
  write('a.ts', 'export function a() { return 1; }\n');
  write('b.ts', "import { a } from './a';\nexport function b() { return a(); }\n");
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
});
afterEach(() => {
  ignored.value = false;
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(codemapDirs(repo).shared, { recursive: true, force: true });
});

describe('shouldSpawnCodeMapBuild', () => {
  const base = { skipRepo: false, lastAttemptMs: 0, nowMs: 10 * 60_000 };
  it('skips ignored repos', () => expect(shouldSpawnCodeMapBuild({ ...base, skipRepo: true })).toBe(false));
  it('debounces within 2 minutes', () => {
    expect(shouldSpawnCodeMapBuild({ ...base, lastAttemptMs: base.nowMs - 119_000 })).toBe(false);
    expect(shouldSpawnCodeMapBuild({ ...base, lastAttemptMs: base.nowMs - 120_000 })).toBe(true);
  });
  it('spawns when not skipped and past the debounce', () => {
    expect(shouldSpawnCodeMapBuild(base)).toBe(true);
  });
});

describe('maybeSpawnCodeMapBuild', () => {
  const spawnIt = (t: number) => maybeSpawnCodeMapBuild(repo, t, spawnMock as any);
  beforeEach(() => { spawnMock.mockClear(); ignored.value = false; });
  it('spawns once detached+hidden, writes the marker, debounces, and skips ignored repos', () => {
    const now = 1_000_000;
    spawnIt(now);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [, args, opts] = spawnMock.mock.calls[0];
    expect(args.slice(-3)).toEqual(['map', 'build', '--background']);
    expect(opts).toMatchObject({ detached: true, windowsHide: true, stdio: 'ignore', cwd: repo });
    const marker = JSON.parse(fs.readFileSync(path.join(codemapDirs(repo).local, 'attempt.json'), 'utf-8'));
    expect(marker.at).toBe(now);
    spawnIt(now + 60_000);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    spawnIt(now + 120_000);
    expect(spawnMock).toHaveBeenCalledTimes(2);
    ignored.value = true;
    spawnIt(now + 10 * 60_000);
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });
});

describe('origin map commands', () => {
  it('prints the exact no-map line when nothing is built', () => {
    expect(capture(() => renderOverview(repo))).toBe(NO_MAP_LINE);
    expect(NO_MAP_LINE).toBe('No code map yet for this repo. Run: origin map build');
    expect(capture(() => renderFind(repo, 'a'))).toBe(NO_MAP_LINE);
    expect(capture(() => renderShow(repo, 'a.ts'))).toBe(NO_MAP_LINE);
  });

  it('find prints file:line  kind  name', async () => {
    await buildCodeMap(repo);
    expect(capture(() => renderFind(repo, 'a'))).toContain('a.ts:1  function  a');
  });

  it('overview prints counts', async () => {
    await buildCodeMap(repo);
    expect(capture(() => renderOverview(repo))).toMatch(/^2 files, 2 symbols/);
  });

  it('show lists imports, imported by, calls and history', async () => {
    await buildCodeMap(repo);
    const b = capture(() => renderShow(repo, 'b.ts:b'));
    expect(b).toContain('b.ts:b');
    expect(b).toContain('a.ts');
    expect(b).toContain('History');
    const a = capture(() => renderShow(repo, 'a.ts'));
    expect(a).toMatch(/Imported by \(1\)\n  b\.ts/);
    expect(capture(() => renderShow(repo, 'nope.ts'))).toContain('Not in the code map');
  });
});

// The dashboard's empty Map tab sends people to `origin map build`, so the build uploads and says so.
describe('buildUploadLine', () => {
  it('names each upload outcome worth a line, and stays quiet for the rest', () => {
    expect(buildUploadLine({ uploaded: 12, skipped: null }, null)).toBe('uploaded the default-branch map to Origin');
    expect(buildUploadLine({ uploaded: 0, skipped: 'unchanged' }, null)).toBe('Origin already has this map');
    expect(buildUploadLine({ uploaded: 0, skipped: 'not-connected' }, null)).toBe('not signed in, so the map stays on this machine (run: origin login)');
    expect(buildUploadLine({ uploaded: 0, skipped: 'ignored' }, null)).toBeNull();
    expect(buildUploadLine({ uploaded: 0, skipped: null }, new Error('Repo not found'))).toBe('upload failed: Repo not found');
  });
});
