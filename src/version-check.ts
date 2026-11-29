import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { throughLiveInstall } from './live-install-path.js';
import { loadConfig } from './config.js';

const CACHE_PATH = path.join(os.homedir(), '.origin', 'last-update-check.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const FETCH_TIMEOUT_MS = 3000;
const DEFAULT_API_URL = 'https://getorigin.io';

interface UpdateCheckResult {
  current: string;
  latest: string;
  updateAvailable: boolean;
  downloadUrl?: string;
  /** Oldest CLI that writes line-level attribution (server's `minVersion`). */
  minVersion?: string;
}

interface CacheEntry {
  latest: string;
  checkedAt: string;
  /** Absent in caches written before OR-57 — read as "no minimum known". */
  minVersion?: string;
}

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const readableVersion = (v: unknown): string | undefined =>
  typeof v === 'string' && VERSION_RE.test(v.trim()) ? v.trim() : undefined;

/**
 * Check if a newer version of the Origin CLI is available on npm.
 * Returns null if the check fails (network error, timeout, etc.).
 *
 * Uses a 24h cache at ~/.origin/last-update-check.json to avoid
 * hitting the npm registry on every invocation.
 */
export async function checkForUpdate(): Promise<UpdateCheckResult | null> {
  try {
    // Get current version from package.json
    const current = getCurrentVersion();
    if (!current) return null;

    // `origin config set autoUpdate false` turns the notice off — and the
    // network call behind it, which is the part a locked-down machine minds.
    if (loadConfig()?.autoUpdate === false) return null;

    // Check cache first
    const cached = readCache();
    if (cached) {
      return {
        current,
        latest: cached.latest,
        updateAvailable: isNewer(cached.latest, current),
        ...(cached.minVersion ? { minVersion: cached.minVersion } : {}),
      };
    }

    // Fetch from Origin API (the CLI is distributed as a tarball, not via npm)
    const config = loadConfig();
    const apiUrl = (config?.apiUrl || DEFAULT_API_URL).replace(/\/$/, '');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const res = await fetch(`${apiUrl}/api/v1/cli/version`, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });

      clearTimeout(timeout);

      if (!res.ok) return null;

      const data = await res.json() as { version?: string; downloadUrl?: string; minVersion?: unknown };
      const latest = data.version;
      if (!latest) return null;
      // Older servers send no minVersion; nothing is then said about it.
      const minVersion = readableVersion(data.minVersion);

      // Write cache
      writeCache({ latest, checkedAt: new Date().toISOString(), ...(minVersion ? { minVersion } : {}) });

      return {
        current,
        latest,
        updateAvailable: isNewer(latest, current),
        downloadUrl: data.downloadUrl,
        ...(minVersion ? { minVersion } : {}),
      };
    } catch {
      clearTimeout(timeout);
      return null;
    }
  } catch {
    return null;
  }
}

/**
 * Format a user-facing update banner message.
 */
export function formatUpdateBanner(result: UpdateCheckResult): string {
  if (!result.updateAvailable) return '';
  const url = result.downloadUrl || 'https://getorigin.io/cli/origin-cli-latest.tgz';
  const below = isBelowMinimum(result.current, result.minVersion)
    ? `  ${lineAttributionConsequence()}\n`
    : '';
  return `\n  Update available: ${result.current} -> ${result.latest}\n${below}  Run: npm install -g ${url}\n     or: origin upgrade\n`;
}

// ── Line-attribution minimum (OR-57) ─────────────────────────────────────
//
// A CLI below the server's `minVersion` still captures everything — nothing
// is blocked — but writes commit-level notes, so its commits show as
// approximate attribution. These say so: in the update banner, in
// `origin doctor`/`origin status` (from the cache, no network) and in the
// session-start hook (from the server's `cli.belowMinimum`, no extra request).

/** True only when both versions are readable and `current` is older. */
export function isBelowMinimum(current: string | null | undefined, minVersion: string | null | undefined): boolean {
  const c = readableVersion(current);
  const m = readableVersion(minVersion);
  return !!(c && m && compareVersions(c, m) < 0);
}

export function lineAttributionConsequence(): string {
  return 'Your commits get commit-level (approximate) attribution until you upgrade.';
}

/** The one-line warning the session-start hook, doctor and status print. */
export function formatLineAttributionNotice(current: string, minVersion: string): string {
  return `Origin CLI ${current} is older than ${minVersion}: your commits get commit-level (approximate) attribution. Run: origin upgrade`;
}

/**
 * `cli` from a session start response → the notice, or null. Present only
 * when the server said `belowMinimum: true` with a readable `minVersion`.
 */
export function lineAttributionNoticeFromStart(cli: unknown, current: string): string | null {
  if (!cli || typeof cli !== 'object') return null;
  const c = cli as { belowMinimum?: unknown; minVersion?: unknown };
  const min = readableVersion(c.minVersion);
  if (c.belowMinimum !== true || !min) return null;
  return formatLineAttributionNotice(current, min);
}

/**
 * For `origin doctor` / `origin status`: the notice when the cached
 * `minVersion` (written by the last update check) is above this CLI. Reads
 * the cache even past its 24h TTL — the minimum rarely moves — and never
 * touches the network. Null when nothing is cached or nothing is wrong.
 */
export function cachedLineAttributionNotice(current: string | null = getCurrentVersion()): string | null {
  const entry = readCacheEntry();
  const min = readableVersion(entry?.minVersion);
  if (!current || !min || !isBelowMinimum(current, min)) return null;
  return formatLineAttributionNotice(current, min);
}

// ── Helpers ──────────────────────────────────────────────────────────────

export function getCurrentVersion(): string | null {
  try {
    // Resolve package.json relative to THIS module. The CLI is ESM
    // (`"type": "module"`), where `__dirname` is undefined — referencing it threw
    // a ReferenceError caught by the outer catch, so this silently returned
    // `null` in every built (dist) runtime. That quietly disabled everything
    // built on it: the update-availability check, and the runner + heartbeat
    // self-restart-on-upgrade (shouldRestartForUpgrade(null, null) is always
    // false). Use import.meta.url, the ESM equivalent (same pattern as
    // cli-version.ts). NOT cached — callers re-read every tick to notice an
    // `origin upgrade` that replaced package.json underneath a live daemon.
    // Through the npm name: under the symlinked install our own copy never
    // changes, and a daemon must see the version `origin upgrade` put there.
    const here = throughLiveInstall(path.dirname(fileURLToPath(import.meta.url)));
    const candidates = [
      path.join(here, '..', 'package.json'),
      path.join(here, '..', '..', 'package.json'),
    ];
    for (const candidate of candidates) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
        if (pkg.version) return pkg.version;
      } catch { /* try next */ }
    }
    return '0.1.0'; // fallback
  } catch {
    return null;
  }
}

function readCacheEntry(): CacheEntry | null {
  try {
    const entry = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf-8'));
    if (!entry || typeof entry !== 'object') return null;
    const minVersion = readableVersion(entry.minVersion);
    return { latest: entry.latest, checkedAt: entry.checkedAt, ...(minVersion ? { minVersion } : {}) };
  } catch {
    return null;
  }
}

function readCache(): CacheEntry | null {
  const entry = readCacheEntry();
  if (!entry) return null;
  const age = Date.now() - new Date(entry.checkedAt).getTime();
  if (age < CACHE_TTL_MS) return entry;
  return null; // expired
}

function writeCache(entry: CacheEntry): void {
  try {
    const dir = path.dirname(CACHE_PATH);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(entry, null, 2));
  } catch { /* best effort */ }
}

/**
 * Order two dotted version strings. Negative if `a` is older than `b`, 0 if
 * equal, positive if `a` is newer.
 *
 * Components are compared NUMERICALLY, never as strings: Origin's patch
 * component is a wall-clock `HHmm`, so `.524` vs `.2043` sorts backwards under
 * string comparison and every early-morning release would look like a
 * downgrade. Missing or unparseable components count as 0, which keeps the
 * `0.0.0` fallback (used when the version can't be read) sorting oldest.
 *
 * Exported because `origin upgrade` needs the same ordering — it used to test
 * only `current === latest` and would happily install an OLDER build over a
 * newer one, reporting it as an upgrade.
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => String(v || '').split('.').map((p) => parseInt(p, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

/**
 * Compare semver strings. Returns true if `a` is newer than `b`.
 */
export function isNewer(a: string, b: string): boolean {
  return compareVersions(a, b) > 0;
}

/**
 * True when a long-running daemon should restart onto a freshly-installed
 * binary: the on-disk version is STRICTLY newer than the version the process
 * started with. Guarded on `isNewer` (not `!==`) so it can never loop — after a
 * restart, startup === on-disk — and never fires on a missing/equal/older read.
 *
 * Shared by the bake-off runner (`origin benchmark runner`, restarts via
 * launchd/systemd KeepAlive) and the per-session heartbeat (restarts by
 * re-spawning its own replacement). `origin upgrade` does `npm install -g`,
 * which replaces the package files IN PLACE — so a long-lived process keeps
 * executing the OLD code (and, e.g., re-stamps a stale CLI version, or misses a
 * capture fix) until it restarts onto the new binary.
 */
export function shouldRestartForUpgrade(
  startupVersion: string | null,
  onDiskVersion: string | null,
): boolean {
  return !!(startupVersion && onDiskVersion && isNewer(onDiskVersion, startupVersion));
}
