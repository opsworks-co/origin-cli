// A runner keeps its own CLI current.
//
// A machine runner is a box nobody logs in to. Its daemon already restarts
// onto a new binary once `origin upgrade` has run (review-runner.ts), but
// somebody still had to run it: on 2026-11-17 a released fix for pushing an
// issue run's work could not reach origin-review-runners without a person at
// its terminal. So the daemon asks, while idle, whether a newer CLI is out
// and installs it with the same `origin upgrade` a person would run.
//
// An issue run the runner launched is detached: its supervisor
// (background-supervisor.ts) outlives the daemon's cycle, and once its agent
// exits it still pushes the branch and opens the pull request, loading that
// code from disk only then. An upgrade that swaps the files under it could
// break exactly that step, so the upgrade waits for every such run, and the
// daemon takes no new issue run while it waits (review-runner.ts).
//
// `origin config set autoUpdate false` turns it off, as it does the update
// notice: a locked-down machine upgrades by hand.

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig } from './config.js';
import { getCurrentVersion, isNewer } from './version-check.js';

/** How often an idle runner asks whether a newer CLI is out. */
export const RUNNER_UPGRADE_MS = 10 * 60_000;
/** How soon it asks again while a newer CLI waits for issue runs to end. */
export const RUNNER_UPGRADE_WAIT_MS = 60_000;

const DEFAULT_API_URL = 'https://getorigin.io';

export interface SelfUpgradeDeps {
  /** false when the machine opted out (`autoUpdate: false`). */
  enabled: () => boolean;
  /** The CLI version on disk. */
  current: () => string | null;
  /** The newest released version, or null when the server could not say. */
  latest: () => Promise<string | null>;
  /** Issue runs still going on this machine, by issue id (issueRunsInFlight). */
  inFlight: () => string[];
  /** Run `origin upgrade`; its exit status (null = could not start) and output. */
  upgrade: () => { status: number | null; output: string };
}

export type SelfUpgradeResult =
  | { kind: 'off' }
  | { kind: 'current' }
  /** It could not tell which CLI it has or which is out; `why` says which. */
  | { kind: 'unknown'; why?: string }
  /** A newer CLI is out, but issue runs are still going: ask again soon. */
  | { kind: 'waiting'; from: string; to: string; runs: string[] }
  | { kind: 'upgraded'; from: string; to: string }
  | { kind: 'failed'; from: string; to: string; why: string };

/** The last line of an upgrade's output that says something. Pure. */
export function upgradeFailureLine(status: number | null, output: string): string {
  // `origin upgrade` ends a failure with what to run by hand ("Upgrade failed.
  // Try manually:", "npm i -g <url>"). On origin-review-runners (2026-11-23)
  // that hint was all Settings → Runners showed; the error is the line before it.
  const lines = output.split('\n').map((l) => l.replace(/\u001b\[[0-9;]*m/g, '').trim()).filter(Boolean);
  const hint = (l: string) => /^(sudo )?npm (i|install) -g\b/.test(l) || /^#/.test(l) || /^(Upgrade failed\. )?Try (manually|one of these):?$/i.test(l) || /^This usually means\b/.test(l);
  while (lines.length > 1 && hint(lines[lines.length - 1])) lines.pop();
  const line = lines.pop()?.replace(/:$/, '');
  return line ? line.slice(0, 300) : status === null ? 'origin upgrade could not start' : `origin upgrade exited ${status}`;
}

/**
 * Install the newest CLI when one is out. Never throws. `upgraded` only when
 * the version on disk really moved: an upgrade that exits 0 but leaves the old
 * binary in place (another Node's global folder) is a failure, said once per check.
 */
export async function selfUpgrade(d: SelfUpgradeDeps): Promise<SelfUpgradeResult> {
  try {
    if (!d.enabled()) return { kind: 'off' };
    const from = d.current();
    if (!from) return { kind: 'unknown', why: 'Cannot read the installed CLI version.' };
    const to = await d.latest();
    if (!to) return { kind: 'unknown', why: 'Could not reach the server to check for a newer CLI.' };
    if (!isNewer(to, from)) return { kind: 'current' };
    const runs = d.inFlight();
    if (runs.length > 0) return { kind: 'waiting', from, to, runs };
    const r = d.upgrade();
    const now = d.current();
    if (now && isNewer(now, from)) return { kind: 'upgraded', from, to: now };
    return { kind: 'failed', from, to, why: upgradeFailureLine(r.status, r.output) };
  } catch (err: any) {
    return { kind: 'unknown', why: String(err?.message || err).slice(0, 300) };
  }
}

/**
 * What the runner's hello says about keeping itself current, so Settings →
 * Runners shows why a box is stuck on an old CLI: every outcome but success
 * used to reach only the box's own log (origin-review-runners stayed on
 * 0.20261121.1751 for hours after 0.20261122.2227 shipped, and nobody could
 * see why). null: current or just upgraded. Pure.
 */
export interface RunnerUpgradeReport {
  state: 'off' | 'unknown' | 'waiting' | 'failed';
  to?: string;
  why?: string;
}
export function upgradeReport(r: SelfUpgradeResult): RunnerUpgradeReport | null {
  switch (r.kind) {
    case 'off': return { state: 'off', why: 'autoUpdate is off on this machine (origin config set autoUpdate true turns it back on).' };
    case 'unknown': return { state: 'unknown', ...(r.why ? { why: r.why } : {}) };
    case 'waiting': return { state: 'waiting', to: r.to, why: `Waiting for ${r.runs.length === 1 ? `the issue run on ${r.runs[0]}` : `${r.runs.length} issue runs`} to end.` };
    case 'failed': return { state: 'failed', to: r.to, why: r.why };
    default: return null;
  }
}

/** A run record older than its own time limit plus this is not believed, whatever its pid says. */
const RECORD_SLACK_MS = 30 * 60_000;
/** For a run started with no time limit. */
const NO_LIMIT_BELIEF_MS = 24 * 60 * 60_000;

function pidAlive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/**
 * The issue runs still going on this machine: the records in
 * ~/.origin/agent-runs whose supervisor process is alive. The supervisor, not
 * the agent — it is the one that still has work to do after the agent exits.
 * A record past its own time limit is skipped even when its pid answers: pids
 * are reused, and a stale record must not hold upgrades off for good.
 */
export function issueRunsInFlight(
  dir: string = path.join(os.homedir(), '.origin', 'agent-runs'),
  alive: (pid: number) => boolean = pidAlive,
  now: number = Date.now(),
): string[] {
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out: string[] = [];
  for (const f of files) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8')) as { shortId?: string; pid?: number; startedAt?: string; timeoutMin?: number };
      if (typeof r.pid !== 'number' || !r.pid) continue;
      const started = Date.parse(r.startedAt || '');
      if (!Number.isFinite(started)) continue;
      const limit = typeof r.timeoutMin === 'number' && r.timeoutMin > 0 ? r.timeoutMin * 60_000 + RECORD_SLACK_MS : NO_LIMIT_BELIEF_MS;
      if (now - started > limit) continue;
      if (alive(r.pid)) out.push(r.shortId || f.replace(/\.json$/, ''));
    } catch { /* a broken record holds nothing up */ }
  }
  return out;
}

/** The real thing: the server's version endpoint, and this same CLI's `upgrade`. */
export function defaultSelfUpgradeDeps(): SelfUpgradeDeps {
  return {
    enabled: () => loadConfig()?.autoUpdate !== false,
    current: getCurrentVersion,
    inFlight: () => issueRunsInFlight(),
    latest: async () => {
      const apiUrl = (loadConfig()?.apiUrl || DEFAULT_API_URL).replace(/\/$/, '');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(`${apiUrl}/api/v1/cli/version`, { signal: controller.signal, headers: { Accept: 'application/json' } });
        if (!res.ok) return null;
        const data = await res.json() as { version?: string };
        return typeof data.version === 'string' && data.version ? data.version : null;
      } catch { return null; } finally { clearTimeout(timer); }
    },
    upgrade: () => {
      const r = spawnSync(process.execPath, [path.resolve(process.argv[1] || ''), 'upgrade'], {
        encoding: 'utf-8', timeout: 10 * 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: r.error ? null : r.status, output: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}` };
    },
  };
}
