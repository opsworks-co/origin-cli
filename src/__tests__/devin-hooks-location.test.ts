// Devin CLI reads user-level hooks from the "hooks" key of its user config
// (~/.config/devin/config.json; %APPDATA%\devin\config.json on Windows), not
// from ~/.devin/hooks.v1.json — that file name is read only inside a project.
// Origin used to install global Devin hooks there, so none ever fired (checked
// with devin 3000.2.17, 2026-11-25). The vitest setup points HOME at a temp
// dir, so os.homedir() is a scratch global base here.
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { HOOK_CONFIG_SPECS, devinUserConfigPath, installDevinHooks } from '../commands/enable.js';
import { checkHookConfig, repairHookConfig } from '../hook-config-health.js';
import { buildCodeMap } from '../codemap/build.js';
import { devinCodeMapHint } from '../codemap/cursor-hint.js';

const home = () => os.homedir();
const userConfig = () => devinUserConfigPath(home());
const legacy = () => path.join(home(), '.devin', 'hooks.v1.json');
const readJson = (p: string) => JSON.parse(fs.readFileSync(p, 'utf-8'));
const writeJson = (p: string, v: unknown) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
const devinSpec = () => HOOK_CONFIG_SPECS.find((s) => s.agent === 'devin' && s.legacyFilePath)!;
const ORIGIN = 'origin hooks devin';
const userHook = { hooks: [{ type: 'command', command: './my-own-hook.sh' }] };

beforeEach(() => {
  for (const p of [userConfig(), legacy()]) fs.rmSync(p, { force: true });
});

describe('a global Devin install', () => {
  it('goes in the "hooks" key of Devin\'s user config, keeping the user\'s other settings', () => {
    writeJson(userConfig(), { devin: { org_id: 'org-1' }, theme_mode: 'dark', version: 1 });
    installDevinHooks(home());
    const cfg = readJson(userConfig());
    expect(cfg.devin).toEqual({ org_id: 'org-1' });
    expect(cfg.theme_mode).toBe('dark');
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) {
      expect(cfg.hooks[ev][0].hooks[0].command).toContain(`${ORIGIN} `);
    }
    expect(cfg.hooks.PostToolUse[0].matcher).toBe('exec|grep');
    expect(cfg.hooks.PostToolUse[0].hooks[0].command).toContain(`${ORIGIN} code-map-hint`);
  });

  it('is idempotent', () => {
    installDevinHooks(home());
    installDevinHooks(home());
    const cfg = readJson(userConfig());
    expect(cfg.hooks.SessionStart).toHaveLength(1);
    expect(cfg.hooks.PostToolUse).toHaveLength(1);
  });

  it("sweeps Origin out of the old ~/.devin/hooks.v1.json and keeps the user's own hooks there", () => {
    writeJson(legacy(), {
      SessionStart: [{ hooks: [{ type: 'command', command: `${ORIGIN} session-start` }] }, userHook],
      Stop: [{ hooks: [{ type: 'command', command: `${ORIGIN} stop` }] }],
    });
    installDevinHooks(home());
    expect(readJson(legacy())).toEqual({ SessionStart: [userHook] });
  });

  it('deletes the old file when only Origin was in it', () => {
    writeJson(legacy(), { Stop: [{ hooks: [{ type: 'command', command: `${ORIGIN} stop` }] }] });
    installDevinHooks(home());
    expect(fs.existsSync(legacy())).toBe(false);
  });
});

describe('a repo Devin install', () => {
  it('stays in the repo\'s .devin/hooks.v1.json, with the hooks map as the whole document', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-devin-repo-')));
    try {
      installDevinHooks(repo);
      const cfg = readJson(path.join(repo, '.devin', 'hooks.v1.json'));
      expect(cfg.hooks).toBeUndefined();
      expect(cfg.SessionStart[0].hooks[0].command).toContain(`${ORIGIN} session-start`);
      expect(cfg.PostToolUse[0].hooks[0].command).toContain(`${ORIGIN} code-map-hint`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('the drift check for an install left at the old location', () => {
  it('reads as stale, not absent, and a repair moves it to the user config', () => {
    writeJson(legacy(), {
      SessionStart: [{ hooks: [{ type: 'command', command: `${ORIGIN} session-start` }] }],
      Stop: [{ hooks: [{ type: 'command', command: `${ORIGIN} stop` }] }],
    });
    const before = checkHookConfig(devinSpec(), home());
    expect(before.state).toBe('stale');
    expect(before.detail).toContain('does not read');

    repairHookConfig(before);
    expect(readJson(userConfig()).hooks.SessionStart[0].hooks[0].command).toContain(`${ORIGIN} session-start`);
    expect(fs.existsSync(legacy())).toBe(false);
    expect(checkHookConfig(devinSpec(), home()).state).toBe('ok');
  });

  it('is absent when Devin was never installed anywhere', () => {
    expect(checkHookConfig(devinSpec(), home()).state).toBe('absent');
  });

  it('is ok right after an install', () => {
    installDevinHooks(home());
    expect(checkHookConfig(devinSpec(), home()).state).toBe('ok');
  });
});

describe('devinCodeMapHint', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
  // The PostToolUse payload Devin sends: no cwd; the shell tool is `exec`.
  const post = (command: string, session = 'devin-s1', tool = 'exec') => ({
    hook_event_name: 'PostToolUse', session_id: session, prompt_id: 'p1', tool_use_id: 'tu1',
    tool_name: tool, tool_input: { command },
    tool_response: { success: true, output: 'src/a.ts:1:export function buildThing() {', error: null },
  });

  beforeAll(async () => {
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-devin-hint-')));
    git('init', '-q');
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function buildThing() { return 1; }\n');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { buildThing } from './a';\nexport function useB() { return buildThing(); }\n");
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    await buildCodeMap(repo);
  });
  afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  it('answers an exec grep from the project dir, once per session', () => {
    expect(devinCodeMapHint(post('grep -rn buildThing src'), repo)).toContain('Code map: `buildThing` is defined in src/a.ts:1');
    expect(devinCodeMapHint(post('rg buildThing'), repo)).toBeNull();
    expect(devinCodeMapHint(post('rg buildThing', 'devin-s2'), repo)).toContain('Code map:');
  });

  it('says nothing for another tool, without a project dir, or for junk', () => {
    expect(devinCodeMapHint(post('src/a.ts', 'devin-s3', 'read'), repo)).toBeNull();
    expect(devinCodeMapHint(post('grep -rn buildThing src', 'devin-s4'), '')).toBeNull();
    expect(devinCodeMapHint(null, repo)).toBeNull();
  });
});
