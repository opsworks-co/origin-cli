// Origin CI on the runner (commands/pipeline-job.ts): one claimed job run at
// the PR's head in a throwaway worktree, against real git repos (a "remote"
// and a checkout that fetches the PR branch from it). Shell jobs run through a
// real shell; container jobs through a recorded `docker` (no Docker needed),
// and the runner sending its capabilities and routing a pipeline job.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  containerName, dockerAvailable, dockerExecArgs, dockerRunArgs, envFileText, maskSecrets, execProgram, jobBaseEnv, jobWorktreePath, readContainerLimits,
  runPipelineJob, runnerCapabilities,
  type ClaimedPipelineJob, type ExecResult, type PipelineJobDeps, type PipelineJobReport,
} from '../commands/pipeline-job.js';
import { reviewRunnerCycle, depsForRunnerMode, type ReviewRunnerDeps, type WatchedCheckout } from '../commands/review-runner.js';
import { runnerServiceArgs } from '../commands/review-runner-service.js';

function g(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

let tmp: string;
let upstream: string;
let checkout: string;
let headSha: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-ci-job-'));
  upstream = path.join(tmp, 'upstream');
  fs.mkdirSync(upstream);
  g(upstream, 'init', '-q', '-b', 'main');
  g(upstream, 'config', 'user.email', 't@t');
  g(upstream, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(upstream, 'a.txt'), 'one\n');
  g(upstream, 'add', '.');
  g(upstream, 'commit', '-q', '-m', 'init');
  checkout = path.join(tmp, 'app');
  g(tmp, 'clone', '-q', upstream, checkout);
  g(upstream, 'checkout', '-q', '-b', 'feat');
  fs.writeFileSync(path.join(upstream, 'marker.txt'), 'from the PR\n');
  g(upstream, 'add', '.');
  g(upstream, 'commit', '-q', '-m', 'pr work');
  headSha = g(upstream, 'rev-parse', 'HEAD');
});
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } });

const job = (over: Partial<ClaimedPipelineJob['job']> = {}, top: Partial<ClaimedPipelineJob> = {}): ClaimedPipelineJob => ({
  kind: 'pipeline', id: 'job00001-aaaa', repoFullName: 'acme/app', prNumber: 7, headBranch: 'feat', headSha, name: 'ci / test',
  job: { name: 'test', image: null, timeoutSec: 60, env: { GREETING: 'hi' }, steps: [{ name: 'one', run: 'true' }], ...over },
  ...top,
});

function deps(over: Partial<PipelineJobDeps> = {}) {
  const reports: PipelineJobReport[] = [];
  const progress: Array<{ step: number; of: number; name: string }> = [];
  const d: PipelineJobDeps = {
    log: () => undefined,
    report: async (_id, data) => { reports.push(data); },
    progress: async (_id, data) => { progress.push(data); },
    exec: execProgram,
    env: process.env,
    limits: {},
    ...over,
  };
  return { d, reports, progress };
}

describe('runPipelineJob on the shell (--ci-shell)', () => {
  it("runs each step at the PR's head with the job's env, reports progress and a pass, and removes the worktree", async () => {
    const { d, reports, progress } = deps();
    const r = await runPipelineJob(job({
      steps: [
        { name: 'read', run: 'cat marker.txt' },
        { name: 'env', run: 'echo "$GREETING $ORIGIN_CI_JOB $CI"; echo made > out.txt' },
        { name: 'carry', run: 'cat out.txt' },
      ],
    }), checkout, d);
    expect(r).toMatchObject({ exitCode: 0 });
    expect(reports).toHaveLength(1);
    expect(reports[0]!.logTail).toContain('from the PR');
    expect(reports[0]!.logTail).toContain('hi test true');
    expect(reports[0]!.logTail).toContain('▶ Step 3/3: carry\nmade');
    expect(progress).toEqual([{ step: 1, of: 3, name: 'read' }, { step: 2, of: 3, name: 'env' }, { step: 3, of: 3, name: 'carry' }]);
    expect(fs.existsSync(jobWorktreePath(checkout, 'job00001-aaaa'))).toBe(false);
  });

  it('stops at the first failing step and names it; sh -e fails a step on its first failing line', async () => {
    const { d, reports } = deps();
    const r = await runPipelineJob(job({
      steps: [{ name: 'ok', run: 'true' }, { name: 'boom', run: 'false\necho should-not-print' }, { name: 'never', run: 'echo never' }],
    }), checkout, d);
    expect(r).toMatchObject({ exitCode: 1, failedStep: { index: 2, name: 'boom' } });
    expect(reports[0]!.logTail).not.toContain('should-not-print');
    expect(reports[0]!.logTail).not.toContain('never');
  });

  it('times the whole job out, not each step', async () => {
    const { d, reports } = deps();
    const r = await runPipelineJob(job({ timeoutSec: 1, steps: [{ name: 'slow', run: 'sleep 5' }] }), checkout, d);
    expect(r).toMatchObject({ exitCode: null, timedOut: true, failedStep: { index: 1, name: 'slow' } });
    expect(reports).toHaveLength(1);
  }, 15_000);

  it("reports what stopped it: a sha the clone can't find, or no steps", async () => {
    const { d, reports } = deps();
    await runPipelineJob(job({}, { headSha: 'f'.repeat(40), headBranch: '' }), checkout, d);
    await runPipelineJob(job({ steps: [] }), checkout, d);
    expect(reports.map((r) => r.error)).toEqual([expect.stringContaining('is not in this clone'), 'the job has no steps']);
  });

  it('gives the job its secrets, a multi-line one too, and masks them in the log tail', async () => {
    const { d, reports } = deps();
    const key = 'line-one-KEY\nline-two-KEY';
    await runPipelineJob(job({
      secrets: { NPM_AUTH: 'fixture-ABCDEF123', DEPLOY_KEY: key, CI: 'not-allowed' },
      steps: [{ name: 'print', run: 'echo "t=$NPM_AUTH"; printf "%s\\n" "$DEPLOY_KEY" | wc -l; echo "$DEPLOY_KEY" | tail -n 1; echo "ci=$CI"' }],
    }), checkout, d);
    const tail = reports[0]!.logTail!;
    expect(tail).toContain('t=***');
    expect(tail).toMatch(/\s2\n/); // the key arrived with its line break
    expect(tail).toContain('\n***\n'); // its second line alone is masked too
    expect(tail).toContain('ci=true'); // a reserved name never overrides Origin's own
    expect(tail).not.toContain('fixture-ABCDEF123');
    expect(tail).not.toContain('line-two-KEY');
  });
});

describe('runPipelineJob in a container', () => {
  /** A recorded docker: `run` and `exec` answer as told; everything is logged. */
  function fakeDocker(answer: (args: string[]) => ExecResult & { out?: string } = () => ({ exitCode: 0, timedOut: false })) {
    const calls: string[][] = [];
    let envFile = '';
    const exec: PipelineJobDeps['exec'] = async (cmd, args, opts) => {
      expect(cmd).toBe('docker');
      calls.push(args);
      const i = args.indexOf('--env-file');
      if (i >= 0) {
        envFile = fs.readFileSync(args[i + 1]!, 'utf8');
        expect(fs.statSync(args[i + 1]!).mode & 0o777).toBe(0o600);
      }
      const a = answer(args);
      if (a.out) opts.out(a.out);
      return a;
    };
    return { exec, calls, envFile: () => envFile };
  }

  it('starts one container with only the worktree mounted, runs each step in it, then removes it', async () => {
    const docker = fakeDocker((args) => (args[0] === 'exec' && args.includes('npm test') ? { exitCode: 0, timedOut: false, out: 'tests ok\n' } : { exitCode: 0, timedOut: false }));
    const { d, reports } = deps({ exec: docker.exec, limits: { cpus: '2', memory: '4g' }, owner: '1000:1000' });
    const r = await runPipelineJob(job({ image: 'node:20-bookworm', steps: [{ name: 'install', run: 'npm ci' }, { name: 'test', run: 'npm test' }] }), checkout, d);
    expect(r).toMatchObject({ exitCode: 0 });
    const [run, ex1, ex2, chown, rm] = docker.calls;
    const name = run![run!.indexOf('--name') + 1]!;
    const wt = jobWorktreePath(checkout, 'job00001-aaaa');
    expect(run).toEqual(expect.arrayContaining(['run', '--detach', '--rm', '--volume', `${wt}:/workspace`, '--workdir', '/workspace', '--cpus', '2', '--memory', '4g', 'node:20-bookworm']));
    expect(run!.filter((a) => a === '--volume')).toHaveLength(1);
    expect(ex1).toEqual(['exec', name, 'sh', '-e', '-c', 'npm ci']);
    expect(ex2).toEqual(['exec', name, 'sh', '-e', '-c', 'npm test']);
    expect(chown).toEqual(['exec', name, 'chown', '-R', '1000:1000', '/workspace']);
    expect(rm).toEqual(['rm', '--force', name]);
    expect(docker.envFile()).toContain('GREETING=hi\n');
    expect(docker.envFile()).toContain(`ORIGIN_CI_SHA=${headSha}\n`);
    expect(reports[0]!.logTail).toContain('tests ok');
    expect(fs.existsSync(wt)).toBe(false);
  });

  it('says plainly when the container does not start, and removes nothing it never made', async () => {
    const docker = fakeDocker((args) => (args[0] === 'run' ? { exitCode: 125, timedOut: false, out: 'pull access denied\n' } : { exitCode: 0, timedOut: false }));
    const { d, reports } = deps({ exec: docker.exec });
    await runPipelineJob(job({ image: 'nope:1' }), checkout, d);
    expect(reports[0]!.error).toContain('the container did not start (docker run exit 125); is nope:1 an image this box can pull?');
    expect(reports[0]!.logTail).toContain('pull access denied');
    expect(docker.calls.map((c) => c[0])).toEqual(['run']);
  });

  it('a failing step fails the job and the container is still removed', async () => {
    const docker = fakeDocker((args) => (args[0] === 'exec' && args.includes('exit 4') ? { exitCode: 4, timedOut: false } : { exitCode: 0, timedOut: false }));
    const { d } = deps({ exec: docker.exec });
    const r = await runPipelineJob(job({ image: 'alpine:3', steps: [{ name: 'bad', run: 'exit 4' }, { name: 'later', run: 'echo x' }] }), checkout, d);
    expect(r).toMatchObject({ exitCode: 4, failedStep: { index: 1, name: 'bad' } });
    expect(docker.calls.map((c) => c[0])).toEqual(['run', 'exec', 'rm']);
  });

  it('passes secrets to each step by name only: the values ride in the docker client env, never the env file', async () => {
    const seen: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const docker = fakeDocker((args) => (args[0] === 'exec' && args.includes('npm publish') ? { exitCode: 1, timedOut: false, out: 'auth failed for fixture-ABCDEF123\n' } : { exitCode: 0, timedOut: false }));
    const exec: PipelineJobDeps['exec'] = async (cmd, args, opts) => { seen.push({ args, env: opts.env }); return docker.exec(cmd, args, opts); };
    const { d, reports } = deps({ exec, env: { PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock' } });
    await runPipelineJob(job({ image: 'node:20', secrets: { NPM_AUTH: 'fixture-ABCDEF123', KEY: 'a\nb-multi-line' }, steps: [{ name: 'pub', run: 'npm publish' }] }), checkout, d);
    const step = seen.find((c) => c.args[0] === 'exec' && c.args.includes('npm publish'))!;
    expect(step.args.slice(0, 5)).toEqual(['exec', '--env', 'NPM_AUTH', '--env', 'KEY']);
    expect(step.args.join(' ')).not.toContain('fixture-ABCDEF123');
    expect(step.env).toMatchObject({ PATH: '/usr/bin', DOCKER_HOST: 'unix:///x.sock', NPM_AUTH: 'fixture-ABCDEF123', KEY: 'a\nb-multi-line' });
    expect(seen.find((c) => c.args[0] === 'run')!.env).toBeUndefined();
    expect(docker.envFile()).not.toContain('fixture-ABCDEF123');
    expect(reports[0]!.logTail).toContain('auth failed for ***');
  });

  it("refuses an env value with a line break, which docker's env file can't carry", async () => {
    const docker = fakeDocker();
    const { d, reports } = deps({ exec: docker.exec });
    await runPipelineJob(job({ image: 'alpine:3', env: { BAD: 'a\nb' } }), checkout, d);
    expect(reports[0]!.error).toContain('BAD has a line break');
    expect(docker.calls).toEqual([]);
  });
});

describe('pure helpers', () => {
  it('masks whole secrets and each line of a multi-line one, longest first; short values stay', () => {
    expect(maskSecrets('k=abcd1234 tail=1234', ['abcd1234'])).toBe('k=*** tail=1234');
    expect(maskSecrets('x\nsecond-line\n', ['first-line\nsecond-line'])).toBe('x\n***\n');
    expect(maskSecrets('a=1 b=xy', ['1', 'xy'])).toBe('a=1 b=xy');
    expect(dockerExecArgs('c1', ['A', 'B'], 'make')).toEqual(['exec', '--env', 'A', '--env', 'B', 'c1', 'sh', '-e', '-c', 'make']);
  });

  it('builds the env, the env file and the run arguments', () => {
    expect(jobBaseEnv(job())).toEqual({ CI: 'true', ORIGIN_CI: '1', ORIGIN_CI_JOB: 'test', ORIGIN_CI_SHA: headSha, ORIGIN_CI_BRANCH: 'feat', ORIGIN_CI_PR: '7' });
    expect(envFileText({ A: '1', B: 'x y' })).toEqual({ text: 'A=1\nB=x y\n' });
    const args = dockerRunArgs('c1', 'node:20', '/w', '/e', {});
    expect(args.slice(-5)).toEqual(['--entrypoint', 'sh', 'node:20', '-c', 'trap "exit 0" TERM; while :; do sleep 3600 & wait $!; done']);
    expect(args).not.toContain('--cpus');
    expect(containerName('job00001-aaaa-bbbb')).toMatch(/^origin-ci-job00001aaaa-[0-9a-f]{6}$/);
  });

  it('reads --ci-cpus and --ci-memory', () => {
    expect(readContainerLimits({ ciCpus: '1.5', ciMemory: '4G' })).toEqual({ limits: { cpus: '1.5', memory: '4g' } });
    expect(readContainerLimits({})).toEqual({ limits: {} });
    expect('error' in readContainerLimits({ ciCpus: 'two' })).toBe(true);
    expect('error' in readContainerLimits({ ciMemory: '4 GB' })).toBe(true);
  });

  it('claims pipeline jobs always, containers with docker, the shell only with --ci-shell', () => {
    expect(runnerCapabilities(true, false)).toEqual(['pipeline', 'docker']);
    expect(runnerCapabilities(false, true)).toEqual(['pipeline', 'shell']);
    expect(runnerCapabilities(false, false)).toEqual(['pipeline']);
    expect(dockerAvailable(() => undefined)).toBe(true);
    expect(dockerAvailable(() => { throw new Error('no daemon'); })).toBe(false);
  });

  it('passes the CI flags to the installed service', () => {
    expect(runnerServiceArgs({ ciShell: true, ciCpus: '2', ciMemory: '4g' }, '/x')).toEqual(['review', 'runner', '--ci-shell', '--ci-cpus', '2', '--ci-memory', '4g']);
  });
});

describe('the runner loop', () => {
  const watched: WatchedCheckout[] = [];
  const base = (over: Partial<ReviewRunnerDeps>): ReviewRunnerDeps => ({
    cwd: '/', machineId: 'box', log: () => undefined,
    claim: async () => ({ run: null }), runReview: async () => ({ ok: true } as any),
    discover: () => [], sleep: async () => undefined, version: () => '0', exit: () => undefined,
    ...over,
  } as ReviewRunnerDeps);

  it('sends its capabilities and hands a pipeline job to the pipeline runner', async () => {
    watched.splice(0, watched.length, { fullName: 'acme/app', path: checkout } as WatchedCheckout);
    const sent: any[] = [];
    const ran: string[] = [];
    const d = base({
      capabilities: ['pipeline', 'docker'],
      claimLocal: async (data) => { sent.push(data); return { check: job() }; },
      runLocal: async () => { throw new Error('not a local check'); },
      runPipeline: async (j, cwd) => { ran.push(`${j.id}@${cwd}`); return { exitCode: 0 }; },
    });
    expect(await reviewRunnerCycle(watched, d)).toBe('ran');
    expect(sent[0]).toMatchObject({ machineId: 'box', capabilities: ['pipeline', 'docker'] });
    expect(ran).toEqual([`job00001-aaaa@${checkout}`]);
  });

  it('--no-local-ci drops pipeline jobs too', () => {
    const d = base({ claimLocal: async () => ({ check: null }), runLocal: async () => ({ exitCode: 0 }), runPipeline: async () => ({ exitCode: 0 }), capabilities: ['pipeline'] });
    const out = depsForRunnerMode({ localCi: false }, d);
    if ('error' in out) throw new Error(out.error);
    expect(out.deps.claimLocal).toBeUndefined();
    expect(out.deps.runPipeline).toBeUndefined();
    expect(out.deps.capabilities).toBeUndefined();
  });
});
