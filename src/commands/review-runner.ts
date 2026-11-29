// `origin review runner` — the local daemon for reviewer runs and local CI
// checks (commands/local-ci.ts; a repo's fixed test command on each PR head).
//
// A run queued by a PR event (Pull requests → Reviewers, trigger "when a PR opens"
// or "on every push") has nobody at a keyboard to open the getorigin:// link
// that `origin review run` needs. This daemon polls Origin for queued runs on
// the repos this machine has checkouts of, claims one (the server's claim is
// atomic, so two runners never take the same run), and runs it exactly like
// `origin review run <id>`: packet → worktree at the PR head → the reviewer
// agent read-only → findings posted. Agents run HERE, with the person's own
// logins; the server only owns the queue.
//
// It also launches the issues the Orchestrator hands to a local agent in live
// mode (orchestrator-launch.ts): `origin issue start --background` in the
// repo's checkout, which returns as soon as the agent is going — and the
// issues someone started on this machine from the web's Start menu, the same
// way (apps/api services/issue-run-queue.ts). Its hello says which coding
// agents are installed and signed in here, which is what that menu offers.
//
// `--once` drains one run and exits (cron, CI); otherwise it polls (default
// 15 s), restarting itself on upgrade like the bake-off runner. `--parallel n`
// drives up to n reviewer runs at once (each in its own worktree), so a slow
// optional reviewer no longer holds the rest of a PR's queue. `--no-local-ci`
// leaves local checks to another machine; `--local-ci-only` takes nothing but
// local checks (a CI box such as Jenkins, where no reviewer agent is logged
// in). The queue is shared, so splitting it is up to the runners. `install`
// makes it a user service (review-runner-service.ts) so it needs no terminal.
//
// Settings → Runners (apps/api services/runners.ts) owns two things per
// runner: how many runs at once (it overrides --parallel; 0 pauses it), and
// whom it serves — by default only its owner's own runs and PRs, or the whole
// workspace for a shared box. The runner says hello at start and every minute
// to learn its slots; the server applies both at every claim.
import chalk from 'chalk';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { runDetailed } from '../utils/exec.js';
import { deriveRepoFullName } from './benchmark-bakeoff.js';
import { candidateCheckouts, knownCheckouts, remoteUrl } from '../url-handler.js';
import { canonicalRoot } from './issue-start.js';
import { defaultReviewRunDeps, runOneReview, type ReviewRunDeps, type ReviewRunOutcome } from './review-run.js';
import { launchIssueRun, launchOrchestratorRun, type ClaimedIssueRun, type ClaimedOrchestratorRun, type LaunchResult } from './orchestrator-launch.js';
import { localCheckEnv, runLocalCheck, runnerHostFromEnv, runShellCommand, type ClaimedLocalCheck, type LocalCheckReport } from './local-ci.js';
import { revertForRunner, type RevertPatch, type RevertResult } from './revert-prompt.js';
import {
  dockerAvailable, execProgram, linuxOwner, readContainerLimits, runPipelineJob, runnerCapabilities,
  type ClaimedPipelineJob, type ContainerLimits, type PipelineJobReport, type RunnerCapability,
} from './pipeline-job.js';
import { getCurrentVersion, shouldRestartForUpgrade } from '../version-check.js';
import { RUNNER_UPGRADE_MS, RUNNER_UPGRADE_WAIT_MS, defaultSelfUpgradeDeps, selfUpgrade, upgradeReport, type RunnerUpgradeReport, type SelfUpgradeResult } from '../runner-self-upgrade.js';
import { cloneAskedRepos, defaultAddReposDeps, rememberedRepos, type AddReposDeps, type AskedRepo, type CloneError } from './runner-add-repos.js';
import {
  installReviewRunnerService, reviewRunnerServiceStatus, serviceLogFile, serviceSpec, uninstallReviewRunnerService,
  type ServiceSpec, type ServiceStatus,
} from './review-runner-service.js';

export interface ClaimedReviewRun {
  id: string;
  prNumber: number;
  repoFullName: string;
  reviewerName: string;
}

/**
 * A checkout the runner watches: where it is, the `owner/name` its origin
 * remote names, and every name a claim may know it by (`names`, see
 * `repoNamesOf`). Absent `names` means just `fullName`.
 */
export interface WatchedCheckout {
  path: string;
  fullName: string;
  names?: string[];
}

/**
 * The names a remote URL can go by on the server, most specific first: the
 * whole path after the host (`origin/team/repo` on an Origin-hosted RhodeCode,
 * `group/sub/repo` on a GitLab subgroup), then its last two parts — what
 * runners have always sent, kept so a repo matched that way still is. A
 * server repo's fullName is the whole path, so a two-part-only name never
 * matched a nested repo and no runner could claim its checks or reviews.
 * Empty when the URL names no `owner/name`. Pure.
 */
export function remoteRepoNames(url: string): string[] {
  const two = deriveRepoFullName(url);
  if (!two) return [];
  const u = url.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  // https://host[:port]/a/b/c, ssh://git@host[:port]/a/b/c, git@host:a/b/c
  const m = u.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i) ?? u.match(/^[^/:@]+@[^/:]+:(.+)$/);
  const whole = m ? m[1]!.replace(/^\/+/, '') : null;
  return whole && whole.toLowerCase() !== two.toLowerCase() && whole.split('/').length > 2 ? [whole, two] : [two];
}

/** Every name the watched checkouts go by, for a hello or a claim. */
export function repoNamesOf(checkouts: WatchedCheckout[]): string[] {
  return [...new Set(checkouts.flatMap((c) => c.names ?? [c.fullName]))];
}

export interface ReviewRunnerOptions {
  once?: boolean;
  interval?: string;
  repo?: string[];
  /** Reviewer runs at once (default 1, at most MAX_PARALLEL). */
  parallel?: string;
  /** `--no-local-ci` (commander sets false): never claim a local check, so another machine (Jenkins) runs them. */
  localCi?: boolean;
  /** `--local-ci-only`: claim local checks only — no reviewer runs, no orchestrator issues (a CI box). */
  localCiOnly?: boolean;
  /**
   * `--scope mine|workspace`: whom the runner serves when the server first
   * registers it ("Add a host" puts it in the command). Settings → Runners
   * owns it after that, so later hellos carrying it change nothing.
   */
  scope?: string;
  /** `--ci-shell`: also run .origin/ci.yml jobs that have no `image`, straight on this machine's shell. */
  ciShell?: boolean;
  /** `--ci-cpus <n>` / `--ci-memory <size>`: caps for each pipeline job's container. */
  ciCpus?: string;
  ciMemory?: string;
}

export interface ReviewRunnerDeps {
  cwd: string;
  machineId: string;
  /**
   * This process, random per start. Two daemons share a machineId (the
   * service and one started by hand), so the server tells a restarted daemon's
   * orphaned run from a live sibling's by it and by the heartbeat.
   */
  instance?: string;
  log: (line: string) => void;
  /** The claim call; null run when nothing is queued for `repos`. */
  claim: (data: { machineId: string; instance?: string; repos: string[] }) => Promise<{ run: ClaimedReviewRun | null }>;
  /**
   * Settings → Runners: says this runner is alive and what it is, and answers
   * how many runs at once the dashboard allows (0: paused). At start and every
   * RUNNER_HELLO_MS. Absent, or failing (an older server), the runner keeps
   * --parallel.
   */
  hello?: (data: RunnerHello) => Promise<HelloAnswer | null>;
  /**
   * Settings → Runners → Add repos: clones what the hello's `clone` lists
   * (runner-add-repos.ts). Absent: the runner ignores the list.
   */
  addRepos?: AddReposDeps;
  /** Checkouts Add repos cloned before, watched alongside --repo or the discovered ones. */
  remembered?: () => string[];
  /** Says this process is still driving its run, every RUNNER_HEARTBEAT_MS while one runs. */
  heartbeat?: (data: { machineId: string; instance: string }) => Promise<unknown>;
  /** Runs one claimed run in `cwd`; the seam tests replace. */
  runReview: (runId: string, cwd: string) => Promise<ReviewRunOutcome>;
  /** Local CI: claim a queued test command (null when none) — polled before reviewer runs. */
  claimLocal?: (data: { machineId: string; repos: string[]; capabilities?: RunnerCapability[] }) => Promise<{ check: ClaimedLocalCheck | ClaimedPipelineJob | null }>;
  /** Runs one claimed local check in `cwd` and reports it. */
  runLocal?: (check: ClaimedLocalCheck, cwd: string) => Promise<LocalCheckReport>;
  /** What this runner can run of .origin/ci.yml jobs, sent with each claim (pipeline-job.ts); unset, it gets none. */
  capabilities?: RunnerCapability[];
  /** Runs one claimed pipeline job in `cwd` and reports it. */
  runPipeline?: (job: ClaimedPipelineJob, cwd: string, limits: ContainerLimits) => Promise<PipelineJobReport>;
  /** Container caps for pipeline jobs (--ci-cpus / --ci-memory). */
  containerLimits?: ContainerLimits;
  /** The Orchestrator's live mode: claim a queued issue for a local agent (null when none). */
  claimOrchestrator?: (data: { machineId: string; repos: string[] }) => Promise<{ run: ClaimedOrchestratorRun | null }>;
  /** Launches a claimed issue in `cwd` (`origin issue start --background`). */
  launchOrchestrator?: (run: ClaimedOrchestratorRun, cwd: string) => Promise<LaunchResult>;
  /** Tells the server how the launch went. */
  reportOrchestrator?: (runId: string, data: LaunchResult) => Promise<unknown>;
  /** The Start menu: claim an issue run someone queued for this machine (null when none). */
  claimIssue?: (data: { machineId: string; repos: string[]; raceArms?: boolean; models?: boolean }) => Promise<{ run: ClaimedIssueRun | null }>;
  /** Launches it in `cwd` (`origin issue start --background --run-id`). */
  launchIssue?: (run: ClaimedIssueRun, cwd: string) => Promise<LaunchResult>;
  /** Tells the server how that launch went. */
  reportIssue?: (runId: string, data: LaunchResult) => Promise<unknown>;
  /** "Switch off" on the dashboard: claim a revert run its asker queued for their runner (null when none). */
  claimRevert?: (data: { machineId: string; repos: string[] }) => Promise<{ run: ClaimedRevertRun | null }>;
  /** Builds the revert branch in `cwd` and pushes it (revert-prompt.ts revertForRunner). */
  runRevert?: (cwd: string, patch: RevertPatch) => RevertResult;
  /** Tells the server how the revert went; a pushed branch gets its pull request there. */
  reportRevert?: (runId: string, data: RevertRunReport) => Promise<unknown>;
  /** The coding agents here, for the hello (Start menu); re-checked every RUNNER_AGENTS_MS. */
  agents?: () => Promise<RunnerAgentReport[]>;
  /** The checkouts to consider when no --repo is given (defaults to this machine's). */
  discover: () => string[];
  sleep: (ms: number) => Promise<void>;
  /** The on-disk CLI version, re-read between polls (self-restart on upgrade). */
  version: () => string | null;
  /**
   * Install a newer CLI when one is out (runner-self-upgrade.ts). Asked every
   * RUNNER_UPGRADE_MS, only while no worker is on a run; while it waits for
   * issue runs still going, every minute, and no new issue run is taken until
   * it is in; the restart onto the
   * new binary is the same one a hand-run `origin upgrade` causes. Absent: the
   * runner upgrades only when someone runs `origin upgrade` on the machine.
   */
  selfUpgrade?: () => Promise<SelfUpgradeResult>;
  exit: (code: number) => void;
  /**
   * Another worker for --parallel: its own process-like `instance` (the
   * server heartbeats and re-queues orphans per instance) and a runReview
   * that stamps it. Absent → the runner stays serial.
   */
  worker?: () => Pick<ReviewRunnerDeps, 'instance' | 'runReview'>;
}

export const MAX_PARALLEL = 8;

/** What a runner tells the server about itself (apps/api routes/runners.ts). */
export interface RunnerHello {
  machineId: string;
  version: string | null;
  parallel: number;
  mode: 'all' | 'no_local_ci' | 'local_ci_only';
  repos: string[];
  scope?: 'mine' | 'workspace';
  /** The coding agents here, when checked. */
  agents?: RunnerAgentReport[];
  /** Add repos clones that failed since the last hello. */
  cloneErrors?: CloneError[];
  /** Why it is not keeping its own CLI current; null once it is. Absent until the first check. */
  upgrade?: RunnerUpgradeReport | null;
}

/** What the server answers a hello: runs at once, scope, and the repos Add repos asked for. */
export interface HelloAnswer {
  slots?: number;
  scope?: string;
  clone?: AskedRepo[];
}

/** The hello's `clone` list, dropping what isn't well formed. Pure. */
export function askedRepos(res: { clone?: unknown } | null | undefined): AskedRepo[] {
  if (!Array.isArray(res?.clone)) return [];
  return (res.clone as unknown[]).filter((x): x is AskedRepo => !!x && typeof (x as any).name === 'string' && typeof (x as any).url === 'string' && (x as any).name.length > 0)
    .slice(0, 50);
}

/** One coding agent as the hello reports it: what the web's Start menu offers on this machine. */
export interface RunnerAgentReport {
  agent: string;
  usable: boolean;
  problem: string | null;
}

/** The agents an issue can be started with on a runner (issue-start's ISSUE_AGENTS, less print). */
export const RUNNER_ISSUE_AGENTS = ['claude', 'codex', 'gemini', 'cursor', 'copilot', 'antigravity'] as const;

/** How often the hello's agent report is re-checked: each check runs every agent's status command. */
export const RUNNER_AGENTS_MS = 15 * 60_000;

/** --scope as the server names it, or undefined when absent or not one of the two. Pure. */
export function runnerScopeFlag(raw: string | undefined): RunnerHello['scope'] {
  return raw === 'mine' || raw === 'workspace' ? raw : undefined;
}

/** How often the runner re-reads its slots from the dashboard. */
export const RUNNER_HELLO_MS = 60_000;

/** The dashboard's answer → runs at once, or `fallback` when it gave none. Pure. */
export function slotsFromHello(res: { slots?: unknown } | null | undefined, fallback: number): number {
  const n = Number(res?.slots);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, MAX_PARALLEL) : fallback;
}

/** The runner's mode as the server names it. Pure. */
export function runnerMode(opts: ReviewRunnerOptions): RunnerHello['mode'] {
  return opts.localCiOnly ? 'local_ci_only' : opts.localCi === false ? 'no_local_ci' : 'all';
}

/** --parallel as a worker count: 1..MAX_PARALLEL, 1 when absent or not a number. */
export function parallelWorkers(raw: string | undefined): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_PARALLEL) : 1;
}

function toplevel(cwd: string): string | null {
  const r = runDetailed('git', ['rev-parse', '--show-toplevel'], { cwd, timeoutMs: 5_000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * The checkouts to watch, each with its `owner/name`: the explicit `--repo`
 * paths, else the cwd's repo (when inside one) plus every checkout Origin knows
 * on this machine. Deduplicated by canonical root (a linked worktree counts as
 * its main checkout), in the order given; one without an origin remote naming
 * `owner/name` is left out. Pure apart from reading git.
 */
export function checkoutsToWatch(explicit: string[] | undefined, cwd: string, discover: () => string[]): WatchedCheckout[] {
  const dirs = explicit && explicit.length > 0
    ? explicit.map((p) => path.resolve(cwd, p))
    : [toplevel(cwd), ...discover()].filter((d): d is string => !!d);
  const out: WatchedCheckout[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const top = toplevel(dir);
    if (!top) continue;
    const root = canonicalRoot(top);
    if (seen.has(root)) continue;
    seen.add(root);
    const names = remoteRepoNames(remoteUrl(root));
    if (names.length === 0) continue;
    out.push({ path: root, fullName: names[0]!, names });
  }
  return out;
}

/** The watched checkout for a claimed run's repo, by full name, case-insensitively. */
export function pickCheckout(repoFullName: string, checkouts: WatchedCheckout[]): WatchedCheckout | null {
  const want = repoFullName.toLowerCase();
  return checkouts.find((c) => (c.names ?? [c.fullName]).some((n) => n.toLowerCase() === want)) ?? null;
}

// After this many CONSECUTIVE poll failures the daemon exits so its service
// manager respawns a fresh process with a clean connection pool — see
// benchmark-runner.ts for why a wedged pool never recovers on its own.
export const MAX_CONSECUTIVE_POLL_FAILURES = 5;

export type PollOutcome =
  | { status: 'claimed'; run: ClaimedReviewRun }
  | { status: 'idle' }
  | { status: 'poll-failed'; error: string };

/** Poll the claim endpoint once, tolerating a single transient blip (one retry). */
export async function pollForReviewRun(claim: () => Promise<{ run: ClaimedReviewRun | null }>): Promise<PollOutcome> {
  let lastErr: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await claim();
      const run = res?.run ?? null;
      return run ? { status: 'claimed', run } : { status: 'idle' };
    } catch (err: any) {
      lastErr = err;
    }
  }
  return { status: 'poll-failed', error: lastErr?.serverError || lastErr?.message || String(lastErr) };
}

// The server re-queues a run whose process is quiet for 5 minutes
// (apps/api routes/reviewers.ts RUNNER_INSTANCE_STALE_MS).
export const RUNNER_HEARTBEAT_MS = 60_000;

export async function defaultReviewRunnerDeps(): Promise<ReviewRunnerDeps> {
  const { api } = await import('../api.js');
  const base = await defaultReviewRunDeps();
  const instance = crypto.randomUUID();
  const worker = (): Pick<ReviewRunnerDeps, 'instance' | 'runReview'> => {
    const id = crypto.randomUUID();
    return { instance: id, runReview: (runId, cwd) => runOneReview(runId, {}, { ...base, cwd, runnerInstance: id } as ReviewRunDeps) };
  };
  return {
    cwd: process.cwd(),
    machineId: os.hostname(),
    instance,
    log: (l) => console.log(l),
    claim: (data) => api.claimReviewRun(data) as Promise<{ run: ClaimedReviewRun | null }>,
    heartbeat: (data) => api.heartbeatReviewRunner(data),
    hello: (data) => api.runnerHello({ ...data, host: runnerHostFromEnv(process.env) }) as Promise<HelloAnswer | null>,
    addRepos: defaultAddReposDeps((dir) => checkoutsToWatch([dir], dir, () => [])[0] ?? null, (l) => console.log(chalk.cyan(l))),
    remembered: rememberedRepos,
    runReview: (runId, cwd) => runOneReview(runId, {}, { ...base, cwd, runnerInstance: instance } as ReviewRunDeps),
    claimLocal: (data) => api.claimLocalCheck({ ...data, host: runnerHostFromEnv(process.env) }) as Promise<{ check: ClaimedLocalCheck | ClaimedPipelineJob | null }>,
    runPipeline: (job, cwd, limits) => runPipelineJob(job, cwd, {
      log: (l) => console.log(l),
      report: (id, data) => api.reportLocalCheck(id, data as unknown as Record<string, unknown>),
      progress: (id, data) => api.reportPipelineProgress(id, data),
      exec: execProgram,
      env: process.env,
      limits,
      owner: linuxOwner(),
    }),
    runLocal: (check, cwd) => runLocalCheck(check, cwd, {
      log: (l) => console.log(l),
      report: (id, data) => api.reportLocalCheck(id, data as unknown as Record<string, unknown>),
      run: runShellCommand,
      env: localCheckEnv(process.env),
    }),
    claimOrchestrator: (data) => api.claimOrchestratorRun(data) as Promise<{ run: ClaimedOrchestratorRun | null }>,
    launchOrchestrator: (run, cwd) => launchOrchestratorRun(run, cwd, [process.execPath, path.resolve(process.argv[1] || '')]),
    reportOrchestrator: (runId, data) => api.reportOrchestratorLaunch(runId, data),
    claimIssue: (data) => api.claimIssueRun(data) as Promise<{ run: ClaimedIssueRun | null }>,
    launchIssue: (run, cwd) => launchIssueRun(run, cwd, [process.execPath, path.resolve(process.argv[1] || '')]),
    reportIssue: (runId, data) => api.reportIssueRunLaunch(runId, data),
    claimRevert: (data) => api.claimRevertRun(data) as Promise<{ run: ClaimedRevertRun | null }>,
    runRevert: (cwd, patch) => revertForRunner(cwd, patch),
    reportRevert: (runId, data) => api.reportRevertRun(runId, data),
    agents: async () => {
      const { checkAgents, defaultProbeDeps } = await import('../agent-setup.js');
      const report = await checkAgents(defaultProbeDeps(), RUNNER_ISSUE_AGENTS);
      return report.agents.map((a) => ({ agent: a.agent, usable: a.usable, problem: a.problem }));
    },
    discover: () => [...candidateCheckouts(), ...knownCheckouts()],
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    version: getCurrentVersion,
    selfUpgrade: () => selfUpgrade(defaultSelfUpgradeDeps()),
    exit: (code) => process.exit(code),
    worker,
  };
}

// Refusals of the revert claim already said in the log, so one is said once per process.
const saidRevertRefusal = new Set<string>();

/** A revert run this runner took: the repo it is for and what to undo. */
export interface ClaimedRevertRun { id: string; repoFullName: string; patch: RevertPatch }
export interface RevertRunReport { machineId: string; ok: boolean; pushed: boolean; branch?: string; commitSha?: string; conflicts?: string[]; message?: string }

/**
 * One ask for revert work: "Switch off" on a prompt, queued on the dashboard
 * by the person this runner belongs to. A few git commands — it builds the
 * revert branch on the default branch and pushes it; the server opens the
 * pull request — so it is asked for on its own beat, whatever the reviewer
 * slots are doing. The asking itself is how the server knows this runner can
 * take one. Never throws: an older server, or a blip, is "nothing to do".
 */
export async function revertCycle(checkouts: WatchedCheckout[], deps: ReviewRunnerDeps): Promise<'ran' | 'idle'> {
  if (!deps.claimRevert || !deps.runRevert || !deps.reportRevert) return 'idle';
  let run: ClaimedRevertRun | null = null;
  try {
    run = (await deps.claimRevert({ machineId: deps.machineId, repos: repoNamesOf(checkouts) }))?.run ?? null;
  } catch (err: any) {
    // An older server (404) or a blip is nothing to do. A refusal is worth one
    // line: without it the dashboard's Switch off button just never appears.
    const status = Number(err?.status);
    const why = String(err?.serverError || err?.message || '');
    if ((status === 401 || status === 403) && why && !saidRevertRefusal.has(why)) {
      saidRevertRefusal.add(why);
      deps.log(chalk.yellow(`  This runner cannot take "Switch off" from the dashboard: ${why}`));
    }
  }
  if (!run) return 'idle';
  const patch = run.patch;
  const usable = !!patch && typeof patch.diff === 'string' && typeof patch.branchName === 'string' && Number.isInteger(patch.promptIndex);
  deps.log(chalk.bold(`  ▶ switch off: ${usable ? `prompt #${patch.promptIndex + 1}` : 'a prompt'} on ${run.repoFullName}`));
  const checkout = usable ? pickCheckout(run.repoFullName, checkouts) : null;
  let result: RevertResult;
  if (!usable) {
    result = { ok: false, message: 'The server sent a revert with nothing to undo.' };
  } else if (!checkout) {
    result = { ok: false, message: `This runner has no checkout of ${run.repoFullName}.` };
  } else {
    try { result = deps.runRevert(checkout.path, run.patch); } catch (err: any) { result = { ok: false, message: String(err?.message || err) }; }
  }
  const pushed = result.ok && result.pushed === true;
  deps.log(pushed ? chalk.green(`  ✓ pushed ${result.branch}`) : chalk.red(`  ✗ ${result.message.split('\n')[0]}`));
  const report: RevertRunReport = {
    machineId: deps.machineId, ok: pushed, pushed,
    ...(pushed && result.branch ? { branch: result.branch } : {}),
    ...(pushed && result.commitSha ? { commitSha: result.commitSha } : {}),
    ...(result.conflicts?.length ? { conflicts: result.conflicts } : {}),
    message: result.message,
  };
  try {
    await deps.reportRevert(run.id, report);
  } catch (err: any) {
    deps.log(chalk.yellow(`  could not report the revert: ${err?.message || err}`));
  }
  return 'ran';
}

export type CycleResult = 'ran' | 'idle' | 'poll-failed';

/**
 * One poll-and-run cycle. 'ran' when a run was claimed and executed (the loop
 * polls again at once for a backlog), 'idle' when nothing is queued,
 * 'poll-failed' when the claim request itself failed.
 */
export async function reviewRunnerCycle(checkouts: WatchedCheckout[], deps: ReviewRunnerDeps): Promise<CycleResult> {
  // An orchestrator issue first: its launch returns once the agent is going.
  // A failed poll (an older server without the endpoint) never stops the rest.
  if (deps.claimOrchestrator && deps.launchOrchestrator && deps.reportOrchestrator) {
    let run: ClaimedOrchestratorRun | null = null;
    try {
      run = (await deps.claimOrchestrator({ machineId: deps.machineId, repos: repoNamesOf(checkouts) }))?.run ?? null;
    } catch { /* fall through */ }
    if (run) {
      deps.log(chalk.bold(`  ▶ orchestrator: ${run.shortId} with ${run.agent} on ${run.repoFullName}`));
      const checkout = pickCheckout(run.repoFullName, checkouts);
      const result: LaunchResult = checkout
        ? await deps.launchOrchestrator(run, checkout.path).catch((err: any) => ({ ok: false, output: String(err?.message || err) }))
        : { ok: false, output: `no checkout of ${run.repoFullName} on ${deps.machineId}` };
      deps.log(result.ok ? chalk.green(`  ✓ ${run.agent} started on ${run.shortId}`) : chalk.red(`  ✗ ${run.shortId}: ${result.output.split('\n').slice(-3).join(' ')}`));
      try {
        await deps.reportOrchestrator(run.id, result);
      } catch (err: any) {
        deps.log(chalk.yellow(`  could not report ${run.shortId}: ${err?.message || err}`));
      }
      return 'ran';
    }
  }
  // An issue someone started on this machine from the web's Start menu: the
  // same launch, then the server follows the run it was queued as.
  if (deps.claimIssue && deps.launchIssue && deps.reportIssue) {
    let run: ClaimedIssueRun | null = null;
    try {
      // raceArms: a race arm is launched on its own branch (issueRunArgv).
      run = (await deps.claimIssue({ machineId: deps.machineId, repos: repoNamesOf(checkouts), raceArms: true, models: true }))?.run ?? null;
    } catch { /* an older server without the endpoint: fall through */ }
    if (run) {
      deps.log(chalk.bold(`  ▶ issue: ${run.shortId} with ${run.agent} on ${run.repoFullName}`));
      const checkout = pickCheckout(run.repoFullName, checkouts);
      const result: LaunchResult = checkout
        ? await deps.launchIssue(run, checkout.path).catch((err: any) => ({ ok: false, output: String(err?.message || err) }))
        : { ok: false, output: `no checkout of ${run.repoFullName} on ${deps.machineId}` };
      deps.log(result.ok ? chalk.green(`  ✓ ${run.agent} started on ${run.shortId}`) : chalk.red(`  ✗ ${run.shortId}: ${result.output.split('\n').slice(-3).join(' ')}`));
      try {
        await deps.reportIssue(run.id, result);
      } catch (err: any) {
        deps.log(chalk.yellow(`  could not report ${run.shortId}: ${err?.message || err}`));
      }
      return 'ran';
    }
  }
  // A local check first: a fixed command, quick next to an agent's review.
  // A failed poll here (an older server without /api/ci/local) never stops the reviews.
  if (deps.claimLocal && deps.runLocal) {
    let check: ClaimedLocalCheck | ClaimedPipelineJob | null = null;
    try {
      check = (await deps.claimLocal({
        machineId: deps.machineId, repos: repoNamesOf(checkouts), ...(deps.capabilities && deps.runPipeline ? { capabilities: deps.capabilities } : {}),
      }))?.check ?? null;
    } catch { /* fall through to reviews */ }
    if (check && 'kind' in check) {
      deps.log(chalk.bold(`  ▶ ${check.name} on ${check.repoFullName}${check.prNumber ? `#${check.prNumber}` : ''}`));
      const checkout = pickCheckout(check.repoFullName, checkouts);
      if (!checkout || !deps.runPipeline) {
        deps.log(chalk.red(`  ✗ ${checkout ? 'this runner does not run pipeline jobs' : `no checkout of ${check.repoFullName} here`}`));
        return 'ran';
      }
      try {
        await deps.runPipeline(check, checkout.path, deps.containerLimits ?? {});
      } catch (err: any) {
        deps.log(chalk.red(`  ✗ ${check.id.slice(0, 8)}: ${err?.message || err}`));
      }
      return 'ran';
    }
    if (check) {
      deps.log(chalk.bold(`  ▶ ${check.name} on ${check.repoFullName}#${check.prNumber}`));
      const checkout = pickCheckout(check.repoFullName, checkouts);
      if (!checkout) {
        deps.log(chalk.red(`  ✗ no checkout of ${check.repoFullName} here`));
        return 'ran';
      }
      try {
        await deps.runLocal(check, checkout.path);
      } catch (err: any) {
        deps.log(chalk.red(`  ✗ ${check.id.slice(0, 8)}: ${err?.message || err}`));
      }
      return 'ran';
    }
  }
  const poll = await pollForReviewRun(() => deps.claim({
    machineId: deps.machineId, ...(deps.instance ? { instance: deps.instance } : {}), repos: repoNamesOf(checkouts),
  }));
  if (poll.status === 'poll-failed') {
    deps.log(chalk.yellow(`  poll failed: ${poll.error}`));
    return 'poll-failed';
  }
  if (poll.status === 'idle') return 'idle';
  const run = poll.run;
  deps.log(chalk.bold(`  ▶ ${run.reviewerName} on ${run.repoFullName}#${run.prNumber}`));
  const checkout = pickCheckout(run.repoFullName, checkouts);
  if (!checkout) {
    // The server matched a repo we named, so this is a race with --repo
    // changing under us. Our next claim re-queues the run (this process holds
    // nothing then), so wait a poll rather than claiming it again at once.
    deps.log(chalk.red(`  ✗ no checkout of ${run.repoFullName} here`));
    return 'idle';
  }
  let outcome: ReviewRunOutcome;
  const { heartbeat, instance } = deps;
  const beat = heartbeat && instance
    ? setInterval(() => { heartbeat({ machineId: deps.machineId, instance }).catch(() => { /* an older server, or a blip */ }); }, RUNNER_HEARTBEAT_MS)
    : null;
  beat?.unref?.();
  try {
    outcome = await deps.runReview(run.id, checkout.path);
  } catch (err: any) {
    deps.log(chalk.red(`  ✗ ${run.id.slice(0, 8)}: ${err?.message || err}`));
    return 'ran';
  } finally {
    if (beat) clearInterval(beat);
  }
  deps.log(outcome.ok
    ? chalk.green(`  ✓ ${run.reviewerName} on #${run.prNumber}: ${outcome.result?.verdict ?? 'done'} — ${outcome.result?.findings.length ?? 0} finding(s)`)
    : chalk.red(`  ✗ ${run.reviewerName} on #${run.prNumber}: ${outcome.error}`));
  return 'ran';
}

/**
 * The deps for what this runner may claim: --no-local-ci drops the local-check
 * poll; --local-ci-only drops orchestrator issues and reviewer runs (its claim
 * never asks the server, so nothing is taken). An error when both are given. Pure.
 */
export function depsForRunnerMode(opts: ReviewRunnerOptions, d: ReviewRunnerDeps): { deps: ReviewRunnerDeps } | { error: string } {
  if (opts.localCiOnly && opts.localCi === false) return { error: '--local-ci-only and --no-local-ci cannot be used together.' };
  if (opts.localCi === false) {
    const { claimLocal, runLocal, runPipeline, capabilities, ...rest } = d;
    return { deps: rest };
  }
  if (opts.localCiOnly) {
    const { claimOrchestrator, launchOrchestrator, reportOrchestrator, claimIssue, launchIssue, reportIssue, claimRevert, runRevert, reportRevert, agents, worker, heartbeat, ...rest } = d;
    return { deps: { ...rest, claim: async () => ({ run: null }) } };
  }
  return { deps: d };
}

export async function reviewRunnerCommand(opts: ReviewRunnerOptions = {}, deps?: ReviewRunnerDeps): Promise<void> {
  const base = deps ?? await defaultReviewRunnerDeps();
  const mode = depsForRunnerMode(opts, base);
  if ('error' in mode) {
    base.log(chalk.red(mode.error));
    base.exit(2);
    return;
  }
  const limits = readContainerLimits(opts);
  if ('error' in limits) {
    base.log(chalk.red(limits.error));
    base.exit(2);
    return;
  }
  const d = mode.deps;
  if (d.claimLocal && d.runPipeline && !d.capabilities) {
    d.capabilities = runnerCapabilities(dockerAvailable(), opts.ciShell === true);
    d.containerLimits = limits.limits;
  }
  // Repos Add repos cloned earlier come along whether --repo names them or not.
  const remembered = d.remembered?.() ?? [];
  const checkouts = opts.repo && opts.repo.length > 0
    ? checkoutsToWatch([...opts.repo, ...remembered], d.cwd, d.discover)
    : checkoutsToWatch(undefined, d.cwd, () => [...d.discover(), ...remembered]);
  if (checkouts.length === 0) {
    d.log(chalk.red('No checkout to watch: run this inside a repo with an `origin` remote, or pass --repo <path>.'));
    d.exit(2);
    return;
  }
  const intervalSec = Math.max(5, Number(opts.interval) || 15);
  const startupVersion = d.version();
  d.log(chalk.bold('\nReviewer runner'));
  for (const c of checkouts) d.log(chalk.gray(`  ${c.fullName}  ${c.path}`));
  if (opts.localCiOnly) d.log(chalk.gray('  local checks only (--local-ci-only): no reviewer runs, no orchestrator issues'));
  if (d.capabilities) {
    const docker = d.capabilities.includes('docker');
    const shell = d.capabilities.includes('shell');
    d.log(chalk.gray(`  .origin/ci.yml jobs: ${docker ? 'in containers' : 'none in containers (docker not found)'}${shell ? ', and on this shell (--ci-shell)' : ''}`));
  }
  else if (opts.localCi === false) d.log(chalk.gray('  no local checks (--no-local-ci): another runner takes them'));
  d.log(chalk.gray(opts.once ? '  single pass (--once)\n' : `  polling every ${intervalSec}s — Ctrl-C to stop\n`));

  // Settings → Runners decides how many runs at once; --parallel is the
  // starting number, and what stays in force when the server can't say.
  const flagSlots = parallelWorkers(opts.parallel);
  const scope = runnerScopeFlag(opts.scope);
  const helloData: RunnerHello = { machineId: d.machineId, version: startupVersion, parallel: flagSlots, mode: runnerMode(opts), repos: repoNamesOf(checkouts), ...(scope ? { scope } : {}) };
  let slots = flagSlots;
  let helloAt = 0;
  let agentsAt = 0;
  let heard = false;
  const sayHello = async (): Promise<void> => {
    helloAt = Date.now();
    if (!d.hello) return;
    if (d.agents && Date.now() - agentsAt >= RUNNER_AGENTS_MS) {
      agentsAt = Date.now();
      try { helloData.agents = await d.agents(); } catch { /* keep the last report */ }
    }
    let res: HelloAnswer | null = null;
    try { res = await d.hello(helloData); } catch { return; /* an older server, or a blip: keep what we have */ }
    // Heard: the errors it carried are the server's now.
    delete helloData.cloneErrors;
    const asked = d.addRepos ? askedRepos(res) : [];
    if (asked.length && d.addRepos) {
      const { added, errors } = cloneAskedRepos(asked, new Set(repoNamesOf(checkouts).map((n) => n.toLowerCase())), d.addRepos);
      checkouts.push(...added);
      helloData.repos = repoNamesOf(checkouts);
      if (errors.length) helloData.cloneErrors = errors;
      // Say so now, not in a minute: the dashboard is waiting on it.
      if (added.length || errors.length) {
        try { res = await d.hello(helloData); delete helloData.cloneErrors; } catch { /* the next hello carries it */ }
      }
    }
    const next = slotsFromHello(res, slots);
    if (next !== slots || !heard) {
      d.log(chalk.cyan(next === 0
        ? '  Paused in Settings → Runners: taking nothing until it is resumed.'
        : `  Settings → Runners: ${next} run${next === 1 ? '' : 's'} at once.`));
    }
    heard = true;
    slots = next;
  };
  await sayHello();

  if (opts.once) {
    if (slots === 0) return;
    await revertCycle(checkouts, d);
    const res = await reviewRunnerCycle(checkouts, d);
    if (res === 'idle') d.log(chalk.gray('  Nothing queued.'));
    if (res === 'poll-failed') d.exit(1);
    return;
  }

  // Worker 0 is the runner as it always was (orchestrator launches, local
  // checks, reviews); the others only take reviewer runs. A worker that sees
  // an upgrade or too many failed polls stops the rest from claiming more,
  // and the process exits once every worker's run has finished.
  // With a hello the pool is MAX_PARALLEL loops, each taking work only while
  // its index is under the dashboard's slots (the server enforces them too);
  // a loop gets its worker only once it is first needed.
  const pool = d.worker ? (d.hello ? MAX_PARALLEL : flagSlots) : 1;
  if (!d.hello && pool > 1) d.log(chalk.gray(`  ${pool} reviewer runs at once\n`));
  let stop: number | null = null;
  // Workers inside a cycle (a poll, or a run): a self-upgrade waits for none,
  // and while it installs no worker starts one.
  let busy = 0;
  let upgrading = false;
  let upgradeAt = 0;
  // A newer CLI is out but issue runs are still going: take no new one, so
  // the wait ends. A queued run keeps waiting for the restarted runner.
  let upgradeWaits = false;
  const loop = async (index: number, make: () => ReviewRunnerDeps): Promise<void> => {
    let consecutivePollFailures = 0;
    let wd: ReviewRunnerDeps | null = null;
    while (stop === null) {
      if (upgrading) { await d.sleep(1000); continue; }
      if (index === 0 && Date.now() - helloAt >= RUNNER_HELLO_MS) await sayHello();
      if (index === 0 && d.selfUpgrade && busy === 0 && Date.now() - upgradeAt >= RUNNER_UPGRADE_MS) {
        upgradeAt = Date.now();
        upgrading = true;
        let r: SelfUpgradeResult;
        try { r = await d.selfUpgrade(); } catch { r = { kind: 'unknown' }; } finally { upgrading = false; }
        // The next hello carries it (Settings → Runners).
        const report = upgradeReport(r);
        if (JSON.stringify(report) !== JSON.stringify(helloData.upgrade)) {
          helloData.upgrade = report;
          if (r.kind !== 'upgraded') helloAt = 0;
        }
        if (r.kind === 'failed') d.log(chalk.yellow(`  Could not upgrade the CLI ${r.from} → ${r.to}: ${r.why}`));
        if (r.kind === 'waiting') {
          if (!upgradeWaits) d.log(chalk.gray(`  CLI ${r.to} is out; upgrading once ${r.runs.length === 1 ? `the run on ${r.runs[0]} ends` : `${r.runs.length} issue runs end`}. No new issue run is taken until then.`));
          upgradeWaits = true;
          upgradeAt = Date.now() - RUNNER_UPGRADE_MS + RUNNER_UPGRADE_WAIT_MS;
        } else {
          upgradeWaits = false;
        }
        if (r.kind === 'upgraded') {
          d.log(chalk.cyan(`  Upgraded the CLI ${r.from} → ${r.to} — restarting onto the new binary.`));
          if (stop === null) stop = 0;
          return;
        }
      }
      if (index >= slots) {
        // Paused, or more loops than slots. Loop 0 still notices an upgrade.
        if (index === 0 && shouldRestartForUpgrade(startupVersion, d.version())) {
          if (stop === null) stop = 0;
          return;
        }
        await d.sleep(intervalSec * 1000);
        continue;
      }
      wd ??= make();
      busy++;
      let res: Awaited<ReturnType<typeof reviewRunnerCycle>>;
      try { res = await reviewRunnerCycle(checkouts, upgradeWaits && wd.claimIssue ? { ...wd, claimIssue: undefined } : wd); } finally { busy--; }
      if (res === 'poll-failed') {
        consecutivePollFailures++;
        if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
          if (stop === null) {
            d.log(chalk.red(`  ${consecutivePollFailures} consecutive poll failures — restarting for a fresh connection.`));
            stop = 1;
          }
          return;
        }
      } else {
        consecutivePollFailures = 0;
      }
      // A run has fully finished before cycle() returns, so stopping here
      // never interrupts one. Only when the on-disk version is strictly newer
      // than the one this process started with — an `origin upgrade` happened.
      const onDisk = d.version();
      if (shouldRestartForUpgrade(startupVersion, onDisk)) {
        if (stop === null) {
          d.log(chalk.cyan(`  CLI upgraded ${startupVersion} → ${onDisk} — restarting onto the new binary.`));
          stop = 0;
        }
        return;
      }
      if (res !== 'ran') await d.sleep(intervalSec * 1000);
    }
  };
  // Reverts on their own beat: asked for every interval while the runner is
  // not paused, whatever the reviewer loops are busy with. It counts as busy
  // while it runs, so a self-upgrade never lands in the middle of one.
  const revertLoop = async (): Promise<void> => {
    if (!d.claimRevert) return;
    while (stop === null) {
      if (!upgrading && slots > 0) {
        busy++;
        try { await revertCycle(checkouts, d); } finally { busy--; }
      }
      await d.sleep(intervalSec * 1000);
    }
  };
  const makeExtra = (): ReviewRunnerDeps => {
    const { claimOrchestrator, launchOrchestrator, reportOrchestrator, claimIssue, launchIssue, reportIssue, claimLocal, runLocal, ...rest } = d;
    return { ...rest, ...d.worker!() } as ReviewRunnerDeps;
  };
  await Promise.all([loop(0, () => d), ...Array.from({ length: pool - 1 }, (_, i) => loop(i + 1, makeExtra)), revertLoop()]);
  d.exit(stop ?? 0);
}

// ── As a service: `origin review runner install|uninstall|status` ───────────

export interface ReviewRunnerServiceDeps {
  platform: NodeJS.Platform;
  cwd: string;
  discover: () => string[];
  log: (line: string) => void;
  spec: (opts: ReviewRunnerOptions, cwd: string) => ServiceSpec;
  install: (spec: ServiceSpec, platform: NodeJS.Platform) => string;
  uninstall: (platform: NodeJS.Platform) => boolean;
  status: (platform: NodeJS.Platform) => ServiceStatus;
  exit: (code: number) => void;
}

function defaultServiceDeps(): ReviewRunnerServiceDeps {
  return {
    platform: process.platform,
    cwd: process.cwd(),
    discover: () => [...candidateCheckouts(), ...knownCheckouts()],
    log: (l) => console.log(l),
    spec: serviceSpec,
    install: installReviewRunnerService,
    uninstall: uninstallReviewRunnerService,
    status: reviewRunnerServiceStatus,
    exit: (code) => { process.exitCode = code; },
  };
}

/**
 * `install` writes the service for THIS machine's checkouts (the same ones the
 * daemon would watch from here, so an install with nothing to watch is refused
 * instead of leaving a service that exits every ten seconds), `uninstall`
 * stops and removes it, `status` says whether it is installed and running.
 */
export async function reviewRunnerServiceAction(sub: string, opts: ReviewRunnerOptions = {}, deps: ReviewRunnerServiceDeps = defaultServiceDeps()): Promise<void> {
  const { platform } = deps;
  if (sub === 'status') {
    const s = deps.status(platform);
    if (!s.installed) {
      deps.log(chalk.yellow(`Not installed. Run ${chalk.bold('origin review runner install')} so automatic reviewer runs drain in the background.`));
      return;
    }
    deps.log(s.running
      ? chalk.green(`✓ running${s.pid ? ` (pid ${s.pid})` : ''}`) + chalk.gray(`  ${s.file}`)
      : chalk.yellow(`installed but not running`) + chalk.gray(`  ${s.file} — see ${serviceLogFile()}`));
    return;
  }
  if (sub === 'uninstall') {
    deps.log(deps.uninstall(platform) ? chalk.green('✓ Removed the reviewer runner service') : chalk.gray('Nothing to remove.'));
    return;
  }
  if (sub !== 'install') {
    deps.log(chalk.red(`Unknown action "${sub}". Use setup, install, uninstall or status, or no action to run the daemon here.`));
    deps.exit(2);
    return;
  }
  const checkouts = checkoutsToWatch(opts.repo, deps.cwd, deps.discover);
  if (checkouts.length === 0) {
    deps.log(chalk.red('No checkout to watch: run this inside a repo with an `origin` remote, or pass --repo <path>.'));
    deps.exit(2);
    return;
  }
  let file: string;
  try {
    file = deps.install(deps.spec(opts, deps.cwd), platform);
  } catch (err: any) {
    deps.log(chalk.red(`Could not install the service: ${err?.message || err}`));
    deps.exit(1);
    return;
  }
  deps.log(chalk.green('✓ Reviewer runner installed as a background service') + chalk.gray(` (${file})`));
  for (const c of checkouts) deps.log(chalk.gray(`  ${c.fullName}  ${c.path}`));
  deps.log(chalk.gray(`  log: ${serviceLogFile()}`));
  deps.log(chalk.gray(platform === 'darwin'
    ? '  It starts at login and keeps its CLI up to date by itself. `origin review runner status` / `uninstall`.'
    : '  It keeps its CLI up to date by itself; `loginctl enable-linger` keeps it running while you are logged out. `origin review runner status` / `uninstall`.'));
}

export async function reviewRunnerAction(action: string | undefined, opts: ReviewRunnerOptions & { clone?: string[]; dir?: string } = {}): Promise<void> {
  if (action === 'setup') {
    const { runnerSetupCommand } = await import('./review-runner-setup.js');
    await runnerSetupCommand(opts);
  } else if (action === 'use-runner-key') {
    const { useRunnerKeyCommand } = await import('./runner-key.js');
    await useRunnerKeyCommand({ revokeOld: (opts as any).revokeOld });
  } else if (action) await reviewRunnerServiceAction(action, opts);
  else await reviewRunnerCommand(opts);
}
