import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs, readSnapshot } from '../codemap/cache.js';
import { findSymbol, loadCodeMap } from '../codemap/graph.js';
import { buildCodeMapContext } from '../codemap/context.js';
import { evict } from '../codemap/cache.js';
import { maybeSpawnCodeMapBuild } from '../codemap/background.js';
import { mapBuildCommand, mapFindCommand } from '../commands/map.js';

let repo: string;
let wt: string;
let wt2: string;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function commitAll(root: string, msg: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
}
const head = (root: string) => git(root, 'rev-parse', 'HEAD').trim();
const ageFacts = (root: string) => {
  const d = path.join(codemapDirs(root).shared, 'facts');
  const old = new Date(Date.now() - 60 * 60_000);
  for (const n of fs.readdirSync(d)) fs.utimesSync(path.join(d, n), old, old);
};
const factNames = (root: string) => {
  try { return fs.readdirSync(path.join(codemapDirs(root).shared, 'facts')); } catch { return []; }
};

beforeEach(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-wt-')));
  repo = path.join(base, 'repo');
  wt = path.join(base, 'wt1');
  wt2 = path.join(base, 'wt2');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'a.ts', 'export function a() { return 1; }\n');
  write(repo, 'b.ts', 'export function b() { return 2; }\n');
  commitAll(repo, 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat', wt);
});

afterEach(() => {
  let shared: string | null = null;
  try { shared = codemapDirs(repo).shared; } catch { /* repo gone */ }
  fs.rmSync(path.dirname(repo), { recursive: true, force: true });
  if (shared) fs.rmSync(shared, { recursive: true, force: true });
});

describe('code map in a linked worktree', () => {
  it('maps the worktree it is built from, not the main checkout', async () => {
    write(wt, 'only.ts', 'export function onlyInWorktree() { return 1; }\n');
    await buildCodeMap(wt);

    const dirs = codemapDirs(wt);
    const snap = readSnapshot(dirs, 'worktree')!;
    expect(snap.branch).toBe('feat');
    expect(snap.commitSha).toBe(head(wt));
    expect(Object.keys(snap.files)).toContain('only.ts');
    expect(findSymbol(loadCodeMap(wt, 'worktree')!, 'onlyInWorktree').map((h) => h.file)).toEqual(['only.ts']);

    await buildCodeMap(repo);
    const main = loadCodeMap(repo, 'worktree')!;
    expect(main.snapshot.branch).toBe('main');
    expect(Object.keys(main.snapshot.files)).not.toContain('only.ts');
    expect(findSymbol(main, 'onlyInWorktree')).toEqual([]);
    // the worktree's own snapshot survived the main checkout's build
    expect(Object.keys(readSnapshot(dirs, 'worktree')!.files)).toContain('only.ts');
  });

  it('sees an edit made in the worktree on rebuild', async () => {
    await buildCodeMap(wt);
    write(wt, 'a.ts', 'export function renamedInWorktree() { return 1; }\n');
    const r = await buildCodeMap(wt);
    expect(r.parsed).toBe(1);
    expect(findSymbol(loadCodeMap(wt, 'worktree')!, 'renamedInWorktree')).toHaveLength(1);
  });

  it('shares parsed files across worktrees of one repo', async () => {
    await buildCodeMap(repo);
    expect(codemapDirs(wt).shared).toBe(codemapDirs(repo).shared);
    expect(codemapDirs(wt).local).not.toBe(codemapDirs(repo).local);

    write(wt, 'a.ts', 'export function a2() { return 5; }\n');
    const r = await buildCodeMap(wt);
    expect(r).toMatchObject({ parsed: 1, reused: 2 });
    // a second worktree with the same edit re-parses nothing
    git(repo, 'worktree', 'add', '-q', '-b', 'feat2', wt2);
    write(wt2, 'a.ts', 'export function a2() { return 5; }\n');
    expect(await buildCodeMap(wt2)).toMatchObject({ parsed: 0, reused: 3 });
  });

  it('lets two worktrees hold a lock at once', async () => {
    const a = codemapDirs(repo);
    fs.mkdirSync(a.local, { recursive: true });
    fs.writeFileSync(path.join(a.local, 'build.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
    expect((await buildCodeMap(wt)).lockedOut).toBe(false);
    expect((await buildCodeMap(repo)).lockedOut).toBe(true);
  });

  it('eviction keeps blobs only another worktree references, and drops a removed worktree', async () => {
    write(wt, 'only.ts', 'export const onlyWt = 1;\n');
    await buildCodeMap(wt);
    const onlySha = readSnapshot(codemapDirs(wt), 'worktree')!.files['only.ts'];
    await buildCodeMap(repo); // evicts: onlySha is referenced only by wt's snapshot
    expect(factNames(repo)).toContain(`${onlySha}.json`);

    const wtLocal = codemapDirs(wt).local;
    expect(fs.existsSync(wtLocal)).toBe(true);
    git(repo, 'worktree', 'remove', '--force', wt);
    ageFacts(repo);
    await buildCodeMap(repo);
    expect(fs.existsSync(wtLocal)).toBe(false);
    expect(factNames(repo)).not.toContain(`${onlySha}.json`);
  });

  it('serves the session-start summary of the worktree it is asked about', async () => {
    write(wt, 'only.ts', 'export function onlyInWorktree() { return 1; }\n');
    await buildCodeMap(wt);
    await buildCodeMap(repo);
    expect(buildCodeMapContext(wt)).toContain('3 files');
    expect(buildCodeMapContext(repo)).toContain('2 files');
  });

  it('the map commands resolve the checkout of the cwd, not the main checkout', async () => {
    write(wt, 'only.ts', 'export function onlyInWorktree() { return 1; }\n');
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(wt);
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    try {
      await mapBuildCommand();
      await mapFindCommand('onlyInWorktree');
    } finally { cwd.mockRestore(); log.mockRestore(); }
    expect(out.join('\n')).toContain('only.ts:1  function  onlyInWorktree');
    expect(readSnapshot(codemapDirs(wt), 'worktree')!.commitSha).toBe(head(wt));
  });

  it('eviction spares facts a concurrent build wrote but has not snapshotted yet', async () => {
    await buildCodeMap(repo); // B's world: a.ts, b.ts
    // Build A (in wt) has written facts for a new file, but not its snapshot yet.
    const dirsA = codemapDirs(wt);
    const dirsB = codemapDirs(repo);
    const inflight = 'ab'.repeat(20);
    fs.writeFileSync(path.join(dirsB.shared, 'facts', `${inflight}.json`), '{"v":0}');
    fs.writeFileSync(path.join(dirsB.shared, 'facts', `${inflight.slice(2)}cd.skip`), '{"v":0}');
    // Fresh files survive B's eviction even with nothing referencing them.
    expect(evict(dirsB, new Set())).toBe(0);
    expect(factNames(repo)).toContain(`${inflight}.json`);
    // Old unreferenced ones do go.
    ageFacts(repo);
    expect(evict(dirsB, new Set())).toBeGreaterThan(0);
    expect(factNames(repo)).not.toContain(`${inflight}.json`);

    // And with another checkout's live lock held, nothing is evicted at all, however old.
    fs.writeFileSync(path.join(dirsB.shared, 'facts', `${inflight}.json`), '{"v":0}');
    ageFacts(repo);
    fs.mkdirSync(dirsA.local, { recursive: true });
    fs.writeFileSync(path.join(dirsA.local, 'build.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
    expect(evict(dirsB, new Set())).toBe(0);
    expect(factNames(repo)).toContain(`${inflight}.json`);
  });

  it('a build finishing while another is mid-parse leaves the other a complete snapshot', async () => {
    write(wt, 'new.ts', 'export const fresh = 1;\n');
    // A's progress by hand: it has parsed new.ts into the shared facts but not written worktree.json.
    const { parseFile } = await import('../codemap/parse.js');
    const { initParser } = await import('../codemap/parse.js');
    const { writeFacts } = await import('../codemap/cache.js');
    await initParser();
    const sha = git(wt, 'hash-object', 'new.ts').trim();
    writeFacts(codemapDirs(wt).shared, sha, (await parseFile('new.ts', 'export const fresh = 1;\n'))!);
    await buildCodeMap(repo); // B finishes and evicts
    const r = await buildCodeMap(wt); // A resumes
    expect(r.parsed).toBe(0);
    expect(Object.keys(loadCodeMap(wt, 'worktree')!.facts)).toContain('new.ts');
  });

  it('the hook spawn runs in the worktree root and marks that worktree only', () => {
    const calls: any[] = [];
    const fake = ((...a: any[]) => { calls.push(a); return { unref: () => {} }; }) as any;
    maybeSpawnCodeMapBuild(path.join(wt), 1_000_000, fake);
    expect(calls).toHaveLength(1);
    expect(calls[0][2]).toMatchObject({ cwd: wt, detached: true });
    const mark = JSON.parse(fs.readFileSync(path.join(codemapDirs(wt).local, 'attempt.json'), 'utf-8'));
    expect(mark.at).toBe(1_000_000);
    expect(fs.existsSync(path.join(codemapDirs(repo).local, 'attempt.json'))).toBe(false);
    // a subdirectory of the worktree resolves to the same root
    fs.mkdirSync(path.join(wt, 'sub'));
    maybeSpawnCodeMapBuild(path.join(wt, 'sub'), 1_000_000 + 120_001, fake);
    expect(calls[1][2].cwd).toBe(wt);
  });
});
