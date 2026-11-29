// `origin issue run-supervise <record>` — the process that watches a
// background run (`origin issue start --background`).
//
// It starts the agent in a process group of its own, its output to the run's
// log, and waits. When the agent exits it writes how, then ends the run's
// Origin session (headless-run-end.ts). When the agent outlives the run's
// time limit it stops the whole group (the agent and every tool process it
// started), TERM and then KILL, and writes that it timed out.
//
// A wall-clock limit, not an idle one: headless agents print nothing until
// they finish, so "no output for a while" is what a healthy run looks like.
// A run with no limit can hang forever: a `cursor-agent -p` whose backend
// answered nothing sat at 0% CPU, Running, until it was killed by hand
// (2026-10-12).
//
// Node rather than a shell wrapper: putting a child in its own process group
// from `sh` needs job control, which dash (/bin/sh on Debian and Ubuntu)
// refuses without a terminal.
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import { ANTIGRAVITY_REFUSAL, removeBackgroundProject } from './antigravity-scope.js';
import { launchTarget } from './windows-shim.js';
import { removeCursorScope } from './cursor-scope.js';

/** How long a background run may take, unless `--timeout` says otherwise. */
export const DEFAULT_BACKGROUND_TIMEOUT_MIN = 120;

/** After TERM, how long the agent gets to stop before KILL. */
const KILL_GRACE_MS = 10_000;

/** The parts of a run record the supervisor reads. */
export interface SupervisedRun {
  argv: string[];
  worktree: string;
  log: string;
  /** Minutes; 0 or absent = no limit. */
  timeoutMin?: number;
  agentPid?: number;
}

export interface SuperviseOptions {
  platform?: NodeJS.Platform;
  /** Ends the run's Origin session once the agent is gone. */
  onEnded?: (recordFile: string) => Promise<void>;
  /** For tests: the limit in ms, instead of the record's minutes. */
  timeoutMs?: number;
  graceMs?: number;
}

/** "120 min", or seconds for a limit under a minute. */
export function describeLimit(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)}s`;
}

/** Stop a process and everything it started. */
export function killTree(pid: number, signal: NodeJS.Signals, platform: NodeJS.Platform = process.platform): void {
  if (!pid) return;
  if (platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try { process.kill(-pid, signal); } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

/** Run the agent of `recordFile` to the end, or to its time limit. Resolves with its exit code. */
export function superviseRun(recordFile: string, opts: SuperviseOptions = {}): Promise<number> {
  const platform = opts.platform ?? process.platform;
  const run = JSON.parse(fs.readFileSync(recordFile, 'utf-8')) as SupervisedRun;
  const [bin, ...args] = run.argv;
  const limitMs = opts.timeoutMs ?? (run.timeoutMin && run.timeoutMin > 0 ? run.timeoutMin * 60_000 : 0);
  const fd = fs.openSync(run.log, 'a');
  const line = (s: string) => { try { fs.writeSync(fd, `${s}\n`); } catch { /* log gone */ } };

  return new Promise<number>((resolve) => {
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;

    const refusedSomething = () => {
      if (!(run as { antigravityProjectFile?: string | null }).antigravityProjectFile) return false;
      try {
        const buf = fs.readFileSync(run.log, 'utf-8');
        return ANTIGRAVITY_REFUSAL.test(buf.slice(-4000));
      } catch { return false; }
    };

    const finish = async (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) line(`[origin] agent timed out after ${describeLimit(limitMs)}`);
      // Headless agy exits 0 after refusing an ungranted command, having done
      // nothing: that is a failed run, not a finished one.
      if (code === 0 && refusedSomething()) {
        line('[origin] agent stopped: it needed a permission this run does not grant');
        code = 3;
      }
      line(`[origin] agent exited with code ${code}`);
      removeBackgroundProject((run as { antigravityProjectFile?: string | null }).antigravityProjectFile);
      removeCursorScope((run as { cursorScopeFile?: string | null }).cursorScopeFile);
      try { fs.closeSync(fd); } catch { /* fine */ }
      try { await opts.onEnded?.(recordFile); } catch { /* the idle sweep is the fallback */ }
      resolve(code);
    };

    // An npm-installed agent on Windows is a .cmd shim: run what it points at (windows-shim.ts).
    let target: { file: string; args: string[] };
    try { target = launchTarget(bin, args, { platform }); } catch (err: any) {
      line(`[origin] could not start ${bin}: ${err?.message || err}`);
      void finish(127);
      return;
    }
    const child = spawn(target.file, target.args, {
      cwd: run.worktree,
      // Its own process group, so the time limit stops its tools too.
      detached: platform !== 'win32',
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    child.on('error', (err) => { line(`[origin] could not start ${bin}: ${err.message}`); void finish(127); });
    child.on('exit', (code, signal) => {
      void finish(timedOut ? 124 : code ?? (signal ? 128 + (({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2 } as Record<string, number>)[signal] ?? 1) : 1));
    });

    if (child.pid) {
      try {
        const rec = JSON.parse(fs.readFileSync(recordFile, 'utf-8'));
        fs.writeFileSync(recordFile, JSON.stringify({ ...rec, agentPid: child.pid }, null, 2) + '\n');
      } catch { /* the record is a convenience */ }
    }

    if (limitMs > 0 && child.pid) {
      const pid = child.pid;
      timer = setTimeout(() => {
        timedOut = true;
        killTree(pid, 'SIGTERM', platform);
        killTimer = setTimeout(() => killTree(pid, 'SIGKILL', platform), opts.graceMs ?? KILL_GRACE_MS);
      }, limitMs);
    }
  });
}

/** `origin issue run-supervise <record>`: started detached by `origin issue start --background`. */
export async function runSuperviseAction(recordFile: string): Promise<void> {
  const { runEndedAction } = await import('./headless-run-end.js');
  const code = await superviseRun(recordFile, { onEnded: runEndedAction });
  const published = code === 0 ? await publishRun(recordFile) : null;
  await reportRunEnd(recordFile, code, published);
  if (code === 0) await autoRestartRun(recordFile);
  process.exitCode = code;
}

/** How often, and how many times, to ask whether to start again while the run's outcome isn't in. */
export const AUTO_RESTART_POLL_MS = 5_000;
export const AUTO_RESTART_TRIES = 12;

export interface AutoRestartDeps {
  ask: (repoId: string, shortId: string, runId: string) => Promise<{ restart: boolean; pending?: boolean; reason: string; agent?: string; branch?: string | null }>;
  start: (args: string[], cwd: string) => { status: number | null; output: string };
  sleep: (ms: number) => Promise<void>;
}

/** The `origin issue start` arguments that pick a stopped run up again. Pure. */
export function restartArgs(rec: { shortId: string; agent: string; repoId: string; branch?: string | null; publish?: boolean; timeoutMin?: number }): string[] {
  return [
    'issue', 'start', rec.shortId, '--agent', rec.agent, '--background', '--force', '--no-preflight', '--repo-id', rec.repoId,
    ...(rec.branch ? ['--branch', rec.branch] : []),
    ...(rec.publish === false ? ['--no-publish'] : []),
    ...(typeof rec.timeoutMin === 'number' ? ['--timeout', String(rec.timeoutMin)] : []),
  ];
}

/**
 * Auto-answer: a run that stopped on a question Origin answered with the
 * agent's own guess starts again here, resuming the session with the answer
 * (apps/api services/issue-auto-restart.ts decides). Asks until the run's
 * outcome is in. Writes what it did to the run's log. Best effort.
 */
export async function autoRestartRun(recordFile: string, deps?: AutoRestartDeps): Promise<boolean> {
  let rec: { shortId?: string; agent?: string; repoId?: string | null; serverRunId?: string | null; worktree?: string; log?: string; branch?: string | null; publish?: boolean; timeoutMin?: number };
  try { rec = JSON.parse(fs.readFileSync(recordFile, 'utf-8')); } catch { return false; }
  if (!rec.shortId || !rec.agent || !rec.repoId || !rec.serverRunId || !rec.worktree) return false;
  const note = (line: string) => { if (rec.log) { try { fs.appendFileSync(rec.log, `[origin] ${line}\n`); } catch { /* log gone */ } } };
  const d = deps ?? await defaultAutoRestartDeps();
  try {
    for (let i = 0; i < AUTO_RESTART_TRIES; i++) {
      const r = await d.ask(rec.repoId, rec.shortId, rec.serverRunId);
      if (r.pending) { await d.sleep(AUTO_RESTART_POLL_MS); continue; }
      if (!r.restart) return false;
      note(`Auto-answer took the agent's guess — starting ${rec.shortId} again.`);
      const started = d.start(restartArgs({ shortId: rec.shortId, agent: rec.agent, repoId: rec.repoId, branch: rec.branch, publish: rec.publish, timeoutMin: rec.timeoutMin }), rec.worktree);
      if (started.status !== 0) note(`Could not start ${rec.shortId} again: ${logTail(started.output, 5) || `exit ${started.status}`}`);
      return started.status === 0;
    }
  } catch { /* offline: a person presses Start */ }
  return false;
}

async function defaultAutoRestartDeps(): Promise<AutoRestartDeps> {
  const { api } = await import('./api.js');
  const { HEADLESS_RUN_ENV } = await import('./agent-env.js');
  return {
    ask: (repoId, shortId, runId) => api.issueRunAutoRestart(repoId, shortId, runId),
    start: (args, cwd) => {
      const env = { ...process.env };
      delete env[HEADLESS_RUN_ENV];
      const r = spawnSync(process.execPath, [process.argv[1], ...args], { cwd, env, encoding: 'utf-8', timeout: 180_000, windowsHide: true });
      return { status: r.error ? null : r.status, output: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}` };
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/**
 * Origin's push token for a run the server knows (a machine runner's gets
 * one, any other run gets none and pushes as the person). Never written
 * down. Best effort: null when offline or refused.
 */
async function runPushToken(rec: { repoId?: string | null; serverRunId?: string | null; shortId?: string }): Promise<string | { token: string; username?: string; host?: string } | null> {
  if (!rec.repoId || !rec.serverRunId || !rec.shortId) return null;
  try {
    const { api } = await import('./api.js');
    const r = await api.issueRunPushToken(rec.repoId, rec.shortId, rec.serverRunId);
    if (typeof r?.token !== 'string' || !r.token) return null;
    // The runner bot names its account and host: it signs in as that account, on that host only.
    return typeof r.username === 'string' && r.username ? { token: r.token, username: r.username, host: typeof r.host === 'string' ? r.host : undefined } : r.token;
  } catch { return null; }
}

/**
 * A clean run's work leaves the machine: push its branch and open its pull
 * request (issue-publish.ts). Writes the outcome to the run's log and returns
 * it for the issue's Start dialog. Off when the run was started --no-publish.
 */
async function publishRun(recordFile: string): Promise<string | null> {
  try {
    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf-8'));
    if (rec.publish === false || !rec.branch || !rec.worktree || !rec.shortId) return null;
    const { publishIssueBranch, describePublish, openHostPullRequest } = await import('./issue-publish.js');
    const pushed = publishIssueBranch({
      cwd: rec.worktree, branch: rec.branch, shortId: rec.shortId, title: rec.title || rec.shortId,
      agent: rec.agent || 'agent', pullRequest: rec.pullRequest ?? null, hostIssue: rec.hostIssue ?? null,
      pushToken: await runPushToken(rec),
    });
    // GitLab / RhodeCode: Origin opens the pull request with the workspace's connection.
    const { api } = await import('./api.js');
    const line = describePublish(await openHostPullRequest(rec.repoId, pushed, {
      draft: (repoId, head) => api.pullRequestDraft(repoId, head),
      open: (repoId, req) => api.openPullRequest(repoId, req),
    }));
    if (rec.log) { try { fs.appendFileSync(rec.log, `[origin] ${line}\n`); } catch { /* log gone */ } }
    return line;
  } catch { return null; }
}

/** done / failed / timed_out, from the supervisor's exit code. Pure. */
export function runEndStatus(code: number): 'done' | 'failed' | 'timed_out' {
  return code === 0 ? 'done' : code === 124 ? 'timed_out' : 'failed';
}

/** The log's last lines — why a run failed, for the issue's Start dialog. Pure. */
export function logTail(text: string, lines = 20): string {
  return text.split('\n').filter((l) => l.trim()).slice(-lines).join('\n').slice(-2000);
}

/** Tell the issue's Start dialog how the run ended. Best effort. */
async function reportRunEnd(recordFile: string, code: number, published: string | null = null): Promise<void> {
  try {
    const rec = JSON.parse(fs.readFileSync(recordFile, 'utf-8')) as { repoId?: string | null; serverRunId?: string | null; shortId?: string; log?: string };
    if (!rec.repoId || !rec.serverRunId || !rec.shortId) return;
    let detail: string | null = null;
    if (code !== 0 && rec.log) { try { detail = logTail(fs.readFileSync(rec.log, 'utf-8')); } catch { detail = null; } }
    if (code === 0) detail = published;
    const { api } = await import('./api.js');
    const repoId = rec.repoId, shortId = rec.shortId, serverRunId = rec.serverRunId;
    await sendRunEnd((timeoutMs) => api.endIssueRun(repoId, shortId, serverRunId, { status: runEndStatus(code), exitCode: code, detail }, timeoutMs));
  } catch { /* the run still shows in `origin issue runs` */ }
}

/** Waits between tries of the run's end report, and how long each try may take. */
export const RUN_END_RETRY_MS = [2_000, 5_000, 15_000];
export const RUN_END_TIMEOUT_MS = 20_000;

/**
 * Send the run's end, again on a timeout or a server error. One try of 5 s
 * was lost on rct-1 (2026-11-23) and the run read "started" for good: nothing
 * else ends a run whose supervisor is gone. A 4xx is the server's answer,
 * not a hiccup, and is not asked again. True when the server took it.
 */
export async function sendRunEnd(
  send: (timeoutMs: number) => Promise<unknown>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  for (let i = 0; ; i++) {
    try { await send(RUN_END_TIMEOUT_MS); return true; } catch (err: any) {
      const status = Number(err?.status);
      if ((status >= 400 && status < 500) || i >= RUN_END_RETRY_MS.length) return false;
      await sleep(RUN_END_RETRY_MS[i]);
    }
  }
}
