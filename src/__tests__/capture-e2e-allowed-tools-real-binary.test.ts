// END-TO-END: the agent page's "Allowed tools" list through the BUILT binary.
//
// The list was saved and read by nothing, so an agent limited to Read/Edit
// could still run Bash. The server now ships it as an ALLOWED_TOOLS rule with
// the session's policies; this drives the real hook sequence (session start →
// prompt → pre-tool-use) for Claude Code and Gemini CLI against a fake API and
// checks what the agent sees: exit 2 and a reason for a refused tool, nothing
// for an allowed one.
//
// Requires `dist/` (CI builds before it tests). Modelled on the harness in
// capture-e2e-amend-real-binary.test.ts.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { holdIdleConnections } from './helpers/fake-api-keepalive.js';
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

const RULES = [{
  type: 'ALLOWED_TOOLS', condition: JSON.stringify(['Read', 'Edit']), action: 'BLOCK', severity: 'HIGH',
  policyName: 'Reviewer allowed tools',
}];

type Hit = { method: string; url: string; body: any };
const hits: Hit[] = [];
let server: http.Server;
let apiUrl = '';
let n = 0;

function startFakeApi(): Promise<void> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body: any = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
        hits.push({ method: req.method || '', url: req.url || '', body });
        res.setHeader('content-type', 'application/json');
        const u = req.url || '';
        if (req.method === 'POST' && u.startsWith('/api/mcp/session/start')) {
          res.end(JSON.stringify({
            sessionId: `e2e-allowed-tools-${++n}`, verboseCapture: false,
            activePolicies: ['Reviewer allowed tools: only Read, Edit may be used (Block)'],
            enforcementRules: RULES,
          }));
        } else if (/\/api\/mcp\/session\/[^/]+\/policies/.test(u)) {
          res.end(JSON.stringify({ activePolicies: [], enforcementRules: RULES }));
        } else if (u.startsWith('/api/pricing')) {
          res.end(JSON.stringify({ models: {} }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    holdIdleConnections(server);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      apiUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
}

let repo = '';
let tmp = '';

function run(agent: string, sessionId: string, event: string, payload: Record<string, unknown> = {}): Promise<{ code: number | null; stderr: string }> {
  const transcript = path.join(tmp, `${sessionId}.jsonl`);
  if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
  const child = spawn(process.execPath, [BIN, 'hooks', agent, event], {
    cwd: repo, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.on('data', () => { /* context injection — not asserted */ });
  child.stdin.end(JSON.stringify({
    session_id: sessionId, transcript_path: transcript, cwd: repo, hook_event_name: event, ...payload,
  }));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
}

const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();

describe.skipIf(!haveDist)('Allowed tools end to end through the built binary', () => {
  beforeAll(async () => {
    await startFakeApi();
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-e2e-allowed-tools-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    const originDir = path.join(os.homedir(), '.origin');
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, 'config.json'), JSON.stringify({
      apiUrl, apiKey: 'org_sk_e2e_test_key', orgId: 'org-e2e', keyType: 'team', accountType: 'developer',
    }));
    fs.writeFileSync(path.join(originDir, 'agent.json'), JSON.stringify({
      machineId: 'machine-e2e', hostname: 'e2e', detectedTools: ['claude', 'gemini'], orgId: 'org-e2e',
    }));
    git(['init', '-q']);
    git(['config', 'user.name', 'E2E']);
    git(['config', 'user.email', 'e2e@example.com']);
    fs.writeFileSync(path.join(repo, 'README.md'), '# repo\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
  }, 60_000 * WINDOWS_SLOWDOWN);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('Claude Code: a tool outside the list exits 2 with the reason; a listed tool runs', async () => {
    const sid = 'e2e-claude-allowed-tools-1';
    expect((await run('claude-code', sid, 'session-start', { source: 'startup' })).code).toBe(0);
    expect((await run('claude-code', sid, 'user-prompt-submit', { prompt: 'look around' })).code).toBe(0);

    const refused = await run('claude-code', sid, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('"Bash" is not an allowed tool for this agent. Allowed: Read, Edit.');
    expect(hits.some((h) => h.url.startsWith('/api/mcp/violations') && h.body?.policyType === 'ALLOWED_TOOLS')).toBe(true);

    const allowed = await run('claude-code', sid, 'pre-tool-use', { tool_name: 'Read', tool_input: { file_path: path.join(repo, 'README.md') }, tool_use_id: 't2' });
    expect(allowed.code, allowed.stderr).toBe(0);
  }, 90_000 * WINDOWS_SLOWDOWN);

  it("Gemini CLI: the same list refuses its shell tool by Gemini's own name", async () => {
    const sid = 'e2e-gemini-allowed-tools-1';
    expect((await run('gemini', sid, 'session-start', { source: 'startup' })).code).toBe(0);
    expect((await run('gemini', sid, 'user-prompt-submit', { prompt: 'look around' })).code).toBe(0);

    const refused = await run('gemini', sid, 'pre-tool-use', { tool_name: 'run_shell_command', tool_input: { command: 'ls' } });
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('"run_shell_command" is not an allowed tool');

    const allowed = await run('gemini', sid, 'pre-tool-use', { tool_name: 'read_file', tool_input: { file_path: path.join(repo, 'README.md') } });
    expect(allowed.code, allowed.stderr).toBe(0);
  }, 90_000 * WINDOWS_SLOWDOWN);
});
