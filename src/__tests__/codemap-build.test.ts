import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

// Make one file's parse blow up the way a WASM/extractor failure would.
const parseCalls = vi.hoisted(() => [] as string[]);
const faults = vi.hoisted(() => ({ throwOn: ((rel: string) => rel === 'boom.ts') as (rel: string) => boolean, resets: 0 }));
vi.mock('../codemap/parse.js', async (orig) => {
  const actual = (await orig()) as typeof import('../codemap/parse.js');
  return {
    ...actual,
    parseFile: (relPath: string, content: string) => {
      parseCalls.push(relPath);
      if (faults.throwOn(relPath)) return Promise.reject(new Error('wasm exploded'));
      return actual.parseFile(relPath, content);
    },
    resetParser: () => { faults.resets++; actual.resetParser(); },
  };
});

import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs, readSnapshot, readFacts } from '../codemap/cache.js';

let repo: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}
function write(rel: string, content: string): void {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function commitAll(msg: string): void {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
}
/** Eviction spares recent facts (an in-flight build may own them); age them so a test can see it evict. */
const ageFacts = (dir: string) => {
  const old = new Date(Date.now() - 60 * 60_000);
  for (const n of fs.readdirSync(path.join(dir, 'facts'))) fs.utimesSync(path.join(dir, 'facts', n), old, old);
};
const factFiles = (dir: string) => {
  try { return fs.readdirSync(path.join(dir, 'facts')); } catch { return []; }
};

beforeEach(() => {
  parseCalls.length = 0;
  faults.throwOn = (rel) => rel === 'boom.ts';
  faults.resets = 0;
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-build-')));
  git('init', '-q');
  write('a.ts', 'export function a() { return 1; }\n');
  write('b.ts', 'export function b() { return 2; }\n');
  write('c.ts', 'export function c() { return 3; }\n');
  commitAll('init');
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(codemapDirs(repo).shared, { recursive: true, force: true });
});

describe('buildCodeMap', () => {
  it('parses everything first, then only what changed', async () => {
    const first = await buildCodeMap(repo);
    expect(first).toMatchObject({ parsed: 3, reused: 0, skipped: 0, lockedOut: false, defaultBranch: 'main' });

    write('a.ts', 'export function a() { return 11; }\n');
    commitAll('edit a');
    const second = await buildCodeMap(repo);
    expect(second).toMatchObject({ parsed: 1, reused: 2 });
  });

  it('reuses everything after a branch round trip', async () => {
    await buildCodeMap(repo);
    git('checkout', '-q', '-b', 'other');
    git('checkout', '-q', '-');
    const again = await buildCodeMap(repo);
    expect(again).toMatchObject({ parsed: 0, reused: 3 });
  });

  it('puts an uncommitted new file in the worktree snapshot only', async () => {
    write('new.ts', 'export const n = 1;\n');
    await buildCodeMap(repo);
    const dirs = codemapDirs(repo);
    expect(Object.keys(readSnapshot(dirs, 'worktree')!.files)).toContain('new.ts');
    expect(Object.keys(readSnapshot(dirs, 'default')!.files)).not.toContain('new.ts');
    const snap = readSnapshot(dirs, 'worktree')!;
    expect(readFacts(dirs.shared, snap.files['new.ts'])?.symbols.map((s) => s.name)).toEqual(['n']);
  });

  it('keys modified files by the git blob sha of their worktree content', async () => {
    write('a.ts', 'export function a() { return 99; }\n');
    await buildCodeMap(repo);
    const snap = readSnapshot(codemapDirs(repo), 'worktree')!;
    const expected = execFileSync('git', ['hash-object', 'a.ts'], { cwd: repo, encoding: 'utf-8' }).trim();
    expect(snap.files['a.ts']).toBe(expected);
  });

  it('writes no refs and no notes into git', async () => {
    const snapshot = () => ({
      refs: git('for-each-ref'),
      notes: git('notes', 'list').trim() || git('for-each-ref', 'refs/notes'),
      status: git('status', '--porcelain'),
    });
    const before = snapshot();
    await buildCodeMap(repo);
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(path.join(repo, '.origin'))).toBe(false);
  });

  it('returns lockedOut without parsing while another live build holds the lock', async () => {
    const dirs = codemapDirs(repo);
    fs.mkdirSync(dirs.local, { recursive: true });
    fs.writeFileSync(path.join(dirs.local, 'build.lock'), JSON.stringify({ pid: process.pid, time: Date.now() }));
    const r = await buildCodeMap(repo);
    expect(r).toMatchObject({ lockedOut: true, parsed: 0, reused: 0 });
    expect(factFiles(dirs.shared)).toEqual([]);
    expect(readSnapshot(dirs, 'worktree')).toBeNull();
  });

  it('lists unmapped languages in notMapped and drops generated paths entirely', async () => {
    write('script.rb', 'puts 1\n');
    write('dist/x.js', 'function x() {}\n');
    commitAll('more');
    await buildCodeMap(repo);
    const snap = readSnapshot(codemapDirs(repo), 'worktree')!;
    expect(snap.notMapped).toContain('script.rb');
    expect(Object.keys(snap.files)).not.toContain('script.rb');
    expect(Object.keys(snap.files)).not.toContain('dist/x.js');
    expect(snap.notMapped).not.toContain('dist/x.js');
  });

  it('counts a file whose parse throws as skipped and carries on', async () => {
    write('boom.ts', 'export const x = 1;\n');
    commitAll('boom');
    const r = await buildCodeMap(repo);
    expect(r).toMatchObject({ parsed: 3, skipped: 1 });
    expect(Object.keys(readSnapshot(codemapDirs(repo), 'worktree')!.files).sort()).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('evicts the cache entry of a deleted file', async () => {
    await buildCodeMap(repo);
    const dirs = codemapDirs(repo);
    const dir = dirs.shared;
    const oldSha = readSnapshot(dirs, 'worktree')!.files['c.ts'];
    expect(factFiles(dir)).toContain(`${oldSha}.json`);

    git('rm', '-q', 'c.ts');
    commitAll('rm c');
    ageFacts(dir);
    await buildCodeMap(repo);
    expect(factFiles(dir)).not.toContain(`${oldSha}.json`);
    expect(factFiles(dir)).toHaveLength(2);
  });

  it('builds a repo with no default branch (worktree only)', async () => {
    git('branch', '-m', 'feature-x');
    const r = await buildCodeMap(repo);
    expect(r).toMatchObject({ defaultBranch: null, parsed: 3 });
    expect(readSnapshot(codemapDirs(repo), 'default')).toBeNull();
  });

  it('reads default-branch blobs through cat-file, multibyte content included', async () => {
    write('uni.ts', "export const greeting = 'héllo wörld 日本語 🚀';\nexport function afterUnicode() { return 1; }\n");
    commitAll('unicode on main');
    git('checkout', '-q', '-b', 'feature');
    write('uni.ts', "export const greeting = 'changed';\nexport function onlyOnFeature() {}\n");
    commitAll('edit on feature');

    await buildCodeMap(repo);
    const dirs = codemapDirs(repo);
    const dir = dirs.shared;
    const wt = readSnapshot(dirs, 'worktree')!;
    const def = readSnapshot(dirs, 'default')!;
    expect(def.files['uni.ts']).not.toBe(wt.files['uni.ts']);
    const facts = readFacts(dir, def.files['uni.ts'])!;
    expect(facts.symbols.map((s) => s.name)).toEqual(['greeting', 'afterUnicode']);
    expect(facts.symbols[1].startLine).toBe(2);
    expect(facts.lineCount).toBe(3);
    // The blob after it in the same cat-file batch still parses.
    expect(readFacts(dir, def.files['c.ts'])?.symbols.map((s) => s.name)).toEqual(['c']);
  });

  it('does not re-read or re-parse known skips on the next build', async () => {
    write('big.ts', '// ' + 'x'.repeat(600 * 1024) + '\nexport const big = 1;\n');
    write('min.ts', 'export const m = "' + 'y'.repeat(3000) + '";\n');
    write('vendor/lib.ts', 'export const v = 1;\n');
    commitAll('skips');

    const first = await buildCodeMap(repo);
    expect(first).toMatchObject({ parsed: 3, skipped: 3 });
    expect(parseCalls).toEqual(expect.arrayContaining(['big.ts', 'min.ts']));
    expect(parseCalls).not.toContain('vendor/lib.ts');

    parseCalls.length = 0;
    const second = await buildCodeMap(repo);
    expect(second).toMatchObject({ parsed: 0, reused: 3, skipped: 3 });
    expect(parseCalls).toEqual([]);
  });

  it('a file whose parse throws leaves no .skip marker and is retried by the next build', async () => {
    write('boom.ts', 'export const x = 1;\n');
    commitAll('boom');
    const first = await buildCodeMap(repo);
    expect(first).toMatchObject({ parsed: 3, skipped: 1 });
    const dir = codemapDirs(repo).shared;
    expect(factFiles(dir).filter((n) => n.endsWith('.skip'))).toEqual([]);

    parseCalls.length = 0;
    const second = await buildCodeMap(repo);
    expect(parseCalls).toEqual(['boom.ts']); // retried
    expect(second).toMatchObject({ parsed: 0, reused: 3, skipped: 1 });

    // Once the fault is gone it parses and joins the map.
    faults.throwOn = () => false;
    const third = await buildCodeMap(repo);
    expect(third).toMatchObject({ parsed: 1, skipped: 0 });
    expect(Object.keys(readSnapshot(codemapDirs(repo), 'worktree')!.files)).toContain('boom.ts');
  });

  it('a file parseFile declines (null) still gets a .skip marker', async () => {
    write('min.ts', 'export const m = "' + 'y'.repeat(3000) + '";\n');
    commitAll('min');
    await buildCodeMap(repo);
    expect(factFiles(codemapDirs(repo).shared).filter((n) => n.endsWith('.skip'))).toHaveLength(1);
  });

  it('after 5 throws in a row it resets the parser once and carries on', async () => {
    for (let i = 0; i < 5; i++) write(`bad${i}.ts`, `export const b${i} = ${i};\n`);
    write('zlast.ts', 'export const z = 1;\n');
    commitAll('bad batch');
    // The module "recovers" once reset: files throw only until resetParser() ran.
    faults.throwOn = (rel) => rel.startsWith('bad') && faults.resets === 0;
    const r = await buildCodeMap(repo);
    expect(faults.resets).toBe(1);
    expect(r).toMatchObject({ parsed: 4, skipped: 5 }); // a,b,c + zlast parsed after the reset
    const files = Object.keys(readSnapshot(codemapDirs(repo), 'worktree')!.files);
    expect(files).toContain('zlast.ts');
    expect(files.some((f) => f.startsWith('bad'))).toBe(false);
    expect(factFiles(codemapDirs(repo).shared).filter((n) => n.endsWith('.skip'))).toEqual([]);
  });

  it('if it throws again after the reset it stops parsing for the build, with no markers', async () => {
    for (let i = 0; i < 12; i++) write(`bad${i}.ts`, `export const b${i} = ${i};\n`);
    write('zlast.ts', 'export const z = 1;\n');
    commitAll('all bad');
    faults.throwOn = (rel) => rel.startsWith('bad') || rel === 'zlast.ts';
    const r = await buildCodeMap(repo);
    expect(faults.resets).toBe(1);
    // 10 throws (5, reset, 5), then parsing stops: c.ts and zlast.ts after them are skipped unparsed.
    expect(parseCalls.filter((c) => c.startsWith('bad'))).toHaveLength(10);
    expect(parseCalls).not.toContain('zlast.ts');
    expect(r).toMatchObject({ parsed: 2, skipped: 14 }); // 12 bad + c + zlast; a and b parsed first
    expect(factFiles(codemapDirs(repo).shared).filter((n) => n.endsWith('.skip'))).toEqual([]);
  });

  it('keeps a lock held by a live pid even when its timestamp is old', async () => {
    const dir = codemapDirs(repo).local;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'build.lock'), JSON.stringify({ pid: process.pid, time: Date.now() - 60 * 60_000 }));
    const r = await buildCodeMap(repo);
    expect(r).toMatchObject({ lockedOut: true, parsed: 0 });
  });

  it('takes over a lock whose pid is dead, however fresh', async () => {
    const dir = codemapDirs(repo).local;
    fs.mkdirSync(dir, { recursive: true });
    const dead = execFileSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf-8' });
    fs.writeFileSync(path.join(dir, 'build.lock'), JSON.stringify({ pid: Number(dead), time: Date.now() }));
    const r = await buildCodeMap(repo);
    expect(r).toMatchObject({ lockedOut: false, parsed: 3 });
    expect(fs.readdirSync(dir).filter((n) => n.startsWith('build.lock'))).toEqual([]);
  });
});
