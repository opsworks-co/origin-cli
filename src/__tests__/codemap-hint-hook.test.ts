import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { codeMapHintsForTool } from '../commands/hooks/tool-use.js';
import type { SessionState } from '../session-state.js';

let repo: string;
let bare: string;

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
const newState = () => ({ sessionId: 's1' }) as unknown as SessionState;
const grep = (name: string) => ({ command: `grep -rn ${name} .` });

const NAMES = ['nameOne', 'nameTwo', 'nameThree', 'nameFour', 'nameFive', 'nameSix'];

beforeAll(async () => {
  repo = tmp('origin-codemap-hook-');
  git(repo, 'init', '-q');
  write(repo, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  write(repo, 'src/b.ts', "import { buildThing } from './a';\nexport function useB() { return buildThing(); }\n");
  write(repo, 'src/c.ts', "import { buildThing } from './a';\nexport function useC() { return buildThing(); }\n");
  write(repo, 'src/names.ts', NAMES.map((n) => `export function ${n}() { return 1; }\n`).join(''));
  write(
    repo,
    'src/use-names.ts',
    `import { ${NAMES.join(', ')} } from './names';\nexport function useAll() { return [${NAMES.map((n) => `${n}()`).join(', ')}]; }\n`,
  );
  commitAll(repo, 'init');
  await buildCodeMap(repo);

  bare = tmp('origin-codemap-hook-bare-');
  git(bare, 'init', '-q');
  write(bare, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  commitAll(bare, 'init');
});

afterAll(() => {
  for (const d of [repo, bare]) fs.rmSync(d, { recursive: true, force: true });
});

describe('codeMapHintsForTool', () => {
  it('answers a searched name once per session', () => {
    const state = newState();
    const first = codeMapHintsForTool(state, 'Bash', grep('buildThing'), repo);
    expect(first).toHaveLength(1);
    expect(first[0].startsWith('Code map: `buildThing`')).toBe(true);
    expect(codeMapHintsForTool(state, 'Bash', grep('buildThing'), repo)).toEqual([]);
  });

  it('stops after five names', () => {
    const state = newState();
    const lens = NAMES.map((n) => codeMapHintsForTool(state, 'Bash', grep(n), repo).length);
    expect(lens).toEqual([1, 1, 1, 1, 1, 0]);
    expect(state.codeMapHintNames).toHaveLength(5);
  });

  it('does not spend the cap on misses', () => {
    const state = newState();
    for (const n of ['noSuchOne', 'noSuchTwo', 'noSuchThree', 'noSuchFour', 'noSuchFive']) {
      expect(codeMapHintsForTool(state, 'Bash', grep(n), repo)).toEqual([]);
    }
    expect(codeMapHintsForTool(state, 'Bash', grep('buildThing'), repo)).toHaveLength(1);
  });

  it('adds nothing and does not throw without a map', () => {
    const state = newState();
    expect(codeMapHintsForTool(state, 'Bash', grep('buildThing'), bare)).toEqual([]);
    expect(state.codeMapHintNames ?? []).toEqual([]);
  });
});
