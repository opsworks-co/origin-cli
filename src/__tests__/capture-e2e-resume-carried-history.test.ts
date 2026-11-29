// END-TO-END, the BUILT binary: a conversation Origin watched FROM THE START,
// then resumed, keeps every turn on its own row.
//
// Prod 85a61814 (2026-11-19). Claude Code resumed an 80-turn conversation and
// Origin's session-start fired again. The resume carried the old state's
// prompt list forward (all 80 turns, numbered from 0) but stamped `startedAt`
// at the resume. The next Stop parsed the transcript `since` that new start,
// counted all 80 earlier prompts as "before Origin joined" — promptIndexBase
// 80 — and added that to a list that still held those same 80 prompts. Every
// earlier turn's turn id was sent at index + 80, so the server moved each real
// row 80 places up, and the saved mappings landed at 0..79 as id-less twins:
// 160 rows for 80 turns. Five days later the next resume's turns collided with
// the shifted rows and were refused, so they never reached the session at all.
//
// The scenario: start, three turns (one writes a file), `session-start
// {source:'resume'}` on the same conversation, one more turn that writes.
// The resumed turn must be row 3, the old turns must stay on rows 0-2.
//
// Requires `dist/`. POSIX-only, like the other harnesses.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { holdIdleConnections } from './helpers/fake-api-keepalive.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WINDOWS_SLOWDOWN } from './helpers/windows-e2e.js';
import { foldStopRows } from './helpers/fold-stop-rows.js';

const cliRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(cliRoot, 'dist', 'index.js');
const haveDist = fs.existsSync(BIN);

type Hit = { method: string; url: string; body: any };
const hits: Hit[] = [];
let server: http.Server;
let apiUrl = '';
const SERVER_SESSION = 'e2e-resume-carried-0001';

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
          // The server reuses the row on a resume and answers with THIS
          // launch's start, the row's own start kept apart — what prod did.
          res.end(JSON.stringify({
            sessionId: SERVER_SESSION,
            verboseCapture: false,
            startedAt: new Date().toISOString(),
            sessionStartedAt: firstStart || new Date().toISOString(),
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

let firstStart = '';
let repo = '';
let transcript = '';
const SESSION_ID = 'e2e-claude-carried-4321';

function run(event: string, payload: Record<string, unknown> = {}): Promise<{ code: number | null; stderr: string }> {
  const child = spawn(process.execPath, [BIN, 'hooks', 'claude-code', event], {
    cwd: repo,
    env: { ...process.env, ORIGIN_LIVE_CAPTURE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.on('data', () => { /* context injection — not asserted */ });
  child.stdin.end(JSON.stringify({
    session_id: SESSION_ID, transcript_path: transcript, cwd: repo, hook_event_name: event, ...payload,
  }));
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stderr })));
}

const git = (args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();

const lines: string[] = [];
function flush() { fs.writeFileSync(transcript, lines.join('\n') + '\n'); }
function say(text: string) {
  lines.push(JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } }));
  flush();
}
function reply(text: string) {
  lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text }] } }));
  flush();
}
function toolUse(id: string, name: string, input: Record<string, unknown>) {
  lines.push(JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }));
  lines.push(JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }));
  flush();
}
async function agentWrites(id: string, file: string, content: string) {
  const abs = path.join(repo, file);
  const input = { file_path: abs, content };
  await run('pre-tool-use', { tool_name: 'Write', tool_input: input, tool_use_id: id });
  fs.writeFileSync(abs, content);
  toolUse(id, 'Write', input);
  await run('post-tool-use', { tool_name: 'Write', tool_input: input, tool_use_id: id, tool_response: { filePath: abs, success: true } });
}
async function turn(text: string, write?: { id: string; file: string; content: string }) {
  say(text);
  const ups = await run('user-prompt-submit', { prompt: text });
  expect(ups.code, ups.stderr).toBe(0);
  if (write) await agentWrites(write.id, write.file, write.content);
  reply(`done: ${text}`);
  const before = stopPatches();
  const stop = await run('stop', { stop_hook_active: false });
  expect(stop.code, stop.stderr).toBe(0);
  // Stop finishes its upload in the background; the next prompt must not
  // race it, or this turn's work is filed under the next one.
  await waitFor(() => stopPatches() > before, 20_000, 'the Stop upload');
}
function stopPatches(): number {
  return hits.filter((h) => h.method === 'PATCH' && h.url.includes(SERVER_SESSION) && Array.isArray(h.body?.promptChanges)).length;
}
async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (cond()) return; await sleep(50); }
  throw new Error(`timed out waiting for ${what}`);
}
/**
 * Make the state files look untouched for four hours. The session-start
 * lookup that would otherwise reuse the state wholesale skips a file older
 * than three hours (findSessionByClaudeId's FRESH_MS) — one of the ways it
 * misses — and the resume then rebuilds the state and carries the old one's
 * turns forward instead.
 */
function ageStateFiles(): number {
  const old = new Date(Date.now() - 4 * 60 * 60 * 1000);
  const files = [
    ...fs.readdirSync(path.join(repo, '.git')).filter((f) => f.startsWith('origin-session') && f.endsWith('.json')).map((f) => path.join(repo, '.git', f)),
    ...(() => {
      const dir = path.join(os.homedir(), '.origin', 'sessions');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f)) : [];
    })(),
  ];
  for (const f of files) fs.utimesSync(f, old, old);
  return files.length;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every per-turn row any hook sent, in order. */
function allRows(): any[] {
  return hits
    .filter((h) => (h.method === 'PATCH' || h.method === 'POST') && Array.isArray(h.body?.promptChanges))
    .flatMap((h) => h.body.promptChanges);
}
function lastStopRows(): any[] {
  return foldStopRows(
    hits
      .filter((h) => h.method === 'PATCH' && h.url.includes(SERVER_SESSION) && Array.isArray(h.body?.promptChanges))
      .map((h) => h.body),
  );
}
function killJournalWatchers(): void {
  const dir = path.join(os.homedir(), '.origin', 'journals');
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.lock') || !f.startsWith(SESSION_ID.slice(0, 12))) continue;
    try {
      const pid = Number(fs.readFileSync(path.join(dir, f), 'utf-8').trim());
      if (pid > 0) process.kill(pid, 'SIGTERM');
    } catch { /* gone already */ }
  }
}

const PROMPTS = ['add a notes file', 'what did you add?', 'thanks'];

describe.skipIf(!haveDist)('a resumed conversation keeps the turns it carried forward on their own rows', () => {
  let tmp = '';
  let idsBefore: Record<number, string> = {};

  beforeAll(async () => {
    await startFakeApi();
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-e2e-carried-')));
    repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo);
    transcript = path.join(tmp, `${SESSION_ID}.jsonl`);

    const originDir = path.join(os.homedir(), '.origin');
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, 'config.json'), JSON.stringify({
      apiUrl, apiKey: 'org_sk_e2e_test_key', orgId: 'org-e2e', keyType: 'team', accountType: 'developer',
    }));
    fs.writeFileSync(path.join(originDir, 'agent.json'), JSON.stringify({
      machineId: 'machine-e2e', hostname: 'e2e', detectedTools: ['claude'], orgId: 'org-e2e',
    }));

    git(['init', '-q']);
    git(['config', 'user.name', 'E2E']);
    git(['config', 'user.email', 'e2e@example.com']);
    fs.writeFileSync(path.join(repo, 'app.py'), 'print("hi")\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
  }, 60_000 * WINDOWS_SLOWDOWN);

  afterAll(async () => {
    killJournalWatchers();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('three turns before the resume sit on rows 0-2', async () => {
    firstStart = new Date().toISOString();
    const start = await run('session-start', { source: 'startup' });
    expect(start.code, start.stderr).toBe(0);

    await turn(PROMPTS[0], { id: 'tu-1', file: 'notes.md', content: 'first note\n' });
    await turn(PROMPTS[1]);
    await turn(PROMPTS[2]);

    const rows = lastStopRows();
    expect(rows.map((r: any) => r.promptIndex).sort()).toEqual([0, 1, 2]);
    for (const r of rows) {
      expect(r.turnId, `row ${r.promptIndex} has no turn id`).toMatch(/^t_/);
      idsBefore[r.promptIndex] = r.turnId;
    }
  }, 120_000 * WINDOWS_SLOWDOWN);

  it('after the resume, the new turn is row 3 and no earlier turn moves', async () => {
    // The resume must come more than the parser's one-minute join grace
    // after the transcript's first line, or the cutoff is dropped and nothing
    // counts as pre-session (prod's resume came two days later). Real time,
    // not backdated lines: the earlier launch's own start must stay before
    // its prompts, as it did in prod.
    await sleep(65_000);
    expect(ageStateFiles(), 'no state file to age').toBeGreaterThan(0);
    const resume = await run('session-start', { source: 'resume' });
    expect(resume.code, resume.stderr).toBe(0);
    // The scenario only means something if the resume took the carry path.
    const log = fs.readFileSync(path.join(os.homedir(), '.origin', 'hooks.log'), 'utf-8');
    expect(log, 'the resume did not carry the turn history forward').toContain('carried turn history forward');
    const sentBefore = allRows().length;

    await turn('add a second line to the notes', { id: 'tu-2', file: 'notes.md', content: 'first note\nsecond note\n' });

    const sinceResume = allRows().slice(sentBefore);
    expect(sinceResume.length, 'no hook sent a per-turn row after the resume').toBeGreaterThan(0);

    // THE BUG: a row index at or past 2 × 3 means the carried prompts were
    // counted twice — once in the list, once in the base.
    const indices = [...new Set(sinceResume.map((r: any) => r.promptIndex))].sort((a, b) => a - b);
    for (const i of indices) {
      expect(i, `a hook wrote row ${i} after the resume; rows sent were ${indices.join(',')}`).toBeLessThanOrEqual(3);
    }

    // Each earlier turn id still names its own row.
    for (const r of sinceResume) {
      if (!r.turnId) continue;
      const was = Object.entries(idsBefore).find(([, id]) => id === r.turnId);
      if (was) expect(r.promptIndex, `turn ${r.turnId} moved from row ${was[0]}`).toBe(Number(was[0]));
    }

    // Nothing id-less lands on a row an earlier turn owns.
    for (const r of sinceResume) {
      if (r.promptIndex < 3) expect(r.turnId, `an id-less row was sent at ${r.promptIndex}`).toBe(idsBefore[r.promptIndex]);
    }

    const rows = lastStopRows();
    const resumed = rows.find((r: any) => r.promptIndex === 3);
    expect(resumed, `no row for the resumed turn at 3; rows were at ${rows.map((r: any) => r.promptIndex).join(',')}`).toBeTruthy();
    expect(resumed.turnId).toMatch(/^t_/);
    expect(Object.values(idsBefore)).not.toContain(resumed.turnId);
    expect(resumed.filesChanged).toEqual(['notes.md']);
  }, 180_000 * WINDOWS_SLOWDOWN);
});
