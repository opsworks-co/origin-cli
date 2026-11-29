// Settings → Runners → "Add repos" on the runner's side.
//
// The server's hello answer lists repos someone asked this runner to add
// (`clone: [{ name, url }]`, apps/api services/runner-add-repos.ts). The
// runner clones each with this machine's own git access — and a GitHub repo
// the machine cannot read, with Origin's short-lived read token
// (runner-git-access.ts) — into ~/origin-runner/<path on the host>, the same
// place `origin review runner setup` puts them, starts watching it at once,
// and remembers it in ~/.origin/runner-added-repos.json so a restart (or the
// background service, which runs with a fixed --repo list) keeps it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runDetailed } from '../utils/exec.js';
import { cloneTarget } from './review-runner-setup.js';
import { cloneWithOriginAccess } from '../runner-git-access.js';

/** One repo the dashboard asked for. */
export interface AskedRepo {
  name: string;
  url: string;
}

/** One clone that failed, as the next hello reports it. */
export interface CloneError {
  name: string;
  error: string;
}

export interface AddReposDeps {
  /** Where clones land (~/origin-runner). */
  dir: string;
  isCheckout: (dir: string) => boolean;
  mkdirp: (dir: string) => void;
  /** git with these args; never prompts. */
  git: (args: string[], cwd?: string) => { status: number; stderr: string };
  /** The checkout at `dir` as the runner watches it, or null when it names no `owner/name`. */
  describe: (dir: string) => { path: string; fullName: string; names?: string[] } | null;
  /** Keeps `dir` across restarts. */
  remember: (dir: string) => void;
  log: (line: string) => void;
}

/**
 * What went wrong, from git's stderr: the lines up to its first `fatal:` or
 * `error:` — "git@github.com: Permission denied (publickey). fatal: Could not
 * read from remote repository." — not the "make sure you have the correct
 * access rights" boilerplate after it. Pure.
 */
export function gitComplaint(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/^Cloning into /.test(l));
  const i = lines.findIndex((l) => /^(fatal|error):/i.test(l));
  const picked = i >= 0 ? lines.slice(Math.max(0, i - 1), i + 1) : lines.slice(-1);
  return (picked.join(' ') || 'unknown error').slice(0, 300);
}

/**
 * Clones (or, when the folder is already a checkout, fetches) each asked-for
 * repo the runner does not watch yet. The checkout it returns goes by the
 * server's name too, so the next hello reports exactly the name the server
 * waits for.
 */
export function cloneAskedRepos(
  asked: AskedRepo[],
  watching: Set<string>,
  deps: AddReposDeps,
): { added: Array<{ path: string; fullName: string; names: string[] }>; errors: CloneError[] } {
  const added: Array<{ path: string; fullName: string; names: string[] }> = [];
  const errors: CloneError[] = [];
  for (const a of asked) {
    if (watching.has(a.name.toLowerCase())) continue;
    const target = cloneTarget(a.url, deps.dir);
    if (!target) { errors.push({ name: a.name, error: `Not a git URL this runner can clone: ${a.url}` }); continue; }
    if (deps.isCheckout(target)) {
      const r = deps.git(['fetch', '--quiet', 'origin'], target);
      if (r.status !== 0) deps.log(`  ! ${target} is already here, but fetching failed: ${gitComplaint(r.stderr)}`);
    } else {
      deps.mkdirp(path.dirname(target));
      deps.log(`  Settings → Runners asked for ${a.name}: cloning into ${target}`);
      const r = cloneWithOriginAccess(deps.git, a.url, target);
      if (r.status !== 0) {
        const error = gitComplaint(r.stderr);
        deps.log(`  ✗ ${a.name}: ${error}`);
        errors.push({ name: a.name, error });
        continue;
      }
    }
    const c = deps.describe(target);
    if (!c) { errors.push({ name: a.name, error: `${target} has no origin remote naming the repo` }); continue; }
    const names = [...new Set([...(c.names ?? [c.fullName]), a.name])];
    deps.remember(c.path);
    deps.log(`  ✓ now watching ${a.name}  ${c.path}`);
    added.push({ path: c.path, fullName: c.fullName, names });
    for (const n of names) watching.add(n.toLowerCase());
  }
  return { added, errors };
}

const addedFile = () => path.join(os.homedir(), '.origin', 'runner-added-repos.json');

/** The checkouts Add repos cloned before, that still exist. */
export function rememberedRepos(file = addedFile()): string[] {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string' && fs.existsSync(p)) : [];
  } catch {
    return [];
  }
}

export function rememberRepo(dir: string, file = addedFile()): void {
  const list = rememberedRepos(file);
  if (list.includes(dir)) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...list, dir], null, 2));
  } catch { /* watching it still works until a restart */ }
}

/** The real thing: git that never prompts, clones in ~/origin-runner. */
export function defaultAddReposDeps(describe: AddReposDeps['describe'], log: (line: string) => void): AddReposDeps {
  const noPrompt = { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes' };
  return {
    dir: path.join(os.homedir(), 'origin-runner'),
    isCheckout: (dir) => fs.existsSync(path.join(dir, '.git')),
    mkdirp: (dir) => fs.mkdirSync(dir, { recursive: true }),
    git: (args, cwd) => {
      const r = runDetailed('git', args, { cwd, timeoutMs: 15 * 60_000, env: noPrompt });
      return { status: r.status, stderr: r.stderr };
    },
    describe,
    remember: (dir) => rememberRepo(dir),
    log,
  };
}
