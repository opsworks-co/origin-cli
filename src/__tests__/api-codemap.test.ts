// The code map's two calls: a 120 s timeout (the 8 s hook default aborts a first prod upload) and
// quiet failures (a timed-out background upload must not flip auth-status to "unreachable", which
// would warn on every prompt).
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const home = vi.hoisted(() => {
  const fsx = require('fs');
  const osx = require('os');
  const pathx = require('path');
  const dir = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'origin-api-codemap-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return dir as string;
});
const fetchWithTimeout = vi.hoisted(() => vi.fn());
vi.mock('../fetch-timeout.js', async (orig) => ({ ...(await orig() as object), fetchWithTimeout }));
vi.mock('../config.js', () => ({ loadConfig: () => ({ apiUrl: 'http://origin.test', apiKey: 'org_test_key' }) }));

import { api, request, readAuthStatus } from '../api.js';

afterAll(() => { fs.rmSync(home, { recursive: true, force: true }); });
beforeEach(() => {
  fetchWithTimeout.mockReset();
  fs.rmSync(path.join(os.homedir(), '.origin'), { recursive: true, force: true });
});

describe('code map api calls', () => {
  it('both use a 120 s timeout', async () => {
    fetchWithTimeout.mockResolvedValue({ ok: true, status: 200, json: async () => ({ missing: [] }) });
    await api.codemapMissing({ remote: 'r', path: '/p', blobShas: [] });
    await api.codemapUpload({ remote: 'r', path: '/p', facts: [] });
    expect(fetchWithTimeout.mock.calls.map((c) => c[2])).toEqual([120_000, 120_000]);
  });

  it('a network failure in a code map call leaves auth-status alone', async () => {
    fetchWithTimeout.mockRejectedValue(new Error('This operation was aborted'));
    await expect(api.codemapUpload({ remote: 'r', path: '/p', facts: [] })).rejects.toThrow('aborted');
    expect(readAuthStatus()).toBeNull();
  });

  it('an ordinary call still records unreachable', async () => {
    fetchWithTimeout.mockRejectedValue(new Error('network error'));
    await expect(request('/api/x')).rejects.toThrow();
    expect(readAuthStatus()?.state).toBe('unreachable');
  });
});
