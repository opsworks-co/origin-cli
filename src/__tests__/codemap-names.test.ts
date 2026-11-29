import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs } from '../codemap/cache.js';
import { readNameEntry } from '../codemap/names.js';

let repo: string;
let local: string;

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

beforeAll(async () => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-names-')));
  git('init', '-q');
  write('src/a.ts', 'export function buildThing() { return 1; }\n');
  write('src/b.ts', "import { buildThing } from './a';\nexport function useB() { return buildThing(); }\n");
  write('src/c.ts', "import { buildThing } from './a';\nexport function useC() { return buildThing(); }\n");
  write('docs/x.md', '# buildThing\n\nnotes\n');
  for (const n of ['one', 'two', 'three']) write(`pkg/${n}/r.ts`, 'export function render() { return 1; }\n');
  write('src/local1.ts', 'function render() { return 1; }\n');
  write('src/local2.ts', 'function render() { return 2; }\n');
  write('src/shared/x.ts', 'export function sharedName() { return 1; }\n');
  write('t/x.test.ts', 'export function sharedName() { return 2; }\n');
  commitAll('init');
  await buildCodeMap(repo);
  local = codemapDirs(repo).local;
});

afterAll(() => {
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('name index', () => {
  it('indexes a symbol with its definition and calling files', () => {
    expect(readNameEntry(local, 'buildThing')).toEqual({
      defs: [{ file: 'src/a.ts', line: 1, kind: 'function', exported: true, callers: ['src/b.ts', 'src/c.ts'], callerCount: 2 }],
      more: 0,
    });
  });

  it('skips markdown headings', () => {
    expect(readNameEntry(local, 'buildThing')!.defs.some((d) => d.file === 'docs/x.md')).toBe(false);
  });

  it('keeps three definitions and counts the rest', () => {
    const e = readNameEntry(local, 'render')!;
    expect(e.defs.length).toBe(3);
    expect(e.more).toBe(2);
    expect(e.defs.every((d) => d.exported)).toBe(true);
  });

  it('ranks a non-test definition above a shorter test path', () => {
    const e = readNameEntry(local, 'sharedName')!;
    expect(e.defs.map((d) => d.file)).toEqual(['src/shared/x.ts', 't/x.test.ts']);
  });

  it('is case-sensitive', () => {
    expect(readNameEntry(local, 'buildthing')).toBeNull();
  });

  it('returns null for an unknown name or a missing index', () => {
    expect(readNameEntry(local, 'nope')).toBeNull();
    expect(readNameEntry(local, 'constructor')).toBeNull();
    fs.rmSync(path.join(local, 'names'), { recursive: true });
    expect(readNameEntry(local, 'buildThing')).toBeNull();
  });

  it('removes a shard whose names are gone', async () => {
    await buildCodeMap(repo);
    expect(fs.existsSync(path.join(local, 'names', 'b.json'))).toBe(true);
    git('rm', '-q', 'src/a.ts', 'src/b.ts', 'src/c.ts');
    commitAll('drop b names');
    await buildCodeMap(repo);
    expect(fs.existsSync(path.join(local, 'names', 'b.json'))).toBe(false);
  });
});
