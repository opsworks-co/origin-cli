// END-TO-END: the BUILT binary answers an agent's grep from the code map.
//
// Unit tests prove hint.ts words the answer and tool-use.ts calls it. They
// cannot prove the assembled hook does: the real `hooks <agent> pre-tool-use`
// process, finding its session, reading the name index `origin map build`
// wrote, and printing the answer where THAT agent reads it (Claude:
// hookSpecificOutput.additionalContext; the others: systemMessage; codex: not
// at all). This file spawns the binary the way the agents do, in a throwaway
// HOME and a throwaway repo, and reads stdout.
//
// Also proves the mid-session refresh: a prompt more than two minutes after
// the last build attempt spawns a new build.
//
// Requires `dist/` (CI builds before it tests). POSIX-only, like the other
// real-binary captures.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { holdIdleConnections } from './helpers/fake-api-keepalive.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync, spawn } from 'child_process';
import { fileURLToPath } from 'url';

const cliRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = process.env.ORIGIN_E2E_BIN || path.join(cliRoot, 'dist', 'index.js');
const haveDist = fs.existsSync(BIN);

const FN = 'computeGreetingZebra';

let server: http.Server;
let tmp = '';
let home = '';
let nextSession = 0;

function startFakeApi(): Promise<string> {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const u = req.url || '';
        if (req.method === 'POST' && u.startsWith('/api/mcp/session/start')) {
          res.end(JSON.stringify({ sessionId: `e2e-codemap-session-${++nextSession}`, verboseCapture: false }));
        } else if (u.startsWith('/api/pricing')) {
          res.end(JSON.stringify({ models: {} }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    holdIdleConnections(server);
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
  });
}

const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, USERPROFILE: home, ORIGIN_LIVE_CAPTURE: '1' });

const git = (cwd: string, args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim();

/** Spawn the binary with a JSON payload on stdin; resolve with its stdout. */
function spawnBin(cwd: string, args: string[], payload?: Record<string, unknown>): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  const t0 = performance.now();
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c; });
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdin.end(payload ? JSON.stringify(payload) : '');
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr, ms: performance.now() - t0 })));
}

interface Agent {
  slug: 'claude-code' | 'cursor' | 'codex';
  repo: string;
  payload: (event: string, extra?: Record<string, unknown>) => Record<string, unknown>;
}

function makeRepo(name: string): string {
  const repo = path.join(tmp, name);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'E2E']);
  git(repo, ['config', 'user.email', 'e2e@example.com']);
  fs.writeFileSync(path.join(repo, 'src', 'greet.ts'),
    `export function ${FN}(who: string): string {\n  return 'hello ' + who;\n}\n`);
  fs.writeFileSync(path.join(repo, 'src', 'main.ts'),
    `import { ${FN} } from './greet.js';\n\nexport function run(): string {\n  return ${FN}('world');\n}\n`);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'base']);
  return repo;
}

function agentFor(slug: Agent['slug'], repo: string): Agent {
  const transcript = path.join(tmp, `${slug}-${path.basename(repo)}.jsonl`);
  fs.writeFileSync(transcript, '');
  const common = { cwd: repo, transcript_path: transcript };
  const payload = (event: string, extra: Record<string, unknown> = {}) =>
    slug === 'cursor'
      ? {
          conversation_id: 'c0ffee00-e2e0-2222-3333-444455556666', generation_id: 'gen-1', model: 'cursor-e2e-model',
          is_background_agent: false, composer_mode: 'agent', session_id: 'e2e-cursor-turn-1', hook_event_name: event,
          cursor_version: '2.6.0', workspace_roots: [repo], ...common, ...extra,
        }
      : { session_id: `e2e-${slug}-session-1234`, hook_event_name: event, ...common, ...extra };
  return { slug, repo, payload };
}

const hook = (a: Agent, event: string, extra?: Record<string, unknown>) =>
  spawnBin(a.repo, ['hooks', a.slug, event], a.payload(event, extra));

const grepCall = { tool_name: 'Bash', tool_input: { command: `grep -rn ${FN} .` }, tool_use_id: 'tu-grep-1' };

function hooksLog(): string {
  try { return fs.readFileSync(path.join(home, '.origin', 'hooks.log'), 'utf-8'); } catch { return ''; }
}

/** The per-checkout map dir (holds worktree.json, attempt.json, build.lock), found by its root.txt. */
function mapDirFor(repo: string): string | null {
  const base = path.join(home, '.origin', 'codemap');
  const walk = (d: string): string | null => {
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
    for (const n of ents) {
      const p = path.join(d, n.name);
      if (n.isDirectory()) { const r = walk(p); if (r) return r; }
      else if (n.name === 'root.txt') {
        try { if (fs.readFileSync(p, 'utf-8').trim() === repo) return d; } catch { /* racing a write */ }
      }
    }
    return null;
  };
  return walk(base);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Session start (which spawns its own background build), then make sure a finished map exists. */
async function startAndMap(a: Agent): Promise<string> {
  const start = await hook(a, 'session-start', a.slug === 'cursor' ? {} : { source: 'startup' });
  expect(start.code, start.stderr).toBe(0);
  const deadline = Date.now() + 60_000;
  for (;;) {
    const dir = mapDirFor(a.repo);
    const built = !!dir && fs.existsSync(path.join(dir, 'worktree.json')) && fs.existsSync(path.join(dir, 'names'));
    const building = !!dir && fs.existsSync(path.join(dir, 'build.lock'));
    if (built && !building) return dir!;
    // Nothing building and nothing built: build in the foreground, as the user would.
    if (!building && Date.now() > deadline - 50_000) {
      const b = await spawnBin(a.repo, ['map', 'build']);
      expect(b.code, b.stderr + b.stdout).toBe(0);
    }
    if (Date.now() > deadline) throw new Error(`no finished map for ${a.repo}`);
    await sleep(150);
  }
}

describe.skipIf(!haveDist)('code map hints through the built binary', () => {
  beforeAll(async () => {
    const apiUrl = await startFakeApi();
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-e2e-codemap-')));
    home = path.join(tmp, 'home');
    const originDir = path.join(home, '.origin');
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, 'config.json'), JSON.stringify({
      apiUrl, apiKey: 'org_sk_e2e_test_key', orgId: 'org-e2e', keyType: 'team', accountType: 'developer',
    }));
    fs.writeFileSync(path.join(originDir, 'agent.json'), JSON.stringify({
      machineId: 'machine-e2e', hostname: 'e2e', detectedTools: ['claude', 'cursor', 'codex'], orgId: 'org-e2e',
    }));
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('Claude: a grep for a function gets its definition and caller in additionalContext, once', async () => {
    const a = agentFor('claude-code', makeRepo('claude-repo'));
    await startAndMap(a);

    const r = await hook(a, 'pre-tool-use', grepCall);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.systemMessage).toBeUndefined();
    const text: string = out.hookSpecificOutput.additionalContext;
    expect(text).toContain(`Code map: \`${FN}\` is defined in src/greet.ts`);
    expect(text).toContain('src/main.ts');
    expect(hooksLog()).toContain('code map hint injected');

    // Once per name per session.
    const again = await hook(a, 'pre-tool-use', { ...grepCall, tool_use_id: 'tu-grep-2' });
    expect(again.stdout).not.toContain('Code map:');

    // A search that names nothing the map knows adds nothing.
    const none = await hook(a, 'pre-tool-use', { tool_name: 'Bash', tool_input: { command: 'grep -rn nothingByThisNameExists .' }, tool_use_id: 'tu-grep-3' });
    expect(none.stdout).not.toContain('Code map:');
  }, 120_000);

  // Real Cursor never calls `hooks cursor pre-tool-use`: Origin registers its
  // preToolUse hook as `code-map-hint`, and Cursor only shows a preToolUse
  // hook's `additional_context` to the agent (checked with cursor-agent,
  // 2026-11-25: `agent_message` with permission "allow" never arrives).
  it('Cursor: a Shell grep and a Grep tool call answer in additional_context, once per name', async () => {
    const a = agentFor('cursor', makeRepo('cursor-repo'));
    await startAndMap(a);
    // The payload real cursor-agent sends: tool_name 'Shell', cwd "", the checkout in workspace_roots.
    const shellCall = { tool_name: 'Shell', tool_input: { command: `grep -rn ${FN} src`, cwd: '', timeout: 30000 }, tool_use_id: 'tu-c1', cwd: '' };
    const r = await hook(a, 'code-map-hint', shellCall);
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out)).toEqual(['additional_context']);
    expect(out.additional_context).toContain(`Code map: \`${FN}\` is defined in src/greet.ts`);

    // Same name again in this conversation: nothing printed at all, so Cursor runs the tool unchanged.
    const again = await hook(a, 'code-map-hint', { tool_name: 'Grep', tool_input: { pattern: FN }, tool_use_id: 'tu-c2', cwd: '' });
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe('');

    const read = await hook(a, 'code-map-hint', { tool_name: 'Read', tool_input: { path: 'src/greet.ts' }, tool_use_id: 'tu-c3', cwd: '' });
    expect(read.stdout).toBe('');
  }, 120_000);

  // agy acts on a PreToolUse's `decision` and shows the agent nothing else from
  // it, so the answer is queued there and handed over by PreInvocation (before
  // the model's next step) as an ephemeralMessage. agy parses both outputs as
  // ONE JSON object; a stray byte fails every tool call in the session.
  it('agy: a run_command grep is answered on the next step, and the PreToolUse decision is untouched', async () => {
    const repo = makeRepo('agy-repo');
    const b = await spawnBin(repo, ['map', 'build']);
    expect(b.code, b.stderr + b.stdout).toBe(0);
    const common = {
      conversationId: 'agy-e2e-conversation-1', workspacePaths: [repo],
      transcriptPath: path.join(tmp, 'agy-transcript.jsonl'), modelName: 'auto',
    };
    const pre = await spawnBin(repo, ['hooks', 'antigravity', 'pre-tool-use'], {
      ...common, toolCall: { name: 'run_command', args: { CommandLine: `grep -rn ${FN} src` } }, stepIdx: 3,
    });
    expect(pre.code, pre.stderr).toBe(0);
    expect(pre.stdout.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(pre.stdout)).toEqual({ decision: 'allow' });

    const inv = await spawnBin(repo, ['hooks', 'antigravity', 'pre-invocation'], { ...common, invocationNum: 2, initialNumSteps: 4 });
    expect(inv.code, inv.stderr).toBe(0);
    expect(inv.stdout.trim().split('\n')).toHaveLength(1);
    const out = JSON.parse(inv.stdout);
    expect(out.injectSteps[0].ephemeralMessage).toContain(`Code map: \`${FN}\` is defined in src/greet.ts`);

    const again = await spawnBin(repo, ['hooks', 'antigravity', 'pre-invocation'], { ...common, invocationNum: 3, initialNumSteps: 6 });
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout.trim()).toBe('{}');
  }, 120_000);

  // Devin shows the agent a PostToolUse hook's hookSpecificOutput.additionalContext
  // and nothing a PreToolUse returns; its payload has no cwd (the hook runs in
  // the project, with DEVIN_PROJECT_DIR set), and its shell tool is `exec`.
  it('Devin: an exec grep is answered in PostToolUse hookSpecificOutput.additionalContext, once', async () => {
    const repo = makeRepo('devin-repo');
    const b = await spawnBin(repo, ['map', 'build']);
    expect(b.code, b.stderr + b.stdout).toBe(0);
    const post = (id: string) => ({
      hook_event_name: 'PostToolUse', session_id: 'devin-e2e-session', prompt_id: 'p1', tool_use_id: id,
      tool_name: 'exec', tool_input: { command: `grep -rn ${FN} src` },
      tool_response: { success: true, output: '', error: null },
    });
    const r = await spawnBin(repo, ['hooks', 'devin', 'code-map-hint'], post('tu-d1'));
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain(`Code map: \`${FN}\` is defined in src/greet.ts`);
    const again = await spawnBin(repo, ['hooks', 'devin', 'code-map-hint'], post('tu-d2'));
    expect(again.stdout).toBe('');
  }, 120_000);

  // Copilot shows the agent a preToolUse hook's top-level `additionalContext`;
  // its payload is camelCase with a real cwd.
  it('Copilot: a bash grep is answered in top-level additionalContext, once', async () => {
    const repo = makeRepo('copilot-repo');
    const b = await spawnBin(repo, ['map', 'build']);
    expect(b.code, b.stderr + b.stdout).toBe(0);
    const pre = (id: string) => ({
      sessionId: 'copilot-e2e-session', timestamp: Date.now(), cwd: repo,
      toolName: 'bash', toolArgs: { command: `grep -rn ${FN} src`, description: 'search' }, toolCallId: id,
    });
    const r = await spawnBin(repo, ['hooks', 'copilot', 'code-map-hint'], pre('tc-1'));
    expect(r.code, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(Object.keys(out)).toEqual(['additionalContext']);
    expect(out.additionalContext).toContain(`Code map: \`${FN}\` is defined in src/greet.ts`);
    const again = await spawnBin(repo, ['hooks', 'copilot', 'code-map-hint'], pre('tc-2'));
    expect(again.stdout).toBe('');
  }, 120_000);

  it('Codex: nothing is injected, and it is not because the session was missing', async () => {
    const a = agentFor('codex', makeRepo('codex-repo'));
    await startAndMap(a);
    const before = hooksLog().length;
    const r = await hook(a, 'pre-tool-use', grepCall);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('Code map:');
    const fresh = hooksLog().slice(before);
    expect(fresh).toContain('[pre-tool-use]');
    expect(fresh).not.toContain('code map hint injected');
  }, 120_000);

  it('a prompt more than two minutes after the last attempt spawns a new build', async () => {
    const a = agentFor('claude-code', makeRepo('refresh-repo'));
    const dir = await startAndMap(a);
    const worktreeJson = path.join(dir, 'worktree.json');
    const builtAt = (): string => JSON.parse(fs.readFileSync(worktreeJson, 'utf-8')).builtAt;

    // A change the next build should see, and an attempt marker 3 minutes old.
    fs.writeFileSync(path.join(a.repo, 'src', 'extra.ts'), 'export function addedMidSession(): number {\n  return 1;\n}\n');
    const old = Date.now() - 3 * 60_000;
    fs.writeFileSync(path.join(dir, 'attempt.json'), JSON.stringify({ at: old }));
    const builtBefore = builtAt();

    const ups = await hook(a, 'user-prompt-submit', { prompt: 'add a helper' });
    expect(ups.code, ups.stderr).toBe(0);

    const attemptAt = (): number => JSON.parse(fs.readFileSync(path.join(dir, 'attempt.json'), 'utf-8')).at;
    expect(attemptAt(), 'the hook did not mark a new attempt').toBeGreaterThan(old + 60_000);
    // The build is detached; wait for it to land.
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && builtAt() === builtBefore) await new Promise((r) => setTimeout(r, 200));
    expect(builtAt(), 'the detached build did not rewrite the map').not.toBe(builtBefore);
    const mapped = JSON.parse(fs.readFileSync(worktreeJson, 'utf-8'));
    expect(JSON.stringify(mapped)).toContain('src/extra.ts');

    // Inside the debounce, a second prompt does not move the marker.
    const marker = attemptAt();
    await hook(a, 'user-prompt-submit', { prompt: 'again' });
    expect(attemptAt()).toBe(marker);
  }, 180_000);
});
