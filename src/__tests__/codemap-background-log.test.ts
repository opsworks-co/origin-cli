// The detached `map build --background` child has no terminal: its failures go to hooks.log.
import { describe, it, expect, vi, beforeEach } from 'vitest';

const log = vi.hoisted(() => vi.fn());
const build = vi.hoisted(() => vi.fn());
const upload = vi.hoisted(() => vi.fn());
vi.mock('../debug-log.js', () => ({ debugLog: log }));
vi.mock('../codemap/build.js', () => ({ buildCodeMap: build }));
vi.mock('../codemap/upload.js', () => ({ uploadCodeMap: upload }));
vi.mock('../session-state.js', async (orig) => ({ ...((await orig()) as object), getWorkingGitRoot: () => '/some/repo' }));

import { mapBuildCommand } from '../commands/map.js';

beforeEach(() => {
  log.mockReset(); build.mockReset(); upload.mockReset();
  build.mockResolvedValue({ parsed: 1, reused: 0, skipped: 0, defaultBranch: 'main', lockedOut: false });
  upload.mockResolvedValue({ uploaded: 0, skipped: null });
});

describe('map build --background logging', () => {
  it('logs nothing on a clean run', async () => {
    await mapBuildCommand({ background: true });
    expect(log).not.toHaveBeenCalled();
  });

  it('logs a build failure as one line and does not throw', async () => {
    build.mockRejectedValue(new Error('disk full'));
    await expect(mapBuildCommand({ background: true })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe('codemap');
    expect(log.mock.calls[0][1]).toContain('disk full');
  });

  it('logs a lockout', async () => {
    build.mockResolvedValue({ parsed: 0, reused: 0, skipped: 0, defaultBranch: null, lockedOut: true });
    await mapBuildCommand({ background: true });
    expect(log.mock.calls.map((c) => c[1]).join('\n')).toMatch(/lock/);
  });

  it('logs an upload error handed to onError', async () => {
    upload.mockImplementation(async (_root: string, deps: any) => { deps.onError(new Error('HTTP 500')); return { uploaded: 0, skipped: null }; });
    await mapBuildCommand({ background: true });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][1]).toMatch(/upload failed.*HTTP 500/);
  });
});
