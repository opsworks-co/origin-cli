// END-TO-END (OR-57): through the real built CLI, a developer whose CLI is
// below the line-attribution minimum is told so where they look —
//   - the session-start hook, from the server's `cli.belowMinimum` in the
//     response it already gets (no extra request): one line to the agent, one
//     on stderr for the human; without the field the hook says nothing new;
//   - `origin status` and `origin doctor`, from the update-check cache;
//   - the interactive update banner, on stderr only.
// Nothing is blocked: the hook exits 0 and the session starts either way.
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { holdIdleConnections } from './helpers/fake-api-keepalive.js';
import { stopBackgroundDaemons } from './helpers/background-daemons.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WINDOWS_SLOWDOWN } from './helpers/windows-e2e.js';

const cliRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(cliRoot, 'dist', 'index.js');
const haveDist = fs.existsSync(BIN);
const VERSION = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf-8')).version as string;
const MIN = '99.99999999.9999';
const NOTICE = `Origin CLI ${VERSION} is older than ${MIN}: your commits get commit-level (approximate) attribution. Run: origin upgrade`;

let server: http.Server;
let apiUrl = '';
let startCli: unknown;
let startCalls = 0;
const versionHeaders: string[] = [];

function startFakeApi(): Promise<void> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const u = req.url || '';
        if (req.method === 'POST' && u.startsWith('/api/mcp/session/start')) {
          startCalls++;
          versionHeaders.push(String(req.headers['x-origin-cli-version'] || ''));
          let agentSession = '';
          try { agentSession = JSON.parse(raw).agentSessionId || ''; } catch { /* ignore */ }
          res.end(JSON.stringify({
            sessionId: `api-${agentSession || 'x'}`, verboseCapture: false,
            ...(startCli ? { cli: startCli } : {}),
          }));
        } else if (u.startsWith('/api/pricing')) {
          res.end(JSON.stringify({ models: {} }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    holdIdleConnections(server);
    server.listen(0, '127.0.0.1', () => {
      apiUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      resolve();
    });
  });
}

let tmp = '';

function newRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'E2E']);
  git(['config', 'user.email', 'e2e@example.com']);
  git(['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'base']);
  return repo;
}

function sessionStart(repo: string, sessionId: string, agent = 'claude-code'): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [BIN, 'hooks', agent, 'session-start'], {
    cwd: repo, env: { ...process.env, ORIGIN_LIVE_CAPTURE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += String(c); });
  child.stderr.on('data', (c) => { stderr += String(c); });
  child.stdin.end(JSON.stringify({ session_id: sessionId, transcript_path: '', cwd: repo, hook_event_name: 'SessionStart', source: 'startup' }));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

const count = (hay: string, needle: string) => hay.split(needle).length - 1;

/**
 * Async on purpose: `status` calls the fake API, which lives in this process —
 * spawnSync would block the event loop that has to answer it.
 */
function cli(args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += String(c); });
  child.stderr.on('data', (c) => { stderr += String(c); });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })));
}

describe.skipIf(!haveDist)('a CLI below the line-attribution minimum says so, and keeps capturing', () => {
  beforeAll(async () => {
    await startFakeApi();
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-e2e-below-min-')));
    const originDir = path.join(os.homedir(), '.origin');
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, 'config.json'), JSON.stringify({
      apiUrl, apiKey: 'org_sk_e2e_test_key', orgId: 'org-e2e', keyType: 'team', accountType: 'developer',
    }));
    fs.writeFileSync(path.join(originDir, 'agent.json'), JSON.stringify({
      machineId: 'machine-e2e', hostname: 'e2e', detectedTools: ['claude'], orgId: 'org-e2e',
    }));
  }, 60_000 * WINDOWS_SLOWDOWN);

  afterEach(async () => {
    await stopBackgroundDaemons();
    fs.rmSync(path.join(os.homedir(), '.origin', 'last-update-check.json'), { force: true });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('session start: one line to the agent and one on stderr when the server says belowMinimum', async () => {
    startCli = { belowMinimum: true, minVersion: MIN };
    const before = startCalls;
    const r = await sessionStart(newRepo('below'), 'e2e-below-min-1');
    expect(r.code).toBe(0);
    expect(startCalls - before).toBe(1); // no extra request for the hint
    expect(versionHeaders.at(-1)).toBe(VERSION);
    // The hook's stdout is the agent protocol: one JSON object.
    const lines = r.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    // Claude Code's payload carries the message twice by design: shown to the
    // user (systemMessage) and given to the model (additionalContext).
    const payload = JSON.parse(lines[0]);
    expect(count(payload.systemMessage, NOTICE)).toBe(1);
    expect(count(payload.hookSpecificOutput.additionalContext, NOTICE)).toBe(1);
    expect(count(r.stderr, `[origin] ${NOTICE}`)).toBe(1);
  }, 120_000 * WINDOWS_SLOWDOWN);

  it('session start: without the field nothing about the minimum is printed', async () => {
    startCli = undefined;
    const r = await sessionStart(newRepo('current'), 'e2e-below-min-2');
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split('\n')).toHaveLength(1);
    expect(r.stdout).not.toContain('older than');
    expect(r.stderr).not.toContain('older than');
  }, 120_000 * WINDOWS_SLOWDOWN);

  it('status and doctor name origin upgrade when the cached minimum is above this CLI', async () => {
    fs.writeFileSync(path.join(os.homedir(), '.origin', 'last-update-check.json'), JSON.stringify({
      latest: VERSION, checkedAt: new Date().toISOString(), minVersion: MIN,
    }));
    for (const cmd of [['status'], ['doctor']]) {
      const r = await cli(cmd, tmp);
      expect(r.stdout, cmd.join(' ')).toContain(NOTICE);
    }
  }, 120_000 * WINDOWS_SLOWDOWN);

  it('status says nothing about it from a cache without minVersion', async () => {
    fs.writeFileSync(path.join(os.homedir(), '.origin', 'last-update-check.json'), JSON.stringify({
      latest: VERSION, checkedAt: new Date().toISOString(),
    }));
    const r = await cli(['status'], tmp);
    expect(r.stdout).not.toContain('older than');
  }, 120_000 * WINDOWS_SLOWDOWN);

  it('the interactive update banner adds the consequence on stderr, never stdout', async () => {
    fs.writeFileSync(path.join(os.homedir(), '.origin', 'last-update-check.json'), JSON.stringify({
      latest: MIN, checkedAt: new Date().toISOString(), minVersion: MIN,
    }));
    const r = await cli(['config', 'get', 'apiUrl'], tmp);
    expect(r.stderr).toContain('Update available');
    expect(r.stderr).toContain('commit-level (approximate) attribution');
    expect(r.stdout).not.toContain('commit-level');
  }, 60_000 * WINDOWS_SLOWDOWN);
});
