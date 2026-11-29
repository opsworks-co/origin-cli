// OR-52 review R3: the svn capture wrappers in commands/hooks/tool-use.ts,
// driven through the real pre- and post-tool-use handlers (not e2e): a Bash
// `svn commit` publishes its revision once; `git status` never reaches the
// svn module and writes no claim.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

const { publishRevisionAttribution, svnCalls } = vi.hoisted(() => ({
  publishRevisionAttribution: vi.fn(async (_payload: Record<string, unknown>, _opts?: unknown) => ({ stored: true })),
  svnCalls: { note: 0, settle: 0 },
}));
vi.mock('../api.js', () => {
  const fallback = vi.fn(async () => ({}));
  const api = new Proxy({ publishRevisionAttribution } as Record<string, unknown>, {
    get: (target, key: string) => (key in target ? target[key] : fallback),
  });
  return { api, default: api };
});
vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  isConnectedMode: () => true,
}));
vi.mock('../svn-attribution.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../svn-attribution.js')>();
  return {
    ...actual,
    noteSvnCommitFromHook: (...args: Parameters<typeof actual.noteSvnCommitFromHook>) => {
      svnCalls.note++;
      return actual.noteSvnCommitFromHook(...args);
    },
    settleSvnCommitFromHook: (...args: Parameters<typeof actual.settleSvnCommitFromHook>) => {
      svnCalls.settle++;
      return actual.settleSvnCommitFromHook(...args);
    },
  };
});

import { handlePostToolUse, handlePreToolUse } from '../commands/hooks/tool-use.js';
import { saveSessionState, type SessionState } from '../session-state.js';
import { svnEnv } from '../svn-attribution.js';

const HAS_SVN = spawnSync('svn', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0
  && spawnSync('svnadmin', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0;
const CONV = 'c0ffee00-5e11-4444-5555-666677778888';
const SESSION = '6f1c2d3e-0000-4000-8000-00000000abcd';
const TAG = 'svnhook1';

describe.skipIf(!HAS_SVN)('the svn wrappers in the real tool hooks', () => {
  let root = '';
  let wc = '';
  let home = '';
  let prevHome: string | undefined;
  let prevProfile: string | undefined;
  const run = (cmd: string, args: string[], cwd = root) => {
    const r = spawnSync(cmd, args, { cwd, env: svnEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
  };
  const claimDir = () => path.join(home, '.origin', 'svn-commit-claims');
  const hookPair = async (command: string, stdout: string, id: string) => {
    const input = { session_id: CONV, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: wc, tool_use_id: id };
    await handlePreToolUse(input, 'claude-code');
    await handlePostToolUse({ ...input, hook_event_name: 'PostToolUse', tool_response: { stdout, stderr: '' } }, 'claude-code');
  };

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-svn-hooks-')));
    run('svnadmin', ['create', path.join(root, 'repo')]);
    run('svn', ['checkout', '-q', '--non-interactive', pathToFileURL(path.join(root, 'repo')).href, path.join(root, 'wc')]);
    wc = path.join(root, 'wc');
  }, 60_000);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    prevHome = process.env.HOME; prevProfile = process.env.USERPROFILE;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-svn-hooks-home-')));
    process.env.HOME = home; process.env.USERPROFILE = home;
    publishRevisionAttribution.mockClear();
    svnCalls.note = 0; svnCalls.settle = 0;
    saveSessionState({
      sessionId: SESSION, claudeSessionId: CONV, sessionTag: TAG, agentSlug: 'claude-code', model: 'claude-opus-5',
      status: 'RUNNING', startedAt: new Date().toISOString(), repoPath: wc, prompts: ['commit it'],
    } as unknown as SessionState, wc, TAG);
  });
  afterEach(() => {
    process.env.HOME = prevHome; process.env.USERPROFILE = prevProfile;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('a Bash `svn commit` publishes revision 7 once, as svn', async () => {
    await hookPair('svn commit -m x', 'Sending        a.txt\nCommitted revision 7.\n', 'tu-svn-1');
    expect(publishRevisionAttribution).toHaveBeenCalledTimes(1);
    expect(publishRevisionAttribution.mock.calls[0][0]).toMatchObject({ vcs: 'svn', revisionId: '7' });
    // The claim was taken: the directory is left empty.
    expect(fs.readdirSync(claimDir())).toEqual([]);
  });

  it('`git status` writes no claim and never calls the svn module', async () => {
    await hookPair('git status', 'On branch main\n', 'tu-git-1');
    expect(fs.existsSync(claimDir())).toBe(false);
    expect(svnCalls).toEqual({ note: 0, settle: 0 });
    expect(publishRevisionAttribution).not.toHaveBeenCalled();
  });
});
