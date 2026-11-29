// agy's code map hint: its PreToolUse queues the answer (agy shows the agent
// nothing a PreToolUse returns besides acting on `decision`), and its
// PreInvocation, which fires before the model's next step, delivers it as an
// `ephemeralMessage` — the one channel a real agy run (1.5.9, 2026-11-25)
// showed reaching the agent. Payload shapes follow agy's embedded hook docs:
// camelCase, `toolCall: { name, args }`, a shell call is `run_command` with
// `args.CommandLine`.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import {
  AGY_HINTS_PER_CONVERSATION,
  agyPreInvocationOutput,
  agyToolAsSearch,
  drainAgyCodeMapHints,
  queueAgyCodeMapHint,
} from '../codemap/agy-hint.js';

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
const NAMES = ['nameOne', 'nameTwo', 'nameThree', 'nameFour', 'nameFive', 'nameSix'];
const runCommand = (cmd: string) => ({ name: 'run_command', args: { CommandLine: cmd } });

beforeAll(async () => {
  repo = tmp('origin-agy-hint-');
  git(repo, 'init', '-q');
  write(repo, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  write(repo, 'src/b.ts', "import { buildThing } from './a';\nexport function useB() { return buildThing(); }\n");
  write(repo, 'src/names.ts', NAMES.map((n) => `export function ${n}() { return 1; }\n`).join(''));
  write(
    repo,
    'src/use-names.ts',
    `import { ${NAMES.join(', ')} } from './names';\nexport function useAll() { return [${NAMES.map((n) => `${n}()`).join(', ')}]; }\n`,
  );
  commitAll(repo, 'init');
  await buildCodeMap(repo);

  bare = tmp('origin-agy-hint-bare-');
  git(bare, 'init', '-q');
  write(bare, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  commitAll(bare, 'init');
});

afterAll(() => {
  for (const d of [repo, bare]) fs.rmSync(d, { recursive: true, force: true });
});

describe('agyToolAsSearch', () => {
  it('reads a run_command as a shell search and a grep tool as a native search', () => {
    expect(agyToolAsSearch(runCommand('grep -rn buildThing src'))).toEqual({ toolName: 'Bash', toolInput: { command: 'grep -rn buildThing src' } });
    expect(agyToolAsSearch({ name: 'grep_search', args: { Query: 'buildThing' } })).toEqual({ toolName: 'grep_search', toolInput: { pattern: 'buildThing' } });
  });

  it('ignores other tools and junk', () => {
    expect(agyToolAsSearch({ name: 'read_file', args: { AbsolutePath: '/x' } })).toBeNull();
    expect(agyToolAsSearch(null)).toBeNull();
    expect(agyToolAsSearch({ name: 'run_command' })).toBeNull();
  });
});

describe('queue and drain', () => {
  it('queues the answer for a grep and delivers it once on the next step', () => {
    expect(queueAgyCodeMapHint('agy-once', runCommand('grep -rn buildThing src'), repo)).toBe(1);
    const text = drainAgyCodeMapHints('agy-once');
    expect(text).toContain('Code map: `buildThing` is defined in src/a.ts:1 (function)');
    expect(drainAgyCodeMapHints('agy-once')).toBeNull();
  });

  it('answers a name once per conversation, and again in a new one', () => {
    expect(queueAgyCodeMapHint('agy-repeat', runCommand('grep -rn buildThing src'), repo)).toBe(1);
    drainAgyCodeMapHints('agy-repeat');
    expect(queueAgyCodeMapHint('agy-repeat', runCommand('rg buildThing'), repo)).toBe(0);
    expect(queueAgyCodeMapHint('agy-repeat-2', runCommand('rg buildThing'), repo)).toBe(1);
  });

  it(`stops after ${AGY_HINTS_PER_CONVERSATION} names, and misses do not count`, () => {
    for (let i = 0; i < 6; i++) expect(queueAgyCodeMapHint('agy-cap', runCommand(`grep -rn unknownName${i} .`), repo)).toBe(0);
    const queued = NAMES.map((n) => queueAgyCodeMapHint('agy-cap', runCommand(`grep -rn ${n} .`), repo));
    expect(queued).toEqual([1, 1, 1, 1, 1, 0]);
    // Several queued before a step: all of them go out together, then nothing.
    expect(drainAgyCodeMapHints('agy-cap')?.match(/Code map:/g)).toHaveLength(5);
    expect(drainAgyCodeMapHints('agy-cap')).toBeNull();
  });

  it('queues nothing, and does not throw, without a map, for a non-search tool, or with no conversation', () => {
    expect(queueAgyCodeMapHint('agy-bare', runCommand('grep -rn buildThing src'), bare)).toBe(0);
    expect(queueAgyCodeMapHint('agy-read', { name: 'read_file', args: {} }, repo)).toBe(0);
    expect(queueAgyCodeMapHint('', runCommand('grep -rn buildThing src'), repo)).toBe(0);
    expect(queueAgyCodeMapHint('agy-nocwd', runCommand('grep -rn buildThing src'), '')).toBe(0);
    expect(drainAgyCodeMapHints('never-queued')).toBeNull();
  });

  it('keeps a conversation id from escaping the hint directory', () => {
    expect(queueAgyCodeMapHint('../../escape', runCommand('grep -rn buildThing src'), repo)).toBe(1);
    expect(fs.existsSync(path.join(os.homedir(), 'escape.codemap-hints.json'))).toBe(false);
    expect(drainAgyCodeMapHints('../../escape')).toContain('Code map:');
  });
});

describe('agyPreInvocationOutput', () => {
  it('is exactly `{}` when nothing is queued, so agy proceeds unchanged', () => {
    expect(agyPreInvocationOutput({ conversationId: 'agy-empty', workspacePaths: [repo] })).toBe('{}');
    expect(agyPreInvocationOutput(null)).toBe('{}');
    expect(agyPreInvocationOutput({})).toBe('{}');
  });

  it('carries queued answers as one ephemeralMessage step', () => {
    queueAgyCodeMapHint('agy-deliver', runCommand('grep -rn buildThing src'), repo);
    const out = JSON.parse(agyPreInvocationOutput({ conversationId: 'agy-deliver' }));
    expect(Object.keys(out)).toEqual(['injectSteps']);
    expect(out.injectSteps).toHaveLength(1);
    expect(Object.keys(out.injectSteps[0])).toEqual(['ephemeralMessage']);
    expect(out.injectSteps[0].ephemeralMessage).toContain('Code map: `buildThing`');
    expect(agyPreInvocationOutput({ conversationId: 'agy-deliver' })).toBe('{}');
  });
});
