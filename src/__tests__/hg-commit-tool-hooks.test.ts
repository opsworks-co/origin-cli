// OR-70 R10: the `hg commit` claim in commands/hooks/tool-use.ts, driven
// through the real pre- and post-tool-use handlers. pre-tool-use writes the
// same commitCommandInFlight the Git path uses, with the directory hg commits
// in; post-tool-use of the same call ends it; `hg log` writes none.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../api.js', () => {
  const fallback = vi.fn(async () => ({}));
  const api = new Proxy({} as Record<string, unknown>, { get: () => fallback });
  return { api, default: api };
});
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  isConnectedMode: () => true,
}));

import { handlePostToolUse, handlePreToolUse } from '../commands/hooks/tool-use.js';
import { loadSessionState, saveSessionState, type SessionState } from '../session-state.js';
import { hgEnv } from '../hg-attribution.js';

const HAS_HG = spawnSync('hg', ['--version'], { encoding: 'utf-8' }).status === 0;
const CONV = 'c0ffee00-5e11-4444-5555-666677770070';
const SESSION = '6f1c2d3e-0000-4000-8000-000000000070';
const TAG = 'hghook70';

describe.skipIf(!HAS_HG)('the hg commit claim in the real tool hooks', () => {
  let root = '';
  let home = '';
  let prevHome: string | undefined;
  let prevProfile: string | undefined;
  const input = (command: string, id: string, cwd = root) =>
    ({ session_id: CONV, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, tool_use_id: id });
  const claim = () => (loadSessionState(root, TAG) as any)?.commitCommandInFlight;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-hooks-')));
    const r = spawnSync('hg', ['init', root], { env: hgEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`hg init: ${r.stderr}`);
    fs.mkdirSync(path.join(root, 'sub'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    prevHome = process.env.HOME; prevProfile = process.env.USERPROFILE;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-hooks-home-')));
    process.env.HOME = home; process.env.USERPROFILE = home;
    saveSessionState({
      sessionId: SESSION, claudeSessionId: CONV, sessionTag: TAG, agentSlug: 'claude-code', model: 'claude-opus-5',
      status: 'RUNNING', startedAt: new Date().toISOString(), repoPath: root, prompts: ['commit it'],
    } as unknown as SessionState, root, TAG);
  });
  afterEach(() => {
    process.env.HOME = prevHome; process.env.USERPROFILE = prevProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('pre-tool-use claims `cd sub && hg commit`, post-tool-use of the same call ends it', async () => {
    const pre = input('cd sub && HGPLAIN=1 hg commit -m x', 'tu-hg-1');
    await handlePreToolUse(pre, 'claude-code');
    const live = claim();
    expect(live).toMatchObject({ toolCallId: 'tu-hg-1', cwd: path.join(root, 'sub') });
    expect(live.endedAt).toBeUndefined();
    await handlePostToolUse({ ...pre, hook_event_name: 'PostToolUse', tool_response: { stdout: '', stderr: '' } }, 'claude-code');
    expect(typeof claim()?.endedAt).toBe('string');
  });

  it('`hg log` writes no claim', async () => {
    await handlePreToolUse(input('hg log -l 3', 'tu-hg-2'), 'claude-code');
    expect(claim()).toBeFalsy();
  });
});
