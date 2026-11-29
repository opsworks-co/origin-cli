// Cursor's preToolUse hook: the code map answer for a Shell grep or a Grep
// tool call, keyed by Cursor's conversation_id instead of an Origin session.
// Payload shapes are the ones a real `cursor-agent` sent (2026-11-25):
// tool_name 'Shell' | 'Grep', `cwd: ""`, the workspace in workspace_roots[0].
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { copilotCodeMapHint, cursorCodeMapHint, CURSOR_HINTS_PER_CONVERSATION } from '../codemap/cursor-hint.js';

let repo: string;
let bare: string;
let notRepo: string;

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

/** A preToolUse payload shaped like the one cursor-agent sends. */
function payload(root: string, tool: 'Shell' | 'Grep' | 'Read', input: Record<string, unknown>, conversation = 'conv-1') {
  return {
    conversation_id: conversation,
    generation_id: 'gen-1',
    model: 'default',
    tool_name: tool,
    tool_input: input,
    tool_use_id: 'tu-1',
    hook_event_name: 'preToolUse',
    cursor_version: '2026.10.01',
    cwd: '',
    workspace_roots: [root],
  };
}
const shell = (root: string, name: string, conv?: string) =>
  payload(root, 'Shell', { command: `grep -rn ${name} src`, cwd: '', timeout: 30000 }, conv);

beforeAll(async () => {
  repo = tmp('origin-cursor-hint-');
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

  bare = tmp('origin-cursor-hint-bare-');
  git(bare, 'init', '-q');
  write(bare, 'src/a.ts', 'export function buildThing() { return 1; }\n');
  commitAll(bare, 'init');

  notRepo = tmp('origin-cursor-hint-none-');
});

afterAll(() => {
  for (const d of [repo, bare, notRepo]) fs.rmSync(d, { recursive: true, force: true });
});

describe('cursorCodeMapHint', () => {
  it('answers a Shell grep, finding the checkout from workspace_roots when cwd is empty', () => {
    const text = cursorCodeMapHint(shell(repo, 'buildThing', 'conv-shell'));
    expect(text).toContain('Code map: `buildThing` is defined in src/a.ts:1 (function)');
    expect(text).toContain('src/b.ts');
  });

  it('answers a Grep tool call', () => {
    const text = cursorCodeMapHint(payload(repo, 'Grep', { pattern: 'buildThing', output_mode: 'content' }, 'conv-grep'));
    expect(text).toContain('Code map: `buildThing`');
  });

  it('answers a name once per conversation, and again in a new conversation', () => {
    expect(cursorCodeMapHint(shell(repo, 'buildThing', 'conv-once'))).toContain('Code map:');
    expect(cursorCodeMapHint(shell(repo, 'buildThing', 'conv-once'))).toBeNull();
    expect(cursorCodeMapHint(shell(repo, 'buildThing', 'conv-other'))).toContain('Code map:');
  });

  it(`stops after ${CURSOR_HINTS_PER_CONVERSATION} names in one conversation`, () => {
    const got = NAMES.map((n) => cursorCodeMapHint(shell(repo, n, 'conv-cap')) !== null);
    expect(got).toEqual([true, true, true, true, true, false]);
  });

  it('does not spend the cap on names the map does not know', () => {
    for (let i = 0; i < 6; i++) expect(cursorCodeMapHint(shell(repo, `unknownName${i}`, 'conv-miss'))).toBeNull();
    expect(cursorCodeMapHint(shell(repo, 'buildThing', 'conv-miss'))).toContain('Code map:');
  });

  it('says nothing for a tool that is not a search', () => {
    expect(cursorCodeMapHint(payload(repo, 'Read', { path: 'src/a.ts' }, 'conv-read'))).toBeNull();
  });

  it('says nothing, and does not throw, without a map, outside a checkout, or for junk input', () => {
    expect(cursorCodeMapHint(shell(bare, 'buildThing', 'conv-bare'))).toBeNull();
    expect(cursorCodeMapHint(shell(notRepo, 'buildThing', 'conv-none'))).toBeNull();
    expect(cursorCodeMapHint(null)).toBeNull();
    expect(cursorCodeMapHint({ tool_name: 'Shell' })).toBeNull();
    expect(cursorCodeMapHint({ ...shell(repo, 'buildThing'), conversation_id: '../../escape' })).toContain('Code map:');
  });
});

// Copilot CLI's preToolUse payload (real copilot 1.0.98, 2026-11-25): camelCase,
// `toolName: "bash"`, `toolArgs: { command }`, a real `cwd`, `sessionId`.
describe('copilotCodeMapHint', () => {
  const pre = (root: string, toolName: string, toolArgs: unknown, sessionId = 'cp-1') => ({
    sessionId, timestamp: 1795633230346, cwd: root, toolName, toolArgs, toolCallId: 'tc-1',
  });

  it('answers a bash grep, once per session', () => {
    expect(copilotCodeMapHint(pre(repo, 'bash', { command: 'grep -rn buildThing src', description: 'search' }, 'cp-once')))
      .toContain('Code map: `buildThing` is defined in src/a.ts:1 (function)');
    expect(copilotCodeMapHint(pre(repo, 'bash', { command: 'rg buildThing' }, 'cp-once'))).toBeNull();
    expect(copilotCodeMapHint(pre(repo, 'bash', { command: 'rg buildThing' }, 'cp-other'))).toContain('Code map:');
  });

  it('answers its grep tool, and toolArgs sent as a JSON string', () => {
    expect(copilotCodeMapHint(pre(repo, 'grep', { pattern: 'buildThing' }, 'cp-grep'))).toContain('Code map:');
    expect(copilotCodeMapHint(pre(repo, 'bash', JSON.stringify({ command: 'grep -rn buildThing .' }), 'cp-str'))).toContain('Code map:');
  });

  it('says nothing for other tools, without a map, or for junk', () => {
    expect(copilotCodeMapHint(pre(repo, 'view', { path: 'src/a.ts' }, 'cp-view'))).toBeNull();
    expect(copilotCodeMapHint(pre(bare, 'bash', { command: 'grep -rn buildThing src' }, 'cp-bare'))).toBeNull();
    expect(copilotCodeMapHint(pre(repo, 'bash', '{not json', 'cp-junk'))).toBeNull();
    expect(copilotCodeMapHint(null)).toBeNull();
  });
});
