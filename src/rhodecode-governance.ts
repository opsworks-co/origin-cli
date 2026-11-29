/**
 * Is a remote a RhodeCode repository that governs prompts? (OR-108, D1)
 *
 * In a governed repository prompts are read only through RhodeCode's prompt
 * grant (OR-17), so Origin keeps every prompt-bearing git payload out of it:
 * the legacy note's prompts and edits (git-notes.ts), the origin-sessions
 * branch (prompt-privacy.ts sessionBranchPushTarget) and old note history
 * (the push guard and `origin notes scrub`).
 *
 * Only the server knows which hosts are governed
 * (GET /api/mcp/rhodecode-governance). Its answer is cached in
 * ~/.origin/rhodecode-governance.json, refreshed in the background from hooks
 * that already talk to the API (session start, pre-push) — never from the
 * `git commit` hot path, where the check is one small file read.
 *
 *   - Latch: a host that was ever governed stays governed on this machine
 *     (the mirror of the server's `Repo.rhodeCodeGovernedAt`). A lost trust,
 *     an error or going offline never brings prompts back into the notes.
 *   - Override: `.origin.json` `"rhodecodeGoverned": true` turns the mode on
 *     without the network. There is no way to turn it off locally.
 *   - No cache, no override (offline, never logged in): not governed, and
 *     the ordinary metadata-only defaults apply; the RhodeCode plugin rejects
 *     the origin-sessions branch on its side.
 *
 * Hosts are compared by host name only (lowercase, no port): one RhodeCode
 * serves HTTPS and SSH (`ssh://…:3022`) on different ports, and a false
 * "governed" only withholds prompts from git, which is the safe side.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

export const GOVERNANCE_CACHE_FILE = 'rhodecode-governance.json';
/** How long a fetched answer is fresh; after that a hook refreshes it in the background. */
export const GOVERNANCE_TTL_MS = 60 * 60 * 1000;

export interface GovernanceCache {
  /** When the server last answered (ISO). */
  fetchedAt?: string;
  /** Hosts the server listed in its last answer. */
  hosts: string[];
  /** Every host ever listed: the local one-way latch. */
  latched: string[];
}

function cachePath(): string {
  return path.join(os.homedir(), '.origin', GOVERNANCE_CACHE_FILE);
}

/**
 * The host name of a server entry (`host`, `host:port`, `[v6]:port`),
 * lowercase, without the port or a trailing dot; '' when there is none.
 */
export function normalizeHost(entry: unknown): string {
  if (typeof entry !== 'string') return '';
  let h = entry.trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 1 ? h.slice(1, end) : '';
  }
  const colon = h.indexOf(':');
  // A bare IPv6 address has several colons and no port.
  if (colon >= 0 && h.indexOf(':', colon + 1) < 0) h = h.slice(0, colon);
  return h.replace(/\.+$/, '');
}

/**
 * The host name a git remote URL points at, or null for a local path or
 * anything that is not a network remote. Covers `ssh://user@host:port/p`,
 * `https://user:pw@Host/p`, `git://`, and scp form `user@host:path`.
 */
export function remoteHost(url: string | null | undefined): string | null {
  const u = (url || '').trim();
  if (!u) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(u);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s === 'file') return null;
    try {
      const host = normalizeHost(new URL(u).hostname);
      return host || null;
    } catch {
      return null;
    }
  }
  // scp form: [user@]host:path — the host has no slash, and a one-letter
  // "host" is a Windows drive (C:\repo, C:/repo).
  const scp = /^(?:[^@/\\]+@)?(\[[^\]]+\]|[^:/\\]+):(?!\/\/)/.exec(u);
  if (!scp || scp[1].length < 2) return null;
  const host = normalizeHost(scp[1]);
  return host || null;
}

export function readGovernanceCache(): GovernanceCache | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath(), 'utf-8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const list = (v: unknown) => (Array.isArray(v) ? v.map(normalizeHost).filter(Boolean) : []);
    return {
      fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : undefined,
      hosts: list(raw.hosts),
      latched: list(raw.latched),
    };
  } catch {
    return null;
  }
}

/**
 * Store a server answer. The latch only grows: every host the server ever
 * listed stays governed here, whatever later answers say.
 */
export function recordGovernanceAnswer(hosts: unknown, now: Date = new Date()): GovernanceCache {
  const prev = readGovernanceCache();
  const fresh = Array.isArray(hosts) ? [...new Set(hosts.map(normalizeHost).filter(Boolean))].sort() : [];
  const latched = [...new Set([...(prev?.latched ?? []), ...(prev?.hosts ?? []), ...fresh])].sort();
  const next: GovernanceCache = { fetchedAt: now.toISOString(), hosts: fresh, latched };
  const file = cachePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return next;
}

/** Every host this machine treats as governed: the last answer plus the latch. */
export function governedHosts(): Set<string> {
  const c = readGovernanceCache();
  return new Set([...(c?.hosts ?? []), ...(c?.latched ?? [])]);
}

export function governanceCacheIsFresh(now: number = Date.now()): boolean {
  const t = Date.parse(readGovernanceCache()?.fetchedAt ?? '');
  return Number.isFinite(t) && now - t >= 0 && now - t < GOVERNANCE_TTL_MS;
}

/** `.origin.json` `"rhodecodeGoverned": true`; anything else is no override. */
export function repoGovernanceOverride(repoPath: string): boolean {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(repoPath, '.origin.json'), 'utf-8'));
    return !!cfg && typeof cfg === 'object' && !Array.isArray(cfg) && cfg.rhodecodeGoverned === true;
  } catch {
    return false;
  }
}

/**
 * Every URL the repo's remotes fetch from or push to (`remote.<name>.url` and
 * `.pushurl`), in one `git config` call. A repo is governed when ANY of them
 * is a governed host: with GitHub as `origin` and RhodeCode as a second
 * remote, the notes and the session branch must still carry no prompts, or
 * they would reach the mirror.
 */
function configuredRemoteUrls(repoPath: string): string[] {
  try {
    const out = execFileSync('git', ['config', '--get-regexp', '^remote\\..*\\.(url|pushurl)$'], {
      cwd: repoPath, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, windowsHide: true,
    });
    return out.split('\n').map((line) => line.slice(line.indexOf(' ') + 1).trim()).filter((u, i, a) => u && a.indexOf(u) === i);
  } catch {
    return []; // no remotes (git exits 1) or not a repo
  }
}

/** Resolve a remote NAME of the repo to its URL; anything else is taken as a URL. */
export function resolveRemoteUrl(repoPath: string, remoteOrUrl: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remoteOrUrl)) {
    try {
      const url = execFileSync('git', ['remote', 'get-url', remoteOrUrl], {
        cwd: repoPath, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000, windowsHide: true,
      }).trim();
      if (url) return url;
    } catch { /* not a remote name: a path or URL */ }
  }
  return remoteOrUrl;
}

export type GovernanceSource = 'override' | 'host';

/**
 * Why `repoPath` is governed, or null when it is not. With `remoteUrl` only
 * that URL is judged (a push to one destination); without it the repo is
 * governed when any configured remote points at a governed host.
 */
export function governanceOf(repoPath: string, remoteUrl?: string | null): { source: GovernanceSource; host?: string } | null {
  if (repoGovernanceOverride(repoPath)) return { source: 'override' };
  const hosts = governedHosts();
  if (hosts.size === 0) return null;
  const urls = remoteUrl === undefined ? configuredRemoteUrls(repoPath) : [remoteUrl];
  for (const url of urls) {
    const host = remoteHost(url);
    if (host && hosts.has(host)) return { source: 'host', host };
  }
  return null;
}

/** Is this repo (any of its remotes, or just `remoteUrl`) RhodeCode-governed? Never throws. */
export function isGovernedRemote(repoPath: string, remoteUrl?: string | null): boolean {
  try {
    return governanceOf(repoPath, remoteUrl) !== null;
  } catch {
    return false;
  }
}

/**
 * Refresh the cache from the server when it is stale (or `force`). Bounded by
 * `timeoutMs`; any failure keeps the cache — and the latch — as it was.
 * Returns whether a fresh answer was stored.
 */
export async function refreshRhodeCodeGovernance(opts: {
  fetchHosts: (timeoutMs: number) => Promise<unknown>;
  timeoutMs?: number;
  force?: boolean;
}): Promise<boolean> {
  try {
    if (!opts.force && governanceCacheIsFresh()) return false;
    const res = await opts.fetchHosts(opts.timeoutMs ?? 2_000) as { hosts?: unknown } | null;
    if (!res || !Array.isArray(res.hosts)) return false;
    recordGovernanceAnswer(res.hosts);
    return true;
  } catch {
    return false;
  }
}

/**
 * The one line `origin status` / `origin doctor` print for a governed repo:
 * why its notes carry no prompts, and which opt-ins that overrides. null when
 * the repo is not governed.
 */
export function governanceStatusLine(repoPath: string, machine: { notesIncludePrompts?: unknown } | null = null): string | null {
  const why = governanceOf(repoPath);
  if (!why) return null;
  const ignored: string[] = [];
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(repoPath, '.origin.json'), 'utf-8'));
    if (cfg?.notesIncludePrompts === true) ignored.push('.origin.json notesIncludePrompts');
    if (cfg?.notesEncryptPrompts === true) ignored.push('.origin.json notesEncryptPrompts');
  } catch { /* no repo config */ }
  if (machine?.notesIncludePrompts === true) ignored.push('~/.origin/config.json notesIncludePrompts');
  const source = why.source === 'override' ? '.origin.json "rhodecodeGoverned": true' : `RhodeCode host ${why.host}`;
  return `RhodeCode-governed (${source}): notes carry no prompts or edits and origin-sessions is never pushed`
    + (ignored.length ? `; ignored: ${ignored.join(', ')}` : '');
}
