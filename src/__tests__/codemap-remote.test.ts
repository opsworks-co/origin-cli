import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs, evict, readFacts, readSnapshot, writeFacts } from '../codemap/cache.js';
import { buildCodeMapContext, findSymbolTool, getCodeMapTool, getSymbolContextTool } from '../codemap/context.js';
import { REFRESH_MS, RETRY_MS, ensureDashboardMap, resetRemoteBackoff, type RemoteDeps } from '../codemap/remote.js';
import { CODEMAP_SCHEMA_VERSION, type FileFacts } from '../codemap/types.js';
import { NO_MAP_LINE } from '../codemap/messages.js';

let home: string;
let repo: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;

const sha = (n: number) => n.toString(16).padStart(40, '0');
const facts = (name: string, imports: FileFacts['imports'] = [], calls: FileFacts['calls'] = []): FileFacts => ({
  v: CODEMAP_SCHEMA_VERSION, lang: 'typescript', partial: false, lineCount: 20,
  symbols: [{ name, kind: 'function', startLine: 1, endLine: 5, exported: true }], imports, calls,
});
// The dashboard's map: b.ts imports and calls a.ts's alpha.
const SERVER_FACTS: Record<string, FileFacts> = {
  [sha(1)]: facts('alpha'),
  [sha(2)]: facts('beta', [{ specifier: './a', names: ['alpha'], line: 1 }], [{ callee: 'alpha', line: 3, inSymbol: 'beta' }]),
};
const SNAPSHOT = { id: 'snap-1', branch: 'main', commitSha: 'c'.repeat(40), createdAt: '2026-11-23T10:00:00.000Z', notMapped: 7, files: { 'src/a.ts': sha(1), 'src/b.ts': sha(2) } };

function fakeApi(snapshot: unknown = SNAPSHOT) {
  return {
    codemapSnapshot: vi.fn(async () => ({ repoId: 'r1', snapshot } as any)),
    codemapFacts: vi.fn(async (b: { blobShas: string[] }) => ({
      facts: b.blobShas.filter((s) => SERVER_FACTS[s]).map((s) => ({ blobSha: s, schemaVersion: CODEMAP_SCHEMA_VERSION, payload: JSON.stringify(SERVER_FACTS[s]) })),
    })),
  };
}
const deps = (api: ReturnType<typeof fakeApi>, extra: Partial<RemoteDeps> = {}): RemoteDeps => ({ api, isSignedIn: () => true, ...extra });

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}

beforeEach(() => {
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cmremote-home-')));
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cmremote-repo-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/acme/mapped.git');
  resetRemoteBackoff();
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('a checkout with no local map', () => {
  it('downloads the dashboard map and the tools answer from it, saying so', async () => {
    const api = fakeApi();
    expect(await ensureDashboardMap(repo, deps(api))).toBe(true);
    expect(api.codemapSnapshot).toHaveBeenCalledWith(expect.objectContaining({ remote: 'https://github.com/acme/mapped.git', path: repo }));

    const ov = getCodeMapTool(repo) as any;
    expect(ov.files).toBe(2);
    expect(ov.notMapped).toBe(7);
    expect(ov.source).toMatchObject({ kind: 'dashboard', branch: 'main', commitSha: 'c'.repeat(40) });
    expect(ov.source.note).toContain('main @ ccccccc');

    const found = findSymbolTool(repo, 'alph') as any;
    expect(found.source.kind).toBe('dashboard');
    expect(found.matches.map((h: any) => `${h.file}:${h.name}`)).toEqual(['src/a.ts:alpha']);

    const ctx = getSymbolContextTool(repo, { file: 'src/a.ts', includeHistory: false }) as any;
    expect(ctx.importedBy).toEqual(['src/b.ts']);
    expect(ctx.calledBy.map((e: any) => `${e.from}:${e.fromSymbol}`)).toEqual(['src/b.ts:beta']);
    expect(ctx.source.kind).toBe('dashboard');
  });

  it('fetches only the facts this machine lacks', async () => {
    writeFacts(codemapDirs(repo).shared, sha(1), SERVER_FACTS[sha(1)]);
    const api = fakeApi();
    await ensureDashboardMap(repo, deps(api));
    expect(api.codemapFacts).toHaveBeenCalledTimes(1);
    expect(api.codemapFacts.mock.calls[0][0].blobShas).toEqual([sha(2)]);
  });

  it('uses the cached download for an hour, then refreshes it', async () => {
    let now = 1_000_000;
    const api = fakeApi();
    await ensureDashboardMap(repo, deps(api, { now: () => now }));
    now += REFRESH_MS - 1;
    await ensureDashboardMap(repo, deps(api, { now: () => now }));
    expect(api.codemapSnapshot).toHaveBeenCalledTimes(1);
    now += 2;
    await ensureDashboardMap(repo, deps(api, { now: () => now }));
    expect(api.codemapSnapshot).toHaveBeenCalledTimes(2);
    // The facts were already here: the refresh asks for none.
    expect(api.codemapFacts).toHaveBeenCalledTimes(1);
  });

  it('a failed refresh keeps the older download, never throws, and backs off', async () => {
    let now = 1_000_000;
    await ensureDashboardMap(repo, deps(fakeApi(), { now: () => now }));
    now += REFRESH_MS + 1;
    const broken = fakeApi();
    broken.codemapSnapshot.mockRejectedValue(new Error('offline'));
    const onError = vi.fn();
    expect(await ensureDashboardMap(repo, deps(broken, { now: () => now, onError }))).toBe(true);
    expect(onError).toHaveBeenCalled();
    expect((getCodeMapTool(repo) as any).files).toBe(2);
    now += RETRY_MS - 1;
    await ensureDashboardMap(repo, deps(broken, { now: () => now }));
    expect(broken.codemapSnapshot).toHaveBeenCalledTimes(1);
  });

  it('no map on the dashboard: the tools keep the no-map error and the next ask waits', async () => {
    const api = fakeApi(null);
    expect(await ensureDashboardMap(repo, deps(api))).toBe(false);
    expect(getCodeMapTool(repo)).toEqual({ error: NO_MAP_LINE });
    await ensureDashboardMap(repo, deps(api));
    expect(api.codemapSnapshot).toHaveBeenCalledTimes(1);
  });

  it('not signed in: nothing is asked of the server', async () => {
    const api = fakeApi();
    expect(await ensureDashboardMap(repo, deps(api, { isSignedIn: () => false }))).toBe(false);
    expect(api.codemapSnapshot).not.toHaveBeenCalled();
    expect(findSymbolTool(repo, 'x')).toEqual({ error: NO_MAP_LINE });
  });

  it('drops bad shas, escaping paths and facts of another schema version', async () => {
    const api = fakeApi({ ...SNAPSHOT, files: { 'src/a.ts': sha(1), '../evil.ts': sha(2), 'x.ts': '../../etc/passwd', '/abs.ts': sha(1) } });
    api.codemapFacts.mockResolvedValue({ facts: [
      { blobSha: sha(1), schemaVersion: CODEMAP_SCHEMA_VERSION + 1, payload: JSON.stringify(SERVER_FACTS[sha(1)]) },
    ] });
    await ensureDashboardMap(repo, deps(api));
    expect(readSnapshot(codemapDirs(repo), 'remote')!.files).toEqual({ 'src/a.ts': sha(1) });
    expect(readFacts(codemapDirs(repo).shared, sha(1))).toBeNull();
  });

  it('eviction keeps the downloaded map’s facts', async () => {
    await ensureDashboardMap(repo, deps(fakeApi()));
    const dirs = codemapDirs(repo);
    evict(dirs, new Set(), Date.now() + 365 * 24 * 3600_000);
    expect(readFacts(dirs.shared, sha(2))).not.toBeNull();
  });

  it('once downloaded, session start tells the agent the tools answer from it', async () => {
    expect(buildCodeMapContext(repo)).toBeNull();
    await ensureDashboardMap(repo, deps(fakeApi()));
    const block = buildCodeMapContext(repo)!;
    expect(block).toContain("dashboard's map of main @ ccccccc");
    expect(block).toContain('find_symbol');
  });
});

describe('a checkout with its own map', () => {
  it('never asks the server, and the tools answer from the local map with no source', async () => {
    fs.writeFileSync(path.join(repo, 'local.ts'), 'export function onlyHere() { return 1; }\n');
    git('add', '.');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x');
    await buildCodeMap(repo);
    const api = fakeApi();
    expect(await ensureDashboardMap(repo, deps(api))).toBe(false);
    expect(api.codemapSnapshot).not.toHaveBeenCalled();
    const found = findSymbolTool(repo, 'onlyHere');
    expect(Array.isArray(found)).toBe(true);
    expect((getCodeMapTool(repo) as any).source).toBeUndefined();
  });
});
