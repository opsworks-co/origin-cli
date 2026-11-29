// Origin CI on the runner (`origin review runner`): one claimed job of a
// repo's .origin/ci.yml, run at the commit and reported back. The server side
// is apps/api/src/services/ci/ (pipeline-claim.ts takes the claim, and
// finishLocalCheck the report).
//
//   - A detached worktree at the sha, beside the checkout, as Local CI does.
//   - With `image`: one container per job, started with the worktree at
//     /workspace and the job's env, kept alive while each step runs in it with
//     `docker exec … sh -e -c <run>`, so files carry from step to step. Only
//     the worktree is mounted. `--ci-cpus` / `--ci-memory` cap it. On Linux
//     the files the job made are handed back to the runner's user before the
//     worktree is removed (a container runs as root).
//   - Without `image`: only on a runner started with --ci-shell (the server
//     never sends one otherwise); each step runs through the shell with a
//     small environment, as a Local CI command does.
//   - The steps run in order and the first one to fail ends the job. The
//     whole job has one time limit; on a timeout the container is killed.
//   - Each step's start is reported, so the PR says which step is running.
//   - The secrets the job lists come with the claim. In a container each step
//     gets them through `docker exec --env NAME`, the value set only in the
//     docker client's own environment, so they never touch disk and a value
//     with line breaks (a key) works; a shell job gets them in its env. Every
//     value is masked as *** in the log tail before it's sent.
import chalk from 'chalk';
import { execFileSync, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { remoteFor } from './review-run.js';
import { hydrateWorktreeIgnoredFiles } from '../worktree-hydration.js';
import { LOG_TAIL_BYTES, TailBuffer, localCheckEnv, type LocalCheckReport } from './local-ci.js';

export interface PipelineStep {
  name: string;
  run: string;
}

export interface ClaimedPipelineJob {
  kind: 'pipeline';
  id: string;
  repoFullName: string;
  prNumber: number;
  headBranch: string;
  headSha: string;
  name: string;
  job: {
    name: string;
    image: string | null;
    timeoutSec: number;
    env: Record<string, string>;
    /** The secrets the job lists, name → value (missing from an older server). */
    secrets?: Record<string, string>;
    steps: PipelineStep[];
  };
}

export interface PipelineJobReport extends LocalCheckReport {
  failedStep?: { index: number; name: string };
}

/** What the runner can run, sent with every claim. */
export type RunnerCapability = 'pipeline' | 'docker' | 'shell';

export interface ContainerLimits {
  cpus?: string;
  memory?: string;
}

/** `--ci-cpus` / `--ci-memory` → docker's limits, or an error naming the bad one. Pure. */
export function readContainerLimits(opts: { ciCpus?: string; ciMemory?: string }): { limits: ContainerLimits } | { error: string } {
  const limits: ContainerLimits = {};
  if (opts.ciCpus !== undefined) {
    if (!/^\d+(\.\d+)?$/.test(opts.ciCpus) || Number(opts.ciCpus) <= 0) return { error: `--ci-cpus must be a number of CPUs, such as 2 or 1.5 (got ${opts.ciCpus})` };
    limits.cpus = opts.ciCpus;
  }
  if (opts.ciMemory !== undefined) {
    if (!/^\d+[kmg]?$/i.test(opts.ciMemory)) return { error: `--ci-memory must be a size such as 4g or 512m (got ${opts.ciMemory})` };
    limits.memory = opts.ciMemory.toLowerCase();
  }
  return { limits };
}

/** Whether `docker` answers on this box (the daemon, not just the binary). */
export function dockerAvailable(run: (cmd: string, args: string[]) => void = (c, a) => { execFileSync(c, a, { stdio: 'ignore', timeout: 10_000, windowsHide: true }); }): boolean {
  try {
    run('docker', ['version', '--format', '{{.Server.Version}}']);
    return true;
  } catch {
    return false;
  }
}

/** The capabilities to claim with. Pure. */
export function runnerCapabilities(docker: boolean, ciShell: boolean): RunnerCapability[] {
  return ['pipeline', ...(docker ? ['docker' as const] : []), ...(ciShell ? ['shell' as const] : [])];
}

/** The variables every step gets, before the job's own env. Pure. */
export function jobBaseEnv(job: ClaimedPipelineJob): Record<string, string> {
  return {
    CI: 'true',
    ORIGIN_CI: '1',
    ORIGIN_CI_JOB: job.job.name,
    ORIGIN_CI_SHA: job.headSha,
    ORIGIN_CI_BRANCH: job.headBranch,
    ...(job.prNumber ? { ORIGIN_CI_PR: String(job.prNumber) } : {}),
  };
}

/** A docker --env-file: one NAME=value per line; a value with a newline can't be written there. Pure. */
export function envFileText(env: Record<string, string>): { text: string } | { error: string } {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (/[\r\n]/.test(v)) return { error: `the value of ${k} has a line break, which a container's env file can't carry` };
    lines.push(`${k}=${v}`);
  }
  return { text: `${lines.join('\n')}\n` };
}

// Shorter values aren't masked: a 1-3 character value would star out ordinary output.
const MIN_MASKED_LENGTH = 4;

/**
 * `text` with every secret value replaced by ***, whole values and each line
 * of a multi-line one (a program may print one line of a key). Pure; the
 * server applies the same rule to what it stores.
 */
export function maskSecrets(text: string, values: string[]): string {
  const needles = new Set<string>();
  for (const v of values) {
    if (typeof v !== 'string') continue;
    if (v.length >= MIN_MASKED_LENGTH) needles.add(v);
    for (const line of v.split(/\r?\n/)) {
      const t = line.trim();
      if (t.length >= MIN_MASKED_LENGTH) needles.add(t);
    }
  }
  let out = text;
  for (const n of [...needles].sort((a, b) => b.length - a.length)) out = out.split(n).join('***');
  return out;
}

/** `docker exec` arguments for one step: the secrets by name only (their values come from the client's env). Pure. */
export function dockerExecArgs(container: string, secretNames: string[], run: string): string[] {
  return ['exec', ...secretNames.flatMap((n) => ['--env', n]), container, 'sh', '-e', '-c', run];
}

/** `docker run` arguments for the job's container: detached, the worktree only, kept alive for the steps. Pure. */
export function dockerRunArgs(name: string, image: string, worktree: string, envFile: string, limits: ContainerLimits): string[] {
  return [
    'run', '--detach', '--rm', '--name', name,
    '--label', 'origin-ci=1',
    '--network', 'bridge',
    '--volume', `${worktree}:/workspace`,
    '--workdir', '/workspace',
    '--env-file', envFile,
    ...(limits.cpus ? ['--cpus', limits.cpus] : []),
    ...(limits.memory ? ['--memory', limits.memory] : []),
    '--entrypoint', 'sh',
    image,
    '-c', 'trap "exit 0" TERM; while :; do sleep 3600 & wait $!; done',
  ];
}

export interface ExecResult {
  exitCode: number | null;
  timedOut: boolean;
}

export interface PipelineJobDeps {
  log: (line: string) => void;
  report: (id: string, data: PipelineJobReport) => Promise<unknown>;
  progress: (id: string, data: { step: number; of: number; name: string }) => Promise<unknown>;
  /** Runs a program (no shell), writing its output to `out`, killed after `timeoutMs`. */
  exec: (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; out: (s: string) => void }) => Promise<ExecResult>;
  /** The runner's own environment, for the few variables a shell job keeps. */
  env: NodeJS.ProcessEnv;
  limits: ContainerLimits;
  now?: () => number;
  /** The runner's uid:gid on Linux (files a container made are handed back to it); undefined elsewhere. */
  owner?: string;
}

/** spawn a program, keeping the end of its output, killing its process group after `timeoutMs`. */
export function execProgram(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; out: (s: string) => void }): Promise<ExecResult> {
  return new Promise((resolve) => {
    const groupKill = process.platform !== 'win32';
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: groupKill, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (groupKill && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* already gone */ }
    }, Math.max(1, opts.timeoutMs));
    child.stdout?.on('data', (d: Buffer) => opts.out(d.toString('utf-8')));
    child.stderr?.on('data', (d: Buffer) => opts.out(d.toString('utf-8')));
    const finish = (code: number | null) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? null : code, timedOut });
    };
    child.on('error', (err) => { opts.out(`\n${err.message}\n`); finish(127); });
    child.on('close', (code) => finish(code));
  });
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
}
function gitOk(args: string[], cwd: string): boolean {
  try { git(args, cwd); return true; } catch { return false; }
}

/** Where the job's worktree goes: beside the checkout. Pure. */
export function jobWorktreePath(canonical: string, jobId: string): string {
  return path.join(path.dirname(canonical), `${path.basename(canonical)}-worktrees`, `ci-${jobId.slice(0, 8)}`);
}

/** The container's name: unique per job, safe for docker. Pure. */
export function containerName(jobId: string): string {
  return `origin-ci-${jobId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12)}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Run one claimed job in `canonical` (the repo's main checkout) and report
 * it. Never throws: a job that can't run is reported as such.
 */
export async function runPipelineJob(job: ClaimedPipelineJob, canonical: string, deps: PipelineJobDeps): Promise<PipelineJobReport> {
  const now = deps.now ?? Date.now;
  const where = `${job.name}${job.prNumber ? ` on #${job.prNumber}` : ''}`;
  const send = async (r: PipelineJobReport) => {
    deps.log(r.error
      ? chalk.red(`  ✗ ${where}: could not run — ${r.error}`)
      : r.timedOut
        ? chalk.red(`  ✗ ${where}: timed out after ${job.job.timeoutSec}s`)
        : r.exitCode === 0
          ? chalk.green(`  ✓ ${where}: passed`)
          : chalk.red(`  ✗ ${where}: step ${r.failedStep?.index ?? '?'} failed with exit ${r.exitCode}`));
    try { await deps.report(job.id, r); } catch (err: any) {
      deps.log(chalk.yellow(`  could not report ${job.id.slice(0, 8)}: ${err?.serverError || err?.message || err}`));
    }
    return r;
  };

  if (!/^[0-9a-f]{40}$/i.test(job.headSha)) return send({ exitCode: null, error: 'the job has no commit' });
  if (!Array.isArray(job.job.steps) || job.job.steps.length === 0) return send({ exitCode: null, error: 'the job has no steps' });
  const env = { ...jobBaseEnv(job), ...job.job.env };
  const secrets: Record<string, string> = job.job.secrets && typeof job.job.secrets === 'object' ? job.job.secrets : {};
  const secretNames = Object.keys(secrets).filter((n) => /^[A-Z_][A-Z0-9_]*$/.test(n) && !/^(ORIGIN_|CI$|CI_)/.test(n) && typeof secrets[n] === 'string');
  const secretValues = secretNames.map((n) => secrets[n]!);
  const envFile = job.job.image ? envFileText(env) : null;
  if (envFile && 'error' in envFile) return send({ exitCode: null, error: envFile.error });

  const remote = remoteFor(canonical, job.repoFullName);
  if (job.headBranch && !gitOk(['fetch', '--quiet', remote, job.headBranch], canonical)) {
    return send({ exitCode: null, error: `could not fetch ${job.headBranch} from ${remote}` });
  }
  if (!gitOk(['cat-file', '-e', `${job.headSha}^{commit}`], canonical)) {
    return send({ exitCode: null, error: `commit ${job.headSha.slice(0, 8)} is not in this clone (the branch moved on?)` });
  }
  const wt = jobWorktreePath(canonical, job.id);
  try {
    gitOk(['worktree', 'prune'], canonical);
    if (fs.existsSync(wt)) gitOk(['worktree', 'remove', '--force', wt], canonical);
    fs.mkdirSync(path.dirname(wt), { recursive: true });
    git(['worktree', 'add', '--detach', wt, job.headSha], canonical);
  } catch (err: any) {
    return send({ exitCode: null, error: `could not make a worktree: ${String(err?.stderr || err?.message || err).trim().split('\n').pop()}` });
  }

  // Room for the longest secret past the tail's size, so one cut in half at the
  // start is masked whole and then cut away, not left half visible.
  const tail = new TailBuffer(LOG_TAIL_BYTES + Math.max(0, ...secretValues.map((v) => v.length)));
  const tailText = () => maskSecrets(tail.text(), secretValues).slice(-LOG_TAIL_BYTES);
  const started = now();
  const deadline = started + job.job.timeoutSec * 1000;
  const left = () => deadline - now();
  const steps = job.job.steps;
  let container: string | null = null;
  let envPath: string | null = null;
  try {
    if (job.job.image) {
      envPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-ci-')), 'env');
      fs.writeFileSync(envPath, (envFile as { text: string }).text, { mode: 0o600 });
      container = containerName(job.id);
      deps.log(chalk.gray(`  ${job.job.image} in ${container}, ${wt} at ${job.headSha.slice(0, 8)}`));
      tail.push(`▶ Starting ${job.job.image}\n`);
      const up = await deps.exec('docker', dockerRunArgs(container, job.job.image, wt, envPath, deps.limits), { timeoutMs: left(), out: (s) => tail.push(s) });
      if (up.timedOut) return await send({ exitCode: null, timedOut: true, durationMs: now() - started, logTail: tailText() });
      if (up.exitCode !== 0) {
        container = null; // it never started; nothing to remove
        return await send({ exitCode: null, durationMs: now() - started, logTail: tailText(), error: `the container did not start (docker run exit ${up.exitCode}); is ${job.job.image} an image this box can pull?` });
      }
    } else {
      deps.log(chalk.gray(`  ${wt} at ${job.headSha.slice(0, 8)} (shell)`));
      for (const warning of hydrateWorktreeIgnoredFiles(canonical, wt, (relative) => deps.log(chalk.gray(`  cloning ${relative} into the worktree…`)))) deps.log(chalk.gray(`  could not hydrate ${warning}`));
    }

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const label = `Step ${i + 1}/${steps.length}: ${step.name}`;
      tail.push(`\n▶ ${label}\n`);
      deps.log(chalk.gray(`  ${label}`));
      deps.progress(job.id, { step: i + 1, of: steps.length, name: step.name }).catch(() => undefined);
      if (left() <= 0) return await send({ exitCode: null, timedOut: true, durationMs: now() - started, logTail: tailText(), failedStep: { index: i + 1, name: step.name } });
      const r = container
        ? await deps.exec('docker', dockerExecArgs(container, secretNames, step.run), { env: secretNames.length ? { ...deps.env, ...pick(secrets, secretNames) } : undefined, timeoutMs: left(), out: (s) => tail.push(s) })
        : await deps.exec('sh', ['-e', '-c', step.run], { cwd: wt, env: { ...localCheckEnv(deps.env), ...env, ...pick(secrets, secretNames) }, timeoutMs: left(), out: (s) => tail.push(s) });
      if (r.timedOut) return await send({ exitCode: null, timedOut: true, durationMs: now() - started, logTail: tailText(), failedStep: { index: i + 1, name: step.name } });
      if (r.exitCode !== 0) return await send({ exitCode: r.exitCode, durationMs: now() - started, logTail: tailText(), failedStep: { index: i + 1, name: step.name } });
    }
    return await send({ exitCode: 0, durationMs: now() - started, logTail: tailText() });
  } finally {
    if (container) {
      // A container runs as root: hand the files it made back before removing the worktree.
      if (deps.owner) await deps.exec('docker', ['exec', container, 'chown', '-R', deps.owner, '/workspace'], { timeoutMs: 60_000, out: () => undefined }).catch(() => undefined);
      await deps.exec('docker', ['rm', '--force', container], { timeoutMs: 60_000, out: () => undefined }).catch(() => undefined);
    }
    if (envPath) fs.rmSync(path.dirname(envPath), { recursive: true, force: true });
    gitOk(['worktree', 'remove', '--force', wt], canonical);
  }
}

function pick(from: Record<string, string>, names: string[]): Record<string, string> {
  return Object.fromEntries(names.map((n) => [n, from[n]!]));
}

/** The runner's uid:gid on Linux, where a container's root-owned files would outlive the job; undefined elsewhere. */
export function linuxOwner(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'linux' || typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return undefined;
  const uid = process.getuid();
  return uid === 0 ? undefined : `${uid}:${process.getgid()}`;
}
