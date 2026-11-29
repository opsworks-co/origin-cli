import chalk from 'chalk';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig, loadAgentConfig, loadRepoConfig, listProfiles } from '../config.js';
import { api } from '../api.js';
import { loadSessionState, listActiveSessions, listAllActiveSessions, getGitRoot, getBranch, getHeadSha, getCanonicalRepoPath } from '../session-state.js';
import { listRecentShas } from '../history-backfill.js';
import { SESSION_START_RECENT_SHAS } from './hooks.js';
import { currentOwner, isForeignSession } from '../session-owner.js';
import { describeSyncBlock, type SyncBlockCode } from '../sync-block.js';
import { processPendingForeignAction } from './sessions.js';
import { git, gitDetailed } from '../utils/exec.js';
import { cachedLineAttributionNotice } from '../version-check.js';

const HEX = /^[a-fA-F0-9]{4,64}$/;

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/**
 * How a capture destination reads to a person. Captures route by repo
 * (the server's org-routing), so this is the org a session lives in, which
 * can differ from the org the key was minted in.
 */
export function describeCaptureDestination(dest: { routed?: string; orgName?: string | null; orgId?: string | null } | null | undefined): string | null {
  if (!dest?.routed) return null;
  if (dest.routed === 'private') return 'your private workspace';
  const name = dest.orgName || dest.orgId;
  if (!name) return null;
  return `${name}${dest.routed === 'team' ? ' (assigned repo)' : ''}`;
}

/** Ask the server where a session started in this repo would go. Null when it can't say. */
async function previewCaptureDestination(repoPath: string): Promise<string | null> {
  try {
    const remote = gitDetailed(['remote', 'get-url', 'origin'], { cwd: repoPath });
    const repoUrl = remote.status === 0 ? remote.stdout.trim() : '';
    const shas = listRecentShas(repoPath, SESSION_START_RECENT_SHAS);
    const res = await api.previewRoute({
      repoPath: getCanonicalRepoPath(repoPath),
      repoUrl: repoUrl || undefined,
      recentShas: shas.length > 0 ? shas : undefined,
    }) as any;
    return describeCaptureDestination({ routed: res?.routed, orgName: res?.org?.name, orgId: res?.org?.id });
  } catch {
    // An older server has no route-preview (404), or the network blipped.
    // The line is informational; leave it out rather than guess.
    return null;
  }
}

export async function statusCommand(opts: { global?: boolean; all?: boolean } = {}) {
  const cwdForHooks = process.cwd();
  const config = loadConfig();
  const agentConfig = loadAgentConfig();

  console.log(chalk.bold('\n  Origin Status\n'));

  // Below the line-attribution minimum (OR-57) — from the update-check
  // cache, no network.
  const belowMin = cachedLineAttributionNotice();
  if (belowMin) {
    console.log(chalk.yellow(`  ⚠ ${belowMin}\n`));
  }

  // Mode status. NOTE: `hasCreds` means only "a key is saved locally" — it
  // does NOT mean the server still accepts that key. After an account/org is
  // deleted the key lingers in config and 401s on every request, so we must
  // ask the server before claiming "Connected". The live probe below settles
  // it: we hit /api/mcp/policies once and reuse the result for the Policies
  // section further down (no double round-trip).
  const hasCreds = Boolean(config?.mode !== 'standalone' && config?.apiKey && config?.apiUrl);
  const isSolo = config?.keyType === 'solo' || config?.accountType === 'developer';

  // health: 'ok' (server accepts the key) | 'unauthorized' (key rejected, 401)
  // | 'unreachable' (network/DNS failure — don't cry "disconnected" over a
  // transient blip) | 'skip' (no creds, nothing to probe).
  let health: 'ok' | 'unauthorized' | 'unreachable' | 'skip' = hasCreds ? 'unreachable' : 'skip';
  let policiesResult: any = null;
  let policiesError: any = null;
  if (hasCreds) {
    try {
      policiesResult = await api.getPolicies();
      health = 'ok';
    } catch (err: any) {
      policiesError = err;
      health = err?.status === 401 ? 'unauthorized' : 'unreachable';
    }
  }
  // "Connected" now means the server actually accepted the key, not just that
  // one is on disk.
  const connected = health === 'ok';

  // Single-key world (Path B). The active key is what authenticates
  // everything; the personal dashboard at /me federates the user's
  // activity across every org they belong to via /api/me/*. Multi-profile
  // storage exists for users who switch between workplaces (--profile
  // flag) but is no longer the default flow.
  const allProfiles = listProfiles();

  if (config?.mode === 'standalone') {
    console.log(chalk.yellow('  ⚡ Standalone mode (forced)'));
    console.log(chalk.gray('    Sessions tracked locally in git notes'));
    console.log(chalk.gray('    Run `origin config set mode auto` to reconnect'));
  } else if (health === 'unauthorized') {
    // Key is saved but the server rejected it (401) — typically the
    // account/org was deleted or the key was revoked. Don't say "Connected".
    console.log(chalk.red('  ✗ Not connected · credentials rejected by server (401)'));
    const reason = policiesError?.serverError || policiesError?.message || 'Invalid API key';
    console.log(chalk.gray(`    ${reason}`));
    console.log(chalk.gray('    Run `origin login` to re-authenticate'));
  } else if (health === 'unreachable') {
    // Creds present but we couldn't reach the server. Could be offline or a
    // transient blip — report it honestly without claiming the key is dead.
    console.log(chalk.yellow('  ⚠ Cannot reach Origin API · using saved credentials'));
    console.log(chalk.gray(`    API: ${config!.apiUrl}`));
    console.log(chalk.gray('    Check your connection, then re-run `origin status`'));
  } else if (connected && isSolo) {
    console.log(chalk.green('  ✅ Connected · Solo Developer'));
    // The key's own org. Sessions still land where each repo belongs; the
    // Repository section below says where that is for this repo.
    console.log(chalk.gray(`    📦 Key from your personal workspace · All repos · All agents`));
  } else if (connected) {
    const orgName = config!.orgName || config!.orgId || 'unknown';
    console.log(chalk.green(`  ✅ Connected · Team Member @ ${orgName}`));
    try {
      const data = await api.getWhoami() as any;
      const repoLabel = data.repoScopes?.length > 0 ? `${data.repoScopes.length} repos` : `${data.repoCount || 0} repos`;
      const agentLabel = data.agentScopes?.length > 0 ? `${data.agentScopes.length} agents` : `${data.agentCount || 0} agents`;
      console.log(chalk.gray(`    📦 ${repoLabel} · ${agentLabel}`));
    } catch {
      console.log(chalk.gray(`    API: ${config!.apiUrl}`));
    }
  } else {
    console.log(chalk.green('  ✓ Standalone mode'));
    console.log(chalk.gray('    Sessions tracked locally in git notes'));
    console.log(chalk.gray('    Run `origin login` to connect to Origin platform'));
  }
  if (connected && allProfiles.length > 0) {
    console.log(chalk.gray(`    Personal view: ${config!.apiUrl}/me · aggregates activity across all your orgs`));
  }

  // Agent status
  if (!agentConfig) {
    console.log(chalk.yellow('\n  ⚠ Agent not initialized'));
    console.log(chalk.gray('    Run: origin enable'));
  } else {
    console.log(chalk.green('\n  ✓ Agent initialized'));
    console.log(chalk.gray(`    Machine: ${agentConfig.hostname} (${agentConfig.machineId.slice(0, 8)}...)`));
    console.log(chalk.gray(`    Tools: ${agentConfig.detectedTools.length > 0 ? agentConfig.detectedTools.join(', ') : 'none'}`));
  }

  // ── Hook config drift ───────────────────────────────────────────────
  // "Agent initialized" above only means `enable` ran once. It says nothing
  // about whether the hook files it wrote are still ones the agent will
  // accept — and an agent that rejects its hook config captures NOTHING while
  // looking exactly like a quiet week. Antigravity (#1143) is the case that
  // proved it: agy discards a whole hooks.json over one schema error, silently,
  // and Origin had been writing an invalid one for months. So compare what is
  // on disk against what this CLI writes, and say so when they differ.
  try {
    const { hookConfigBases, checkHookConfigs, isRepairable } = await import('../hook-config-health.js');
    const drifted: { label: string; where: string; agentName: string; state: string; detail?: string }[] = [];
    for (const base of hookConfigBases(cwdForHooks)) {
      for (const report of checkHookConfigs(base)) {
        if (!isRepairable(report.state)) continue;
        drifted.push({
          label: report.label,
          where: base === os.homedir() ? 'global' : base.replace(os.homedir(), '~'),
          agentName: report.agentName,
          state: report.state,
          detail: report.detail,
        });
      }
    }
    // A moved launcher path is routine housekeeping; a schema mismatch means
    // the agent may be discarding the file. Don't file them under one warning.
    const broken = drifted.filter((d) => d.state !== 'relocated');
    if (broken.length > 0) {
      console.log(chalk.yellow(`\n  ⚠ ${broken.length} agent hook config${broken.length === 1 ? '' : 's'} out of date — those agents may be capturing nothing`));
      for (const d of broken) {
        console.log(chalk.gray(`    ${d.agentName} · ${d.label} (${d.where})${d.detail ? ` — ${d.detail}` : ''}`));
      }
      console.log(chalk.gray(`    Run ${chalk.white('origin hooks repair')} to rewrite them.`));
    } else if (drifted.length > 0) {
      console.log(chalk.gray(`\n  ⚠ ${drifted.length} hook config${drifted.length === 1 ? '' : 's'} point at an old origin path · ${chalk.white('origin hooks repair')}`));
    }
  } catch { /* non-fatal — never let a health check break `origin status` */ }

  // ── Active Sessions ─────────────────────────────────────────────
  const cwd = cwdForHooks;
  const repoPath = getGitRoot(cwd);
  // `origin status` is CWD-SCOPED by default: inside a repo it reads that
  // repo's git-dir state files, and outside one it matches only state files
  // hashed to this exact cwd. Run from $HOME that surfaced two stale
  // `.openclaw/workspace` rows while every genuinely live session (other
  // repos) stayed invisible — the machine looked idle while agents were
  // actively running.
  //
  // --global/--all scans every session on the machine instead.
  // listAllActiveSessions() is a scan-and-HEAL routine, not a filter: it
  // marks stale RUNNING rows ENDED (and persists that) but still returns
  // ALL 1200+ archived sessions, so the ENDED ones must be filtered out here
  // or the listing is unusable.
  //
  // AUTO-GLOBAL OUTSIDE A REPO: cwd-scoping only means something inside a git
  // repo, where it reads that repo's git-dir state. Outside one it degrades to
  // "state files whose md5(cwd) happens to match" — an accident of where an
  // agent was launched, not a scope a human would ask for. Run from $HOME that
  // matched two stale `.openclaw/workspace` rows and hid every live session, so
  // the machine read as idle mid-run. When there's no repo we therefore show
  // the machine-wide view (what the user meant) unless they're inside a repo.
  const wantGlobal = !!(opts.global || opts.all) || !repoPath;
  const activeSessions = wantGlobal
    ? listAllActiveSessions()
        .filter((s) => String(s.status || '').toUpperCase() !== 'ENDED')
        .sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())
    : listActiveSessions(cwd);

  if (activeSessions.length > 0) {
    const label = activeSessions.length === 1 ? 'Active Session' : `Active Sessions (${activeSessions.length})`;
    // Be explicit about scope — a count means nothing without knowing whether
    // it covers this repo or the whole machine.
    const scopeNote = wantGlobal
      ? chalk.gray(repoPath ? '  · all repos on this machine' : '  · all repos on this machine (not in a git repo)')
      : chalk.gray('  · this repo — use --global for every repo');
    console.log(chalk.magenta(`\n  ● ${label}`) + scopeNote);

    for (const state of activeSessions) {
      const durationMs = Date.now() - new Date(state.startedAt).getTime();
      const branch = state.branch || getBranch(cwd);
      const headSha = getHeadSha(cwd);

      if (activeSessions.length > 1) {
        console.log(chalk.gray('    ─────────────────────────────'));
      }
      console.log(chalk.gray(`    Session ID:  ${chalk.white(state.sessionId)}`));
      console.log(chalk.gray(`    Model:       ${chalk.cyan(state.model)}`));
      console.log(chalk.gray(`    Duration:    ${chalk.white(formatDuration(durationMs))}`));
      if (branch) {
        console.log(chalk.gray(`    Branch:      ${chalk.yellow(branch)}`));
      }
      if (headSha) {
        console.log(chalk.gray(`    HEAD:        ${chalk.white(headSha.slice(0, 8))}`));
      }
      if (state.headShaAtStart) {
        console.log(chalk.gray(`    Start HEAD:  ${chalk.white(state.headShaAtStart.slice(0, 8))}`));
      }
      console.log(chalk.gray(`    Prompts:     ${chalk.white(String(state.prompts.length))}`));
      console.log(chalk.gray(`    Repo:        ${chalk.white(state.repoPath)}`));
      if (state.capturedTo) {
        // Captures route by repo assignment, so the org a session lives in
        // can differ from the org the key was minted in — say which.
        const where = describeCaptureDestination(state.capturedTo);
        if (where) console.log(chalk.gray(`    Captured to: ${chalk.white(where)}`));
      }

      if (state.transcriptPath) {
        console.log(chalk.gray(`    Transcript:  ${chalk.white(state.transcriptPath)}`));
      }

      // Show new commits since session started
      if (state.headShaAtStart && headSha && state.headShaAtStart !== headSha) {
        try {
          if (HEX.test(state.headShaAtStart) && HEX.test(headSha)) {
            const commitCount = git(
              ['rev-list', '--count', `${state.headShaAtStart}..${headSha}`],
              { cwd: repoPath || cwd }
            ).trim();
            console.log(chalk.gray(`    New commits: ${chalk.green(commitCount)}`));
          }
        } catch { /* ignore */ }
      }

      // Origin dashboard link
      const apiUrl = config?.apiUrl || 'https://getorigin.io';
      console.log(chalk.gray(`    Dashboard:   ${chalk.blue(`${apiUrl}/sessions/${state.sessionId}`)}`));
    }
  } else if (repoPath) {
    console.log(chalk.gray('\n  No active session in this repo'));
  }

  // ── Queued (local-only) sessions ────────────────────────────────
  // Two distinct buckets among the `local-*` files in ~/.origin/sessions/:
  //   • queued — captured under THIS account (e.g. agent was disabled); a
  //     plain `origin sessions sync` will upload them.
  //   • foreign — captured under a PREVIOUS account. We deliberately do NOT
  //     upload these (that was the leak bug); the user chooses import/forget.
  if (hasCreds) {
    try {
      // Carry out any choice the user made on the dashboard banner first, so
      // the counts below reflect the post-action state (no stale warning).
      await processPendingForeignAction();
      const sessionsDir = path.join(os.homedir(), '.origin', 'sessions');
      if (fs.existsSync(sessionsDir)) {
        const owner = currentOwner();
        const files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
        let queued = 0;
        let foreign = 0;
        // Group local-only sessions by the REAL reason they didn't upload,
        // recorded on `state.syncBlock` at capture/sync time. Sessions from
        // before this field existed (or never attempted) land in `unknown`.
        const byReason = new Map<SyncBlockCode | 'unknown', number>();
        const reposByReason = new Map<SyncBlockCode | 'unknown', Set<string>>();
        for (const f of files) {
          try {
            const state = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf-8'));
            if (typeof state?.sessionId !== 'string' || !state.sessionId.startsWith('local-')) continue;
            if (isForeignSession(state, owner)) { foreign++; continue; }
            queued++;
            const code: SyncBlockCode | 'unknown' = state?.syncBlock?.code || 'unknown';
            byReason.set(code, (byReason.get(code) || 0) + 1);
            const repoPath = state?.syncBlock?.repoPath || state?.repoPath || '';
            if (repoPath) {
              if (!reposByReason.has(code)) reposByReason.set(code, new Set());
              reposByReason.get(code)!.add(path.basename(repoPath) || repoPath);
            }
          } catch { /* skip */ }
        }
        if (queued > 0) {
          // One honest line per distinct reason, most actionable first.
          const order: (SyncBlockCode | 'unknown')[] = [
            'repo-not-registered', 'agent-disabled', 'budget', 'auth', 'unreachable', 'error', 'unknown',
          ];
          for (const code of order) {
            const n = byReason.get(code);
            if (!n) continue;
            const { label, hint } = code === 'unknown'
              ? { label: 'not uploaded yet', hint: 'Run `origin sessions sync` to upload them (or see why).' }
              : describeSyncBlock(code);
            const repos = reposByReason.get(code);
            const reposNote = repos && repos.size > 0
              ? chalk.gray(` — ${[...repos].slice(0, 4).join(', ')}${repos.size > 4 ? `, +${repos.size - 4} more` : ''}`)
              : '';
            console.log(chalk.yellow(`\n  ⏸  ${n} session${n === 1 ? '' : 's'} kept local · ${label}`) + reposNote);
            console.log(chalk.gray(`    ${hint}`));
          }
        }
        if (foreign > 0) {
          console.log(chalk.yellow(`\n  ⚠ ${foreign} session${foreign === 1 ? '' : 's'} captured under a previous Origin account`));
          console.log(chalk.gray('    Run `origin sessions import` to bring them into this account,'));
          console.log(chalk.gray('    or `origin sessions forget` to discard them.'));
        }
      }
    } catch { /* non-fatal */ }
  }

  // ── Repo Context ────────────────────────────────────────────────
  if (repoPath) {
    const repoConfig = loadRepoConfig(repoPath);
    const branch = getBranch(cwd);

    console.log(chalk.bold('\n  Repository'));
    console.log(chalk.gray(`    Path:        ${chalk.white(repoPath)}`));
    if (branch) {
      console.log(chalk.gray(`    Branch:      ${chalk.yellow(branch)}`));
    }
    if (repoConfig?.agent) {
      console.log(chalk.gray(`    Agent link:  ${chalk.cyan(repoConfig.agent)}`));
    }
    if (connected) {
      const dest = await previewCaptureDestination(repoPath);
      if (dest) console.log(chalk.gray(`    Sessions go to: ${chalk.white(dest)}`));
    }

    // Check for origin-sessions branch (entrypoints)
    try {
      const r = gitDetailed(['log', 'origin-sessions', '--oneline'], { cwd: repoPath });
      if (r.status === 0) {
        const count = r.stdout.split('\n').filter(Boolean).length;
        if (count > 0) {
          console.log(chalk.gray(`    Entrypoints: ${chalk.green(String(count))} sessions on origin-sessions branch`));
        }
      }
    } catch { /* ignore */ }

    // Check for git notes
    try {
      const r = gitDetailed(['notes', '--ref=origin', 'list'], { cwd: repoPath });
      if (r.status === 0) {
        const count = r.stdout.split('\n').filter(Boolean).length;
        if (count > 0) {
          console.log(chalk.gray(`    Git notes:   ${chalk.green(String(count))} commits annotated`));
        }
      }
    } catch { /* ignore */ }
    // OR-108: why this repo's notes carry no prompts, whatever was opted into.
    try {
      const { governanceStatusLine } = await import('../rhodecode-governance.js');
      const line = governanceStatusLine(repoPath, loadConfig() as any);
      if (line) console.log(chalk.gray(`    Prompts:     ${line}`));
    } catch { /* ignore */ }
  }

  // ── Policies & API Health ──────────────────────────────────────
  // Reuses the single probe from the top — no second round-trip. The header
  // already reported unauthorized/unreachable, so here we only add detail.
  if (hasCreds) {
    if (health === 'ok') {
      const policies = policiesResult?.policies ?? policiesResult;
      const count = Array.isArray(policies) ? policies.length : 0;
      console.log(chalk.green(`\n  ✓ ${count} active ${count === 1 ? 'policy' : 'policies'}`));
      console.log(chalk.green('  ✓ API connection healthy'));
    } else if (health === 'unauthorized') {
      console.log(chalk.red(`\n  ✗ API returned 401 · key rejected`));
    } else {
      console.log(chalk.red(`\n  ✗ Cannot reach Origin API: ${policiesError?.message || 'network error'}`));
    }
  }

  // Saved profiles other than the active one — useful when switching
  // workplaces with `origin login --profile <name>`. Federation across
  // orgs you belong to happens server-side, so this section is rare.
  if (hasCreds && allProfiles.length > 1) {
    console.log(chalk.bold('\n  Saved profiles'));
    for (const p of allProfiles) {
      const isActive = p.apiKey === config?.apiKey;
      const indicator = isActive ? chalk.white('●') : chalk.gray('○');
      const mode = p.accountType === 'developer' ? chalk.green('solo') : chalk.blue('team');
      const line = `${p.name} (${mode}) → ${p.orgName}${isActive ? ' (active)' : ''}`;
      console.log(`    ${indicator} ${isActive ? chalk.white(line) : chalk.gray(line)}`);
    }
  }

  console.log('');
}
