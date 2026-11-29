// END-TO-END: when a Claude Code turn leaves work behind, the Stop hook prints
// one line with where to read it — the session page — and stays quiet otherwise.
//
// The dashboard only pulls someone back if its tab is already open. The Stop
// hook runs in the user's terminal at the end of every turn; Claude Code shows
// a Stop hook's `systemMessage` to the user and not to the model. Through the
// real built CLI: the first turn that edits says how many files changed, a
// turn that commits names the commit, and a turn that only talks says nothing.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { holdIdleConnections } from './helpers/fake-api-keepalive.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { WINDOWS_SLOWDOWN } from './helpers/windows-e2e.js';
import { gitAsync } from './helpers/git-async.js';

const cliRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(cliRoot, 'dist', 'index.js');
const haveDist = fs.existsSync(BIN);

let server: http.Server;
let apiUrl = '';
const sentRows: Array<{ sessionId: string; promptIndex: number; filesChanged?: string[]; diff?: string; commitSha?: string | null }> = [];

function startFakeApi(): Promise<void> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const u = req.url || '';
        try {
          const body = JSON.parse(raw || '{}');
          const sid = /\/api\/mcp\/session\/([^/?]+)/.exec(u)?.[1] || '';
          if (Array.isArray(body?.promptChanges)) sentRows.push(...body.promptChanges.map((r: any) => ({ ...r, sessionId: sid })));
        } catch { /* not JSON */ }
        if (req.method === 'POST' && u.startsWith('/api/mcp/session/start')) {
          let agentSession = '';
          try { agentSession = JSON.parse(raw).agentSessionId || ''; } catch { /* ignore */ }
          res.end(JSON.stringify({ sessionId: `api-${agentSession || 'x'}`, verboseCapture: false }));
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));


function scenario(sessionId: string, agent = 'claude-code') {
  let repo = '';
  let hooksDir = '';
  let transcript = '';
  const lines: string[] = [];

  // No hooks here: a hooked command blocks the fake API (hookedGit below).
  const git = (args: string[], opts: { allowFail?: boolean } = {}): string => {
    try {
      return execFileSync('git', args, {
        cwd: repo, encoding: 'utf-8', stdio: 'pipe', env: { ...process.env, GIT_EDITOR: 'true' },
      }).trim();
    } catch (err) {
      if (opts.allowFail) return '';
      throw err;
    }
  };

  /** A git command that fires the hooks: async, so the fake API can answer them (gitAsync). */
  const hookedGit = (args: string[], opts: { allowFail?: boolean } = {}): Promise<string> =>
    gitAsync(repo, ['-c', `core.hooksPath=${hooksDir}`, ...args], { env: { ...process.env, GIT_EDITOR: 'true' }, allowFail: opts.allowFail });

  function run(event: string, payload: Record<string, unknown> = {}): Promise<{ code: number | null; stdout: string }> {
    const child = spawn(process.execPath, [BIN, 'hooks', agent, event], {
      cwd: repo, env: { ...process.env, ORIGIN_LIVE_CAPTURE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', () => { /* not asserted */ });
    child.stdin.end(JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: repo, hook_event_name: event, ...payload }));
    return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout })));
  }

  function append(entry: Record<string, unknown>) {
    lines.push(JSON.stringify({ timestamp: new Date().toISOString(), ...entry }));
    fs.writeFileSync(transcript, lines.join('\n') + '\n');
  }
  const say = (text: string) => append({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
  function toolUse(id: string, name: string, input: Record<string, unknown>) {
    append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    append({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  }

  async function agentWrites(id: string, file: string, content: string) {
    const abs = path.join(repo, file);
    const input = { file_path: abs, content };
    expect((await run('pre-tool-use', { tool_name: 'Write', tool_input: input, tool_use_id: id })).code).toBe(0);
    fs.writeFileSync(abs, content);
    toolUse(id, 'Write', input);
    expect((await run('post-tool-use', { tool_name: 'Write', tool_input: input, tool_use_id: id, tool_response: { filePath: abs, success: true } })).code).toBe(0);
  }

  async function agentRuns(id: string, command: string, body: () => void | Promise<void>) {
    const bash = { tool_name: 'Bash', tool_input: { command }, tool_use_id: id };
    expect((await run('pre-tool-use', bash)).code).toBe(0);
    await body();
    await sleep(1500); // the journal watcher sees the rewrites
    toolUse(id, 'Bash', bash.tool_input);
    expect((await run('post-tool-use', { ...bash, tool_response: { stdout: '', stderr: '' } })).code).toBe(0);
  }

  function sessionState(): any {
    const dir = git(['rev-parse', '--git-common-dir']);
    const abs = path.isAbsolute(dir) ? dir : path.join(repo, dir);
    const file = fs.readdirSync(abs).find((f) => f.startsWith('origin-session') && f.endsWith('.json'));
    expect(file, 'no session state file').toBeTruthy();
    return JSON.parse(fs.readFileSync(path.join(abs, file!), 'utf-8'));
  }

  async function killJournalWatcher(): Promise<void> {
    const dir = path.join(os.homedir(), '.origin', 'journals');
    try {
      const lock = fs.readdirSync(dir).find((f) => f.startsWith(sessionId.slice(0, 12)) && f.endsWith('.lock'));
      const pid = lock ? Number(fs.readFileSync(path.join(dir, lock), 'utf-8').trim()) : 0;
      if (pid > 0) process.kill(pid, 'SIGTERM');
    } catch { /* no journal */ }
  }

  return {
    async setUp(tmp: string) {
      repo = path.join(tmp, sessionId, 'repo');
      hooksDir = path.join(tmp, sessionId, 'hooks');
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(hooksDir);
      transcript = path.join(tmp, sessionId, `${sessionId}.jsonl`);
      fs.writeFileSync(transcript, '');
      for (const [name, args] of [
        ['prepare-commit-msg', 'git-prepare-commit-msg "$1" "$2" "$3"'],
        ['post-commit', 'git-post-commit'],
        ['post-rewrite', 'git-post-rewrite "$@"'],
      ] as const) {
        fs.writeFileSync(path.join(hooksDir, name), `#!/bin/sh\n"${process.execPath}" "${BIN}" hooks ${args} >/dev/null 2>&1 || true\n`, { mode: 0o755 });
      }
      git(['init', '-q', '-b', 'main']);
      git(['config', 'user.name', 'E2E']);
      git(['config', 'user.email', 'e2e@example.com']);
      git(['config', 'commit.gpgsign', 'false']);
      fs.mkdirSync(path.join(repo, 'src'));
      fs.writeFileSync(path.join(repo, 'src/scope.ts'), 'export const scope = 1;\n');
      git(['add', '.']);
      git(['commit', '-q', '-m', 'base']);
    },

    async play() {
      expect((await run('session-start', { source: 'startup' })).code).toBe(0);

      // Turn 0 writes two files and leaves them uncommitted.
      expect((await run('user-prompt-submit', { prompt: 'fix the scope' })).code).toBe(0);
      say('fix the scope');
      await agentWrites('tu-1', 'src/scope.ts', 'export const scope = 2;\n');
      await agentWrites('tu-2', 'src/route.ts', 'export const route = "new";\n');
      const editStop = await run('stop', {});
      expect(editStop.code).toBe(0);
      await sleep(500);

      // Turn 1 edits again: the once-per-session line is not repeated.
      expect((await run('user-prompt-submit', { prompt: 'one more tweak' })).code).toBe(0);
      say('one more tweak');
      await agentWrites('tu-3', 'src/route.ts', 'export const route = "newer";\n');
      const secondEditStop = await run('stop', {});
      expect(secondEditStop.code).toBe(0);
      await sleep(500);

      // Turn 2 commits.
      expect((await run('user-prompt-submit', { prompt: 'commit it' })).code).toBe(0);
      say('commit it');
      await agentRuns('tu-4', 'git add -A && git commit -m fix', async () => {
        git(['add', '-A']);
        await hookedGit(['commit', '-q', '-m', 'fix: the scope']);
      });
      const sha = git(['rev-parse', 'HEAD']);
      const commitStop = await run('stop', {});
      expect(commitStop.code).toBe(0);
      await sleep(500);

      // Turn 3 only talks.
      expect((await run('user-prompt-submit', { prompt: 'thanks' })).code).toBe(0);
      say('thanks');
      append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
      const chatStop = await run('stop', {});
      expect(chatStop.code).toBe(0);

      return { sha, editStop, secondEditStop, commitStop, chatStop, shown: sessionState().sessionLinkShown };
    },

    /**
     * A turn whose edit the transcript does not show. A real Codex turn is this
     * shape: the rollout parser reports no changed file for an `apply_patch`,
     * and the file is known only from the turn's own capture.
     */
    async playEditTheTranscriptDoesNotShow() {
      expect((await run('session-start', { source: 'startup' })).code).toBe(0);
      expect((await run('user-prompt-submit', { prompt: 'add a note' })).code).toBe(0);
      say('add a note');
      await sleep(1500); // the journal watcher is up
      fs.writeFileSync(path.join(repo, 'note.txt'), 'hello\n');
      await sleep(1500); // …and sees the write
      append({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Created note.txt.' }] } });
      const stop = await run('stop', {});
      expect(stop.code).toBe(0);
      return { stop };
    },

    killJournalWatcher,
  };
}

/** The message a Stop hook's stdout asks Claude Code to show the user, if any. */
function systemMessage(stdout: string): string | null {
  for (const line of stdout.split('\n')) {
    try {
      const v = JSON.parse(line);
      if (typeof v?.systemMessage === 'string') return v.systemMessage;
    } catch { /* not JSON */ }
  }
  return null;
}

describe.skipIf(!haveDist)('the Stop hook says where to read the turn it just captured', () => {
  let tmp = '';

  beforeAll(async () => {
    await startFakeApi();
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-e2e-session-link-')));
    const originDir = path.join(os.homedir(), '.origin');
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, 'config.json'), JSON.stringify({
      apiUrl, apiKey: 'org_sk_e2e_test_key', orgId: 'org-e2e', keyType: 'team', accountType: 'developer',
    }));
    fs.writeFileSync(path.join(originDir, 'agent.json'), JSON.stringify({
      machineId: 'machine-e2e', hostname: 'e2e', detectedTools: ['claude'], orgId: 'org-e2e',
    }));
  }, 60_000 * WINDOWS_SLOWDOWN);

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('links the session once for edits, again for a commit, and stays quiet for a chat-only turn', async () => {
    const id = 'e2e-claude-session-link-1';
    const s = scenario(id);
    try {
      await s.setUp(tmp);
      const { sha, editStop, secondEditStop, commitStop, chatStop, shown } = await s.play();
      const page = `${apiUrl}/sessions/api-${id}`;
      expect(systemMessage(editStop.stdout), 'first editing turn').toBe(`Origin: 2 files changed. Review it by prompt: ${page}`);
      expect(systemMessage(secondEditStop.stdout), 'a later editing turn').toBeNull();
      expect(systemMessage(commitStop.stdout), 'the committing turn').toBe(`Origin: committed ${sha.slice(0, 7)} on main. Review it by prompt: ${page}`);
      expect(systemMessage(chatStop.stdout), 'a chat-only turn').toBeNull();
      // Nothing else is on a Stop hook's stdout: Claude Code parses it as JSON.
      expect(editStop.stdout.trim().split('\n')).toHaveLength(1);
      expect(chatStop.stdout.trim()).toBe('');
      expect(shown).toBe(true);
    } finally {
      await s.killJournalWatcher();
    }
  }, 600_000 * WINDOWS_SLOWDOWN);

  // Codex ("surfaced as a warning in the UI or event stream") and Gemini
  // ("displayed immediately to the user in the terminal") take the same
  // `systemMessage` from their stop hook.
  it.each(['codex', 'gemini'])('says it through %s too', async (agent) => {
    const id = `e2e-${agent}-session-link-1`;
    const s = scenario(id, agent);
    try {
      await s.setUp(tmp);
      const { sha, editStop, commitStop, chatStop } = await s.play();
      const page = `${apiUrl}/sessions/api-${id}`;
      expect(systemMessage(editStop.stdout), 'first editing turn').toBe(`Origin: 2 files changed. Review it by prompt: ${page}`);
      expect(systemMessage(commitStop.stdout), 'the committing turn').toBe(`Origin: committed ${sha.slice(0, 7)} on main. Review it by prompt: ${page}`);
      expect(systemMessage(chatStop.stdout), 'a chat-only turn').toBeNull();
      // Both agents parse a stop hook's stdout as JSON: one line, nothing else.
      expect(editStop.stdout.trim().split('\n')).toHaveLength(1);
    } finally {
      await s.killJournalWatcher();
    }
  }, 600_000 * WINDOWS_SLOWDOWN);

  // Found running a real Codex turn (2026-11-18, CLI 0.20261118.540): the turn
  // created a file, the Stop hook captured it, and no line was printed — the
  // "did this turn change a file" count came from the transcript parser alone.
  it.each(['codex', 'gemini'])('links a %s turn whose edit is not in the transcript', async (agent) => {
    const id = `e2e-${agent}-session-link-unseen-1`;
    const s = scenario(id, agent);
    try {
      await s.setUp(tmp);
      const { stop } = await s.playEditTheTranscriptDoesNotShow();
      expect(systemMessage(stop.stdout), 'the editing turn').toBe(`Origin: 1 file changed. Review it by prompt: ${apiUrl}/sessions/api-${id}`);
      expect(stop.stdout.trim().split('\n')).toHaveLength(1);
    } finally {
      await s.killJournalWatcher();
    }
  }, 600_000 * WINDOWS_SLOWDOWN);
});
