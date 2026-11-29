// A runner reads a GitHub repo with Origin's access when it has none of its own.
//
// "Add a host" is one command on a fresh box. Its clones used the box's own
// git access, so a box with no GitHub login cloned nothing and someone had to
// go sign it in. Now a clone that fails is tried once more over https with a
// credential helper that asks Origin for a token (apps/api
// services/runner-git-token.ts): that one repository, read-only, gone within
// the hour. The helper is written into the clone's own config, so every later
// fetch asks again and nothing lasting is stored. The machine's other repos,
// and its global git config, are not touched.
//
// A repo at another https host (a RhodeCode server the workspace connected)
// is retried the same way at its own URL: Origin answers with that
// connection's login and token when the runner's owner administers the
// workspace, and with nothing otherwise.
//
// The machine's own access always goes first: a box that can already clone
// keeps doing it exactly as before.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { githubRepoOf } from './issue-publish.js';
import { throughLiveInstall } from './live-install-path.js';

export const RUNNER_CREDENTIAL_COMMAND = 'runner-git-credential';

type Git = (args: string[], cwd?: string) => { status: number; stderr: string };

/** Single-quote a word for POSIX sh (git runs `!` helpers with sh, also in Git for Windows). */
function shQuote(p: string): string {
  return `'${p.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`;
}

function helperParts(): { node: string; entry: string } {
  const here = throughLiveInstall(path.dirname(fileURLToPath(import.meta.url)));
  const entry = path.join(here, 'index.js');
  return { node: process.execPath, entry: fs.existsSync(entry) ? path.resolve(entry) : path.resolve(process.argv[1] || entry) };
}

/** The helper line git runs: this CLI's own hidden command. */
export function runnerHelperCommand(parts: { node: string; entry: string } = helperParts()): string {
  return `!${shQuote(parts.node)} ${shQuote(parts.entry)} ${RUNNER_CREDENTIAL_COMMAND}`;
}

/**
 * `git clone` options that make the new checkout ask Origin for its GitHub
 * credentials: an empty entry first, so no keychain helper answers before it
 * or stores the short-lived token after, then Origin's helper, and the path,
 * so the helper knows which repository is asked for. `clone -c` writes them
 * into the clone's own config. Pure.
 */
export function originAccessCloneArgs(helper: string = runnerHelperCommand()): string[] {
  return ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, '-c', 'credential.useHttpPath=true'];
}

function complaint(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] || 'unknown error';
}

/**
 * Clone `url` into `target`: with the machine's own access, and when that
 * fails for a GitHub repo, over https with Origin's. `viaOrigin` says which
 * one worked. On failure `stderr` carries both complaints.
 */
export function cloneWithOriginAccess(git: Git, url: string, target: string, helper?: string): { status: number; stderr: string; viaOrigin: boolean } {
  const own = git(['clone', '--quiet', url, target]);
  if (own.status === 0) return { ...own, viaOrigin: false };
  const repo = githubRepoOf(url);
  const retryUrl = repo ? `https://github.com/${repo}.git` : /^https:\/\//i.test(url) ? url : null;
  if (!retryUrl) return { ...own, viaOrigin: false };
  const viaOrigin = git(['clone', '--quiet', ...originAccessCloneArgs(helper), retryUrl, target]);
  if (viaOrigin.status === 0) return { status: 0, stderr: '', viaOrigin: true };
  const first = complaint(own.stderr);
  const second = complaint(viaOrigin.stderr);
  // On another host Origin may have had nothing to give, so git said the same thing twice.
  return { status: viaOrigin.status, stderr: !repo && first === second ? first : `${first} — and with Origin's access: ${second}`, viaOrigin: false };
}

/** What git sends a credential helper on stdin, as fields. Pure. */
export function credentialFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line === '') { if (Object.keys(fields).length) break; continue; }
    const eq = line.indexOf('=');
    if (eq > 0) fields[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return fields;
}

/** The `owner/name` a request is for: https to github.com with a repo path, else null. Pure. */
export function repoAskedFor(fields: Record<string, string>): string | null {
  if (fields.protocol !== 'https' || (fields.host || '').toLowerCase() !== 'github.com') return null;
  const m = /^\/?([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(fields.path || '');
  return m ? `${m[1]}/${m[2]}` : null;
}

/** The host and repo path a request to another https host is for, else null. Pure. */
export function hostRepoAskedFor(fields: Record<string, string>): { host: string; repo: string } | null {
  const host = (fields.host || '').toLowerCase();
  if (fields.protocol !== 'https' || !/^[a-z0-9][a-z0-9.-]*(:\d{1,5})?$/.test(host) || host === 'github.com') return null;
  const p = (fields.path || '').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/.test(p)) return null;
  return { host, repo: p };
}

export interface RunnerCredentialIo {
  stdin: string;
  out: (s: string) => void;
  /**
   * What Origin gives to read `repo`: a GitHub repo's token, or with `host`
   * (another https server) that connection's login and token. Null: nothing.
   */
  token: (repo: string, host?: string) => Promise<string | { token: string; username?: string } | null>;
}

const oneLine = (v: unknown): v is string => typeof v === 'string' && v !== '' && !/[\r\n\0]/.test(v);

/**
 * `origin runner-git-credential <get|store|erase>`. stdout is git's input, so
 * it holds only the answer; every non-answer leaves it empty, which git reads
 * as "no answer". `store` and `erase` do nothing: the token is never kept.
 */
export async function runnerGitCredential(action: string, io: RunnerCredentialIo): Promise<void> {
  if (action !== 'get') return;
  const fields = credentialFields(io.stdin);
  const repo = repoAskedFor(fields);
  const other = repo ? null : hostRepoAskedFor(fields);
  if (!repo && !other) return;
  let answer: string | { token: string; username?: string } | null = null;
  try { answer = repo ? await io.token(repo) : await io.token(other!.repo, other!.host); } catch { return; }
  const token = typeof answer === 'string' ? answer : answer?.token;
  // Another server signs in as a real account, so its answer must name one.
  const username = typeof answer === 'string' || repo ? 'x-access-token' : answer?.username;
  if (!oneLine(token) || !oneLine(username)) return;
  io.out(`username=${username}\npassword=${token}\n`);
}
