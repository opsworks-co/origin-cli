// The prompt hook refreshes the code map mid-session via the debounced
// background build, for the worktree the hook resolved.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../codemap/background.js', () => ({ maybeSpawnCodeMapBuild: vi.fn() }));

import { maybeSpawnCodeMapBuild } from '../codemap/background.js';
import { handleUserPromptSubmit } from '../commands/hooks/user-prompt-submit.js';

describe('user-prompt-submit refreshes the code map', () => {
  beforeEach(() => { vi.mocked(maybeSpawnCodeMapBuild).mockClear(); });

  it('asks for a background build once, for the hook cwd', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cm-home-')));
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cm-repo-')));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await handleUserPromptSubmit({ cwd: repo, prompt: 'hello', session_id: 'cm-refresh-1' }, 'claude-code').catch(() => {});
    } finally {
      out.mockRestore();
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    }
    expect(maybeSpawnCodeMapBuild).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(maybeSpawnCodeMapBuild).mock.calls[0][0] as string;
    expect(fs.realpathSync(arg)).toBe(fs.realpathSync(repo));
  });
});
