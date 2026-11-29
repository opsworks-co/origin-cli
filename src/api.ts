import { spawn } from 'child_process';
import { CAPABILITY_HEADERS, payloadCapabilityHeaders } from './client-capabilities.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig } from './config.js';
import { fetchWithTimeout, LLM_CALL_TIMEOUT_MS } from './fetch-timeout.js';
import { cliVersion } from './cli-version.js';
import { debugLog } from './debug-log.js';
import { isBenchmarkClonePath } from './benchmark-clone.js';
import { fitSessionUpdateForServer } from './session-update-size.js';
import { redactSessionPayloadContent } from './captured-diff-redaction.js';
import { stampObservedAt } from './observed-at.js';

function getConfig() {
  const config = loadConfig();
  if (!config) throw new Error('Not logged in. Run: origin login');
  return config;
}

// Auth status file — written on every API result so hooks (and any
// future surface) can detect a dead key without re-hitting the server.
// The hooks then inject a visible warning into the agent's
// systemMessage so the user sees "your CLI is dead" inside Claude
// Code / Codex / Cursor, instead of staring at a silent dashboard
// while every request 401s into hooks.log.
const AUTH_STATUS_PATH = path.join(os.homedir(), '.origin', 'auth-status.json');

interface AuthStatus {
  state: 'ok' | 'unauthorized' | 'unreachable';
  lastCheckedAt: string;
  /** Key prefix (first 14 chars) — never the full key — so the warning
   *  surface can disambiguate when a user has multiple profiles. */
  keyPrefix?: string;
  /** Human-readable error from the server, if any. */
  message?: string;
}

export function readAuthStatus(): AuthStatus | null {
  try {
    return JSON.parse(fs.readFileSync(AUTH_STATUS_PATH, 'utf-8')) as AuthStatus;
  } catch {
    return null;
  }
}

function writeAuthStatus(status: AuthStatus): void {
  try {
    fs.mkdirSync(path.dirname(AUTH_STATUS_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(AUTH_STATUS_PATH, JSON.stringify(status, null, 2));
  } catch { /* best-effort — don't blow up a hook over a status file */ }
}

// Self-healing re-login. The first time a hook (or any request) sees a
// 401, we spawn a detached `origin login` process which runs the
// device-code flow: opens the browser, the user clicks Approve once
// in the dashboard tab they already have open, and the CLI writes a
// fresh key to ~/.origin/config.json. Subsequent hooks pick it up
// transparently. The lock file prevents spawning multiple browser
// windows when several hooks fire back-to-back during the recovery
// window.
const RELOGIN_LOCK_PATH = path.join(os.homedir(), '.origin', 'relogin.lock');
const RELOGIN_LOCK_TTL_MS = 15 * 60 * 1000; // browser approval window + slack

function shouldSpawnRelogin(): boolean {
  try {
    const raw = fs.readFileSync(RELOGIN_LOCK_PATH, 'utf-8');
    const { spawnedAt } = JSON.parse(raw) as { spawnedAt: number };
    if (typeof spawnedAt === 'number' && Date.now() - spawnedAt < RELOGIN_LOCK_TTL_MS) {
      return false; // another relogin is already in flight
    }
  } catch { /* no lock or unreadable — proceed */ }
  return true;
}

function markReloginSpawned(): void {
  try {
    fs.mkdirSync(path.dirname(RELOGIN_LOCK_PATH), { recursive: true, mode: 0o700 });
    fs.writeFileSync(RELOGIN_LOCK_PATH, JSON.stringify({ spawnedAt: Date.now() }));
  } catch { /* best-effort */ }
}

export function clearReloginLock(): void {
  try { fs.unlinkSync(RELOGIN_LOCK_PATH); } catch { /* already gone */ }
}

function isHookContext(): boolean {
  // The CLI is being invoked as an agent hook (e.g. `origin hooks codex
  // user-prompt-submit`). Hooks run in the background by the agent — the
  // user isn't watching the terminal and doesn't expect a browser window
  // to pop up just because a stale API key returned 401. Skip the relogin
  // spawn in this context and let the user run `origin login` manually
  // when they're ready (the auth-status file already records the failure).
  const argv = process.argv.slice(2);
  return argv.length >= 1 && argv[0] === 'hooks';
}

function spawnReloginBackground(): void {
  // Auto-spawning the browser-based device-code login on every 401 popped
  // unwanted sign-in tabs whenever any hook/heartbeat hit a stale key.
  // The user has flagged this — they don't want web auth triggered out of
  // band. Skip the spawn entirely; the auth-status file already records
  // the failure and the user can run `origin login --key <key>` manually
  // when they're ready. (Hook context was already excluded; this just
  // brings the rest of the CLI in line.)
  return;
}

/** Ensure a parsed API response is a non-null object. */
function assertObj(res: unknown, label: string): asserts res is Record<string, unknown> {
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    throw new Error(`Invalid API response for ${label}: expected object, got ${res === null ? 'null' : typeof res}`);
  }
}

/** Ensure a parsed API response is a non-null object with specific required fields. */
function assertFields(res: unknown, label: string, fields: string[]): asserts res is Record<string, unknown> {
  assertObj(res, label);
  for (const f of fields) {
    if ((res as Record<string, unknown>)[f] === undefined) {
      throw new Error(`Invalid API response for ${label}: missing required field '${f}'`);
    }
  }
}

// Exported for the in-CLI MCP server (src/mcp/), which used to live in its own
// package with a duplicate fetch + config loader. Sharing this one gets it the
// CLI's whole auth story for free: profile resolution, the ORIGIN_API_KEY env
// override, the X-Origin-CLI-Version header the server reads for staleness
// warnings, timeouts, and the 401 → auth-status/relogin handling. The duplicate
// had none of that, which is how it sat at 0.1.0 while the CLI shipped ~40
// releases.
/** The payload-capability header of a queue replay; none for a fresh send. */
function replayHeaders(reqOpts?: { payloadCapabilities?: readonly string[] }): Record<string, string> {
  return reqOpts?.payloadCapabilities ? payloadCapabilityHeaders(reqOpts.payloadCapabilities) : {};
}

/** The code map's two upload calls: a first prod upload outlasts the 8 s hook default. */
const CODEMAP_CALL_TIMEOUT_MS = 120_000;

export async function request(path: string, opts: RequestInit = {}, timeoutMs?: number, ropts: { quiet?: boolean } = {}) {
  const config = getConfig();
  let res: Response;
  try {
    res = await fetchWithTimeout(`${config.apiUrl}${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': config.apiKey,
        // Lets the server record this install's CLI version so the web can
        // warn when it's out of date (bake-off runners no-op on a stale CLI).
        'X-Origin-CLI-Version': cliVersion(),
        ...CAPABILITY_HEADERS,
        ...opts.headers as Record<string, string>,
      },
    }, timeoutMs);
  } catch (err: any) {
    // `quiet`: a slow background call (the code map upload) timing out says nothing about the
    // server being down, and the flag would warn on every prompt until some other call cleared it.
    if (!ropts.quiet) {
      writeAuthStatus({
        state: 'unreachable',
        lastCheckedAt: new Date().toISOString(),
        keyPrefix: config.apiKey?.slice(0, 14),
        message: err?.message || 'network error',
      });
    }
    throw err;
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as any;
    if (res.status === 401) {
      // Dead key. Snapshot the failure so hooks can warn the user
      // inside their agent UI instead of swallowing 401s into logs.
      writeAuthStatus({
        state: 'unauthorized',
        lastCheckedAt: new Date().toISOString(),
        keyPrefix: config.apiKey?.slice(0, 14),
        message: body?.error || 'Invalid API key',
      });
      // Permanent fix: kick off `origin login` in the background so
      // the user just clicks Approve in the dashboard tab they
      // already have open and the CLI self-heals. Lock-gated so a
      // burst of failing hooks doesn't spawn multiple browser
      // windows. The current request still fails (we can't pause a
      // hook on a 5-min device-code wait) but every subsequent
      // hook will succeed once the user clicks Approve.
      spawnReloginBackground();
    }
    const err = new Error(body?.message || body?.error || res.statusText) as any;
    err.status = res.status;
    err.serverError = body?.error;
    err.serverMessage = body?.message;
    // Surface structured codes (AGENT_DISABLED, etc.) so callers can switch
    // on them instead of string-matching the message.
    err.code = body?.code;
    err.body = body;
    throw err;
  }
  // Successful response — clear any stale unauthorized flag and the
  // relogin lock so a future drift can spawn the flow again.
  const prior = readAuthStatus();
  if (prior && prior.state !== 'ok') {
    writeAuthStatus({
      state: 'ok',
      lastCheckedAt: new Date().toISOString(),
      keyPrefix: config.apiKey?.slice(0, 14),
    });
    clearReloginLock();
  }
  return res.json();
}

export const api = {
  getPolicies: () => request('/api/mcp/policies'),
  // Origin-hosted repos: the hosting host, and the caller's own git sign-in (CLI credential helper).
  getHostingStatus: () => request('/api/hosting/status', {}, 10_000),
  getGitCredential: () => request('/api/hosting/git-credential', {}, 10_000),
  registerMachine: (data: any) => request('/api/machines', { method: 'POST', body: JSON.stringify(data) }),
  getMachines: () => request('/api/machines'),
  // Settings → Agents: which agents are installed here and who they are signed in as (agent-setup.ts).
  reportAgentStatus: (data: unknown) => request('/api/machines/agent-status', { method: 'PUT', body: JSON.stringify(data) }),
  syncRepo: (id: string) => request(`/api/repos/${id}/sync`, { method: 'POST' }),
  getRepos: () => request('/api/repos'),
  // Agent bake-off
  createBakeOff: (data: unknown) => request('/api/mcp/benchmarks/bakeoffs', { method: 'POST', body: JSON.stringify(data) }),
  // Fetch an EXISTING bake-off (created in the web UI) so `--id` can run it
  // without creating a duplicate. Keyed by the 8-char shortId.
  getBakeOff: (shortId: string) => request(`/api/mcp/benchmarks/bakeoffs/${encodeURIComponent(shortId)}`),
  // Context replay: store graded arms for the Benchmarks → Replays tab.
  uploadReplayArms: (arms: unknown[], repo?: unknown) => request('/api/mcp/benchmarks/replays', { method: 'POST', body: JSON.stringify({ arms, repo }) }),
  // Runner daemon: atomically claim the next queued bake-off for this repo.
  claimBakeOff: (data: unknown) => request('/api/mcp/benchmarks/runner/claim', { method: 'POST', body: JSON.stringify(data) }),
  // Runner daemon: report a bake-off's run outcome (running → done | error).
  reportBakeOffRun: (id: string, data: unknown) =>
    request(`/api/mcp/benchmarks/bakeoffs/${encodeURIComponent(id)}/run-result`, { method: 'POST', body: JSON.stringify(data) }),
  // Runner daemon: fetch the org's stored agent keys to inject into the agents.
  getAgentKeys: () => request('/api/mcp/benchmarks/agent-keys'),
  // Memory: ask the server to synthesize a code-grounded session summary using
  // the org's "AI provider" LLM key (that key never leaves the server). Returns
  // { summary: string | null }.
  summarizeSession: (data: unknown) => request('/api/mcp/sessions/summary', { method: 'POST', body: JSON.stringify(data) }, LLM_CALL_TIMEOUT_MS),
  // Memory: synthesize a cross-session continuation brief for the next agent,
  // using the org's AI-provider LLM key. Returns { brief: string | null }.
  generateMemoryBrief: (data: unknown) => request('/api/mcp/sessions/memory-brief', { method: 'POST', body: JSON.stringify(data) }, LLM_CALL_TIMEOUT_MS),
  // Agent benchmarking — code-survival sync (see commands/benchmark.ts).
  // repoPath + repoUrl let the server route to the org the sessions went to
  // (a personal key working on a team repo), like session/start does.
  getSurvivalTargets: (repoFullName: string, checkout?: { repoPath: string; repoUrl: string }) => {
    const params = new URLSearchParams({ repoFullName });
    if (checkout) { params.set('repoPath', checkout.repoPath); params.set('repoUrl', checkout.repoUrl); }
    return request(`/api/mcp/benchmarks/survival/targets?${params.toString()}`);
  },
  postSurvival: (data: unknown) =>
    request('/api/mcp/benchmarks/survival', { method: 'POST', body: JSON.stringify(data) }),
  // Origin Why: provenance for a single line — which session/prompt authored it.
  // The repo named by its remote and path, resolved server-side in the org
  // this user's captures for it go to — see GET /api/repos/why/resolve.
  getWhyByRemote: (q: { sha: string; remote?: string; path?: string; file?: string; content?: string }) => {
    const params = new URLSearchParams({ sha: q.sha });
    if (q.remote) params.set('remote', q.remote);
    if (q.path) params.set('path', q.path);
    if (q.file) params.set('file', q.file);
    if (q.content) params.set('content', q.content);
    return request(`/api/repos/why/resolve?${params.toString()}`);
  },
  // Code map: both calls get 120 s (a first upload is megabytes) and are quiet (a timeout leaves auth-status alone). Upload the default branch's map (see codemap/upload.ts). `missing` says which blob facts the server lacks.
  codemapMissing: (body: { remote: string; path: string; blobShas: string[]; schemaVersion?: number }) =>
    request('/api/repos/codemap/missing', { method: 'POST', body: JSON.stringify(body) }, CODEMAP_CALL_TIMEOUT_MS, { quiet: true }) as Promise<{ repoId: string; missing: string[] }>,
  codemapUpload: (body: Record<string, unknown>) =>
    request('/api/repos/codemap/upload', { method: 'POST', body: JSON.stringify(body) }, CODEMAP_CALL_TIMEOUT_MS, { quiet: true }) as Promise<{ repoId: string; stored: number; snapshot: boolean }>,
  // Read the uploaded map back, for a checkout with no local one (codemap/remote.ts): the snapshot's path -> blob map, then facts by blob.
  codemapSnapshot: (body: { remote: string; path: string; branch?: string }) =>
    request('/api/repos/codemap/snapshot', { method: 'POST', body: JSON.stringify(body) }, CODEMAP_CALL_TIMEOUT_MS, { quiet: true }) as Promise<{
      repoId: string;
      snapshot: { id: string; branch: string; commitSha: string; createdAt: string; notMapped: number; files: Record<string, string> } | null;
    }>,
  codemapFacts: (body: { remote: string; path: string; blobShas: string[] }) =>
    request('/api/repos/codemap/facts', { method: 'POST', body: JSON.stringify(body) }, CODEMAP_CALL_TIMEOUT_MS, { quiet: true }) as Promise<{
      facts: { blobSha: string; schemaVersion: number; payload: string }[];
    }>,
  getWhy: (repoId: string, q: { sha: string; file?: string; content?: string }) => {
    const params = new URLSearchParams({ sha: q.sha });
    if (q.file) params.set('file', q.file);
    if (q.content) params.set('content', q.content);
    return request(`/api/repos/${repoId}/why?${params.toString()}`);
  },
  // Origin Why (CI): post a provenance comment for a batch of failing-trace
  // frames onto a PR/MR. The server resolves each frame → session/prompt and
  // formats the comment, so the CLI only sends raw frames + the PR number.
  postWhyPrComment: (
    repoId: string,
    body: { prNumber: number; frames: Array<{ file?: string; line?: number; sha?: string; content?: string }> },
  ) => request(`/api/repos/${repoId}/why/pr-comment`, { method: 'POST', body: JSON.stringify(body) }),
  // Origin issues (`origin issue start`). The repo id comes from previewRoute,
  // so these reach the org the repo lives in even when the key was minted in
  // another (routes/issues.ts re-points a linked key there).
  // Closed issues whose PR merged, with its merge commit (`origin benchmark replay-tasks`).
  getIssueReplayCandidates: (repoId: string, ids?: string[] | null) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/replay-candidates${ids && ids.length ? `?ids=${encodeURIComponent(ids.join(','))}` : ''}`),
  // `origin issue create`: the same issue on Origin, under the id it got here.
  createIssue: (repoId: string, data: { shortId: string; title: string; description?: string; type: string; priority: number; labels: string[]; deps: string[] }) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues`, { method: 'POST', body: JSON.stringify(data) }),
  getIssue: (repoId: string, shortId: string) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}`),
  updateIssue: (repoId: string, shortId: string, data: Record<string, unknown>) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  // An agent run on the issue, for the Start dialog's live status: reported
  // when the agent launches, and again when it exits.
  // `runId`: the run a Runner claimed from the Start menu (`issue start --run-id`) — that row becomes this run.
  startIssueRun: (repoId: string, shortId: string, data: { agent: string; branch: string | null; background: boolean; hostname: string; status?: 'not_started'; detail?: string; runId?: string }, timeoutMs = 5000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/runs`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  endIssueRun: (repoId: string, shortId: string, runId: string, data: { status: 'done' | 'failed' | 'timed_out'; exitCode: number; detail: string | null }, timeoutMs = 5000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/runs/${encodeURIComponent(runId)}`, { method: 'PATCH', body: JSON.stringify(data) }, timeoutMs),
  // A runner's git credential helper (runner-git-access.ts): Origin's
  // read-only, one-hour token for a GitHub repo the asker may read in Origin,
  // or with `host` the login and token of the workspace's connection to that
  // RhodeCode server (for a runner whose owner administers the workspace).
  runnerGitToken: (repo: string, host?: string, timeoutMs = 15000) =>
    request('/api/runners/git-token', { method: 'POST', body: JSON.stringify(host ? { repo, host } : { repo }) }, timeoutMs) as Promise<{ token?: string; expiresAt?: string; repo?: string; username?: string }>,
  // A machine runner's run, before it pushes: Origin's short-lived token for
  // this one repo, or { token: null, reason } (apps/api services/issue-run-push-token.ts).
  issueRunPushToken: (repoId: string, shortId: string, runId: string, timeoutMs = 15000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/runs/${encodeURIComponent(runId)}/push-token`, { method: 'POST', body: '{}' }, timeoutMs) as Promise<{ token: string | null; expiresAt?: string; repo?: string; username?: string; host?: string; reason?: string }>,
  // Once a background run's agent exited: start the issue again? Yes when the
  // run stopped on a question auto-answer took (apps/api services/issue-auto-restart.ts).
  issueRunAutoRestart: (repoId: string, shortId: string, runId: string, timeoutMs = 5000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/runs/${encodeURIComponent(runId)}/auto-restart`, {}, timeoutMs) as Promise<{ restart: boolean; pending?: boolean; reason: string; agent?: string; branch?: string | null }>,
  // Reviewer agents (`origin review run`, review-run.ts): the run's packet —
  // the PR, the reviewer and the whole prompt — then its start here and its
  // findings. Same auth as everything else: the person's own key.
  // 30 s, not the 8 s default: the server reads the PR's diff from the host
  // and the repo's memory (up to 1 MB) to build it, and right after a deploy
  // that took longer than 8 s for two runs claimed together.
  getReviewRunPacket: (runId: string, timeoutMs = 30000) =>
    request(`/api/reviewers/runs/${encodeURIComponent(runId)}/packet`, {}, timeoutMs),
  // The team's Anthropic / OpenAI key for this run (Agents page), as the
  // environment variables the agent reads; `env` is empty when there is none.
  getReviewRunCredentials: (runId: string, timeoutMs = 10000) =>
    request(`/api/reviewers/runs/${encodeURIComponent(runId)}/credentials`, {}, timeoutMs),
  startReviewRun: (runId: string, data: { hostname: string; branch: string; headSha: string | null; instance?: string }, timeoutMs = 10000) =>
    request(`/api/reviewers/runs/${encodeURIComponent(runId)}/start`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportReviewRun: (runId: string, data: Record<string, unknown>, timeoutMs = 30000) =>
    request(`/api/reviewers/runs/${encodeURIComponent(runId)}/result`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // `origin review runner`: claim the oldest queued run for one of this
  // machine's checkouts (owner/name full names); null when nothing is queued.
  claimReviewRun: (data: { machineId: string; instance?: string; repos: string[] }, timeoutMs = 10000) =>
    request('/api/reviewers/runner/claim', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // The runner says it is alive and what it is (Settings → Runners) and learns
  // how many runs at once the dashboard allows. A 404 from an older server.
  // `origin review runner use-runner-key` (commands/runner-key.ts): trade this box's
  // personal key for a runner key bound to its runner (apps/api services/runner-key.ts).
  runnerKey: (machineId: string, revokeCurrent: boolean, timeoutMs = 15000) =>
    request('/api/runners/runner-key', { method: 'POST', body: JSON.stringify({ machineId, revokeCurrent }) }, timeoutMs) as Promise<{ apiKey?: string; runnerId?: string; revoked?: boolean; error?: string }>,
  runnerHello: (data: { machineId: string; version: string | null; parallel: number; mode: 'all' | 'no_local_ci' | 'local_ci_only'; repos: string[]; scope?: 'mine' | 'workspace'; host?: { label: string; url?: string }; agents?: Array<{ agent: string; usable: boolean; problem: string | null }>; cloneErrors?: Array<{ name: string; error: string }> }, timeoutMs = 10000) =>
    request('/api/runners/hello', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // The web's Start menu: an issue run someone queued for this machine, and how its launch went.
  claimIssueRun: (data: { machineId: string; repos: string[]; raceArms?: boolean; models?: boolean }, timeoutMs = 10000) =>
    request('/api/runners/issue-runs/claim', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportIssueRunLaunch: (runId: string, data: { ok: boolean; output: string }, timeoutMs = 15000) =>
    request(`/api/runners/issue-runs/${encodeURIComponent(runId)}/launched`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // "Switch off" on the dashboard: a revert someone queued for their own runner, and how it went.
  claimRevertRun: (data: { machineId: string; repos: string[] }, timeoutMs = 10000) =>
    request('/api/runners/revert-runs/claim', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportRevertRun: (runId: string, data: { machineId: string; ok: boolean; pushed?: boolean; branch?: string; commitSha?: string; conflicts?: string[]; message?: string }, timeoutMs = 15000) =>
    request(`/api/runners/revert-runs/${encodeURIComponent(runId)}/result`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // The runner process is still driving its run (so another daemon's claim leaves it alone).
  heartbeatReviewRunner: (data: { machineId: string; instance: string }, timeoutMs = 10000) =>
    request('/api/reviewers/runner/heartbeat', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // Local CI (commands/local-ci.ts): claim a repo's queued test command for
  // one of these checkouts, and report how it went.
  // The Orchestrator's live mode: the runner daemon claims a queued issue and says how its launch went.
  claimOrchestratorRun: (data: { machineId: string; repos: string[] }, timeoutMs = 10000) =>
    request('/api/orchestrator-runner/claim', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportOrchestratorLaunch: (runId: string, data: { ok: boolean; output: string }, timeoutMs = 15000) =>
    request(`/api/orchestrator-runner/runs/${encodeURIComponent(runId)}/launched`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // Scopes (commands/orchestrator-scope.ts): the runner's split, and the person's commands.
  getSplitPacket: (scopeId: string) =>
    request(`/api/orchestrator-runner/scopes/${encodeURIComponent(scopeId)}/packet`),
  postSplitResult: (scopeId: string, data: { ok: boolean; result?: unknown; error?: string }) =>
    request(`/api/orchestrator-runner/scopes/${encodeURIComponent(scopeId)}/result`, { method: 'POST', body: JSON.stringify(data) }, 30000),
  createScope: (data: { repoId: string; text: string | null; epicShortId: string | null }) =>
    request('/api/orchestrator/scopes', { method: 'POST', body: JSON.stringify(data) }, 30000),
  listScopes: () => request('/api/orchestrator/scopes'),
  approveScope: (scopeId: string) =>
    request(`/api/orchestrator/scopes/${encodeURIComponent(scopeId)}/approve`, { method: 'POST' }, 30000),
  discardScope: (scopeId: string) =>
    request(`/api/orchestrator/scopes/${encodeURIComponent(scopeId)}/discard`, { method: 'POST' }),
  claimLocalCheck: (data: { machineId: string; repos: string[]; host?: { label: string; url?: string }; capabilities?: string[] }, timeoutMs = 10000) =>
    request('/api/ci/local/claim', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportLocalCheck: (checkId: string, data: Record<string, unknown>, timeoutMs = 30000) =>
    request(`/api/ci/local/${encodeURIComponent(checkId)}/result`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  reportPipelineProgress: (jobId: string, data: { step: number; of: number; name: string }, timeoutMs = 10000) =>
    request(`/api/ci/local/${encodeURIComponent(jobId)}/progress`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // A run still going, with what it is waiting on (a cloud task's id): `origin issue cloud`.
  noteIssueRun: (repoId: string, shortId: string, runId: string, detail: string, timeoutMs = 5000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/runs/${encodeURIComponent(runId)}`, { method: 'PATCH', body: JSON.stringify({ status: 'started', detail }) }, timeoutMs),
  // What `origin issue start`'s pre-start pass asked (and any answers typed in the terminal),
  // and a person's answer to an agent's question (`origin issue answer`).
  postIssueQuestions: (repoId: string, shortId: string, data: { questions: Array<{ question: string; answer: string | null; suggestion?: string | null }>; agent: string }, timeoutMs = 10000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/questions`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  answerIssueQuestion: (repoId: string, shortId: string, data: { answer: string; id?: string | null }) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/answer`, { method: 'POST', body: JSON.stringify(data) }),
  // The live task queue (docs/LIVE_TASK_QUEUE.md) for `origin issue run-epic`:
  // the next open story under an epic, by priority — `{ task: null }` when
  // none is left — and the claim's renewal, release and finish by its token.
  claimNextIssue: (repoId: string, data: { parentId?: string; type?: string; agent: string; host: string; leaseSeconds?: number }, timeoutMs = 10000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/claim-next`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  renewIssueClaim: (repoId: string, shortId: string, claimToken: string, leaseSeconds?: number, timeoutMs = 10000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/renew`, { method: 'POST', body: JSON.stringify({ claimToken, ...(leaseSeconds ? { leaseSeconds } : {}) }) }, timeoutMs),
  releaseIssueClaim: (repoId: string, shortId: string, claimToken: string, timeoutMs = 10000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/release`, { method: 'POST', body: JSON.stringify({ claimToken }) }, timeoutMs),
  finishIssueClaim: (repoId: string, shortId: string, data: { claimToken: string; resolution: string; commitSha?: string | null; prUrl?: string | null }, timeoutMs = 10000) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/finish`, { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  // runId: the run to put the session on; null = the launch reported none; omitted = unknown.
  // claim: the session also takes the task in the live queue (an older server ignores it).
  linkIssueSession: (repoId: string, shortId: string, sessionId: string, timeoutMs?: number, runId?: string | null) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/issues/${encodeURIComponent(shortId)}/link`, { method: 'POST', body: JSON.stringify({ sessionId, ...(runId === undefined ? {} : { runId }), claim: true, host: os.hostname() }) }, timeoutMs),
  getWhoami: () => request('/api/mcp/whoami'),
  // Where a session started in this repo would land. Captures are routed by
  // repo, not by the org the key was minted in, so `origin status` asks
  // instead of guessing from the key. A dry run: the server creates nothing.
  previewRoute: (data: { repoPath: string; repoUrl?: string; recentShas?: string[] }) =>
    request('/api/mcp/route-preview', { method: 'POST', body: JSON.stringify(data) }),
  // An issue run's pushed branch (issue-publish.ts openHostPullRequest): its open PR, if it has one.
  pullRequestDraft: (repoId: string, head: string) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/pull-requests/draft?head=${encodeURIComponent(head)}`, {}, 30_000) as Promise<{ existingPr?: { id: string; number: number; url: string } | null }>,
  // `origin pr create`: the server opens it on the repo's host and answers { id, number, url }.
  openPullRequest: (repoId: string, data: { head: string; base?: string; title: string; body: string; draft: boolean }) =>
    request(`/api/repos/${encodeURIComponent(repoId)}/pull-requests`, { method: 'POST', body: JSON.stringify(data) }, 60_000),
  // Tell the server how many sessions from a PREVIOUS account are sitting
  // unimported locally, so the dashboard can show an import/forget banner.
  // Returns { pendingAction: 'import' | 'forget' | null } — the web-initiated
  // intent the CLI should carry out. Pass clearAction once it's been carried
  // out so the server nulls it.
  reportUnimportedSessions: (count: number, clearAction = false) =>
    request('/api/mcp/report-unimported-sessions', {
      method: 'POST',
      body: JSON.stringify({ count, clearAction }),
    }),
  // Pre-push governance check: is the developer's agent enabled enough to
  // allow this push? Returns { allowed, agentEnabled, agentName, mode }.
  // Accepts an AbortSignal so the pre-push hook can bound the wait — a slow
  // or down API must never stall a developer's push.
  pushCheck: (agentSlug?: string, signal?: AbortSignal) =>
    request(
      `/api/mcp/push-check${agentSlug ? `?agentSlug=${encodeURIComponent(agentSlug)}` : ''}`,
      signal ? { signal } : {},
    ),
  // OR-108: the RhodeCode hosts that govern prompts for this key
  // (rhodecode-governance.ts caches the answer). Bounded: runs from hooks.
  rhodeCodeGovernance: (timeoutMs?: number) =>
    request('/api/mcp/rhodecode-governance', {}, timeoutMs) as Promise<{ hosts?: string[] }>,
  // Ask the server to re-read this repo's memory notes off the git host, right
  // after the CLI pushed them. Hosts send no webhook for refs/notes/*, so this
  // is the only prompt the dashboard gets between branch pushes. Bounded by
  // `timeoutMs` because it runs from hooks.
  refreshRepoMemory: (data: { repoPath: string; repoUrl?: string }, timeoutMs?: number) =>
    request('/api/mcp/repos/memory/refresh', { method: 'POST', body: JSON.stringify(data) }, timeoutMs),
  getMe: async () => {
    const res = await request('/api/auth/me');
    assertObj(res, 'getMe');
    return res;
  },

  // Session lifecycle (MCP API — used by hooks)
  // All session-write endpoints fan out to every secondary profile so each
  // logged-in account ends up with its own session record. Primary owns
  // the canonical sessionId returned to the caller; mirror sessionIds are
  // stashed in ~/.origin/mirrors/<primaryId>.json and consulted by the
  // other endpoints below.
  startSession: async (data: {
    machineId: string;
    prompt: string;
    model: string;
    repoPath: string;
    repoUrl?: string;
    agentSlug?: string;
    branch?: string;
    hostname?: string;
    additionalRepoPaths?: string[];
    /** Each extra git root with its remote, so the server can tell a RhodeCode repo (OR-17). Servers that predate it read additionalRepoPaths. */
    additionalRepos?: Array<{ repoPath: string; repoUrl?: string }>;
    agentSessionId?: string;
    /**
     * The `local-<uuid>` id this session ran under before it reached the server.
     * Its commits' `Origin-Session:` trailers carry that id; the server keeps it
     * so they resolve to this session.
     */
    localSessionId?: string;
    /** agentSessionId of the session that started this one (Claude desktop subsession). */
    spawnedFromAgentSessionId?: string;
    importedFromPreviousAccount?: boolean;
    // The WORKING root (a linked worktree's own dir), as opposed to repoPath,
    // which is canonical. The server keeps it so the session page can tell a
    // sibling worktree's commit from this checkout's.
    checkoutPath?: string;
    // Recent HEAD SHAs (newest first) — lets the server's basename-fallback
    // repo gate corroborate a moved local-only checkout by SHA overlap, the
    // same proof /commits/ingest offers via commits[] + its advertisement.
    recentShas?: string[];
    // Optional ISO session start time. The Codex rollout watcher stamps the
    // rollout's first user-message timestamp so a whole-rollout capture isn't
    // mis-flagged as joining the session mid-stream. Server validates + ignores
    // anything unparseable/future; every other caller omits it (defaults now).
    startedAt?: string;
  }) => {
    // Machine health (hook configs, git hooks, CLI version) rides on this call
    // for the admin Rollout view — cached for an hour, never throws, and left
    // out when it can't be computed (machine-health.ts).
    const health = await import('./machine-health.js')
      .then((m) => m.machineHealthForUpload(data.repoPath))
      .catch(() => undefined);
    // Single-key world: server federates session writes across the user's
    // memberships on read (see /api/me/* on the API). No client-side
    // mirroring needed — one POST, one session id, server handles the rest.
    const res = await request('/api/mcp/session/start', { method: 'POST', body: JSON.stringify(health ? { ...data, health } : data) });
    assertFields(res, 'startSession', ['sessionId']);
    return res;
  },
  // `reqOpts.timeoutMs` — for the BACKGROUND daemons only. This PATCH carries a
  // session's whole state and grows all session long; past a few hundred KB it
  // cannot land inside the 8s default, and since the watcher rebuilds the same
  // payload each poll it then fails at exactly 8s forever (see
  // timeoutForPayload). Hooks deliberately keep the default fast-fail: they are
  // killed at ~10s, and a kill skips the durable-retry enqueue entirely.
  // `reqOpts.payloadCapabilities` — set only by a queue replay: what the
  // queued payload was built with, which may be less than this binary can do
  // (client-capabilities.ts).
  updateSession: async (id: string, data: any, reqOpts?: { timeoutMs?: number; payloadCapabilities?: readonly string[] }) => {
    stampObservedAt(data);
    // Every producer's PATCH passes here, so this is where a turn's editsJson
    // is held to the server's size limit (see session-update-size.ts).
    // It is also where a turn's diffs and editsJson lose their secrets — the
    // one place every producer's content passes on its way out.
    const fitted = fitSessionUpdateForServer(redactSessionPayloadContent(data), (fit) => debugLog('api', 'editsJson fitted to the server limit', { sessionId: id, ...fit }));
    const res = await request(
      `/api/mcp/session/${id}`,
      { method: 'PATCH', body: JSON.stringify(fitted), headers: replayHeaders(reqOpts) },
      reqOpts?.timeoutMs,
    );
    assertObj(res, 'updateSession');
    return res;
  },
  resumeSession: async (id: string) => {
    const res = await request(`/api/mcp/session/${id}/resume`, { method: 'POST' });
    assertObj(res, 'resumeSession');
    return res;
  },
  importDevinDesktopSessions: async (sessions: any[], machineId?: string) => {
    const res = await request('/api/mcp/devin/import-desktop-sessions', {
      method: 'POST',
      body: JSON.stringify({ sessions, machineId }),
    });
    assertObj(res, 'importDevinDesktopSessions');
    return res as { imported?: number; skipped?: number; healed?: number; noRepo?: number; disabled?: boolean };
  },
  endSession: async (data: any, reqOpts?: { payloadCapabilities?: readonly string[] }) => {
    stampObservedAt(data);
    const res = await request('/api/mcp/session/end', { method: 'POST', body: JSON.stringify(redactSessionPayloadContent(data)), headers: replayHeaders(reqOpts) });
    assertObj(res, 'endSession');
    return res;
  },
  pingSession: (id: string) =>
    request(`/api/mcp/session/${id}/ping`, { method: 'POST' }),

  // Report the outcome of a dashboard-queued command (restore/branch) so the UI
  // can stop waiting and show the result. Mirrors the heartbeat's reportResult;
  // exposed here because the transcript watcher also executes these commands
  // (watcher-captured sessions run no heartbeat).
  reportCommandResult: (id: string, type: string, status: 'success' | 'failed', message: string, extra?: Record<string, unknown>) =>
    request(`/api/mcp/session/${id}/command-result`, {
      method: 'POST',
      body: JSON.stringify({ type, status, message, ...extra }),
    }),
  // Live, scope-filtered policy set for a running session — lets pre-tool-use
  // pick up a policy created AFTER the session started (the heartbeat refreshes
  // the same data from its ping, but isn't always running for Codex/Cursor).
  refreshSessionPolicies: async (id: string): Promise<{
    activePolicies: string[];
    enforcementRules: Array<{ type: string; condition: string; action: string; severity: string; policyId?: string; ruleId?: string; policyName?: string }>;
  }> => {
    const res = await request(`/api/mcp/session/${id}/policies`);
    assertObj(res, 'refreshSessionPolicies');
    return res as { activePolicies: string[]; enforcementRules: any[] };
  },
  // Lockout re-check — called by hooks only while a session is budget-
  // blocked, so the block lifts as soon as the period resets or an admin
  // raises the cap.
  getBudgetStatus: async (sessionId?: string): Promise<{ blocked: boolean; level?: string; message: string }> => {
    // Pass the locked session's id so the server re-checks the SAME scope
    // that blocked it (agent/user/repo/model cap), not just the org-wide
    // cap — otherwise a scoped hard lock would lift the moment the org cap
    // is under limit. Omitted for local-only sessions (no server row).
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const res = await request(`/api/mcp/budget-status${qs}`);
    assertObj(res, 'getBudgetStatus');
    return res as { blocked: boolean; level?: string; message: string };
  },
  ingestCommits: async (data: {
    repoPath: string;
    repoUrl?: string;
    // SHAs reachable from HEAD (newest first). Server replies with
    // `unknownShas` — the subset it has no Commit row for — which the
    // post-commit hook then backfills. See history-backfill.ts.
    recentShas?: string[];
    commits: Array<{
      sha: string;
      message?: string;
      author?: string;
      /** The git author's email — the server matches people by it. */
      authorEmail?: string;
      branch?: string | null;
      filesChanged?: string[];
      additions?: number;
      deletions?: number;
      committedAt?: string;
      // Working root the post-commit hook ran in. ONLY post-commit's own
      // ingest sets it — the history backfill ingests commits made anywhere
      // and must leave it unset.
      checkoutPath?: string;
      // Per-commit unified diff (`git diff <sha>~1..<sha>` output).
      // Stored on Commit.patch so the dashboard can render this commit's
      // changes instead of the session aggregate.
      diff?: string;
      // `diff` was cut to fit the ingest limit: the server marks the row
      // clipped (Commit.patchClipLimit) so readers use `additions`/`deletions`
      // — git's totals — instead of counting a text that is known short.
      diffTruncated?: boolean;
    }>;
  }, reqOpts?: { timeoutMs?: number; payloadCapabilities?: readonly string[] }) => {
    // Every producer (post-commit, history sync, backfill, queue replay) goes
    // through here: a benchmark clone's commits are a copy of another repo's
    // and are never sent. Answered as "nothing unknown" so the history sync
    // settles instead of retrying (benchmark-clone.ts).
    if (isBenchmarkClonePath(data.repoPath)) {
      debugLog('api', 'commit ingest skipped — benchmark clone', { repoPath: data.repoPath, commits: data.commits.length });
      return { ingested: 0, skipped: 'benchmark-clone', unknownShas: [] as string[] };
    }
    const res = await request('/api/mcp/commits/ingest', { method: 'POST', body: JSON.stringify(data), headers: replayHeaders(reqOpts) }, reqOpts?.timeoutMs);
    assertObj(res, 'ingestCommits');
    return res;
  },
  /** OR-51: publish a Mercurial changeset's canonical v1 record (hg-attribution.ts). */
  publishRevisionAttribution: async (data: Record<string, unknown>, reqOpts?: { timeoutMs?: number }) => {
    const res = await request('/api/mcp/attribution/revisions', { method: 'POST', body: JSON.stringify(data) }, reqOpts?.timeoutMs ?? 8_000);
    assertObj(res, 'publishRevisionAttribution');
    return res;
  },
  attachRepo: async (id: string, repoPath: string, repoUrl?: string) => {
    const res = await request(`/api/mcp/session/${id}/attach-repo`, {
      method: 'POST',
      // repoUrl lets the server recognise a RhodeCode repo (OR-17); older servers ignore it.
      body: JSON.stringify(repoUrl ? { repoPath, repoUrl } : { repoPath }),
    });
    assertObj(res, 'attachRepo');
    return res;
  },
  uploadSnapshot: async (id: string, snapshot: {
    snapshotId: string;
    type: string;
    takenAt: string;
    promptIndex?: number | null;
    commitSha?: string | null;
    treeSha?: string | null;
    filesChanged?: string[];
    linesAdded?: number;
    linesRemoved?: number;
  }) => {
    const res = await request(`/api/mcp/session/${id}/snapshot`, {
      method: 'POST',
      body: JSON.stringify(snapshot),
    });
    assertObj(res, 'uploadSnapshot');
    return res;
  },

  // Sessions (web API)
  getSessions: (params?: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    return request(`/api/sessions${q ? `?${q}` : ''}`);
  },
  // Feature Trails live server-side (single source of truth). The CLI reads
  // them; creation/management happens in the dashboard.
  getTrails: (params?: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    return request(`/api/trails${q ? `?${q}` : ''}`);
  },
  getSession: async (id: string) => {
    const res = await request(`/api/sessions/${id}`);
    assertObj(res, 'getSession');
    return res;
  },
  reviewSession: (id: string, status: string, note?: string) =>
    request(`/api/sessions/${id}/review`, { method: 'POST', body: JSON.stringify({ status, note }) }),
  shareSession: (id: string) =>
    request(`/api/sessions/${id}/share`, { method: 'POST' }),
  endSessionById: (id: string) =>
    request(`/api/sessions/${id}/end`, { method: 'POST' }),

  // Agents
  getMyAgents: () => request('/api/agents/my'),
  getAgents: () => request('/api/agents'),
  getAgent: (id: string) => request(`/api/agents/${id}`),
  createAgent: (data: any) => request('/api/agents', { method: 'POST', body: JSON.stringify(data) }),
  updateAgent: (id: string, data: any) => request(`/api/agents/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAgent: (id: string) => request(`/api/agents/${id}`, { method: 'DELETE' }),

  // Repos
  createRepo: (data: any) => request('/api/repos', { method: 'POST', body: JSON.stringify(data) }),
  deleteRepo: (id: string) => request(`/api/repos/${id}`, { method: 'DELETE' }),

  // Policies (CRUD)
  createPolicy: (data: any) => request('/api/policies', { method: 'POST', body: JSON.stringify(data) }),
  deletePolicy: (id: string) => request(`/api/policies/${id}`, { method: 'DELETE' }),

  // PR Review (CLI)
  reviewPR: (url: string) => request(`/api/pull-requests/review?url=${encodeURIComponent(url)}`),

  // Audit
  getAuditLogs: (params?: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    return request(`/api/audit${q ? `?${q}` : ''}`);
  },

  // Stats
  getStats: async (params?: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    const res = await request(`/api/stats${q ? `?${q}` : ''}`);
    assertObj(res, 'getStats');
    return res;
  },

  // Versioning
  getPolicyVersions: (id: string) => request(`/api/policies/${id}/versions`),
  getAgentVersions: (id: string) => request(`/api/agents/${id}/versions`),

  // Notifications
  getNotifications: (params?: Record<string, string>) => {
    const q = new URLSearchParams(params).toString();
    return request(`/api/notifications${q ? `?${q}` : ''}`);
  },
  getUnreadCount: () => request('/api/notifications/unread-count'),
  markAllRead: () => request('/api/notifications/read-all', { method: 'PUT' }),

  // Users / Team
  getUsers: () => request('/api/users'),
  getUser: (id: string) => request(`/api/users/${id}`),

  // Pricing
  getPricing: async () => {
    const res = await request('/api/pricing');
    assertObj(res, 'getPricing');
    return res;
  },

  // Secret findings (pre-commit hook)
  reportSecrets: (sessionId: string, findings: any[]) =>
    request(`/api/sessions/${sessionId}/secrets`, {
      method: 'POST',
      body: JSON.stringify({ findings, source: 'pre-commit' }),
    }),

  // policyId identifies a dashboard policy; policyType covers enforcement
  // without a Policy row (e.g. BUDGET_CAP) and feeds the stats
  // violations-by-type histogram. At least one of the two is required.
  reportViolation: (data: {
    machineId: string;
    policyId?: string;
    policyType?: string;
    policyName?: string;
    description: string;
    filepath?: string;
    sessionId?: string;
  }) =>
    request('/api/mcp/violations', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  // Mirror a locally-written git note up to Origin so commits in local-
  // only repos (where the API can't pull refs/notes/origin from any
  // remote) still surface agent/model attribution on the commit detail
  // and per-file blame pages. Session-scoped: server resolves repo via
  // the session row. Fire-and-forget: never blocks session-end.
  // Sealed prompts in git notes (note-seal.ts): this month's data key for the
  // repo named by its remote/path, and the keys a set of sealed notes name.
  noteKeyCurrent: (q: { remote?: string; path?: string }) =>
    request('/api/note-keys/current', { method: 'POST', body: JSON.stringify(q) }, 8000) as Promise<{ kid: string; key: string; period: string; validUntil: string }>,
  noteKeyUnwrap: (kids: string[]) =>
    request('/api/note-keys/unwrap', { method: 'POST', body: JSON.stringify({ kids }) }, 8000) as Promise<{ keys: Record<string, string>; refused: string[] }>,
  importGitNote: (sessionId: string, sha: string, note: Record<string, unknown>) =>
    request(`/api/sessions/${sessionId}/import-note`, {
      method: 'POST',
      body: JSON.stringify({ sha, note }),
    }),

  // Upload a single image attachment for a prompt. Server caps at 5 MB
  // per image / 50 MB per session and gates on the user's
  // `captureImages` opt-in flag — a 403 means "user has image capture
  // disabled," and we should stop trying for the rest of the session.
  // `imageIndex` addresses which `[image]` placeholder in the prompt text
  // this is, and the server rewrites that one to `[image:<id>]`.
  //
  // `description` is the server's one-line caption of the image, returned so
  // the CLI can fold it into the prompt text it writes to git notes. Null when
  // captioning is off or failed — a bare placeholder, not an error.
  uploadAttachment: (
    sessionId: string,
    payload: { promptIndex: number; imageIndex?: number; mediaType: string; base64: string },
  ): Promise<{ id: string; deduped?: boolean; description?: string | null }> =>
    request(`/api/sessions/${sessionId}/attachments`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
