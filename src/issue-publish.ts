// After a Start run: push the issue's branch and open its pull request.
//
// An agent started from an issue commits on the issue's branch and stops
// there. None of them pushes, so the fix sat on one machine and the issue
// waited in "in progress" for a merge nobody could make (e31db5e2,
// 2026-10-13: Codex committed bd01843 in its worktree; the branch was never
// pushed). When the agent exits cleanly, Origin pushes the branch and, on
// GitHub, opens the pull request through `gh` — or finds the one already
// open. It never merges and never force-pushes.
import { execFileSync } from 'child_process';

export interface PublishInput {
  /** The run's checkout (its worktree, or the repo it ran in). */
  cwd: string;
  branch: string;
  shortId: string;
  title: string;
  agent: string;
  /** A review fix: the pull request the branch already belongs to. */
  pullRequest?: number | null;
  /** The GitHub / GitLab issue it came from: a GitHub one gets `Fixes #N`. */
  hostIssue?: { provider: 'github' | 'gitlab'; number: number } | null;
  /**
   * A machine runner's run: Origin's own short-lived token for this one
   * GitHub repository, or the connection's runner bot (its login and the
   * host it is for) on any host (apps/api services/issue-run-push-token.ts).
   * Used when the machine's own git or gh access cannot deliver the work,
   * held in memory only and passed to git and gh through their environment.
   */
  pushToken?: string | PushCredential | null;
}

/** The runner bot's credential for one host. */
export interface PushCredential {
  token: string;
  /** The bot account git signs in as; GitHub takes any name with a token. */
  username?: string;
  /** The host it is for; none means github.com. */
  host?: string;
}

export type PublishResult =
  | { kind: 'skipped'; reason: string }
  | { kind: 'pushed'; note: string; hostPr?: HostPrRequest }
  | { kind: 'pr'; url: string; created: boolean };

export interface Exec {
  (cmd: string, args: string[], cwd: string, timeoutMs?: number, env?: Record<string, string>): { ok: boolean; stdout: string; stderr: string };
}

const defaultExec: Exec = (cmd, args, cwd, timeoutMs = 60_000, env = {}) => {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd, encoding: 'utf-8', windowsHide: true, timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Never stop to ask: nobody is at a background run's terminal.
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', ...env },
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err: any) {
    return { ok: false, stdout: String(err?.stdout ?? '').trim(), stderr: String(err?.stderr ?? err?.message ?? '').trim() };
  }
};

/** `owner/repo` of a github.com remote URL, else null. Pure. */
export function githubRepoOf(url: string): string | null {
  const m = url.trim().match(/github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * The environment that makes one `git push` to github.com use `token`: an
 * auth header for that host and no credential helper, set through git's
 * config-from-environment so the token is in no argument list (`ps` shows
 * those) and in no file. Pure.
 */
export function tokenPushEnv(token: string, host = 'github.com', username = 'x-access-token'): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`${username}:${token}`).toString('base64')}`,
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: '',
  };
}

/**
 * The https URL of a remote and its host: an https remote as it is, an ssh one
 * (`git@host:group/name.git`, `ssh://git@host/group/name.git`) at the same
 * path over https. Null for anything else (a local path, plain http). Pure.
 */
export function httpsRemoteOf(url: string): { host: string; url: string } | null {
  const u = url.trim();
  let host = '';
  let path = '';
  let m = /^https:\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(u);
  if (m) { host = m[1]; path = m[2]; }
  else if ((m = /^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(u))) { host = m[1]; path = m[2]; }
  else if ((m = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+)$/.exec(u))) { host = m[1]; path = m[2]; }
  else return null;
  path = path.replace(/\/+$/, '');
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host) || !/^[A-Za-z0-9._~\-/]+$/.test(path) || path.split('/').includes('..')) return null;
  return { host: host.toLowerCase(), url: `https://${host.toLowerCase()}/${path}` };
}

function lastLine(s: string): string {
  return s.split('\n').map((l) => l.trim()).filter(Boolean).pop() || 'no output';
}

/**
 * Why `git push` failed, from its stderr: the lines git or the host marked
 * (`ERROR:`, `remote:`, `fatal:`, ` ! [rejected]`), not the last line. A push
 * with no access ends "…and the repository exists.", which named nothing on
 * thirteen runs (2026-11-17). Pure.
 */
export function pushFailure(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const marked = lines.filter((l) => /^(error|fatal|remote):|^! \[/i.test(l));
  return (marked.length ? marked.slice(0, 2).join(' ') : lines.pop() || 'no output').slice(0, 300);
}

/** The pull request's body. Pure. */
export function pullRequestBody(input: PublishInput, commits: string[]): string {
  const lines: string[] = [];
  if (input.hostIssue?.provider === 'github') lines.push(`Fixes #${input.hostIssue.number}`, '');
  lines.push(`Origin issue \`${input.shortId}\`: ${input.title}`, '');
  if (commits.length) lines.push('Commits:', ...commits.map((c) => `- ${c}`), '');
  lines.push(`Opened by Origin after a ${input.agent} run started from the issue. Review it before merging.`);
  return lines.join('\n');
}

/** Push the run's branch and open (or find) its pull request. Never throws. */
export function publishIssueBranch(input: PublishInput, exec: Exec = defaultExec): PublishResult {
  try {
    const git = (args: string[], timeoutMs?: number) => exec('git', args, input.cwd, timeoutMs);

    const head = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!head.ok) return { kind: 'skipped', reason: 'not a git checkout' };
    if (head.stdout !== input.branch) return { kind: 'skipped', reason: `the checkout is on ${head.stdout}, not ${input.branch}` };
    const remote = git(['remote', 'get-url', 'origin']);
    if (!remote.ok || !remote.stdout) return { kind: 'skipped', reason: 'the repo has no origin remote' };

    // The default branch, as the remote names it.
    let baseName = '';
    const sym = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
    if (sym.ok && sym.stdout) baseName = sym.stdout.replace(/^origin\//, '');
    if (!baseName) baseName = ['main', 'master'].find((b) => git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]).ok) || '';
    if (!baseName) return { kind: 'skipped', reason: 'could not tell the default branch' };
    if (baseName === input.branch) return { kind: 'skipped', reason: `${input.branch} is the default branch` };

    const log = git(['log', '--format=%s (%h)', `origin/${baseName}..HEAD`]);
    const commits = log.ok && log.stdout ? log.stdout.split('\n').filter(Boolean) : [];
    if (commits.length === 0) return { kind: 'skipped', reason: `no commits on ${input.branch} beyond ${baseName}` };
    // An agent that found the work already done may still commit, empty, to
    // say so ("chore: close TODO 701d099a"): five such PRs changed no file on
    // 2026-10-29. The issue closes from the session either way.
    const changed = git(['diff', '--name-only', `origin/${baseName}...HEAD`]);
    if (changed.ok && !changed.stdout) return { kind: 'skipped', reason: `the commits on ${input.branch} change no files` };

    const repo = githubRepoOf(remote.stdout);
    // Origin's credential: the machine's own access goes first (the work then
    // lands as the person signed in there), the credential when that cannot
    // do it. On GitHub gh uses it too once the push needed it; on another host
    // only the runner bot's credential for exactly that host is used.
    const cred: PushCredential | null = typeof input.pushToken === 'string'
      ? { token: input.pushToken }
      : input.pushToken && typeof input.pushToken.token === 'string' && input.pushToken.token ? input.pushToken : null;
    const credHost = (cred?.host || 'github.com').toLowerCase();
    const httpsRemote = repo ? null : httpsRemoteOf(remote.stdout);
    const token = repo && cred && credHost === 'github.com' ? cred.token : null;
    const hostPush = !repo && cred?.host && httpsRemote && httpsRemote.host === credHost ? { url: httpsRemote.url, env: tokenPushEnv(cred.token, credHost, cred.username || 'x-access-token') } : null;
    let tokenOnly = false;
    const gh = (args: string[]) => {
      if (!tokenOnly) {
        const own = exec('gh', args, input.cwd);
        if (own.ok || !token) return own;
      }
      return exec('gh', args, input.cwd, undefined, { GH_TOKEN: token!, GITHUB_TOKEN: token! });
    };

    // The branch's pull request may already be merged: the agent's own
    // release script merged #2855 a minute into the run, and when the run
    // ended a squash merge left its commit "beyond main", so a second PR
    // (#2856) reopened the same commit (2026-11-01). Nothing past the merged
    // head means nothing to publish — and no push to revive a deleted branch.
    const headSha = git(['rev-parse', 'HEAD']).stdout;
    if (repo && !input.pullRequest) {
      const merged = gh(['pr', 'list', '--repo', repo, '--head', input.branch, '--state', 'merged', '--json', 'headRefOid', '--jq', '.[].headRefOid']);
      const oids = merged.ok ? merged.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
      if (oids.some((oid) => oid === headSha || git(['merge-base', '--is-ancestor', 'HEAD', oid]).ok)) {
        return { kind: 'skipped', reason: `${input.branch} has nothing beyond its merged pull request` };
      }
    }

    // A push can land and still report a failure: on rct-1 (2026-11-23) the
    // machine's push was cut off with no output while RhodeCode was still
    // taking it, the token push then failed "failed to push some refs", and
    // the run opened no pull request for a branch that was on the host at
    // the run's commit. So a failed push asks the host where the branch is.
    const landed = (url: string, env?: Record<string, string>) => {
      const r = exec('git', ['ls-remote', url, `refs/heads/${input.branch}`], input.cwd, 60_000, env);
      return r.ok && !!headSha && r.stdout.split(/\s+/)[0] === headSha;
    };
    const tokenUrl = token ? `https://github.com/${repo}.git` : hostPush?.url ?? null;
    const tokenEnv = token ? tokenPushEnv(token, 'github.com', cred?.username || 'x-access-token') : hostPush?.env;

    const push = git(['push', '-u', 'origin', input.branch], 120_000);
    if (!push.ok) {
      if (!tokenUrl) {
        if (!landed('origin')) return { kind: 'skipped', reason: `git push failed: ${pushFailure(push.stderr)}` };
      } else {
        const viaToken = exec('git', ['push', tokenUrl, `HEAD:refs/heads/${input.branch}`], input.cwd, 120_000, tokenEnv);
        if (!viaToken.ok && !landed(tokenUrl, tokenEnv) && !landed('origin')) {
          return { kind: 'skipped', reason: `git push failed: ${pushFailure(push.stderr)} — and with Origin's token: ${pushFailure(viaToken.stderr)}` };
        }
        tokenOnly = true;
      }
      // A push to a URL moves no tracking ref: say where the branch is now.
      git(['update-ref', `refs/remotes/origin/${input.branch}`, 'HEAD']);
      git(['branch', `--set-upstream-to=origin/${input.branch}`]);
    }

    if (input.pullRequest) return { kind: 'pushed', note: `pushed ${input.branch}; pull request #${input.pullRequest} updates` };

    const title = commits.length === 1
      ? commits[0].replace(/ \([0-9a-f]+\)$/, '')
      : `${input.title.replace(/\s+/g, ' ').trim().slice(0, 200)} (${input.shortId})`;
    // GitLab and RhodeCode: the branch is up; Origin opens the pull request
    // with the workspace's connection (openHostPullRequest), so the box needs
    // no host API token.
    if (!repo) {
      return {
        kind: 'pushed', note: `pushed ${input.branch}; not a GitHub repo, so open its pull request by hand`,
        hostPr: { head: input.branch, base: baseName, title, body: pullRequestBody(input, commits) },
      };
    }

    const open = gh(['pr', 'list', '--repo', repo, '--head', input.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // empty']);
    if (!open.ok) return { kind: 'pushed', note: `pushed ${input.branch}; gh is missing or not signed in, so open its pull request by hand` };
    if (open.stdout) return { kind: 'pr', url: open.stdout, created: false };

    const created = gh(['pr', 'create', '--repo', repo, '--base', baseName, '--head', input.branch, '--title', title, '--body', pullRequestBody(input, commits)]);
    const url = created.stdout.split('\n').map((l) => l.trim()).find((l) => /^https?:\/\//.test(l));
    if (!created.ok || !url) return { kind: 'pushed', note: `pushed ${input.branch}; gh pr create failed: ${lastLine(created.stderr || created.stdout)}` };
    return { kind: 'pr', url, created: true };
  } catch (err: any) {
    return { kind: 'skipped', reason: err?.message || String(err) };
  }
}

/** A pull request Origin should open on the repo's host (GitLab, RhodeCode) for a pushed branch. */
export interface HostPrRequest {
  head: string;
  base: string;
  title: string;
  body: string;
}

export interface HostPrDeps {
  /** GET /api/repos/:id/pull-requests/draft — says whether the branch already has an open PR. */
  draft: (repoId: string, head: string) => Promise<{ existingPr?: { url?: string | null } | null }>;
  /** POST /api/repos/:id/pull-requests — Origin opens it with the workspace's connection. */
  open: (repoId: string, req: HostPrRequest & { draft: boolean }) => Promise<{ url?: string | null }>;
}

/**
 * After a GitLab or RhodeCode push: the branch's open pull request, or one
 * Origin opens with the workspace's connection. Never throws: a refusal turns
 * into a "pushed; open it by hand" result that says why.
 */
export async function openHostPullRequest(repoId: string | null | undefined, result: PublishResult, deps: HostPrDeps): Promise<PublishResult> {
  if (result.kind !== 'pushed' || !result.hostPr) return result;
  const req = result.hostPr;
  if (!repoId) return { kind: 'pushed', note: result.note };
  try {
    const existing = await deps.draft(repoId, req.head).catch(() => null);
    if (existing?.existingPr?.url) return { kind: 'pr', url: existing.existingPr.url, created: false };
    const opened = await deps.open(repoId, { ...req, draft: false });
    if (opened?.url) return { kind: 'pr', url: opened.url, created: true };
    return { kind: 'pushed', note: `pushed ${req.head}; Origin opened no pull request, so open it by hand` };
  } catch (err: any) {
    const why = String(err?.message || err).split('\n')[0].slice(0, 200);
    return { kind: 'pushed', note: `pushed ${req.head}; Origin could not open its pull request (${why}), so open it by hand` };
  }
}

/** One line for the run's log and the issue's Start dialog. Pure. */
export function describePublish(r: PublishResult): string {
  if (r.kind === 'pr') return `${r.created ? 'Opened' : 'Pushed to'} pull request ${r.url}`;
  if (r.kind === 'pushed') return r.note.charAt(0).toUpperCase() + r.note.slice(1);
  return `Did not push: ${r.reason}`;
}
