import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { formatNameHint, lookupNameHints, searchNamesFromTool } from '../codemap/hint.js';

let repo: string;
let bare: string;
let plain: string;
let many: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}
function write(root: string, rel: string, content: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}
function commitAll(root: string, msg: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
}
const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));

beforeAll(async () => {
  repo = tmp('origin-codemap-hint-');
  git(repo, 'init', '-q');
  write(repo, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  write(repo, 'src/b.ts', "import { buildThing } from './a';\nexport function useB() { return buildThing(); }\n");
  write(repo, 'src/c.ts', "import { buildThing } from './a';\nexport function useC() { return buildThing(); }\n");
  commitAll(repo, 'init');
  await buildCodeMap(repo);

  bare = tmp('origin-codemap-hint-bare-');
  git(bare, 'init', '-q');
  write(bare, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  commitAll(bare, 'init');

  plain = tmp('origin-codemap-hint-plain-');
  many = tmp('origin-codemap-hint-many-');
  git(many, 'init', '-q');
});

afterAll(() => {
  for (const d of [repo, bare, plain, many]) fs.rmSync(d, { recursive: true, force: true });
});

describe('searchNamesFromTool', () => {
  it.each<[string, unknown, string[]]>([
    ['Bash', { command: 'grep -rn buildThing src' }, ['buildThing']],
    ['Bash', { command: 'rg -n "buildThing\\(" packages' }, ['buildThing']],
    ['Bash', { command: "grep -rnE 'oldName|buildThing' ." }, ['oldName', 'buildThing']],
    ['Bash', { command: "git grep -w buildThing -- '*.ts'" }, ['buildThing']],
    ['Bash', { command: 'rg -A 3 -t ts buildThing' }, ['buildThing']],
    ['Bash', { command: 'grep -rn "TODO" .' }, []],
    ['Bash', { command: 'grep -rn config src' }, []],
    ['Bash', { command: 'ls src && cat a.ts' }, []],
    ['Grep', { pattern: 'buildThing' }, ['buildThing']],
    ['search_files', { query: 'export function buildThing' }, ['buildThing']],
    ['Bash', { command: "rg '\\bbuildThing\\b'" }, ['buildThing']],
    ['Bash', { command: 'rg "\\bbuildThing\\b"' }, ['buildThing']],
    ['Grep', { pattern: '\\bbuildThing\\b' }, ['buildThing']],
    ['ToolSearch', { query: 'select:buildThing' }, []],
    ['WebSearch', { query: 'buildThing docs' }, []],
    ['mcp__origin__search_history', { query: 'buildThing' }, []],
    ['codebase_search', { query: 'buildThing' }, ['buildThing']],
    ['Read', { file_path: 'buildThing.ts' }, []],
    ['Bash', { command: 'grep -rn session src' }, []],
    ['Bash', { command: 'git log --oneline | grep buildThing' }, []],
    ['Bash', { command: 'cat a.ts | grep -n buildThing' }, []],
    ['Bash', { command: 'grep -rn buildThing src | head -5' }, ['buildThing']],
    ['codebase_search', { query: 'where do we push the repo patch' }, []],
    ['Bash', { command: 'rg CODE_MAP_HINTS' }, ['CODE_MAP_HINTS']],
  ])('%s %j -> %j', (tool, input, expected) => {
    expect(searchNamesFromTool(tool, input)).toEqual(expected);
  });
});

describe('formatNameHint', () => {
  it('words one definition with callers', () => {
    expect(
      formatNameHint('buildThing', {
        defs: [{ file: 'src/a.ts', line: 1, kind: 'function', exported: true, callers: ['src/b.ts', 'src/c.ts'], callerCount: 2 }],
        more: 0,
      }),
    ).toBe(
      'Code map: `buildThing` is defined in src/a.ts:1 (function). Called from 2 files: src/b.ts, src/c.ts. More: find_symbol buildThing / origin map show buildThing.',
    );
  });

  it('says so when there are no callers', () => {
    expect(
      formatNameHint('buildThing', {
        defs: [{ file: 'src/a.ts', line: 1, kind: 'function', exported: true, callers: [], callerCount: 0 }],
        more: 0,
      }),
    ).toBe(
      'Code map: `buildThing` is defined in src/a.ts:1 (function). No callers found in the map. More: find_symbol buildThing / origin map show buildThing.',
    );
  });

  const d = (file: string, line: number, kind: 'function' | 'const') => ({
    file,
    line,
    kind,
    exported: true,
    callers: ['src/z.ts'],
    callerCount: 1,
  });

  it('words several definitions without callers', () => {
    expect(
      formatNameHint('render', {
        defs: [d('src/a.ts', 1, 'function'), d('src/b.ts', 4, 'const'), d('src/c.ts', 9, 'function')],
        more: 2,
      }),
    ).toBe(
      'Code map: `render` is defined in 5 places (first 3): src/a.ts:1 (function), src/b.ts:4 (const), src/c.ts:9 (function). More: find_symbol render / origin map show render.',
    );
  });

  it('omits the parenthesis when all places are listed', () => {
    expect(formatNameHint('render', { defs: [d('a', 1, 'function'), d('b', 4, 'const')], more: 0 })).toBe(
      'Code map: `render` is defined in 2 places: a:1 (function), b:4 (const). More: find_symbol render / origin map show render.',
    );
  });
});

describe('lookupNameHints', () => {
  it('returns the hit and skips the miss', () => {
    const hits = lookupNameHints(repo, ['buildThing', 'nope']);
    expect(hits.length).toBe(1);
    expect(hits[0].name).toBe('buildThing');
    expect(hits[0].text).toContain('src/a.ts:1');
  });
  it('skips a name defined in more than 5 places and keeps one defined in 5', () => {
    for (let i = 0; i < 6; i++) write(many, `src/m${i}.ts`, 'export function manyDefs() { return 1; }\n');
    for (let i = 0; i < 5; i++) write(many, `src/f${i}.ts`, 'export function fiveDefs() { return 1; }\n');
    commitAll(many, 'init');
    return buildCodeMap(many).then(() => {
      expect(lookupNameHints(many, ['manyDefs'])).toEqual([]);
      expect(lookupNameHints(many, ['fiveDefs']).length).toBe(1);
    });
  });
  it('returns [] with no index built', () => {
    expect(lookupNameHints(bare, ['buildThing'])).toEqual([]);
  });
  it('returns [] outside a checkout', () => {
    expect(lookupNameHints(plain, ['buildThing'])).toEqual([]);
  });
});
