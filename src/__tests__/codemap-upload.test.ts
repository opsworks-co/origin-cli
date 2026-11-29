import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

const ignored = vi.hoisted(() => ({ repo: false, bakeoff: false }));
vi.mock('../ignore-repos.js', () => ({ isRepoIgnored: () => ignored.repo }));
vi.mock('../memory.js', () => ({ isBakeoffRepo: () => ignored.bakeoff }));
// The default sign-in check reads the real config module; tests steer it here.
const cfg = vi.hoisted(() => ({ config: null as null | { apiKey?: string; mode?: string } }));
vi.mock('../config.js', async (orig) => {
  const actual = (await orig()) as any;
  return {
    ...actual,
    loadConfig: () => cfg.config,
    isConnectedMode: () => (cfg.config?.mode === 'standalone' ? false : !!cfg.config?.apiKey),
  };
});

import { uploadCodeMap, chunkFacts } from '../codemap/upload.js';
import { MAPPED_EXTENSIONS } from '../codemap/parse.js';
import { codemapDirs, writeSnapshot, writeFacts } from '../codemap/cache.js';
import { CODEMAP_SCHEMA_VERSION, type FileFacts } from '../codemap/types.js';

let repo: string;
const sha = (n: number) => n.toString(16).padStart(40, '0');
const COMMIT = 'c'.repeat(40);

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}
const facts = (n: number): FileFacts => ({ v: CODEMAP_SCHEMA_VERSION, language: 'typescript', symbols: [], imports: [], calls: [], loc: n } as unknown as FileFacts);

function seed(count: number, commitSha: string | null = COMMIT): void {
  const dirs = codemapDirs(repo);
  const files: Record<string, string> = {};
  for (let i = 1; i <= count; i++) {
    files[`f${i}.ts`] = sha(i);
    writeFacts(dirs.shared, sha(i), facts(i));
  }
  writeSnapshot(dirs, 'default', { v: CODEMAP_SCHEMA_VERSION, commitSha, branch: 'main', builtAt: new Date().toISOString(), files, notMapped: ['x.bin'] });
}

function fakeApi(missing?: (shas: string[]) => string[]) {
  const uploads: any[] = [];
  const missingCalls: any[] = [];
  const api = {
    codemapMissing: vi.fn(async (b: any) => { missingCalls.push(b); return { repoId: 'r1', missing: missing ? missing(b.blobShas) : b.blobShas }; }),
    codemapUpload: vi.fn(async (b: any) => { uploads.push(b); return { repoId: 'r1', stored: b.facts.length, snapshot: !!b.final }; }),
  };
  return { api: api as any, uploads, missingCalls };
}

const uploadedJson = () => {
  try { return JSON.parse(fs.readFileSync(path.join(codemapDirs(repo).shared, 'uploaded.json'), 'utf-8')); } catch { return null; }
};

beforeEach(() => {
  ignored.repo = false; ignored.bakeoff = false;
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-upload-')));
  git('init', '-q');
  git('remote', 'add', 'origin', 'git@github.com:acme/widgets.git');
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(codemapDirs(repo).shared, { recursive: true, force: true });
});

describe('uploadCodeMap', () => {
  it('sends only the facts the server lacks, with the snapshot on the final request', async () => {
    seed(3);
    const f = fakeApi((s) => s.filter((x) => x !== sha(2)));
    const r = await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(r).toEqual({ uploaded: 2, skipped: null });
    expect(f.uploads).toHaveLength(1);
    const u = f.uploads[0];
    expect(u.facts.map((x: any) => x.blobSha).sort()).toEqual([sha(1), sha(3)]);
    expect(u.facts[0]).toMatchObject({ schemaVersion: CODEMAP_SCHEMA_VERSION });
    expect(typeof u.facts[0].payload).toBe('string');
    expect(u).toMatchObject({ remote: 'git@github.com:acme/widgets.git', path: repo, branch: 'main', commitSha: COMMIT, notMapped: 1, final: true });
    expect(Object.keys(u.files)).toHaveLength(3);
    expect(u.edges).toEqual({ imports: [] });
    expect(uploadedJson()).toMatchObject({ commitSha: COMMIT });
  });

  it('sends 4,500 missing facts as three chunks, only the last final', async () => {
    seed(4500);
    const f = fakeApi();
    const r = await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(r.uploaded).toBe(4500);
    expect(f.uploads.map((u) => u.facts.length)).toEqual([2000, 2000, 500]);
    expect(f.uploads.map((u) => !!u.final)).toEqual([false, false, true]);
  });

  it('sends edges (imports only, no calls) on the final request alone', async () => {
    seed(2500);
    const f = fakeApi();
    await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(f.uploads).toHaveLength(2);
    expect(f.uploads[0]).not.toHaveProperty('edges');
    expect(f.uploads[1].edges).toEqual({ imports: [] });
    expect(f.uploads[1].edges).not.toHaveProperty('calls');
  });

  it('chunks by payload bytes as well as count', () => {
    const f = (n: number) => ({ payload: 'x'.repeat(n) });
    const sizes = (xs: { payload: string }[]) => chunkFacts(xs, 2000, 100).map((c) => c.length);
    expect(sizes([f(40), f(40), f(40), f(40), f(40)])).toEqual([2, 2, 1]);
    expect(sizes([f(10), f(500), f(10)])).toEqual([1, 1, 1]); // an oversized fact rides alone
    expect(chunkFacts([], 2000, 100)).toEqual([[]]);
    expect(chunkFacts([f(1), f(1), f(1)], 2, 100).map((c) => c.length)).toEqual([2, 1]);
    // bytes, not characters
    expect(chunkFacts([{ payload: 'é'.repeat(40) }, { payload: 'é'.repeat(40) }], 2000, 100).map((c) => c.length)).toEqual([1, 1]);
  });

  it('uses the 5 MB default and a big map arrives as several requests', async () => {
    seed(3);
    const dirs = codemapDirs(repo);
    // 3 facts of ~3 MB each: no two fit one request.
    for (let i = 1; i <= 3; i++) writeFacts(dirs.shared, sha(i), { ...facts(i), pad: 'y'.repeat(3 * 1024 * 1024) } as unknown as FileFacts);
    const f = fakeApi();
    await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(f.uploads.map((u) => u.facts.length)).toEqual([1, 1, 1]);
    expect(f.uploads.map((u) => !!u.final)).toEqual([false, false, true]);
  });

  it('chunks the missing call past 20,000 shas', async () => {
    seed(20001);
    const f = fakeApi((s) => []);
    await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(f.missingCalls.map((c) => c.blobShas.length)).toEqual([20000, 1]);
    expect(f.uploads).toHaveLength(1); // snapshot only
    expect(f.uploads[0]).toMatchObject({ final: true });
    expect(f.uploads[0].facts).toEqual([]);
  }, 30000);

  it('sends nothing when the snapshot commit was already uploaded', async () => {
    seed(2);
    const f = fakeApi();
    await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    f.api.codemapMissing.mockClear(); f.api.codemapUpload.mockClear();
    const r = await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(r).toEqual({ uploaded: 0, skipped: 'unchanged' });
    expect(f.api.codemapMissing).not.toHaveBeenCalled();
    expect(f.api.codemapUpload).not.toHaveBeenCalled();
  });

  it('skips when not signed in', async () => {
    seed(1);
    const f = fakeApi();
    expect(await uploadCodeMap(repo, { api: f.api, isSignedIn: () => false })).toEqual({ uploaded: 0, skipped: 'not-connected' });
    expect(f.api.codemapMissing).not.toHaveBeenCalled();
  });

  describe('default sign-in check (no isSignedIn injected)', () => {
    afterEach(() => { cfg.config = null; });

    it('standalone mode with a key: not-connected and no API call', async () => {
      seed(1);
      cfg.config = { apiKey: 'ok_live_key', mode: 'standalone' };
      const f = fakeApi();
      expect(await uploadCodeMap(repo, { api: f.api })).toEqual({ uploaded: 0, skipped: 'not-connected' });
      expect(f.api.codemapMissing).not.toHaveBeenCalled();
      expect(f.api.codemapUpload).not.toHaveBeenCalled();
    });

    it('no config at all: not-connected and no API call', async () => {
      seed(1);
      cfg.config = null;
      const f = fakeApi();
      expect(await uploadCodeMap(repo, { api: f.api })).toEqual({ uploaded: 0, skipped: 'not-connected' });
      expect(f.api.codemapMissing).not.toHaveBeenCalled();
    });

    it('a connected config uploads', async () => {
      seed(1);
      cfg.config = { apiKey: 'ok_live_key' };
      const f = fakeApi();
      expect((await uploadCodeMap(repo, { api: f.api })).uploaded).toBe(1);
    });
  });

  it('a schema version bump re-uploads a commit that was uploaded under the old one', async () => {
    seed(1);
    const dirs = codemapDirs(repo);
    fs.writeFileSync(path.join(dirs.shared, 'uploaded.json'), JSON.stringify({ commitSha: COMMIT, at: 1 })); // old format: no schemaVersion
    const f = fakeApi();
    expect((await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).skipped).toBeNull();
    expect(f.api.codemapUpload).toHaveBeenCalled();
    expect(uploadedJson()).toMatchObject({ commitSha: COMMIT, schemaVersion: CODEMAP_SCHEMA_VERSION });
    fs.writeFileSync(path.join(dirs.shared, 'uploaded.json'), JSON.stringify({ commitSha: COMMIT, schemaVersion: CODEMAP_SCHEMA_VERSION + 1, at: 1 }));
    f.api.codemapUpload.mockClear();
    expect((await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).skipped).toBeNull();
    expect(f.api.codemapUpload).toHaveBeenCalled();
  });

  it('a new mapped language re-uploads a commit uploaded before it, once', async () => {
    seed(1);
    const dirs = codemapDirs(repo);
    // Written by a CLI that mapped no Markdown: same commit and schema, no extension list.
    fs.writeFileSync(path.join(dirs.shared, 'uploaded.json'), JSON.stringify({ commitSha: COMMIT, schemaVersion: CODEMAP_SCHEMA_VERSION, at: 1 }));
    const f = fakeApi();
    expect((await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).skipped).toBeNull();
    expect(f.api.codemapUpload).toHaveBeenCalled();
    expect(uploadedJson()).toMatchObject({ commitSha: COMMIT, exts: MAPPED_EXTENSIONS.join(',') });
    expect(MAPPED_EXTENSIONS).toContain('.md');
    expect((await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).skipped).toBe('unchanged');
  });

  it('skips ignored and bake-off repos', async () => {
    seed(1);
    const f = fakeApi();
    ignored.repo = true;
    expect(await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).toEqual({ uploaded: 0, skipped: 'ignored' });
    ignored.repo = false; ignored.bakeoff = true;
    expect(await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).toEqual({ uploaded: 0, skipped: 'ignored' });
    expect(f.api.codemapMissing).not.toHaveBeenCalled();
  });

  it('skips with no-default when there is no default snapshot', async () => {
    const f = fakeApi();
    expect(await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).toEqual({ uploaded: 0, skipped: 'no-default' });
  });

  it('never throws; a mid-way failure leaves uploaded.json unwritten and the retry sends only the remainder', async () => {
    seed(2500);
    const received = new Set<string>();
    const stateful = () => {
      const uploads: any[] = [];
      const api = {
        codemapMissing: vi.fn(async (b: any) => ({ repoId: 'r1', missing: b.blobShas.filter((s: string) => !received.has(s)) })),
        codemapUpload: vi.fn(async (b: any) => { uploads.push(b); for (const f of b.facts) received.add(f.blobSha); return { repoId: 'r1', stored: b.facts.length, snapshot: !!b.final }; }),
      };
      return { api: api as any, uploads };
    };
    const f = stateful();
    f.api.codemapUpload.mockImplementationOnce(async (b: any) => { f.uploads.push(b); for (const x of b.facts) received.add(x.blobSha); return { repoId: 'r1', stored: b.facts.length, snapshot: false }; })
      .mockImplementationOnce(async () => { throw new Error('network down'); });
    const r = await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(r).toEqual({ uploaded: 0, skipped: null });
    expect(received.size).toBe(2000);
    expect(uploadedJson()).toBeNull();

    const f2 = stateful();
    const r2 = await uploadCodeMap(repo, { api: f2.api, isSignedIn: () => true });
    expect(r2.uploaded).toBe(500);
    expect(f2.uploads.map((u) => u.facts.length)).toEqual([500]);
    expect(f2.uploads[0].final).toBe(true);
    expect(uploadedJson()).toMatchObject({ commitSha: COMMIT });
  });

  it('omits files whose facts cannot be read from the sent snapshot and counts them as not mapped', async () => {
    seed(3);
    fs.unlinkSync(path.join(codemapDirs(repo).shared, 'facts', `${sha(2)}.json`));
    const f = fakeApi();
    const r = await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true });
    expect(r.uploaded).toBe(2);
    const last = f.uploads[f.uploads.length - 1];
    expect(Object.keys(last.files).sort()).toEqual(['f1.ts', 'f3.ts']);
    expect(last.notMapped).toBe(2); // x.bin + the dropped file
    expect(uploadedJson()).toMatchObject({ commitSha: COMMIT });
  });

  it('never throws when missing itself fails', async () => {
    seed(1);
    const f = fakeApi();
    f.api.codemapMissing.mockRejectedValue(new Error('boom'));
    expect(await uploadCodeMap(repo, { api: f.api, isSignedIn: () => true })).toEqual({ uploaded: 0, skipped: null });
  });
});
