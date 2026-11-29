// Git hook handlers: pre-commit, commit-msg, prepare-commit-msg, pre-push, post-merge, post-checkout.
//
// Moved out of commands/hooks.ts mechanically: the text is unchanged, only its
// home is. Shared helpers still live in hooks.ts and are imported from there.
import { clearUnpublishedMemory } from '../../memory-publish-queue.js';
import { livePrompts } from '../../transcript.js';
import { serverRowForLocalTurn } from '../../turn-index.js';
import { replayInProgress } from '../../commit-replay.js';
import { noteTrailerStamp } from '../../fresh-stamp-marker.js';
import { attributionPgrepChecks, resolveAgentDisplayName, sessionMatchesAgent } from '../../agents/registry.js';
import { api } from '../../api.js';
import { getPoliciesCached } from '../../policy-cache.js';
import { clearBudgetLockNotice } from '../../budget-breach.js';
import { isConnectedMode, loadAgentConfig, loadConfig, loadRepoConfig, saveConfig } from '../../config.js';
import { debugLog } from '../../debug-log.js';
import { MEMORY_NOTES_REFS, PRE_PUSH_PUBLISH_BUDGET_MS, foldStagedNotes, publishPrePushRefs, resolveAutoPublishRemote, syncNotesFromRemoteThrottled, type PrePushRef } from '../../git-notes.js';
import { notifyRepoMemoryChanged } from '../../memory-transport.js';
import { pushSessionBranchTo, sessionBranchPrePushRef } from '../../local-entrypoint.js';
import { sessionBranchPushTarget } from '../../prompt-privacy.js';
import { decidePushBlock } from '../../push-block.js';
import { isCodeReferenceValue, isNonSecretAssignmentValue, isSkippedScanPath } from '../../secret-rules.js';
import { getBranch, getGitCommonDir, getGitRoot, getWorkingGitRoot, listActiveSessions, saveSessionState } from '../../session-state.js';
import type { SessionState } from '../../session-state.js';
import { sessionRunningTheCommit } from '../../commit-command-in-flight.js';
import { manuallyEndedSessionForTree } from '../../manual-session-end.js';
import { pickSessionsByCommitAncestry, type AncestryPick } from '../../process-owner.js';
import { pickEndedSessionByContent, recentlyEndedSessionsForTree, recentlyEndedSessionsReachingTree, type EndedSessionOwner } from '../../ended-session-commit-owner.js';
import { pickEndedForeignSessionByFiles } from '../../foreign-trees.js';
import { listSnapshots } from '../snapshot.js';
import { lookupSessionsForGitHook } from './post-commit.js';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { gitDetailed } from '../../utils/exec.js';
import { fenceJournal } from '../../write-journal-watch.js';
import { RECENCY_TIEBREAK_MARGIN_MS, inFlightEditedFiles, listSessionsForGitHook, loneSessionMayOwnCommit, safePgrep, sameDir, worksInAnotherTree } from '../hooks.js';


// ─── Git Hook: Pre-Commit (Secret Scan) ──────────────────────────────────

/**
 * Decide whether a policy applies to the commit being made, based on its
 * per-agent assignments. Mirrors shouldSkipPolicy in the server's
 * policy-engine (inverted: returns true when the policy SHOULD enforce):
 *   - no assignments → org-wide, applies to every commit
 *   - assigned → applies only when one of the assigned agents has an
 *     active session in this repo; human commits (no active agent
 *     session) skip agent-scoped policies
 * Exported for tests.
 */
export function policyAppliesToCommit(
  assignedAgents: Array<{ slug?: string | null }> | undefined,
  activeAgentSlugs: Set<string>,
): boolean {
  const assigned = assignedAgents || [];
  if (assigned.length === 0) return true;
  return assigned.some((a) => !!a.slug && activeAgentSlugs.has(a.slug.toLowerCase()));
}

/**
 * Called by .git/hooks/pre-commit.
 * Scans staged diff for hardcoded secrets, API keys, and credentials.
 * Exits with code 1 to block the commit if secrets are found.
 */
/**
 * Pure decision for the pre-commit budget gate. Exported for tests.
 *
 * Blocks when any candidate Origin session for this repo/worktree is
 * flagged budgetBlocked. Sessions only exist for AI agents, so a plain
 * human commit in a repo with no locked AI session passes untouched.
 * ORIGIN_BUDGET_OVERRIDE=1 is the documented emergency escape hatch
 * (same as the prompt/tool gates).
 */
export function preCommitBudgetDecision(
  sessions: Array<Pick<SessionState, 'sessionId' | 'budgetBlocked' | 'budgetBlockReason'>>,
  overrideEnv: string | undefined,
): { block: boolean; reason: string } {
  if (overrideEnv === '1') return { block: false, reason: '' };
  const locked = sessions.find((s) => s.budgetBlocked);
  if (!locked) return { block: false, reason: '' };
  return {
    block: true,
    reason:
      `[Origin Budget] Commit blocked — ${locked.budgetBlockReason || 'hard budget cap exceeded'}. ` +
      `New AI work is locked until the cap resets or an admin raises it. ` +
      `Emergency override: ORIGIN_BUDGET_OVERRIDE=1 git commit ...`,
  };
}

/** A clone passes an all-zero previous HEAD (40 hex chars for sha1, 64 for sha256). */
export function isNullRef(ref: string): boolean {
  return /^0+$/.test(ref) && ref.length >= 40;
}

/**
 * git post-checkout. Two jobs, told apart by the previous HEAD:
 *
 *  - **Fresh clone** (previous HEAD is the null ref) → fetch attribution notes.
 *    `git clone` fetches refs/heads/* and refs/tags/* and nothing else, so
 *    refs/notes/origin never comes down with it and a new teammate — or an agent
 *    cloning the repo — sees no attribution at all. Git does run post-checkout
 *    after a clone, and Origin's hooks are global (core.hooksPath), so this fires
 *    even in a repo nobody ran `origin enable` in.
 *
 *  - **Any other branch checkout** → the pre-existing stash/attribution
 *    preservation. Note this only reaches machines with global hooks now that the
 *    global dir has a post-checkout at all: `core.hooksPath` makes git ignore
 *    .git/hooks entirely, so the repo-local hook history-preservation installs
 *    never ran for them.
 *
 * Git passes flag=1 for ordinary branch switches, not just clones, so the flag
 * alone can't distinguish them — the null-ref previous HEAD is the clone tell.
 *
 * Never throws: this runs inside someone's `git clone`/`git checkout`, and a hook
 * that fails or hangs makes git look broken in a repo unrelated to Origin.
 */
/**
 * post-merge: fold the Origin metadata that this `git pull` just brought down.
 *
 * By the time git runs post-merge, the fetch half of the pull is already done —
 * and because ORIGIN_NOTES_GLOB_REFSPEC is a configured fetchspec, that fetch
 * carried every refs/notes/origin* into the staging namespace with it. So this
 * hook does NOT touch the network; it only merges staging onto the live refs,
 * which is what makes the data visible to `origin blame`, `origin context
 * memory` and the SessionStart context block.
 *
 * If the glob refspec isn't configured yet (a repo whose last sync predates this
 * release), fall back to the throttled full sync so the repo self-heals on the
 * first pull instead of waiting for a SessionStart.
 *
 * Never throws: this runs inside someone's `git pull`.
 */
export async function handleGitPostMerge(): Promise<void> {
  try {
    const repoPath = getGitRoot(process.cwd());
    if (!repoPath) return;

    // Fold first: purely local, and with the glob fetchspec configured the pull
    // has already staged everything this needs.
    const changed = foldStagedNotes(repoPath);

    // Nothing folded? Two cases, both fixed by the throttled sync:
    //   - The pull NAMED a refspec (`git pull origin main`). Git then uses that
    //     refspec INSTEAD of the configured fetchspecs, so the glob never ran
    //     and nothing was staged. Agents write this form constantly.
    //   - The repo predates this release and has no glob refspec yet.
    // The sync is 6h-throttled per repo, so the steady state costs one stat().
    if (!changed) syncNotesFromRemoteThrottled(repoPath);

    debugLog('post-merge', 'notes folded', { repoPath, changed });
  } catch {
    // Never fail a pull.
  }
}

export async function handleGitPostCheckout(prevHead: string, newHead: string, flag: string): Promise<void> {
  try {
    if (flag !== '1') return; // file checkout — neither job applies

    const repoPath = getGitRoot(process.cwd());
    if (!repoPath) return;

    if (isNullRef(prevHead || '')) {
      debugLog('post-checkout', 'fresh clone detected — syncing notes', { repoPath });
      // Installs the persistent (staging) refspec, fetches, and merges -s ours.
      // Throttled so this and a SessionStart moments later don't both fetch.
      syncNotesFromRemoteThrottled(repoPath);
      return;
    }

    // The two heads go with it: the fence's POSITION among the checkout's
    // rewrites is a race with the watcher, so the reader settles which writes
    // were the checkout's from what `prevHead..newHead` changed.
    //
    // Only sessions in THIS tree. Linked worktrees share one session list, and
    // a checkout rewrites the files of the tree it ran in: session ed0e33c8's
    // journal was fenced by its sibling's checkout in another worktree, for
    // files that never moved on its own disk.
    //
    // THIS tree is the working root, not `repoPath`: inside a linked worktree
    // getGitRoot answers with the MAIN checkout (the repo's identity), and
    // measured against that every worktree session "works in another tree" —
    // cli-v0.20260918.1434 fenced no worktree session at all.
    const hookTree = getWorkingGitRoot(process.cwd()) || repoPath;
    for (const state of listActiveSessions(repoPath)) {
      if (!state.writeJournalPath || worksInAnotherTree(state, hookTree)) continue;
      fenceJournal(state.writeJournalPath, prevHead, newHead);
    }

    // No attribution note moves on a checkout. This used to copy the old
    // HEAD's `refs/notes/origin` onto the new HEAD whenever the stash list was
    // non-empty, for a stash pop — which never moves HEAD. What it did copy on
    // was every real branch switch, since the stash stack is shared by every
    // worktree: the session on the old branch became the recorded author of
    // the commit the new branch pointed at, and pre-push published it
    // (session 6c21a6d8 wrote itself onto Codex's 9f8e2bbf). Rewrites carry
    // their notes through post-rewrite, the only hook that knows old from new.
  } catch {
    // Never fail a checkout.
  }
}

interface PolicyViolation {
  policyName: string;
  policyType: string;
  policyId?: string;
  ruleId?: string;
  action: string;
  severity: string;
  message: string;
}

/**
 * Report violations to the API (Security tab), print warnings, and exit 1
 * when any of them blocks. Shared by pre-commit and commit-msg.
 */
async function enforcePolicyViolations(
  violations: PolicyViolation[],
  ctx: { hook: 'pre-commit' | 'commit-msg'; repoPath: string; connected: boolean; filepath?: string },
): Promise<void> {
  const config = loadConfig();

  // ── Report violations to API (Security tab) ──
  if (ctx.connected) {
    try {
      const sessions = listActiveSessions(ctx.repoPath);
      const activeSession = sessions[0];
      const sessionId = activeSession?.sessionId;

      // Report secret findings
      const secretFindings = violations.filter(v => v.policyType === 'SECRET_SCAN');
      if (sessionId && secretFindings.length > 0) {
        await api.reportSecrets(sessionId, secretFindings.map(f => ({
          type: 'GENERIC_SECRET',
          severity: f.severity.toLowerCase(),
          filePath: f.message.split(' in ')[1]?.split(' —')[0] || '',
          lineNumber: 0,
          match: f.message,
          ruleName: f.policyName,
        }))).catch(() => {});
      }

      // Report policy violations. policyType rides along so the stats
      // violations-by-type histogram attributes these correctly — without
      // it, every pre-commit report landed in the "UNKNOWN" bucket.
      const policyViolations = violations.filter(v => v.policyId);
      for (const v of policyViolations) {
        await api.reportViolation({
          machineId: config?.machineId || 'unknown',
          policyId: v.policyId!,
          policyType: v.policyType,
          policyName: v.policyName,
          description: `[${ctx.hook}] ${v.message}`,
          filepath: ctx.filepath || undefined,
          sessionId: sessionId && !sessionId.startsWith('local-') ? sessionId : undefined,
        }).catch(() => {});
      }
    } catch (err: any) {
      debugLog(ctx.hook, 'API report failed (non-fatal)', { message: err.message });
    }
  }

  // ── Check if any violations have BLOCK action ──
  const blockingViolations = violations.filter(
    v => v.action.toUpperCase() === 'BLOCK' || v.policyType === 'SECRET_SCAN'
  );
  const warningViolations = violations.filter(
    v => v.action.toUpperCase() !== 'BLOCK' && v.policyType !== 'SECRET_SCAN'
  );

  // Show warnings (non-blocking)
  if (warningViolations.length > 0) {
    process.stderr.write('\n');
    process.stderr.write('\x1b[1;33m  ⚠ Origin: policy warnings\x1b[0m\n');
    process.stderr.write('\n');
    for (const v of warningViolations) {
      process.stderr.write(`\x1b[33m    [${v.policyType}] ${v.policyName}\x1b[0m\n`);
      process.stderr.write(`    ${v.message}\n\n`);
    }
  }

  // Block commit if any blocking violations
  if (blockingViolations.length > 0) {
    process.stderr.write('\n');
    process.stderr.write('\x1b[1;31m  ✗ Origin: commit blocked by policy\x1b[0m\n');
    process.stderr.write('\n');

    for (const v of blockingViolations) {
      process.stderr.write(`\x1b[31m    [${v.policyType}] ${v.policyName}\x1b[0m\n`);
      process.stderr.write(`    ${v.message}\n\n`);
    }

    process.stderr.write(`\x1b[33m  ${blockingViolations.length} violation${blockingViolations.length !== 1 ? 's' : ''} found. Commit blocked.\x1b[0m\n`);
    process.stderr.write('\n');
    process.stderr.write('\x1b[2m  To bypass: git commit --no-verify\x1b[0m\n');
    process.stderr.write('\n');

    process.exit(1);
  }
}

export async function handlePreCommit(): Promise<void> {
  debugLog('pre-commit', '=== GIT HOOK INVOKED ===', { pid: process.pid, cwd: process.cwd() });

  const config = loadConfig();
  const hookCwd = process.cwd();
  const repoPath = getGitRoot(hookCwd);
  if (!repoPath) {
    debugLog('pre-commit', 'SKIP: not a git repo');
    return;
  }

  // ── 0. Budget hard-cap gate — the agent-agnostic choke point ─────────
  // Hook-protocol blocking (exit 2 on prompt/tool hooks) only works for
  // Claude Code and Gemini; Codex and Cursor ignore it. Git itself,
  // however, honors a non-zero pre-commit exit no matter which agent is
  // driving — so this is where a breached hard cap actually stops work
  // from landing for EVERY agent. The lockout flag comes from session
  // state (stamped by the heartbeat ping, the session PATCH path, or the
  // 429-refused session-start fallback). Worktree-aware lookup so an
  // agent committing from a sibling worktree is still matched.
  try {
    const candidates = listSessionsForGitHook(hookCwd);
    const lockedCandidate = candidates.find((s) => s.budgetBlocked);
    if (lockedCandidate && isConnectedMode()) {
      // Re-check the server while locked (mirrors enforceBudgetLockout):
      // the block must lift the moment an admin raises the cap or the
      // period resets — a stale flag in a lingering state file must not
      // keep blocking commits. On re-check failure keep blocking; the
      // last confirmed server state was "blocked".
      try {
        const status = await api.getBudgetStatus(
          lockedCandidate.sessionId && !lockedCandidate.sessionId.startsWith('local-')
            ? lockedCandidate.sessionId
            : undefined,
        );
        if (!status.blocked) {
          lockedCandidate.budgetBlocked = false;
          lockedCandidate.budgetBlockReason = undefined;
          try { saveSessionState(lockedCandidate, lockedCandidate.repoPath || repoPath, lockedCandidate.sessionTag); } catch { /* non-fatal */ }
          clearBudgetLockNotice(lockedCandidate.repoPath || repoPath);
          debugLog('pre-commit', 'budget lockout lifted by server re-check');
        } else if (status.message) {
          lockedCandidate.budgetBlockReason = status.message;
        }
      } catch { /* keep blocking on re-check failure */ }
    }
    const decision = preCommitBudgetDecision(candidates, process.env.ORIGIN_BUDGET_OVERRIDE);
    if (decision.block) {
      debugLog('pre-commit', 'BLOCKED by budget lockout', { reason: decision.reason });
      process.stderr.write('\n' + decision.reason + '\n\n');
      process.exit(1);
    }
  } catch (gateErr: any) {
    // The gate must never break commits on its own bugs — fall through
    // to the normal policy checks.
    debugLog('pre-commit', 'budget gate check failed (non-fatal)', { message: gateErr?.message });
  }

  const repoConfig = loadRepoConfig(repoPath);

  // Get staged diff (full context for CONTENT_FILTER matching) and file list.
  // hookCwd, NOT repoPath: git runs pre-commit from the top of the working
  // tree where the commit is happening. For a linked-worktree commit,
  // repoPath (getGitRoot collapses to the MAIN repo) has a different
  // index — reading `git diff --cached` there scanned the wrong (usually
  // empty) staged set, so CONTENT_FILTER/secret policies never ran on
  // worktree commits.
  // A file whose diff can't be read is named on stderr, not silently passed:
  // the old single read swallowed an over-10 MB diff and let the whole
  // commit through unscanned.
  const staged = readStagedDiff(hookCwd);
  for (const u of staged.unscanned) {
    process.stderr.write(`\x1b[33m  ⚠ Origin: secret scan skipped ${u.file || 'the staged diff'} — ${u.reason}\x1b[0m\n`);
  }
  const stagedDiff = staged.diff;
  const stagedFiles = staged.files;

  if (!stagedDiff) {
    debugLog('pre-commit', 'SKIP: empty staged diff');
    return;
  }

  // No commit message here: git runs pre-commit BEFORE it writes the new
  // message, so COMMIT_EDITMSG still held the PREVIOUS commit's — a good
  // message was blocked for its predecessor's sins and a bad one passed.
  // COMMIT_MESSAGE policies are enforced in commit-msg (handleCommitMsg).

  // ── Collect all violations from all policy checkers ──
  const violations: PolicyViolation[] = [];

  // ── 1. Secret scanning (built-in, always runs unless disabled) ──
  if (config?.secretScan !== false && repoConfig?.secretScan !== false) {
    const addedLines = parseStagedDiffLines(stagedDiff);
    const seen = new Set<string>();

    for (const entry of addedLines) {
      // Skip build artifacts and vendor bundles
      if (isSkippedScanPath(entry.file)) continue;
      const trimmed = entry.content.trim();
      if (trimmed.length < 5) continue;
      if (trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('*') || trimmed.startsWith('<!--')) continue;

      for (const pattern of PRE_COMMIT_PATTERNS) {
        pattern.regex.lastIndex = 0;
        const match = pattern.regex.exec(entry.content);
        if (match) {
          const matchedValue = match[1] || match[0];
          // Name-based rules only — see isNonSecretAssignmentValue and isCodeReferenceValue.
          if (GENERIC_ASSIGNMENT_RULES.has(pattern.name) && isNonSecretAssignmentFinding(entry.file, pattern.name, match)) continue;
          const key = `${entry.file}:${entry.line}:${matchedValue}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const redacted = matchedValue.length <= 8
            ? '****'
            : matchedValue.slice(0, 4) + '****' + matchedValue.slice(-4);

          violations.push({
            policyName: 'Secret Detection',
            policyType: 'SECRET_SCAN',
            action: 'BLOCK',
            severity: mapFindingSeverity(pattern.name).toUpperCase(),
            message: `${pattern.name} in ${entry.file}:${entry.line} — ${redacted}`,
          });
        }
      }
    }
  }

  // ── 2. Fetch org policies from Origin API and enforce locally ──
  const connected = isConnectedMode();
  if (connected) {
    try {
      const policies = await getPoliciesCached() as Array<{
        id: string;
        name: string;
        type: string;
        assignedAgents?: Array<{ id: string; name: string; slug: string }>;
        rules: Array<{
          id: string;
          condition: string;
          action: string;
          severity: string;
          agentId: string | null;
          machineId: string | null;
          repoId: string | null;
        }>;
      }>;

      // Active AI session agent(s) in this repo — the scope context for
      // per-agent policy assignments. Empty set = human commit (no agent
      // session running here).
      const activeAgentSlugs = new Set(
        listActiveSessions(repoPath)
          .map((s) => (s.agentSlug || '').toLowerCase())
          .filter(Boolean),
      );

      for (const policy of policies) {
        // Honor per-agent assignments — mirrors shouldSkipPolicy in the
        // server's policy-engine. No assignments = org-wide, enforce for
        // every commit. Assigned = enforce only when one of the assigned
        // agents has an active session in this repo; human commits (no
        // active agent session) skip agent-scoped policies. Without this
        // filter, a policy scoped to specific agents blocked EVERY commit
        // in the org, including hand-typed ones.
        if (!policyAppliesToCommit(policy.assignedAgents, activeAgentSlugs)) {
          debugLog('pre-commit', 'skipping agent-scoped policy (no assigned agent active)', {
            policy: policy.name,
            assigned: (policy.assignedAgents || []).map((a) => a.slug),
            active: [...activeAgentSlugs],
          });
          continue;
        }

        for (const rule of policy.rules) {
          let cond: Record<string, any> = {};
          try { cond = JSON.parse(rule.condition); } catch { continue; }

          switch (policy.type) {
            case 'FILE_RESTRICTION': {
              const pathPattern = cond.path as string | undefined;
              if (pathPattern) {
                for (const file of stagedFiles) {
                  if (matchGlobPreCommit(pathPattern, file)) {
                    violations.push({
                      policyName: policy.name,
                      policyType: policy.type,
                      policyId: policy.id,
                      ruleId: rule.id,
                      action: rule.action,
                      severity: rule.severity,
                      message: `File "${file}" matches restricted pattern "${pathPattern}"`,
                    });
                    break; // one match per rule is enough
                  }
                }
              }
              break;
            }

            case 'CONTENT_FILTER': {
              const pattern = cond.pattern as string | undefined;
              if (pattern) {
                try {
                  const flags = (cond.caseSensitive === false) ? 'gi' : 'g';
                  const regex = new RegExp(pattern, flags);
                  const matches = stagedDiff.match(regex);
                  if (matches && matches.length > 0) {
                    violations.push({
                      policyName: policy.name,
                      policyType: policy.type,
                      policyId: policy.id,
                      ruleId: rule.id,
                      action: rule.action,
                      severity: rule.severity,
                      message: `Diff content matches "${pattern}" (${matches.length} match${matches.length !== 1 ? 'es' : ''})`,
                    });
                  }
                } catch { /* invalid regex */ }
              }
              break;
            }

            // COMMIT_MESSAGE is checked in commit-msg — see handleCommitMsg.

            case 'REQUIRE_REVIEW': {
              // Check file path patterns only at pre-commit (cost/duration not available yet)
              const pathPattern = cond.path as string | undefined;
              if (pathPattern) {
                for (const file of stagedFiles) {
                  if (matchGlobPreCommit(pathPattern, file)) {
                    violations.push({
                      policyName: policy.name,
                      policyType: policy.type,
                      policyId: policy.id,
                      ruleId: rule.id,
                      action: 'REQUIRE_REVIEW',
                      severity: rule.severity,
                      message: `File "${file}" matches review pattern "${pathPattern}" — manual review required`,
                    });
                    break;
                  }
                }
              }
              break;
            }

            // COST_LIMIT and MODEL_ALLOWLIST not applicable at pre-commit time
          }
        }
      }
    } catch (err: any) {
      debugLog('pre-commit', 'Policy fetch failed (non-fatal)', { message: err.message });
      // Don't block on API failure — just skip policy checks
    }
  }

  // ── No violations? Pass. ──
  if (violations.length === 0) {
    debugLog('pre-commit', 'PASS: no violations');
    return;
  }

  await enforcePolicyViolations(violations, { hook: 'pre-commit', repoPath, connected, filepath: stagedFiles[0] });
}

// ─── Git Hook: Commit-Msg (COMMIT_MESSAGE policies) ───────────────────────

/**
 * The message as git will record it: comment lines dropped and everything
 * below a `--verbose` scissors line cut. git runs commit-msg BEFORE its own
 * cleanup, so the file still holds the editor template. Exported for tests.
 */
export function commitMessageForPolicy(raw: string, commentChar = '#'): string {
  const out: string[] = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(commentChar)) {
      if (/^.\s-+ >8 -+\s*$/.test(line)) break;
      continue;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

/**
 * COMMIT_MESSAGE rule check: `pattern` must match, `blocked_pattern` must not.
 * Pure — the caller has already dropped policies scoped to other agents.
 * Exported for tests.
 */
export function commitMessageViolations(
  policies: Array<{ id: string; name: string; type: string; rules: Array<{ id: string; condition: string; action: string; severity: string }> }>,
  commitMessage: string,
): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  if (!commitMessage) return violations;
  for (const policy of policies) {
    if (policy.type !== 'COMMIT_MESSAGE') continue;
    for (const rule of policy.rules) {
      let cond: Record<string, any> = {};
      try { cond = JSON.parse(rule.condition); } catch { continue; }
      const requiredPattern = cond.pattern as string | undefined;
      const blockedPattern = cond.blocked_pattern as string | undefined;
      const base = {
        policyName: policy.name,
        policyType: policy.type,
        policyId: policy.id,
        ruleId: rule.id,
        action: rule.action,
        severity: rule.severity,
      };

      if (requiredPattern) {
        try {
          const regex = new RegExp(requiredPattern);
          if (!regex.test(commitMessage)) {
            violations.push({ ...base, message: `Commit message does not match required format "${requiredPattern}"` });
          }
        } catch { /* invalid regex */ }
      }

      if (blockedPattern) {
        try {
          const flags = (cond.caseSensitive === false) ? 'i' : '';
          const regex = new RegExp(blockedPattern, flags);
          if (regex.test(commitMessage)) {
            violations.push({ ...base, message: `Commit message matches blocked pattern "${blockedPattern}"` });
          }
        } catch { /* invalid regex */ }
      }
    }
  }
  return violations;
}

/**
 * Called by the commit-msg hook with git's message file as $1 — the only
 * point where the NEW message exists. Exit 1 blocks the commit.
 */
export async function handleCommitMsg(msgFile: string): Promise<void> {
  debugLog('commit-msg', '=== GIT HOOK INVOKED ===', { msgFile });

  const hookCwd = process.cwd();
  const repoPath = getGitRoot(hookCwd);
  if (!repoPath) {
    debugLog('commit-msg', 'SKIP: not a git repo');
    return;
  }
  if (!isConnectedMode()) return;

  let raw = '';
  try {
    raw = fs.readFileSync(msgFile, 'utf-8');
  } catch (err: any) {
    debugLog('commit-msg', 'SKIP: cannot read message file', { message: err.message });
    return;
  }
  let commentChar = '#';
  try {
    const configured = execFileSync('git', ['config', '--get', 'core.commentChar'], {
      encoding: 'utf-8', cwd: hookCwd, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
    if (configured && configured !== 'auto') commentChar = configured;
  } catch { /* unset — git's default '#' */ }
  const commitMessage = commitMessageForPolicy(raw, commentChar);
  if (!commitMessage) return; // git aborts an empty message itself

  let violations: PolicyViolation[] = [];
  try {
    const policies = await api.getPolicies() as Array<{
      id: string;
      name: string;
      type: string;
      assignedAgents?: Array<{ id: string; name: string; slug: string }>;
      rules: Array<{ id: string; condition: string; action: string; severity: string }>;
    }>;
    // Same per-agent scoping as pre-commit (policyAppliesToCommit).
    const activeAgentSlugs = new Set(
      listActiveSessions(repoPath)
        .map((s) => (s.agentSlug || '').toLowerCase())
        .filter(Boolean),
    );
    violations = commitMessageViolations(
      policies.filter((p) => policyAppliesToCommit(p.assignedAgents, activeAgentSlugs)),
      commitMessage,
    );
  } catch (err: any) {
    debugLog('commit-msg', 'Policy fetch failed (non-fatal)', { message: err.message });
    return; // Don't block on API failure
  }

  if (violations.length === 0) {
    debugLog('commit-msg', 'PASS: no violations');
    return;
  }

  await enforcePolicyViolations(violations, { hook: 'commit-msg', repoPath, connected: true });
}

export function mapFindingSeverity(name: string): string {
  const critical = ['AWS Access Key', 'AWS Secret Key', 'Private Key', 'GitHub Token', 'GitHub PAT', 'Origin Git Password', 'Connection String'];
  const high = ['OpenAI Key', 'Anthropic Key', 'Stripe Key', 'Slack Token', 'JWT Token', 'API Key', 'Hardcoded Password'];
  if (critical.includes(name)) return 'critical';
  if (high.includes(name)) return 'high';
  return 'medium';
}

// The four GENERIC assignment rules below (`*_KEY=`, `*_TOKEN=`, `*_SECRET=`,
// `*_PASSWORD=`) match on the NAME of the thing being assigned, so they fire on
// any 10+ character value. The predicate that filters those is shared with the
// server-side scanner — see ../secret-rules.js for the reasoning and for why it
// is a generated copy rather than a shared package.
export const GENERIC_ASSIGNMENT_RULES = new Set([
  'Token Assignment', 'Secret Assignment', 'Key Assignment', 'Password Assignment',
  // Not `*_PASSWORD` but just as name-based, and its quotes are optional, so
  // `password: cred.password` matched until it was filtered too.
  'Hardcoded Password',
]);

/**
 * True when a name-based rule's match is plainly not a secret: a reference or
 * placeholder (isNonSecretAssignmentValue), or an unquoted variable/property
 * read in a source file (isCodeReferenceValue).
 */
export function isNonSecretAssignmentFinding(filePath: string, ruleName: string, match: RegExpExecArray | RegExpMatchArray): boolean {
  const value = match[1] || match[0];
  const isPassword = ruleName === 'Password Assignment' || ruleName === 'Hardcoded Password';
  if (isNonSecretAssignmentValue(value, isPassword)) return true;
  // Quoted when the character just before the captured value is a quote.
  const at = match[1] ? match[0].lastIndexOf(match[1]) : -1;
  const quoted = at > 0 && /['"`]/.test(match[0][at - 1]);
  return isCodeReferenceValue(filePath, value, quoted);
}

// Patterns for pre-commit scanning (non-global flags for single match per line)
// Patterns are exported as a named const so the test file can iterate them and
// so the README's advertised count can be regenerated with a one-liner:
//   node -e "console.log(require('./dist/commands/hooks').PRE_COMMIT_PATTERNS.length)"
export const PRE_COMMIT_PATTERNS = [
  { name: 'AWS Access Key', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'AWS Secret Key', regex: /(?:aws_secret_access_key|secret_key)\s*[:=]\s*['"]?([A-Za-z0-9/+=]{40})/i },
  { name: 'Private Key', regex: /-----BEGIN\s+(?:RSA\s+|EC\s+|DSA\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/ },
  { name: 'GitHub Token', regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}/ },
  { name: 'GitHub PAT', regex: /github_pat_[A-Za-z0-9_]{50,}/ },
  { name: 'Origin Git Password', regex: /(?<![A-Za-z0-9_-])ogp_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/ },
  { name: 'OpenAI Key', regex: /sk-[A-Za-z0-9]{32,}/ },
  { name: 'Anthropic Key', regex: /sk-ant-[A-Za-z0-9-]{32,}/ },
  { name: 'Stripe Key', regex: /sk_(?:live|test)_[A-Za-z0-9]{24,}/ },
  { name: 'Slack Token', regex: /xox[bpors]-[0-9]{10,}-[a-zA-Z0-9-]+/ },
  { name: 'JWT Token', regex: /eyJ[a-zA-Z0-9_-]{10,}\.eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/ },
  { name: 'Connection String', regex: /(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp):\/\/[^\s'"]{10,}/i },
  { name: 'API Key', regex: /(?:api[_-]?key|apikey|api[_-]?secret|api[_-]?token)\s*[:=]\s*['"]([a-zA-Z0-9_\-]{20,})['"]/ },
  { name: 'Hardcoded Password', regex: /(?:password|passwd|pwd|db_password)\s*[:=]\s*['"]?([^'"\s]{8,})['"]?/i },
  { name: 'npm Token', regex: /npm_[A-Za-z0-9]{36,}/ },
  { name: 'Bearer Token', regex: /Bearer\s+[A-Za-z0-9_\-.]{20,}/ },
  // Generic *_TOKEN=, *_SECRET=, *_KEY=, *_PASSWORD= assignments
  { name: 'Token Assignment', regex: /\w+_TOKEN\s*[:=]\s*['"]?([A-Za-z0-9_\-/.+=]{10,})['"]?/i },
  { name: 'Secret Assignment', regex: /\w+_SECRET\s*[:=]\s*['"]?([A-Za-z0-9_\-/.+=]{10,})['"]?/i },
  { name: 'Key Assignment', regex: /\w+_(?:API_?)?KEY\s*[:=]\s*['"]?([A-Za-z0-9_\-/.+=]{10,})['"]?/i },
  { name: 'Password Assignment', regex: /\w+_PASSWORD\s*[:=]\s*['"]?([^\s'"]{8,})['"]?/i },
  // ── Cloud provider credentials ──
  { name: 'GCP Service Account', regex: /"type"\s*:\s*"service_account"[\s\S]{0,500}"private_key"\s*:/ },
  { name: 'GCP API Key', regex: /AIza[0-9A-Za-z_-]{35}/ },
  { name: 'Azure Storage Key', regex: /(?:AccountKey|SharedAccessKey)=([A-Za-z0-9+/=]{64,})/ },
  { name: 'Cloudflare API Token', regex: /(?:cloudflare[_-]?api[_-]?token|CF_API_TOKEN)\s*[:=]\s*['"]?([A-Za-z0-9_-]{40})['"]?/i },
  // ── Comms / messaging ──
  { name: 'Twilio Account SID', regex: /\bAC[a-f0-9]{32}\b/ },
  { name: 'Twilio Auth Token', regex: /\bSK[a-f0-9]{32}\b/ },
  { name: 'SendGrid API Key', regex: /SG\.[A-Za-z0-9_-]{22,}\.[A-Za-z0-9_-]{43,}/ },
  { name: 'Mailgun Key', regex: /\bkey-[a-f0-9]{32}\b/ },
  { name: 'Discord Bot Token', regex: /[MN][A-Za-z0-9_-]{23}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/ },
  { name: 'Telegram Bot Token', regex: /\b\d{9,10}:[A-Za-z0-9_-]{35}\b/ },
  // ── Infrastructure / PaaS ──
  { name: 'DigitalOcean Token', regex: /\bdop_v1_[a-f0-9]{64}\b/ },
  { name: 'Heroku API Key', regex: /(?:heroku[_-]?api[_-]?key|HEROKU_API_KEY)\s*[:=]\s*['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i },
  { name: 'Firebase Server Key', regex: /AAAA[A-Za-z0-9_-]{7}:APA91b[A-Za-z0-9_-]{100,}/ },
  // ── Payments ──
  { name: 'Square Token', regex: /\bsq0(?:atp|csp|idp)-[A-Za-z0-9_-]{22,}\b/ },
  { name: 'PayPal Access Token', regex: /access_token\$production\$[a-z0-9]{16}\$[a-f0-9]{32}/ },
  // ── Observability / APM ──
  { name: 'Datadog API Key', regex: /(?:dd[_-]?api[_-]?key|DATADOG_API_KEY)\s*[:=]\s*['"]?([a-f0-9]{32})['"]?/i },
  { name: 'Datadog App Key', regex: /(?:dd[_-]?app[_-]?key|DATADOG_APP_KEY)\s*[:=]\s*['"]?([a-f0-9]{40})['"]?/i },
  { name: 'New Relic Key', regex: /\bNRAK-[A-Z0-9]{27}\b/ },
  { name: 'PagerDuty Key', regex: /(?:pagerduty[_-]?api[_-]?key|PAGERDUTY_API_KEY)\s*[:=]\s*['"]?([yuzn][A-Za-z0-9_-]{19,})['"]?/i },
  // ── Dev tools ──
  { name: 'Snyk Token', regex: /(?:snyk[_-]?token|SNYK_TOKEN)\s*[:=]\s*['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})['"]?/i },
  { name: 'npmrc Auth', regex: /\/\/[^/\s]+\/:_authToken=([A-Za-z0-9_+=-]{16,})/ },
  // ── Generic high-value ──
  { name: 'Password Hash', regex: /\w+_PASSWORD_HASH\s*[:=]\s*['"]?(\$2[aby]?\$[0-9]{2}\$[A-Za-z0-9./]{53}|[A-Za-z0-9+/=]{40,})['"]?/i },
];

// Glob pattern matching for pre-commit policy checks
export function matchGlobPreCommit(pattern: string, filepath: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<GLOBSTAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<<GLOBSTAR>>>/g, '.*')
    .replace(/\?/g, '.');
  const regex = new RegExp(`^${escaped}$`);
  return regex.test(filepath);
}

// Parse staged diff into file + line + content entries
export function parseStagedDiffLines(diff: string): Array<{ file: string; line: number; content: string }> {
  const lines = diff.split('\n');
  const result: Array<{ file: string; line: number; content: string }> = [];
  let currentFile = '';
  let currentLine = 0;

  for (const line of lines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue;

    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentLine = parseInt(hunkMatch[1], 10);
      continue;
    }

    if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('Binary ')) continue;

    if (line.startsWith('+') && !line.startsWith('++')) {
      result.push({ file: currentFile, line: currentLine, content: line.slice(1) });
      currentLine++;
      continue;
    }

    if (!line.startsWith('-')) {
      currentLine++;
    }
  }

  return result;
}

export interface StagedDiffRead {
  diff: string;
  files: string[];
  /** Staged files whose diff could not be read, so went unscanned. `file` is '' when the file list itself failed. */
  unscanned: Array<{ file: string; reason: string }>;
}

/**
 * Read the staged diff for the pre-commit scan. Exported for tests.
 *
 * A normal commit takes one `git diff --cached`. When that fails — over the
 * buffer or past the timeout — it falls back to one diff per staged file, so
 * an oversized file costs only itself instead of the whole scan. Binary files
 * cost nothing either way: git prints "Binary files … differ", not bytes.
 */
export function readStagedDiff(
  cwd: string,
  opts: { maxBuffer?: number; timeoutMs?: number; budgetMs?: number } = {},
): StagedDiffRead {
  const maxBuffer = opts.maxBuffer ?? 10 * 1024 * 1024;
  const timeout = opts.timeoutMs ?? 10_000;
  const budgetMs = opts.budgetMs ?? 60_000;
  const run = (args: string[], t = timeout) => execFileSync('git', args, {
    cwd, encoding: 'utf-8', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer, timeout: t,
  });
  const why = (err: any): string => err?.code === 'ENOBUFS' ? `diff larger than ${Math.round(maxBuffer / 1024 / 1024)} MB`
    : (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM') ? 'git diff timed out'
    : `git diff failed (${String(err?.message || err).split('\n')[0]})`;

  let files: string[];
  try {
    files = run(['diff', '--cached', '--name-only', '-z']).split('\0').filter(Boolean);
  } catch (err: any) {
    debugLog('pre-commit', 'ERROR: cannot list staged files', { message: err?.message });
    return { diff: '', files: [], unscanned: [{ file: '', reason: why(err) }] };
  }
  if (files.length === 0) return { diff: '', files, unscanned: [] };

  const diffArgs = ['diff', '--cached', '--no-color', '--no-ext-diff'];
  try {
    return { diff: run(diffArgs).trim(), files, unscanned: [] };
  } catch (err: any) {
    debugLog('pre-commit', 'whole staged diff unreadable — reading per file', { message: err?.message, files: files.length });
  }

  const parts: string[] = [];
  const unscanned: StagedDiffRead['unscanned'] = [];
  const deadline = Date.now() + budgetMs;
  for (const file of files) {
    const left = deadline - Date.now();
    if (left <= 0) { unscanned.push({ file, reason: 'scan time budget used up' }); continue; }
    try {
      // --literal-pathspecs: a name like `a[1].ts` must not be read as a glob.
      const part = run(['--literal-pathspecs', ...diffArgs, '--', file], Math.min(timeout, left)).trim();
      if (part) parts.push(part);
    } catch (err: any) {
      unscanned.push({ file, reason: why(err) });
    }
  }
  return { diff: parts.join('\n'), files, unscanned };
}

// ─── Git Hook: Pre-Push (F14) ─────────────────────────────────────────────

// ─── Git Hook: Prepare-Commit-Msg ────────────────────────────────────────
//
// Fires BEFORE the commit is made, so the trailer is part of the commit from
// the start. Replaces the old post-commit `--amend --no-verify` dance which
// mutated commit SHAs, bypassed the secret scanner, and invalidated GPG
// signatures. See docs/notes/SUBAGENT_AUDIT.md for the amend rationale and
// its removal.
//
// Invocation: `origin hooks git-prepare-commit-msg <msgFile> [source] [sha]`
//   msgFile — path to .git/COMMIT_EDITMSG
//   source  — one of: message, template, merge, squash, commit (optional)
//   sha     — commit SHA when source=commit (rebase/amend) (optional)
//
// Skip conditions:
//   • source=merge  — merge commit; user didn't write this message
//   • source=squash — squash merge; combining existing commits
//   • source=commit — rebase or --amend; already has trailers if applicable

/**
 * Resolve an agent display name from a model identifier.
 * Kept alongside the legacy post-commit block for consistency.
 */
// (resolveAgentDisplayName moved to agents/registry.ts)

/**
 * Build the Origin trailer lines for a session. Returns array of
 * "Name: Value" strings (no trailing newlines). Each line is suitable for
 * `git interpret-trailers --trailer=<line>`.
 *
 * Exported for testing.
 */
export function buildOriginTrailers(
  sessionId: string,
  model: string | undefined,
  promptCount: number,
  latestSnapshotId?: string | null,
  agentSlug?: string,
  subagentCount = 0,
  /** 1-based number of the committing turn's SERVER row (promptIndex + 1). */
  turnNumber?: number | null,
): string[] {
  const shortId = sessionId.slice(0, 12);
  const agentName = resolveAgentDisplayName(model, agentSlug);
  const parts = [shortId, agentName];
  if (promptCount > 0) parts.push(promptCount === 1 ? '1 prompt' : `${promptCount} prompts`);
  // `N prompts` counts THIS LAUNCH's prompts. The server read it as the
  // session's ordinal, which holds only until the session is launched a second
  // time: prod 47b6f0e4 committed in row 27 under a trailer saying "4 prompts"
  // and the commit was anchored to row 3. The row itself needs no counting.
  if (Number.isInteger(turnNumber) && (turnNumber as number) > 0) parts.push(`turn ${turnNumber}`);
  if (subagentCount > 0) parts.push(subagentCount === 1 ? '1 sub-agent' : `${subagentCount} sub-agents`);
  const trailers: string[] = [`Origin-Session: ${parts.join(' | ')}`];
  if (latestSnapshotId) trailers.push(`Origin-Snapshot: ${latestSnapshotId}`);
  return trailers;
}

// Files staged for the in-flight commit — the ground truth for "what is being
// committed", used to attribute the commit to the session that produced them.
export function stagedCommitFiles(repoPath: string): string[] {
  try {
    return execFileSync('git', ['diff', '--cached', '--name-only'], { windowsHide: true, cwd: repoPath, encoding: 'utf-8', timeout: 5_000 })
      .trim().split('\n').filter(Boolean);
  } catch { return []; }
}

// The set of files a session changed — from its recorded per-prompt mappings
// and/or a name-only diff against its baseline (the session-start shadow, or
// the session-start HEAD). Used to match a commit to the session that made it.
export function sessionTouchedFiles(state: SessionState, repoPath: string): Set<string> {
  const files = new Set<string>();
  // Prefer the precise per-session file list the agent's own capture recorded.
  for (const pm of (state.completedPromptMappings || [])) {
    for (const f of (pm?.filesChanged || [])) if (typeof f === 'string') files.add(f);
  }
  // The turn that is running RIGHT NOW is the one most likely committing, and
  // its writes are not in any completed mapping yet.
  for (const f of inFlightEditedFiles(state as any)) files.add(f);
  if (files.size > 0) return files;
  // A session that has not had a single prompt has done no work; the
  // working-tree fallback below would hand it every dirty file in the tree.
  // Prod vodka 2c82b8a: the previous Claude conversation was re-opened nine
  // seconds after the real one started, recorded no prompt, and its "touched
  // files" — the other session's uncommitted work — tied the overlap score,
  // which sent the decision to process detection and a Codex zombie.
  if ((state.prompts || []).length === 0) return files;
  // The baseline diff is for a session with NO recorded turns — a hookless
  // agent's first turn, nothing captured yet. A session whose turns are
  // recorded and list no files did not write them; diffing the tree from
  // session start would hand it every file anyone changed since (b3b45536:
  // one closed read-only turn, and a stranger's README edit was "touched").
  if ((state.completedPromptMappings || []).length > 0) return files;
  // Fallback (no recorded mappings): diff the working tree against the session's
  // baseline. Only meaningful when the baseline is the session's OWN start
  // shadow — a shared clean HEAD would sweep in other sessions' edits.
  const base = state.sessionStartShadowSha || state.headShaAtStart;
  if (base && /^[a-f0-9]{7,40}$/i.test(base)) {
    try {
      const out = execFileSync('git', ['diff', '--name-only', base], { windowsHide: true, cwd: repoPath, encoding: 'utf-8', timeout: 5_000 });
      for (const f of out.trim().split('\n').filter(Boolean)) files.add(f);
    } catch { /* baseline unreachable */ }
  }
  return files;
}

/**
 * The live session, homed in another worktree of this repository, whose agent
 * process is running this commit (pickActiveSessionForCommit). Its home must
 * share the committing tree's git common dir — the rule post-commit's
 * keepSessionTheTrailerNames applies before it keeps the session the trailer
 * names, so both hooks agree. Exported for testing.
 */
export function siblingTreeOwner(
  others: SessionState[],
  hookCwd: string,
  ancestry: (sessions: SessionState[]) => AncestryPick<SessionState> = (s) => pickSessionsByCommitAncestry(s),
): SessionState | null {
  if (others.length === 0) return null;
  const byProcess = ancestry(others);
  if (byProcess.outcome !== 'owner') return null;
  const owner = byProcess.session;
  const hookTree = getWorkingGitRoot(hookCwd) || hookCwd;
  const commonHere = getGitCommonDir(hookTree);
  const commonHome = owner.repoPath && fs.existsSync(owner.repoPath) ? getGitCommonDir(owner.repoPath) : null;
  if (!commonHere || !commonHome || !sameDir(commonHere, commonHome)) {
    debugLog('prepare-commit-msg', 'skip: the agent running this commit is homed in another repository', {
      session: owner.sessionId.slice(0, 12), home: owner.repoPath, hookTree,
    });
    return null;
  }
  debugLog('prepare-commit-msg', 'attributed by process ancestry — the session\'s agent is running this commit from a sibling worktree', {
    session: owner.sessionId.slice(0, 12), depth: byProcess.depth, home: owner.repoPath, hookTree,
    owner: owner.ownerProcess?.name,
  });
  return owner;
}

export function pickActiveSessionForCommit(
  hookCwd: string,
  opts: {
    /**
     * Consider the session ended by hand in this tree whose conversation has
     * not prompted again (manuallyEndedSessionForTree): its turn is still
     * running. For the TRAILER only: post-commit must not record work on an
     * ended session.
     */
    afterManualEnd?: boolean;
  } = {},
): SessionState | null {
  // Read the staged list up front: besides scoring overlap between several live
  // sessions (below), it's the evidence that lets an idle-but-unended session be
  // reconsidered when staleness would otherwise leave no candidate at all.
  let stagedFiles: string[] = [];
  try { stagedFiles = stagedCommitFiles(hookCwd); } catch { /* fall through unscored */ }
  // Worktree-aware lookup: falls back to the main repo's sessions when the
  // hook runs inside a linked worktree (whose own git dir holds no session
  // files), then narrows multiple candidates by last-seen lifecycle cwd.
  const lookup = lookupSessionsForGitHook(hookCwd, { commitFiles: stagedFiles });
  let activeSessions = lookup.sessions;
  activeSessions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
  // The agent whose process is running `git commit` is the one committing. Its
  // hooks recorded that process (pid + start time) as the session's owner, and
  // this hook is its descendant: agent → shell tool → git → this hook. That is
  // not evidence about files or timing, it is the fact those rules estimate,
  // so it decides before them. A tie (one agent process, several sessions)
  // narrows the pool to that process's sessions; no owner among our ancestors
  // (a person's terminal, Windows, an IDE agent) leaves everything below as it
  // was. The session ended by hand whose turn is still running counts too.
  {
    const ended = opts.afterManualEnd ? manuallyEndedSessionForTree(hookCwd) : null;
    const pool = ended && !activeSessions.some((s) => s.sessionId === ended.sessionId)
      ? [...activeSessions, ended] : activeSessions;
    const byProcess = pickSessionsByCommitAncestry(pool);
    if (byProcess.outcome === 'owner') {
      debugLog('prepare-commit-msg', 'attributed by process ancestry — the session\'s agent is running this commit', {
        session: byProcess.session.sessionId.slice(0, 12), depth: byProcess.depth, ofActive: activeSessions.length,
        owner: byProcess.session.ownerProcess?.name,
      });
      return byProcess.session;
    }
    // No owner in this tree's pool. The agent may be committing in a SIBLING
    // worktree of its home (`cd ../other-wt && git commit`), and the tree
    // narrowing dropped its session as "working in another tree" before this
    // check could see it. Ask the same question of every live session of this
    // git common dir. Only a single owner may come from outside the narrowed
    // pool: a 'shared' answer there is one agent process with several
    // sessions, none of which this tree knows, and narrows nothing.
    if (byProcess.outcome === 'none') {
      const inPool = new Set(pool.map((s) => s.sessionId));
      const guest = siblingTreeOwner(lookup.live.filter((s) => !inPool.has(s.sessionId)), hookCwd);
      if (guest) return guest;
    }
    if (byProcess.outcome === 'shared') {
      const ids = new Set(byProcess.sessions.map((s) => s.sessionId));
      debugLog('prepare-commit-msg', 'process ancestry narrows to one agent process\'s sessions', {
        sessions: [...ids].map((id) => id.slice(0, 12)), ofActive: activeSessions.length,
      });
      // At least one live session stays: a tie needs two, the ended one is one.
      activeSessions = activeSessions.filter((s) => ids.has(s.sessionId));
    }
  }
  // The session ended by hand in this tree whose conversation has not prompted
  // again: the turn that ran `sessions end` is still the one running, and a
  // commit made now is its work (manuallyEndedSessionForTree). It ranks as a
  // session whose turn is OPEN would: below a live session at work on these
  // files right now — a commit announced by its shell, a staged file in its
  // open turn's ledger, a turn open at all — and above a live session whose
  // only claim is a FINISHED turn, or none. #1918 consulted it only when the
  // tree had no live session; the commit it was written for (12b4e4eaa, PR
  // #1911) was refused with a live session in the pool — b300fdf0, a quiet
  // sibling conversation in the same worktree, "no open turn and no recorded
  // turn touched any committed file" — and so still went out without a trailer.
  const endedInTurn = (): SessionState | null => {
    if (!opts.afterManualEnd) return null;
    const ended = manuallyEndedSessionForTree(hookCwd);
    if (!ended || activeSessions.some((s) => s.sessionId === ended.sessionId)) return null;
    return ended;
  };
  if (activeSessions.length === 0) {
    const ended = endedInTurn();
    if (!ended) return null;
    debugLog('prepare-commit-msg', 'attributed to the session ended by hand in this tree — its turn is still running', {
      session: ended.sessionId.slice(0, 12), staged: stagedFiles.length,
    });
    return ended;
  }
  if (activeSessions.length === 1) {
    const only = activeSessions[0];
    const verdict = loneSessionMayOwnCommit(only, stagedFiles, getWorkingGitRoot(hookCwd) || hookCwd);
    // A turn open or a write in flight: the live session is at work now.
    if (verdict.ok && (verdict.why === 'turn open' || verdict.why === 'in-flight edit')) return only;
    // Its own shell announced this commit: that IS the evidence, even when the
    // files are not in its ledger yet (edited and committed in one call).
    // post-commit applies the same rule, so both hooks agree.
    if (sessionRunningTheCommit([only], hookCwd, new Set(stagedFiles), (s) => inFlightEditedFiles(s as any)).session) {
      debugLog('prepare-commit-msg', 'attributed by the commit command in flight', { session: only.sessionId.slice(0, 12), staged: stagedFiles.length });
      return only;
    }
    // Not at work now. The turn ended by hand and still running outranks a
    // finished turn's file overlap, and a session with nothing to say.
    const ended = endedInTurn();
    if (ended) {
      debugLog('prepare-commit-msg', 'attributed to the session ended by hand in this tree — the live session is not at work on these files', {
        session: ended.sessionId.slice(0, 12), live: only.sessionId.slice(0, 12), staged: stagedFiles.length, liveVerdict: verdict.why,
      });
      return ended;
    }
    if (verdict.ok) return only;
    debugLog('prepare-commit-msg', 'skip: the only live session shows no evidence for the staged files', {
      session: only.sessionId.slice(0, 12), staged: stagedFiles.length, why: verdict.why,
    });
    return null;
  }

  // Strongest signal: attribute the commit to the session whose OWN changes
  // overlap the files being committed. This beats process-name guessing when
  // several agents are live, and refuses to credit a session that didn't touch
  // these files (the root of the "agy commit shown as Cursor" bug).
  try {
    // hookCwd, NOT the collapsed getGitRoot: git runs commit hooks from the
    // top of the working tree where the commit happens. For a linked
    // worktree, reading the staged list at the MAIN repo returned the wrong
    // (usually empty) set — so worktree commits never scored an overlap,
    // fell through to process detection, and mostly went unattributed
    // (production session 5606d120: zero FK-linked commits).
    const staged = new Set(stagedFiles);
    // The session whose shell is running the commit is the one committing —
    // said by its own pre-tool-use hook before the command ran, so it holds
    // when the files do not: a command that edits and commits in one call is
    // here before its ledger has the edit, and the overlap rule below then
    // found the staged file in the finished turns of yesterday's conversation
    // in the same worktree (6b770703 / ff9131bd, 2026-09-20). See
    // sessionRunningTheCommit for when it declines.
    const committing = sessionRunningTheCommit(activeSessions, hookCwd, staged, (s) => inFlightEditedFiles(s as any));
    if (committing.session) {
      debugLog('prepare-commit-msg', 'attributed by the commit command in flight', {
        session: committing.session.sessionId.slice(0, 12), staged: staged.size, ofActive: activeSessions.length,
      });
      return committing.session;
    }
    if (staged.size > 0) {
      // A session MID-TURN whose in-flight writes are being committed is the
      // one committing. Completed mappings say who wrote these files at some
      // point; an open turn with these files in its ledger says who is
      // writing them now, which is the question `git commit` asks.
      const midTurn = activeSessions.filter((s) =>
        inFlightEditedFiles(s as any).some((f) => staged.has(f)));
      if (midTurn.length === 1) {
        debugLog('prepare-commit-msg', 'attributed by in-flight turn', {
          session: midTurn[0].sessionId.slice(0, 12), staged: staged.size,
        });
        return midTurn[0];
      }
      // No live session is at work on these files. With none mid-turn at all,
      // the turn ended by hand and still running outranks the finished-turn
      // overlap and the process/cwd/recency guesses below; a live session
      // mid-turn keeps those rules.
      if (!activeSessions.some((s) => s.activeTurn && Number.isInteger(s.activeTurn.index))) {
        const ended = endedInTurn();
        if (ended) {
          debugLog('prepare-commit-msg', 'attributed to the session ended by hand in this tree — no live session is mid-turn', {
            session: ended.sessionId.slice(0, 12), staged: staged.size, ofActive: activeSessions.length,
          });
          return ended;
        }
      }
      const scored = activeSessions
        .map((s) => {
          const touched = sessionTouchedFiles(s, s.repoPath || hookCwd);
          let overlap = 0;
          for (const f of staged) if (touched.has(f)) overlap++;
          return { s, overlap };
        })
        .filter((x) => x.overlap > 0)
        .sort((a, b) => b.overlap - a.overlap);
      // Clear winner only: the best overlap must strictly beat the runner-up.
      if (scored.length === 1 || (scored.length > 1 && scored[0].overlap > scored[1].overlap)) {
        debugLog('prepare-commit-msg', 'attributed by staged-file overlap', {
          session: scored[0].s.sessionId.slice(0, 12), overlap: scored[0].overlap, staged: staged.size,
        });
        return scored[0].s;
      }
      // A tie is decided AMONG THE TIED, never outside them. Falling through
      // to process detection over the whole pool handed prod vodka's commit
      // to a Codex session with half the overlap, because a Codex process
      // happened to be running: two Claude sessions tied on four files and
      // the zombie with two won.
      if (scored.length > 1) {
        const top = scored[0].overlap;
        const tied = scored.filter((x) => x.overlap === top).map((x) => x.s);
        const picked = breakTie(tied, hookCwd);
        if (picked) {
          debugLog('prepare-commit-msg', 'attributed among tied overlap', {
            session: picked.sessionId.slice(0, 12), overlap: top, tied: tied.length,
          });
          return picked;
        }
        debugLog('prepare-commit-msg', 'tied overlap could not be broken', {
          overlap: top, tied: tied.map((s) => s.sessionId.slice(0, 12)),
        });
        return null;
      }
    }
  } catch { /* fall through to process detection */ }

  // Multiple sessions, no file evidence at all — disambiguate via process
  // detection.
  return breakTie(activeSessions, hookCwd);
}

/**
 * Among sessions that file evidence could not separate: the agent whose
 * process is running, then the one with a turn OPEN, then the one whose
 * lastCwd is exactly where git ran the hook, then the clearly more recent
 * one. Null when none of that separates them — don't guess.
 *
 * lastCwd sits this low on purpose. It used to decide BEFORE any of this, in
 * the candidate narrowing, and a session that had `cd`-ed into a subdirectory
 * lost both its commits to an idle sibling parked at the root (e1095412).
 */
function breakTie(pool: SessionState[], hookCwd?: string): SessionState | null {
  if (pool.length === 0) return null;
  if (pool.length === 1) return pool[0];
  for (const check of attributionPgrepChecks()) {
    try {
      if (safePgrep(check.cmd)) {
        const matched = pool.filter((s) => sessionMatchesAgent(s, check.slug));
        if (matched.length === 1) return matched[0];
      }
    } catch { /* no match */ }
  }
  const open = pool.filter((s) => s.activeTurn && Number.isInteger(s.activeTurn.index));
  if (open.length === 1) return open[0];
  if (hookCwd) {
    const atCwd = pool.filter((s) => sameDir(s.lastCwd, hookCwd));
    if (atCwd.length === 1) return atCwd[0];
  }
  const recency = (s: SessionState): number => Math.max(
    s.lastStopAt ? Date.parse(s.lastStopAt) || 0 : 0,
    s.startedAt ? Date.parse(s.startedAt) || 0 : 0,
  );
  const sorted = [...pool].sort((a, b) => recency(b) - recency(a));
  if (recency(sorted[0]) - recency(sorted[1]) >= RECENCY_TIEBREAK_MARGIN_MS) return sorted[0];
  return null;
}

/**
 * Called by .git/hooks/prepare-commit-msg.
 * Adds Origin-Session and Origin-Snapshot trailers to COMMIT_EDITMSG
 * before the commit is created. Never throws.
 */
export async function handlePrepareCommitMsg(
  msgFile: string,
  source?: string,
): Promise<void> {
  const stamped = await stampOriginTrailer(msgFile, source);
  // post-commit keeps a sibling-worktree session its trailer names only for a
  // freshly made commit, and asks the reflog which it was. On a starved host
  // that read fails, so leave the answer here while it is known: a marker when
  // this hook just stamped a fresh commit, and none — the stale one cleared —
  // for an amend, merge, squash, replay or a commit it did not stamp.
  // Follow-up to #2392 / 6f67706e; see fresh-stamp-marker.ts.
  try {
    let message: string | null = null;
    if (!stamped) {
      try { message = fs.readFileSync(msgFile, 'utf-8'); } catch { message = null; }
    }
    noteTrailerStamp(process.cwd(), source, stamped, message);
  } catch { /* best effort */ }
}

/**
 * The trailer work of handlePrepareCommitMsg. Returns the 12-char session token
 * the message now carries for a fresh commit this hook stamped (or found
 * already stamped for the session it picked), else null. Never throws.
 */
async function stampOriginTrailer(
  msgFile: string,
  source?: string,
): Promise<string | null> {
  debugLog('prepare-commit-msg', '=== GIT HOOK INVOKED ===', { msgFile, source });

  // Skip cases where we shouldn't be adding trailers:
  //   merge   — merge commit, author didn't write this
  //   squash  — squash merge, user is combining commits
  //   commit  — amend or rebase, existing message already has trailers if applicable
  if (source === 'merge' || source === 'squash' || source === 'commit') {
    debugLog('prepare-commit-msg', 'skip — source excluded', { source });
    return null;
  }

  try {
    if (!msgFile || !fs.existsSync(msgFile)) {
      debugLog('prepare-commit-msg', 'skip — msgFile missing', { msgFile });
      return null;
    }

    const hookCwd = process.cwd();
    const repoPath = getGitRoot(hookCwd);
    if (!repoPath) {
      debugLog('prepare-commit-msg', 'skip — not a git repo');
      return null;
    }

    // Respect commitLinking config
    const config = loadConfig();
    const commitLinkingConfig = config?.commitLinking || 'always';
    if (commitLinkingConfig === 'never') {
      debugLog('prepare-commit-msg', 'skip — commitLinking=never');
      return null;
    }

    // A rebase pick or cherry-pick arrives here with source=message, like
    // `git commit -m`, so the source=commit skip above never sees it. The copy
    // is not this session's work: stamping it put this session's trailer on
    // Codex's #1665 and #1670 when a merge session rebased them, and GitHub's
    // squash kept it. See commit-replay.ts.
    const replay = replayInProgress(hookCwd);
    if (replay) {
      debugLog('prepare-commit-msg', 'skip — the commit is a replay', { replay });
      return null;
    }

    let state = pickActiveSessionForCommit(hookCwd, { afterManualEnd: true });
    // No live session owns it: a person may be committing what a session left
    // uncommitted when it ended. Only its own recorded lines in the staged
    // patch can say so — see ended-session-commit-owner.ts.
    let endedOwner: EndedSessionOwner | null = null;
    if (!state) {
      endedOwner = endedSessionOwningStagedWork(hookCwd, repoPath);
      if (endedOwner) {
        state = endedOwner.state;
        debugLog('prepare-commit-msg', 'attributed to an ended session whose recorded lines are staged', {
          session: state.sessionId.slice(0, 12), endedAt: state.endedAt,
          prompts: endedOwner.promptIndexes, matchedLines: endedOwner.matchedLines,
        });
      }
    }
    if (!state) {
      debugLog('prepare-commit-msg', 'skip — no unambiguous active session');
      return null;
    }

    // Check existing message for Origin-Session trailer. If present AND the
    // session ID matches, we're done (interpret-trailers addIfDifferent would
    // also handle this but a fast-path avoids the subprocess).
    let existing: string;
    try {
      existing = fs.readFileSync(msgFile, 'utf-8');
    } catch (readErr: any) {
      debugLog('prepare-commit-msg', 'could not read msg file (non-fatal)', { message: readErr.message });
      return null;
    }
    const shortId = state.sessionId.slice(0, 12);
    // A trailer LINE, not the substring: a message that quotes a trailer in
    // its prose (a fix that names the incident commit's trailer — 85fe6022,
    // 2026-09-26) matched here and went out with no trailer at all.
    const trailerLine = new RegExp(`^Origin-Session:\\s*${shortId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'mi');
    if (trailerLine.test(existing)) {
      debugLog('prepare-commit-msg', 'trailer already present for this session');
      return shortId;
    }

    // Find latest snapshot for the Origin-Snapshot trailer. Not for an ended
    // session: its last snapshot is from before the person's own edits.
    let latestSnapshotId: string | undefined;
    if (state.sessionTag && !endedOwner) {
      try {
        const snapshots = listSnapshots(repoPath, state.sessionTag);
        if (snapshots.length > 0) latestSnapshotId = snapshots[snapshots.length - 1].id;
      } catch { /* no snapshots is fine */ }
    }

    // The trailer's count IS the commit's turn ordinal — the server anchors on
    // it — so it must be the live one, not whatever the last surviving hook
    // wrote. See livePrompts: a killed user-prompt-submit leaves state.prompts
    // one short for the whole turn that is committing.
    const trailers = buildOriginTrailers(
      state.sessionId,
      state.model,
      livePrompts(state).length,
      latestSnapshotId,
      state.agentSlug,
      state.subagentSpawns?.length || 0,
      // An ended session's committing turn is not its last prompt: it is the
      // latest turn whose recorded lines are in this commit.
      endedOwner
        ? serverRowForLocalTurn(Math.max(...endedOwner.promptIndexes), state.promptIndexBase) + 1
        : livePrompts(state).length > 0
          ? serverRowForLocalTurn(livePrompts(state).length - 1, state.promptIndexBase) + 1
          : null,
    );

    // Use git interpret-trailers to add the trailers in-place. This handles:
    //   • Placing trailers after existing Co-Authored-By / Signed-off-by lines
    //   • Adding the blank line separator if needed
    //   • De-duplication via --if-exists=addIfDifferent (if a trailer with the
    //     same name+value already exists, it's not added again)
    const args = [
      'interpret-trailers',
      '--in-place',
      '--if-exists=addIfDifferent',
      '--if-missing=add',
    ];
    for (const t of trailers) args.push(`--trailer=${t}`);
    args.push(msgFile);

    try {
      execFileSync('git', args, {
        windowsHide: true,
        cwd: repoPath,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 5000,
      });
      debugLog('prepare-commit-msg', 'trailers written', {
        sessionId: shortId,
        snapshotId: latestSnapshotId,
        trailerCount: trailers.length,
      });
      return shortId;
    } catch (trailerErr: any) {
      debugLog('prepare-commit-msg', 'interpret-trailers failed (non-fatal)', { message: trailerErr.message });
    }
  } catch (err: any) {
    // Never fail the commit because of Origin's trailer hook.
    debugLog('prepare-commit-msg', 'top-level error (non-fatal)', { message: err.message });
  }
  return null;
}

/**
 * The session that ENDED in this tree whose recorded lines the staged patch
 * adds, when exactly one did. Reads the staged patch only when there is a
 * candidate at all.
 */
export function endedSessionOwningStagedWork(hookCwd: string, repoPath: string): EndedSessionOwner | null {
  const seen = new Set<string>();
  const candidates = [...recentlyEndedSessionsForTree(hookCwd), ...recentlyEndedSessionsForTree(repoPath)]
    .filter((s) => !seen.has(s.sessionId) && seen.add(s.sessionId));
  const hookTree = getWorkingGitRoot(hookCwd) || hookCwd;
  const fromElsewhere = recentlyEndedSessionsReachingTree(hookTree).filter((s) => !seen.has(s.sessionId));
  if (candidates.length === 0 && fromElsewhere.length === 0) return null;
  // A live session that touched any staged file may be the author — the rules
  // above declined to pick between such sessions, and an ended one must not
  // settle it for them.
  const staged = new Set(stagedCommitFiles(hookCwd));
  const liveClaim = listSessionsForGitHook(hookCwd, { commitFiles: [...staged] })
    .some((s) => [...sessionTouchedFiles(s, repoPath)].some((f) => staged.has(f)));
  if (liveClaim) {
    debugLog('prepare-commit-msg', 'ended-session check skipped — a live session touched a staged file', { staged: staged.size });
    return null;
  }
  let patch = '';
  try {
    patch = execFileSync('git', ['diff', '--cached', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '-U0'], {
      windowsHide: true, cwd: hookCwd, encoding: 'utf-8', timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    });
  } catch { return null; }
  return pickEndedSessionByContent(candidates, patch)
    ?? pickEndedForeignSessionByFiles(fromElsewhere, hookTree, getBranch(hookCwd), [...staged]);
}

/**
 * Called by .git/hooks/pre-push.
 * Pushes origin-sessions branch and refs/notes/origin alongside the user's push.
 *
 * Everything this hook publishes on its own goes to the configured `origin`
 * only — never to the remote a push happens to target. refs/notes/origin can
 * hold redacted prompt text (by default, and in older notes whatever the
 * current setting), and a `git push upstream` to an open-source project or a
 * customer's repository must not copy it there. `origin push-metadata <remote>`
 * publishes elsewhere, deliberately.
 */
export async function handlePrePush(): Promise<void> {
  debugLog('pre-push', '=== GIT HOOK INVOKED ===');

  const hookCwd = process.cwd();
  const repoPath = getGitRoot(hookCwd);
  if (!repoPath) {
    debugLog('pre-push', 'SKIP: not a git repo');
    return;
  }

  const execOpts = {
    windowsHide: true,
    encoding: 'utf-8' as const,
    cwd: repoPath,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    timeout: 15_000,
  };

  // Without an `origin` there is nowhere Origin publishes to automatically, but
  // the push-block gate below still applies: governance covers the user's push
  // whatever remote it targets.
  const originRemote = resolveAutoPublishRemote(repoPath);
  if (!originRemote) debugLog('pre-push', 'no origin remote: nothing is published automatically');

  // In connected mode, session data goes to the API — don't push
  // origin-sessions branch to repo remote (may be public).
  const config = loadConfig();
  const connected = !!(config?.apiKey && config?.apiUrl);

  // ── Agent-disabled push gate ──────────────────────────────────────
  // When the org opted in (Org.pushBlockMode) and the developer's coding
  // agent is disabled in Origin, abort the push. Team connected keys only —
  // solo keys self-manage their auto-enabled agents (the server also
  // bypasses them). Best-effort + fail policy lives in decidePushBlock:
  // a blocked decision exits non-zero so git aborts the push.
  if (config && connected && config.keyType !== 'solo' && config.accountType !== 'developer') {
    // The whole gate is wrapped so an internal bug (config read, etc.) can
    // NEVER abort a legitimate push — only the deliberate process.exit(1)
    // below blocks, and process.exit isn't catchable. Governance must fail
    // open on its own errors; the real backstop is the PR merge gate.
    try {
      const repoConfig = loadRepoConfig(repoPath);
      const agentCfg = loadAgentConfig();
      const slug = repoConfig?.agent || agentCfg?.agentSlug || undefined;

      let reachable = true;
      let allowed: boolean | undefined;
      let agentName: string | null = null;
      let serverMode: string | undefined;
      // Bound the check — a slow/down API must never stall the developer's
      // push; on timeout we treat it as unreachable and apply the fail policy.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      try {
        const r = (await api.pushCheck(slug, controller.signal)) as { allowed?: boolean; agentName?: string | null; mode?: string };
        allowed = r?.allowed;
        agentName = r?.agentName ?? null;
        serverMode = r?.mode;
      } catch {
        reachable = false; // network/API error/timeout — apply cached fail policy
      } finally {
        clearTimeout(timeout);
      }

      // Refresh the cached mode whenever we reached the server, so a later
      // offline push applies the org's real fail policy.
      if (reachable && serverMode && serverMode !== config.pushBlockMode) {
        try { saveConfig({ ...config, pushBlockMode: serverMode }); } catch { /* cache is best-effort */ }
      }

      const decision = decidePushBlock({ reachable, allowed, agentName, cachedMode: config.pushBlockMode });
      if (decision.block) {
        console.error(`\n  ✖ Origin: push blocked — ${decision.reason}.`);
        console.error('    Ask an admin to enable your agent in Origin, then push again.');
        console.error('    To override this one push: git push --no-verify\n');
        debugLog('pre-push', 'BLOCKED', { reason: decision.reason, slug, reachable });
        process.exit(1);
      }
      debugLog('pre-push', 'push gate passed', { reachable, allowed, slug });
    } catch (err: any) {
      // Fail open on any unexpected internal error — never block a push due
      // to a gate bug.
      debugLog('pre-push', 'push gate errored — allowing push', { message: err?.message });
    }
  }

  // Push the origin-sessions branch — connected OR standalone. The branch
  // carries the full per-prompt payloads (+ diffs) that let AI blame survive a
  // clone or a re-connect to a DIFFERENT Origin org: the server imports it on
  // connect. It carries prompt text, so whether and where it goes is the one
  // decision every path shares (sessionBranchPushTarget): never with
  // pushStrategy 'false'; only to a configured snapshotRepo when there is one
  // (never ALSO to `origin`); otherwise to `origin` with the prompt opt-in or
  // pushStrategy 'always'. This push is the user's own, so it is the publish
  // moment for pushStrategy 'prompt'.
  //
  // Everything from here to the end shares ONE budget
  // (PRE_PUSH_PUBLISH_BUDGET_MS): whatever does not fit is left to the next
  // push, never allowed to hold this one for minutes.
  const publishStart = Date.now();
  const budgetLeft = () => Math.max(0, PRE_PUSH_PUBLISH_BUDGET_MS - (Date.now() - publishStart));
  const extraRefs: PrePushRef[] = [];
  // OR-108 (D1): refresh which RhodeCode hosts govern prompts (stale cache
  // only, short bound) before deciding what may go to this remote.
  if (connected) {
    try {
      const gov = await import('../../rhodecode-governance.js');
      await gov.refreshRhodeCodeGovernance({ fetchHosts: (ms) => api.rhodeCodeGovernance(ms), timeoutMs: Math.min(2_000, budgetLeft()) });
    } catch { /* the cached answer (and its latch) stands */ }
  }
  const sessionsTarget = sessionBranchPushTarget(repoPath, config, 'pre-push');
  if (!sessionsTarget) {
    debugLog('pre-push', 'SKIP origin-sessions push: not allowed by the publication policy');
    try {
      const { isGovernedRemote } = await import('../../rhodecode-governance.js');
      if (originRemote && isGovernedRemote(repoPath)) noteGovernedSessionsOnce(repoPath);
    } catch { /* a hint only */ }
  } else if (sessionsTarget.kind === 'snapshot') {
    // A different destination — its own push, inside the same budget.
    const pushed = pushSessionBranchTo(repoPath, sessionsTarget, { timeoutMs: budgetLeft() });
    debugLog('pre-push', pushed ? 'pushed origin-sessions' : 'origin-sessions push skipped', { target: sessionsTarget.kind });
  } else if (originRemote) {
    // Rides in the same push as the notes below.
    const ref = sessionBranchPrePushRef(repoPath, originRemote);
    if (ref) extraRefs.push(ref);
    else debugLog('pre-push', 'origin-sessions push skipped: no local branch');
  } else {
    debugLog('pre-push', 'origin-sessions push skipped: no origin remote');
  }

  // refs/notes/origin, the memory refs (prompt-text gate), the acceptance ref
  // and the origin-sessions branch, in ONE `git push` to origin: no force,
  // --no-verify, and on a non-fast-forward one fetch → per-ref reconcile
  // (`notes merge -s ours` for per-commit notes, the payload-level union for
  // memory) → one retry. A remote that refused every notes ref is skipped for
  // a day. Best-effort: never blocks the code push — only the governance
  // block above exits non-zero. Still BEFORE git sends the branch, so memory
  // is on the remote when the branch push's webhook triggers the import.
  if (!originRemote) {
    debugLog('pre-push', 'SKIP notes, memory and acceptance push: no origin remote');
    debugLog('pre-push', '=== GIT HOOK COMPLETE ===');
    return;
  }
  try {
    const pushStartedMs = Date.now();
    const published = publishPrePushRefs(repoPath, originRemote, { extraRefs, budgetMs: budgetLeft() });
    debugLog('pre-push', 'published Origin refs', { ...published });
    // Every memory ref on the remote now: nothing written is left unpublished.
    const landed = (o: unknown) => o === undefined || o === 'pushed' || o === 'up-to-date';
    if (MEMORY_NOTES_REFS.every(({ local }) => landed(published.outcomes[local]))) {
      clearUnpublishedMemory(repoPath, pushStartedMs);
    }
    // The branch push that follows fires a webhook only where the GitHub App
    // (or a GitLab hook) is installed, and never for the notes ref itself.
    // Tell the server directly so the Memory tab reflects this push, not the
    // next one — when memory actually moved. Bounded — a slow API must not
    // stall the developer's push.
    if (MEMORY_NOTES_REFS.some(({ local }) => published.outcomes[local] === 'pushed')) {
      await notifyRepoMemoryChanged(repoPath, 'pre-push', { remote: originRemote });
    }
  } catch (err: any) {
    debugLog('pre-push', 'Origin refs publish errored', { message: err?.message });
  }

  debugLog('pre-push', '=== GIT HOOK COMPLETE ===');
}

/**
 * OR-108 (D4): say once per repository why origin-sessions does not go to a
 * RhodeCode-governed remote. Remembered in <git-common-dir>/origin/.
 */
function noteGovernedSessionsOnce(repoPath: string): void {
  try {
    const common = gitDetailed(['rev-parse', '--git-common-dir'], { cwd: repoPath, timeoutMs: 5_000 });
    if (common.status !== 0 || !common.stdout.trim()) return;
    const marker = path.join(path.resolve(repoPath, common.stdout.trim()), 'origin', 'governed-sessions-hint');
    if (fs.existsSync(marker)) return;
    console.error('\n  Origin: origin-sessions is not published to RhodeCode-governed remotes; prompts stay in Origin behind the prompt grant.\n');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString() + '\n');
  } catch { /* a hint only */ }
}
