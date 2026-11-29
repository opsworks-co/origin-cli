import { publishLeftovers } from '../memory-publish-queue.js';
import { withClaudeHookLock } from '../claude-hook-lock.js';
import { variantAllowsRepoContext } from '../context-variant.js';
import { loadConfig, saveConfig, loadAgentConfig, saveAgentConfig, loadRepoConfig, isConnectedMode, ensureConfigDir } from '../config.js';
import { isRepoIgnored, matchIgnoredRepo } from '../ignore-repos.js';
import { decidePushBlock } from '../push-block.js';
import crypto from 'crypto';
import { detectTools } from '../tools-detector.js';
import { api, readAuthStatus } from '../api.js';
import { isSkippedScanPath, isNonSecretAssignmentValue } from '../secret-rules.js';
import { parseTranscript, estimateCost, formatTranscriptForDisplay, extractPromptFileMappings, setActivePricing, readCopilotModel, stripCopilotEnvelopes, scopeCapturedPath, buildDiffFromEdits } from '../transcript.js';
import { uploadPromptImages, applyImageDescriptions } from '../prompt-images.js';
import { findDuplicateStateForSession, carryForwardTurnState, findSameTagStateForResume, preferRicherSameSessionState } from '../session-dedup.js';
import {
  saveSessionState,
  loadSessionState,
  clearSessionState,
  findSessionByClaudeId,
  listActiveSessions,
  isSessionAlive,
  markSessionEnded,
  listAllActiveSessions,
  getGitDir,
  getGitRoot,
  getWorkingGitRoot,
  getGitCommonDir,
  getCanonicalRepoPath,
  gitDirFilePath,
  discoverGitRoot,
  discoverAllGitRoots,
  getHeadSha,
  getBranch,
  resolveSessionBranch,
  startHeartbeat,
  stopHeartbeat,
  isHeartbeatAlive,
  isProvisionalSessionId,
  getStatePath,
  reconcilePromptHistory,
  homePromptIndexByText,
  promptHistoryFromPriorState,
  type SessionState,
  type ToolCallRecord,
  currentTurnIndex,
  closeTurn,
  recordPromptShadow,
  recordPromptSubmittedAt,
  turnBaseline,
  applyRewritePairsToState,
  commitTurnOf,
} from '../session-state.js';
import { findNonGitVcsRoot } from '../vcs-root.js';
import { capCommitMessage, captureGitState, captureAgyDiff, getDirtyFiles, createShadowCommit, commitCombiningTips, commitWithInheritedFiles, mergeTreeOf, commitDiffScopedToPrompt, filesChangedSinceShadow, readFileAtRev, isUnsafeGitShowPath, gitIgnoredFiles, sameSha, MAX_DIFF_SIZE, MAX_PROMPT_DIFF_LEN } from '../git-capture.js';
import { capDiff, fitDiffToBudget } from '../diff-budget.js';
import { proveReplays, readReflogRewrites, replayedInto, rewriteReaches, type ReflogRewrites, type ReplayProof } from '../rewrite-proof.js';
import { provenAbandonedCommits } from '../abandoned-commits.js';
import { finalHunksForCaptures } from '../final-state-blame.js';
import { parseAntigravityTranscript, estimateAntigravityUsage, agyArgs } from '../antigravity-transcript.js';
import { claudeSessionName, cursorSessionName } from '../agent-session-name.js';
import { outOfRepoWrites, samePath as samePathNormalized, isInsideRepo as isInsideRepoNormalized, toRepoRelativePath } from '../paths.js';
import { WORKTREE_BOOTSTRAP_MAX_AGE_MS } from '../worktree-bootstrap.js';
// Moved to ./hooks/git-hooks.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { GENERIC_ASSIGNMENT_RULES, isNonSecretAssignmentFinding, PRE_COMMIT_PATTERNS, buildOriginTrailers, commitMessageForPolicy, commitMessageViolations, handleCommitMsg, handleGitPostCheckout, handleGitPostMerge, handlePreCommit, handlePrePush, handlePrepareCommitMsg, isNullRef, mapFindingSeverity, matchGlobPreCommit, parseStagedDiffLines, pickActiveSessionForCommit, policyAppliesToCommit, preCommitBudgetDecision, sessionTouchedFiles, stagedCommitFiles } from './hooks/git-hooks.js';
// Moved to ./hooks/post-commit.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { RECENCY_TIEBREAK_MARGIN_MS, applyAuthoredTotals, commitAuthoredDelta, commitTurnContentUnit, countDiffSignLines, excludeSessionsFromOtherTrees, filesNamedInDiff, gitCommitDate, handlePostCommit, inFlightEditedFiles, listSessionsForGitHook, listSessionsForGitHookUnscoped, loneSessionMayOwnCommit, pathNamesSession, pickCommitUpdateTargets, pickIdleOwnerByFileEvidence, pickRecentDevinSessionForRepo, pickSessionByFileOverlap, pickSessionForCommit, pinCodexCommitToProducer, renderAuthoredCommits, resolvePromptForCommit, safePgrep, sessionAuthoredSnapshot, sessionDurationMs, sessionToDateCommittedSnapshot, sessionTouchedAnyCommitFile, sessionTrees, uniquePgrepMatch, worksInAnotherTree } from './hooks/post-commit.js';
// Moved to ./hooks/after-file-edit.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { EDIT_HOOK_TOOL, adoptUnannouncedPrompts, buildLiveEditPromptChanges, cursorTranscriptPrompts, handleAfterFileEdit, resolveAfterFileEditCwd } from './hooks/after-file-edit.js';
// Moved to ./hooks/tool-use.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { LIVE_EDIT_MAX_ENTRIES, MAX_DISCOVERED_WORKTREES, PENDING_WRITE_MAX, SHELL_COMMAND_MAX, SHELL_PROBE_MAX_PENDING, attachReposForFiles, beginShellProbe, discoverWorkTreesFromCommand, endShellProbe, enforceFileRestrictions, extractFilePaths, handlePostToolUse, handlePostToolUseFailure, handlePreToolUse, matchGlob, noteShellWriteTurn, probeDepsFor, recordLiveEdits, toolCallFailed, treesToProbe } from './hooks/tool-use.js';
// Moved to ./hooks/session-start.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { ADOPT_IDLESS_MAX_AGE_MS, ORIGIN_FRAMEWORK_MARKER, agentFileCarriesFramework, agentReadsContextFromHook, durableRulesFileMessage, emitVisiblePreamble, expireStaleSessionsOnServer, handleSessionStart, maybeSpawnHistorySync, maybeSpawnMemoryBriefBackfill, resolveCodexThreadId, resumeBaseFromTranscript, resumeSeedApplies, selectReusableSession } from './hooks/session-start.js';
// Moved to ./hooks/user-prompt-submit.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { SESSION_START_RECENT_SHAS, budgetLockoutDecision, buildContextInjectionPayload, contextInjectionStampPath, conversationAnchorId, cursorIncomingChatId, cursorSessionReusable, enforceBudgetLockout, enforceSessionDurationLimit, fullContextAlreadyInjected, handleUserPromptSubmit, noteCheckoutContention, recordFullContextInjection, recordWorkTreeBaseline, retroactiveTurnFiles, selectRecoverableArchiveSession, stateMatchesIncomingChat } from './hooks/user-prompt-submit.js';
// Moved to ./hooks/stop.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { SHELL_PROBE_TOOL, WRITE_JOURNAL_TOOL, applyBudgetSignal, attestedCommitShas, baselineShaForTree, buildSubagentSummary, dropAdjacentCursorDiffReplays, dropForeignCommitsFromCapture, durableUpdate, excludeUntouchedSessionStartDirt, fileNamedInCommand, filesOwnedByTurn, getCursorConversationSummary, handleStop, headIsAttested, isInsideRepo, isSessionGoneError, journalFilesForTurn, keepRicherTurnCapture, normalizeTurnFiles, ownedRangeCommitShas, recordJournalEdits, recordProbedShellEdits, resolveAutoAgentSessionId, rewrittenCommitsPayload, serverRowForLocalTurn, sessionFilesFromRangeCapture, shouldAutoSnapshot, warnIfSpawnerRenamed } from './hooks/stop.js';
// Moved to ./hooks/session-end.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { CAPTURE_ID, applyLedgerCaptures, applyLiveLedger, buildMemoryEntry, buildPromptNoteEntries, buildSessionWriteData, captureStamp, describePromptImages, durableEnd, ensureServerSession, getWorkingTreeSha, handleSessionEnd, localTurnForServerRow, mergeFilesRead, mergePromptMappings, nestedRepoFilesWritten, nestedRepoWritesForOpenTurn, outOfRepoFilesFor, outOfRepoFilesFromEditsJson, promptMappingHasContent, recordDiscoveredWorkTreeEdits, repoRemoteUrl, resolveAgentSessionName, scheduleMemoryBriefRefresh, scopeSessionDiffToStart, sessionRepoRoots, spawnMemoryBriefChild, summarizePromptPayload, turnBaselineForServerRow, turnIdFor, withDerivedLineCounts } from './hooks/session-end.js';
export { CAPTURE_ID, applyLedgerCaptures, applyLiveLedger, buildMemoryEntry, buildPromptNoteEntries, buildSessionWriteData, captureStamp, describePromptImages, durableEnd, ensureServerSession, getWorkingTreeSha, handleSessionEnd, localTurnForServerRow, mergeFilesRead, mergePromptMappings, nestedRepoFilesWritten, nestedRepoWritesForOpenTurn, outOfRepoFilesFor, outOfRepoFilesFromEditsJson, promptMappingHasContent, recordDiscoveredWorkTreeEdits, repoRemoteUrl, resolveAgentSessionName, scheduleMemoryBriefRefresh, scopeSessionDiffToStart, sessionRepoRoots, spawnMemoryBriefChild, summarizePromptPayload, turnBaselineForServerRow, turnIdFor, withDerivedLineCounts };

export { SHELL_PROBE_TOOL, WRITE_JOURNAL_TOOL, applyBudgetSignal, attestedCommitShas, baselineShaForTree, buildSubagentSummary, dropAdjacentCursorDiffReplays, dropForeignCommitsFromCapture, durableUpdate, excludeUntouchedSessionStartDirt, fileNamedInCommand, filesOwnedByTurn, getCursorConversationSummary, handleStop, headIsAttested, isInsideRepo, isSessionGoneError, journalFilesForTurn, keepRicherTurnCapture, normalizeTurnFiles, ownedRangeCommitShas, recordJournalEdits, recordProbedShellEdits, resolveAutoAgentSessionId, rewrittenCommitsPayload, serverRowForLocalTurn, sessionFilesFromRangeCapture, shouldAutoSnapshot, warnIfSpawnerRenamed };

export { SESSION_START_RECENT_SHAS, budgetLockoutDecision, buildContextInjectionPayload, contextInjectionStampPath, conversationAnchorId, cursorIncomingChatId, cursorSessionReusable, enforceBudgetLockout, enforceSessionDurationLimit, fullContextAlreadyInjected, handleUserPromptSubmit, noteCheckoutContention, recordFullContextInjection, recordWorkTreeBaseline, retroactiveTurnFiles, selectRecoverableArchiveSession, stateMatchesIncomingChat };

export { ADOPT_IDLESS_MAX_AGE_MS, ORIGIN_FRAMEWORK_MARKER, agentFileCarriesFramework, agentReadsContextFromHook, durableRulesFileMessage, emitVisiblePreamble, expireStaleSessionsOnServer, handleSessionStart, maybeSpawnHistorySync, maybeSpawnMemoryBriefBackfill, resolveCodexThreadId, resumeBaseFromTranscript, resumeSeedApplies, selectReusableSession };

export { LIVE_EDIT_MAX_ENTRIES, MAX_DISCOVERED_WORKTREES, PENDING_WRITE_MAX, SHELL_COMMAND_MAX, SHELL_PROBE_MAX_PENDING, attachReposForFiles, beginShellProbe, discoverWorkTreesFromCommand, endShellProbe, enforceFileRestrictions, extractFilePaths, handlePostToolUse, handlePostToolUseFailure, handlePreToolUse, matchGlob, noteShellWriteTurn, probeDepsFor, recordLiveEdits, toolCallFailed, treesToProbe };

export { EDIT_HOOK_TOOL, adoptUnannouncedPrompts, buildLiveEditPromptChanges, cursorTranscriptPrompts, handleAfterFileEdit, resolveAfterFileEditCwd };

export { RECENCY_TIEBREAK_MARGIN_MS, applyAuthoredTotals, commitAuthoredDelta, commitTurnContentUnit, countDiffSignLines, excludeSessionsFromOtherTrees, filesNamedInDiff, gitCommitDate, handlePostCommit, inFlightEditedFiles, listSessionsForGitHook, listSessionsForGitHookUnscoped, loneSessionMayOwnCommit, pathNamesSession, pickCommitUpdateTargets, pickIdleOwnerByFileEvidence, pickRecentDevinSessionForRepo, pickSessionByFileOverlap, pickSessionForCommit, pinCodexCommitToProducer, renderAuthoredCommits, resolvePromptForCommit, safePgrep, sessionAuthoredSnapshot, sessionDurationMs, sessionToDateCommittedSnapshot, sessionTouchedAnyCommitFile, sessionTrees, uniquePgrepMatch, worksInAnotherTree };
export type { FileEvidenceSession } from './hooks/post-commit.js';

export { GENERIC_ASSIGNMENT_RULES, isNonSecretAssignmentFinding, PRE_COMMIT_PATTERNS, buildOriginTrailers, commitMessageForPolicy, commitMessageViolations, handleCommitMsg, handleGitPostCheckout, handleGitPostMerge, handlePreCommit, handlePrePush, handlePrepareCommitMsg, isNullRef, mapFindingSeverity, matchGlobPreCommit, parseStagedDiffLines, pickActiveSessionForCommit, policyAppliesToCommit, preCommitBudgetDecision, sessionTouchedFiles, stagedCommitFiles };
import { backfillCodexPromptMappings } from '../codex-prompt-mapping.js';
import { buildCodexThreadByCwdQuery } from '../codex-thread-query.js';
import {
  durableUpdateSession, durableEndSession, drainUpdateQueue, drainQueueFromHook,
  enqueueFailedUpdate, isRetriableApiError,
} from '../update-queue.js';
import { debugLog } from '../debug-log.js';
import {
  listRecentShas,
  backfillUnknownCommits,
  shouldAdvertiseHistory,
  writeSyncMarker,
  acquireBackfillLock,
  releaseBackfillLock,
  extractCommitDiff,
  mergeOwnDiff,
  mergeAbsorbedFiles,
  commitChangedFiles,
  syncRepoHistory,
  shouldSyncStandalone,
  hasFreshFailedAttempt,
  RECENT_SHAS_LIMIT,
  BACKFILL_TIMEOUT_MS,
  COMMIT_INGEST_TIMEOUT_MS,
} from '../history-backfill.js';
import {
  discoverCodexSessionData, findCodexRolloutPath, readCodexRolloutFile,
  getCodexPromptsTimeline, parseCodexRollout, isCodexInternalSubroutine,
  isKnownCodexInternalPrompt, findCodexRolloutByCwd,
  type PromptTimelineEntry, type CodexSessionData,
} from '../agents/codex.js';
import { maybeAutoSyncBenchmark } from '../benchmark-auto-sync.js';
import { readGeminiModel, discoverGeminiTranscriptPath, getGeminiPromptsTimeline } from '../agents/gemini.js';
import { getCursorModelFromDb, findCursorTranscriptJsonl, discoverCursorTranscript, type CursorTranscriptData } from '../agents/cursor.js';
// Re-exported: tests and external callers import these from hooks historically.
export { parseCodexRollout, isCodexInternalSubroutine } from '../agents/codex.js';
import {
  isSpecificModel, sessionMatchesAgent, isCodexLikeModel,
  attributionPgrepChecks, standalonePgrepChecks, resolveAgentDisplayName,
} from '../agents/registry.js';
import { isProcessRunning, uniqueMatchingId } from '../utils/process-detect.js';
import { ensureSqlite, querySqlite } from '../utils/sqlite.js';
import { attachOrphanCommitFiles } from '../prompt-completeness.js';
import { writeSessionFiles, pushSessionBranch, reconcileSessionBranchWithRemote, type PromptEntry, type PromptChange, type SessionWriteData } from '../local-entrypoint.js';
import { writeGitNotes, shouldIncludePromptText, syncNotesFromRemoteThrottled, syncNotesForSessionStart, pushMemoryNotes, pushAcceptanceNotes, foldStagedNotes, resolvePushRemote, type PromptNoteEntry } from '../git-notes.js';
import { publishMemoryNotes } from '../memory-transport.js';
import { parseMarkersFromTranscript, parseMarkersFromTranscriptPath, type OriginMarkers } from '../origin-markers.js';
import { redactSecrets } from '../redaction.js';
import { makeSyncBlock } from '../sync-block.js';
import { buildAttributionContext, buildFileAttributionContext } from '../attribution.js';
import { readDevinDesktopSessions, selectDevinSessionForRepo, type DevinDesktopSession } from '../devin-desktop.js';
import { discoverDevinCliSessionDataByPrompt, retagDevinFromProcess } from '../devin-cli.js';
import { queueDevinBackfill, drainDevinBackfills } from '../devin-backfill.js';
import { readDevinLiveSession } from '../devin-sessions-db.js';
import { maybeSyncDevinDesktop } from './devin.js';
import { writeHandoff, buildHandoffContext, extractTodosFromPrompts, handoffRepresentsWork } from '../handoff.js';
import { assembleRepoContext } from '../context-injection.js';
import { editSourceForAgent } from '../prompt-capture/types.js';
import { synthesizeSessionSummary, memorySummaryMode } from '../session-summary.js';
import { writeSessionMemory, writeCommitMemory, enrichDecisionsForSession, buildMemoryContext, buildMemoryPointerContext, buildStartupCheckContext, buildMemoryEscalationContext, buildPromptScopedMemoryContext, isMemoryReadCommand, isMemoryReadToolName, readRecentMemory, readAllSessionMemory, memoryUpdateTrigger, shouldWriteMemoryOnCommit, shouldWriteMemoryOnSessionEnd, summarizeFromCommitSubjects, buildMemoryBriefContext, readMemoryBrief, writeMemoryBrief, memoryBriefSignature, memoryBriefInputs, withoutPromptText, type SessionMemoryEntry } from '../memory.js';
import { buildRepoBriefContext, maybeSpawnBriefGeneration } from '../repo-brief.js';
import { backfillAcceptanceForSession } from '../acceptance.js';
import { addTodosFromSession, buildOpenTodosContext } from '../todo.js';
import {
  capturePromptEdits,
  dropOutOfRepoEdits,
  extractEditsFromToolCall,
  anchorEditPositions,
  backfillWriteBaselines,

  buildCapturesFromLedger,
  mergeLedgerWithTranscript,
} from '../prompt-capture/index.js';
import type { PromptCapture, PromptEdit } from '../prompt-capture/index.js';
import {
  isShellTool,
  shellCommandText,
  commandWritesFiles,
  shellWindowEdits,
  SHELL_WINDOW_SOURCE,
} from '../shell-write-capture.js';
import { isOriginAutoManagedPath, shouldIgnoreFile, stripIgnoredSectionsFromDiff } from '../ignore-patterns.js';
import { repoEntryExists } from '../vanished-watched-files.js';
import { ORIGIN_MANAGED_MARKER, PREAMBLE_VISIBLE_ANCHOR, stripOriginManagedBlock } from '../managed-block-diff.js';
import { normalizeToolHookPayload } from '../hook-payload.js';
import { manuallyEndedSessionIds, skipManuallyEndedHook } from '../manual-session-end.js';
import { skipCopilotTitleSessionHook } from '../copilot-title-session.js';
import { isCopilotSubagentHook } from '../copilot-subagent-hook.js';
import {
  listMirroredSessionsForTree,
  preferRegisteredSessionId,
  isPendingReservation,
  sessionTagFor,
  dropSessionMirror,
  finalRewriteOf,
} from '../session-state.js';
import { sessionWorkTree, shellWindowTarget, samePath, candidateDirsFromCommand, worktreesAmongCandidates } from '../session-worktree.js';
import { probeTree, touchedSince, type TreeProbe } from '../shell-command-probe.js';
import { readJournal, compactJournal, startWriteJournal, markTurn, readJournalEntries, journalPathsForTag, JOURNAL_WATCH_LOCK_STALE_MS } from '../write-journal-watch.js';
import { applyLedgerToMappings } from '../capture-from-ledger.js';
import { isSubagentSpawnTool, detectRenamedSpawner, SUBAGENT_SPAWN_TOOLS } from '../subagent-tools.js';
import { detectContention, contentionAdvice } from '../checkout-contention.js';
import { filesWrittenDuring, turnIdsInJournal } from '../write-journal.js';
import { parseSessionLimits, buildDurationBlockMessage, sendDesktopNotification } from '../session-limits.js';
import { handleAgentNotificationHook } from '../agent-notify.js';
import { copilotCodeMapHint, cursorCodeMapHint, devinCodeMapHint } from '../codemap/cursor-hint.js';
import { agyPreInvocationOutput } from '../codemap/agy-hint.js';
import { variantAllowsFileCards } from '../context-variant.js';
import {
  BUDGET_BLOCKING_AGENTS,
  writeBudgetLockNotice,
  clearBudgetLockNotice,
  buildBudgetBanner,
  buildBudgetWarningBanner,
} from '../budget-breach.js';
import { createSnapshot, condenseSnapshot, listSnapshots, condenseAndCleanupSession, cleanupSessionShadowBranch, type SnapshotMeta } from './snapshot.js';
import { execFileSync, spawn } from 'child_process';
import { toRepoRelative } from '../transcript-watch.js';
import { InheritedTooLarge, inheritedBaseline, inheritedBeforeStates, inheritedFileSources, type InheritedWindowDeps } from '../inherited-window-baseline.js';
import { gitLeftBlobsForTurn, readBlobContent } from '../git-moved-files.js';
import { renderFileDiff, withGitLineEndings } from '../write-journal-diff.js';
import { countDiffLines } from '../transcript-adapters.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import * as fzstd from 'fzstd';

// ─── Diff Filtering ─────────────────────────────────────────────────────
// Filter a unified diff to exclude files that were already dirty before the prompt.

export function filterUncommittedDiff(diffText: string, prePromptDirtyFiles: string[]): string {
  if (!diffText || prePromptDirtyFiles.length === 0) return diffText;
  const excludeSet = new Set(prePromptDirtyFiles);
  // Split on diff boundaries, keeping the delimiter
  const parts = diffText.split(/(?=^diff --git )/m);
  const kept: string[] = [];
  for (const part of parts) {
    const match = part.match(/^diff --git a\/(.*?) b\//);
    if (match && match[1] && excludeSet.has(match[1])) continue;
    kept.push(part);
  }
  return kept.join('').trim();
}

/**
 * Scope an Antigravity per-prompt capture to files THIS session actually EDITED,
 * dropping concurrent-agent dirt.
 *
 * A read-only agy turn (no tool call) is seen only by the watcher, which is
 * barred from refreshing the per-prompt baseline — so captureAgyDiff diffs a
 * STALE end-of-previous-prompt shadow against the live tree. In a working tree
 * shared with OTHER agents, an untracked file a DIFFERENT agent just created then
 * surfaces as this turn's work (the "did you commit it?" question showing
 * "+22 lines, 1 file" of a file it never touched). `filesEditedAbs` are the
 * ABSOLUTE paths this conversation's transcript records it editing/writing (never
 * another agent's files); `filesChanged`/`diff` are repo-relative from
 * captureAgyDiff. Any changed file not in the session's edited set is dropped from
 * the diff and the line counts are recomputed from what remains.
 *
 * No-op when the session recorded no edits (a parser miss must never zero a real
 * turn) or when nothing foreign is present.
 */
export function scopeAgyDiffToSessionEdits(
  repoPath: string,
  filesChanged: string[],
  diff: string,
  linesAdded: number,
  linesRemoved: number,
  filesEditedAbs: string[],
): { filesChanged: string[]; diff: string; linesAdded: number; linesRemoved: number; dropped: string[] } {
  const unchanged = { filesChanged, diff, linesAdded, linesRemoved, dropped: [] as string[] };
  const editedRel = new Set<string>();
  for (const abs of (filesEditedAbs || [])) {
    if (typeof abs !== 'string' || !abs) continue;
    const rel = path.relative(repoPath, abs);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) editedRel.add(rel);
  }
  if (editedRel.size === 0 || filesChanged.length === 0) return unchanged;
  const dropped = filesChanged.filter((f) => !editedRel.has(f));
  if (dropped.length === 0) return unchanged;
  const keptFiles = filesChanged.filter((f) => editedRel.has(f));
  const keptDiff = filterUncommittedDiff(diff, dropped);
  let a = 0, r = 0;
  for (const l of keptDiff.split('\n')) {
    if (l.startsWith('+') && !l.startsWith('+++')) a++;
    else if (l.startsWith('-') && !l.startsWith('---')) r++;
  }
  return { filesChanged: keptFiles, diff: keptDiff, linesAdded: a, linesRemoved: r, dropped };
}

export interface AgyPromptCorrection {
  promptIndex: number;
  promptText: string;
  filesChanged: string[];
  diff: string;
  uncommittedDiff: string;
  linesAdded: number;
  linesRemoved: number;
  authoritative: true;
  dropped: string[];              // the foreign files removed (for reporting)
  commitSha?: string;
  createdAt?: number;
}

/**
 * Backfill helper: given a session's STORED promptChanges and the ABSOLUTE paths
 * this agy conversation actually EDITED (from its transcript), compute the
 * authoritative per-prompt corrections needed to retroactively drop
 * concurrent-agent dirt that a stale watcher baseline swept in before the fix
 * shipped. Applies the same scoping as the live path (scopeAgyDiffToSessionEdits)
 * to each prompt and returns ONLY the prompts that actually shed a file, so the
 * caller writes the minimum. PURE (no IO) — the backfill script does the IO.
 *
 * `filesChanged` on a stored promptChange may be an array or a JSON string
 * (the server serializes it), so both are accepted.
 */
export function computeAgySessionCorrections(
  promptChanges: Array<{ promptIndex: number; promptText?: string; filesChanged?: unknown; diff?: string; linesAdded?: number; linesRemoved?: number; commitSha?: string | null; createdAt?: number }>,
  filesEditedAbs: string[],
  repoPath: string,
): AgyPromptCorrection[] {
  const asArray = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    if (typeof v === 'string' && v.trim()) { try { const p = JSON.parse(v); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; } catch { return []; } }
    return [];
  };
  // A correction is a LATER, narrower reading of a row already sent; stamped
  // now so the server ranks it above the row it corrects rather than treating
  // an unstamped payload as exempt from ordering.
  const captureStamp = newCaptureStamp('agyc');
  const out: AgyPromptCorrection[] = [];
  for (const pc of (promptChanges || [])) {
    const files = asArray(pc.filesChanged);
    if (files.length === 0) continue;
    const scoped = scopeAgyDiffToSessionEdits(repoPath, files, pc.diff || '', pc.linesAdded || 0, pc.linesRemoved || 0, filesEditedAbs);
    if (scoped.dropped.length === 0) continue;   // nothing foreign on this prompt
    out.push({
      ...captureStamp,
      promptIndex: pc.promptIndex,
      promptText: pc.promptText || '',
      filesChanged: scoped.filesChanged,
      diff: scoped.diff,
      // A committed prompt is no longer uncommitted; an uncommitted one keeps its
      // (now-scoped) diff. Mirrors the live path's uncommittedDiff derivation.
      uncommittedDiff: pc.commitSha ? '' : scoped.diff,
      linesAdded: scoped.linesAdded,
      linesRemoved: scoped.linesRemoved,
      authoritative: true,
      dropped: scoped.dropped,
      ...(pc.commitSha ? { commitSha: pc.commitSha } : {}),
      ...(typeof pc.createdAt === 'number' ? { createdAt: pc.createdAt } : {}),
    });
  }
  return out;
}

export interface AgyEmptyTurnRepair {
  promptIndex: number;
  promptText: string;
  filesChanged: string[];
  diff: string;
  uncommittedDiff: string;
  linesAdded: number;
  linesRemoved: number;
  authoritative: true;
  // The ground-truth capture record. The read path renders a turn from THIS
  // (synthesizePromptDiff), not from a hand-rolled diff string — see below.
  editsJson: string;
  commitSha?: string;
  createdAt?: number;
}

/**
 * Backfill helper for turns captured as EMPTY by the pre-#1226 agy path.
 *
 * When agy ran in its own worktree, capture diffed the canonical checkout —
 * a tree that never saw the edit — so the turn stored 0 files / +0 −0. Nothing
 * on the read side can heal that: the diff was never taken. But the transcript
 * still holds the edits WITH their content (write_to_file → CodeContent,
 * replace_file_content → TargetContent/ReplacementContent), so the turn can be
 * reconstructed from `promptEditRecords` — the same records the live path feeds
 * to buildDiffFromEdits.
 *
 * FILL-ONLY, deliberately. A prompt is repaired only when it RENDERS NOTHING
 * — both diff columns empty — and the transcript recorded edits for it. A
 * prompt that renders real content is never touched, so re-running this can't
 * degrade a good row, and a prompt the parser has no records for is left alone
 * rather than zeroed (absence of records is "unknown", not "nothing happened").
 *
 * The emptiness test is the DIFF, not `filesChanged`. A row can carry a file
 * list and still render "(no diff captured)" with +0/-0 — that is precisely the
 * half-repaired state a files-only backfill leaves behind, and keying on
 * filesChanged would make those rows permanently unrepairable. The read path
 * synthesizes the rendered diff from editsJson, so an empty diff here really
 * does mean nothing is on screen.
 *
 * PURE (no IO) — the backfill script does the IO.
 */
export function computeAgyEmptyTurnRepairs(
  promptChanges: Array<{ promptIndex: number; promptText?: string; filesChanged?: unknown; diff?: string; uncommittedDiff?: string; commitSha?: string | null; createdAt?: number }>,
  promptEditRecords: Array<Array<{ file: string; toolName: string; input: Record<string, unknown> }>>,
  workRoot: string,
): AgyEmptyTurnRepair[] {
  const asArray = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    if (typeof v === 'string' && v.trim()) { try { const p = JSON.parse(v); return Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []; } catch { return []; } }
    return [];
  };
  const out: AgyEmptyTurnRepair[] = [];
  for (const pc of (promptChanges || [])) {
    // Only fill blanks — never overwrite a turn that renders something.
    if ((pc.diff || '').trim()) continue;
    if ((pc.uncommittedDiff || '').trim()) continue;
    const records = promptEditRecords[pc.promptIndex] || [];
    if (records.length === 0) continue;   // no evidence → leave as-is

    // Rebuild against repo-relative paths so the stored files match what every
    // read surface (AI Blame, file lists, commit overlap) expects. An edit that
    // escaped the worktree is dropped rather than stored as an absolute path.
    const rel: Array<{ file: string; toolName: string; input: Record<string, unknown> }> = [];
    const files = new Set<string>();
    for (const r of records) {
      const p = path.relative(workRoot, r.file);
      if (!p || p.startsWith('..') || path.isAbsolute(p)) continue;
      const norm = p.split(path.sep).join('/');
      rel.push({ ...r, file: norm });
      files.add(norm);
    }
    if (rel.length === 0) continue;

    // Emit `editsJson`, NOT a hand-rolled diff string.
    //
    // The obvious move is to store buildDiffFromEdits() output in `diff`, and
    // it silently does not work. Reproduced twice against prod: PATCH a turn
    // with a well-formed diff built by that helper, and it reads back with
    // `diff` EMPTY while filesChanged and linesAdded persist — the turn then
    // renders "1 file changed +0 -0 … (no diff captured)". The write reports
    // success; only the screen is wrong, which is why this needs saying.
    //
    // The exact mechanism is NOT established. The first guess — that the
    // helper's placeholder `@@ @@` hunk header defeats the read path's line
    // scanners — is wrong: `countByFile` only requires a line starting with
    // `@@`, and `extractByFile` does not need a hunk header at all. Whatever
    // blanks it lives elsewhere in the session-detail read path, and the
    // control trial (same diff, real hunk header) was never completed because
    // prod started timing out. Do not repeat the "it's the @@ @@" claim
    // without running that trial.
    //
    // editsJson sidesteps the question: it is the first-class capture record,
    // the server synthesizes the rendered diff from it (synthesizePromptDiff)
    // with real hunk headers, and a non-empty edits array marks the row
    // authoritative on its own. Verified rendering correctly in the browser.
    const edits = rel.map((r) => ({
      file: r.file,
      op: r.toolName === 'Write' ? 'write' : 'edit',
      oldContent: r.toolName === 'Write' ? '' : String(r.input.old_string ?? ''),
      newContent: r.toolName === 'Write' ? String(r.input.content ?? '') : String(r.input.new_string ?? ''),
      source: 'transcript',
      // The transcript recorded the tool call itself, so the write was
      // OBSERVED — never the weaker `turn_window` guess.
      evidence: 'tool_call',
    }));

    // Line counts still come from the unified diff, which is the honest count
    // of changed lines; it is used for the numbers only, never stored.
    const counted = buildDiffFromEdits(rel as Array<{ file: string; toolName: string; input: Record<string, any> }>);
    if (!counted.trim()) continue;
    let linesAdded = 0, linesRemoved = 0;
    for (const l of counted.split('\n')) {
      if (l.startsWith('+') && !l.startsWith('+++')) linesAdded++;
      else if (l.startsWith('-') && !l.startsWith('---')) linesRemoved++;
    }
    out.push({
      ...captureStamp,
      promptIndex: pc.promptIndex,
      promptText: pc.promptText || '',
      filesChanged: [...files],
      diff: '',
      uncommittedDiff: '',
      linesAdded,
      linesRemoved,
      authoritative: true,
      editsJson: JSON.stringify({ edits }),
      ...(pc.commitSha ? { commitSha: pc.commitSha } : {}),
      ...(typeof pc.createdAt === 'number' ? { createdAt: pc.createdAt } : {}),
    });
  }
  return out;
}

/**
 * How recently another session must have been seen for its files to subtract
 * from ours. A state file is rewritten on every hook fire, so its mtime is a
 * live-ness proxy.
 *
 * Bounded because `listActiveSessions` returns everything not explicitly
 * ENDED — in a long-lived repo that includes months of sessions whose agent is
 * long gone. Letting those subtract would be worse than the bug being fixed:
 * a turn that edits through the SHELL leaves no tool-call mapping to protect
 * it, so any file some dead session once touched would vanish from it.
 */
const CONCURRENT_SESSION_WINDOW_MS = 30 * 60 * 1000;

/** How long a pre-tool-use write claim stays credible. Comfortably longer than
 *  the gap between a tool call starting and its post-tool-use ledger entry
 *  landing, short enough that a blocked or crashed call cannot hold a file
 *  hostage — and a claim that expires early is harmless, because by then the
 *  ledger has the file. */
export const PENDING_WRITE_TTL_MS = 5 * 60 * 1000;

/** Live (unexpired) pending-write claims, repo-relative. */
function pendingWriteFiles(state: SessionState, rel: (f: string) => string): Set<string> {
  const out = new Set<string>();
  const now = Date.now();
  for (const w of state.pendingWrites || []) {
    if (!w || typeof w.file !== 'string' || !w.file) continue;
    const t = Date.parse(w.at || '');
    if (Number.isFinite(t) && now - t > PENDING_WRITE_TTL_MS) continue;
    out.add(rel(w.file));
  }
  return out;
}

/**
 * Files this session's live ledger proves IT edited — the post-tool-use hook's
 * real-time record of each Edit/Write/MultiEdit. Repo-relative.
 *
 * Deliberately not sourced from completedPromptMappings: those are the surface
 * a leak corrupts, so trusting them to define ownership lets one bad
 * attribution disable the guard that would have caught the next one.
 *
 * TOOL CALLS ONLY, and that filter is the whole point of this function.
 *
 * The ledger stopped being a pure record of our own tool calls once the shell
 * paths started writing to it: `__shell_probe__`, `origin:shell-window` and
 * `origin:write-journal` all INFER their file lists from a bare
 * baseline..working-tree diff. On a shared checkout that diff is exactly the
 * other agents' in-progress work — it is the thing `uncommittedExcludeUnion`
 * exists to subtract, not evidence about who wrote what. `evidence:
 * 'command_probe'` reads like proof and is not: it means the tree moved while
 * one of our commands ran, which with five sibling agents on the same
 * checkout says nothing about authorship.
 *
 * Counting those entries as ours re-armed the precise feedback loop the
 * comment in `uncommittedExcludeUnion` claims is impossible, just through a
 * different door: a sibling's file lands in our ledger by inference (its own
 * mapping is not written until ITS Stop, so nothing excluded it yet) -> it is
 * now "ours" -> the exclusion's `if (!ours.has(r))` stops excluding it -> it
 * re-lands on every later turn, permanently. Measured on session 6e9947a5:
 * `apps/api/src/services/reconstructed-commits.ts`, a file this session never
 * opened, sat in its ledger under both inferred toolNames while the sibling
 * that actually wrote it held it in a commit of its own.
 *
 * Only `source === 'uncommitted'` is dropped, which is narrower than the
 * `!e.source || e.source === 'tool_call'` test the shell-window capture uses
 * for its `coveredFiles`. `'commit'` edits stay ours on purpose: they are
 * appended for a sha that `dropForeignCommitsFromCapture` already vetted by
 * trailer and committer identity, which is a real ownership check, whereas a
 * tree diff is none. Widening this to drop `'commit'` too would go past what
 * the measurement shows.
 *
 * A session whose writes ALL went through the shell therefore reports an
 * empty set and falls through to the `ownEditedFiles` fallback, which is the
 * behaviour that path was written for and already documents.
 */
function liveEditedFiles(state: SessionState, rel: (f: string) => string): Set<string> {
  const out = new Set<string>();
  for (const block of state.liveEdits || []) {
    for (const e of block?.edits || []) {
      if (!e || typeof e.file !== 'string' || !e.file) continue;
      // `command_named` is an exception to the source test below: the file
      // changed inside ONE command's before/after window AND that command's
      // own text named it. A sibling writing concurrently satisfies the
      // window but can never satisfy the naming, so this is proof, not
      // inference — and without it a shell-written file that any sibling also
      // claims gets excluded from the turn that really wrote it. Thirteen
      // sessions claim packages/cli/src/commands/hooks.ts in this repo, which
      // is why it never appeared on a single turn of session 6e9947a5.
      if (e.evidence === 'command_named') { out.add(rel(e.file)); continue; }
      if (e.source === 'uncommitted') continue;
      out.add(rel(e.file));
    }
  }
  return out;
}

/**
 * Our own edited-file set for the exclusion above.
 *
 * Prefers the live ledger. Falls back to completedPromptMappings ONLY when the
 * ledger is empty — a session running with ORIGIN_LIVE_CAPTURE=0, a state file
 * written by an older CLI, or a turn that has edited nothing yet. Without that
 * fallback those sessions would report `ours` as empty and hand every
 * sibling-claimed file to the exclusion, so a shell-only session would watch
 * its own work disappear. The fallback restores the previous behaviour exactly
 * where the previous behaviour was all we had, and nowhere else: once the
 * ledger has a single TOOL-CALL entry it wins, and the feedback loop stays
 * broken. "Tool-call" is load-bearing — see liveEditedFiles: the ledger also
 * carries tree-inferred shell entries, and letting those satisfy this test is
 * what re-armed the loop, because an inferred entry is the exclusion's own
 * output fed back in as its input.
 *
 * Known gap either way: a file written through the SHELL never reaches the
 * ledger as a tool call, so in a ledger-bearing session a sibling that also
 * claims it will get it excluded from ours. That is the safe direction — a turn missing a
 * contested file is a smaller lie than a turn claiming another agent's work.
 */
function ownEditedFiles(state: SessionState, rel: (f: string) => string): Set<string> {
  const live = liveEditedFiles(state, rel);
  // Our own in-flight claims are ours too — otherwise a sibling that touched
  // the same file first would take a write we are in the middle of making.
  for (const f of pendingWriteFiles(state, rel)) live.add(f);
  if (live.size > 0) return live;
  const fallback = new Set<string>();
  for (const m of state.completedPromptMappings || []) {
    for (const f of m.filesChanged || []) fallback.add(rel(f));
  }
  return fallback;
}

/**
 * Could this sibling session's claims describe a file in OUR working tree?
 *
 * The exclusion below compares sibling claims to ours as repo-relative STRINGS,
 * because that is the only name a git-derived claim ever has. Across linked
 * worktrees that string stops naming one file: `packages/cli/package.json` in
 * `.claude/worktrees/a` and the same path in `.claude/worktrees/b` are two
 * different files on disk, and a sibling writing its own copy says nothing
 * about ours. Excluding on the strings alone deletes real authored work — and
 * it does so hardest on the files a repo touches most, which is exactly the set
 * every session has open.
 *
 * Measured on session 97846e3a (Cursor, its own worktree): the turn window saw
 * its `packages/cli/package.json` +1/-1 version bump and skipped it as
 * `foreign` because three siblings — two in `.claude/worktrees/memory-todo-
 * review-9b9248`, one in `~/.cursor/worktrees/origin/05c3` — carried that path
 * in their own claims. Two other files went the same way and survived only
 * because Cursor's transcript had tool calls for them. The bump, written by
 * `node packages/cli/scripts/version-bump.cjs`, had none. It reached the
 * session header (post-commit reads git) and no turn's capture, which is the
 * `header_file_unclaimed_by_turns` contradiction `verify-capture` reports —
 * and, since a stored row is final, a permanent block on the release gate.
 *
 * Conservative in the direction that matters. Dropping a sibling here means we
 * STOP excluding its files, i.e. we claim more, so we drop one only when its
 * tree is KNOWN and is provably not ours:
 *
 *   • a sibling with no recorded tree is unknown, not elsewhere — kept, so the
 *     shared-checkout leak this exclusion exists for stays closed;
 *   • a sibling whose recorded tree is elsewhere but whose `lastCwd` is INSIDE
 *     our tree has moved here (an agent that `cd`-ed in by hand — see
 *     session-worktree.ts) and is kept;
 *   • if we cannot resolve our OWN tree, nothing is dropped.
 *
 * Residual risk, stated plainly: a sibling that writes into our tree by
 * absolute path while recording a different tree of its own is no longer
 * excluded here. That is the same blind spot `candidateDirsFromCommand` covers
 * from the other side, and it is rarer than the loss it replaces.
 */
export function siblingSharesOurTree(
  sibling: { repoPath?: string | null; repoPaths?: string[] | null; lastCwd?: string | null },
  ourTree: string | null | undefined,
): boolean {
  if (!ourTree) return true;
  if (!worksInAnotherTree(sibling, ourTree)) return true;
  return !!sibling.lastCwd && isInsideRepo(ourTree, sibling.lastCwd);
}

export function uncommittedExcludeUnion(state: SessionState): string[] {
  const set = new Set<string>();
  for (const f of state.prePromptDirtyFiles || []) set.add(f);
  for (const f of state.sessionStartDirtyFiles || []) set.add(f);
  for (const f of filesClaimedByOtherLiveSessions(state)) set.add(f);
  return Array.from(set);
}

/**
 * Files another live session in this checkout claims and we do not: part (c)
 * of `uncommittedExcludeUnion`, on its own for a caller that applies its own
 * pre-existing-dirt rule (the heartbeat's in-flight row). Repo-relative.
 */
export function filesClaimedByOtherLiveSessions(state: SessionState): string[] {
  const set = new Set<string>();
  // (c) Other-session-touched files. Iterate the active session registry on
  // this repo, gather their filesChanged / commit-derived filename lists,
  // and add any file we ourselves haven't touched. "Touched by us" is
  // defined as appearing in one of OUR completedPromptMappings.
  //
  // Paths are normalized to repo-relative FIRST. Mappings hold a mix: a tool
  // call records the absolute path it was handed, a git capture records the
  // repo-relative one. `filterUncommittedDiff` keys on
  // `diff --git a/<repo-relative>`, so every absolute entry added here matched
  // nothing and this exclusion quietly did half its job — the half covering
  // git-derived names, never the tool-derived ones that make up most agent
  // edits. Prod 0a8e2164 shared a checkout with a second Claude session and
  // was credited with its PublicLayout.tsx and Landing.tsx while this code was
  // already "excluding" them.
  try {
    const repoPath = state.repoPath;
    if (repoPath) {
      const rel = (f: string) => toRepoRelative(repoPath, f);
      // OUR files resolve against the tree we are writing in; a sibling's
      // resolve against the canonical repo they recorded them from. One
      // function cannot serve both roots, and using the canonical one for
      // ours is why a worktree session's ownership never matched: our
      // absolute paths came back as `.claude/worktrees/<name>/pkg/x.ts` while
      // every sibling and every git-derived name is `pkg/x.ts`.
      //
      // The two roots agree on the STRING for the same logical file, which is
      // the point — a worktree and its main checkout share a file layout, so
      // `pkg/x.ts` in either tree is the same name here. For a non-worktree
      // session workRoot IS repoPath and relOwn is rel.
      const workRoot = currentSessionWorkTree(state) || repoPath;
      const relOwn = (f: string) => toRepoRelative(workRoot, f);
      const now = Date.now();
      const others = listActiveSessions(repoPath).filter((s) => {
        if (s.sessionId === state.sessionId) return false;
        // Only a session seen recently is plausibly editing the tree we are
        // about to diff.
        const p = (s as any).__statePath;
        if (!p) return false;
        try {
          if (now - fs.statSync(p).mtimeMs > CONCURRENT_SESSION_WINDOW_MS) return false;
        } catch { return false; }
        // …and only one that is editing THIS tree. See siblingSharesOurTree.
        return siblingSharesOurTree(s, workRoot);
      });
      if (others.length > 0) {
        // What counts as OURS is the live per-edit ledger — the post-tool-use
        // hook recording each Edit/Write as it fires. NOT completedPromptMappings.
        //
        // Deriving ownership from our own mappings made the leak permanent:
        // the moment a foreign file landed in one of our rows, it became
        // "ours", which switched this exclusion OFF for that file, so it
        // landed again on the next turn, and the next. Measured on b629d2cb —
        // `packages/cli/src/commands/hooks.ts` belonged to session 97ad4482,
        // had leaked into our mappings hours earlier, and was still being
        // re-attributed to every one of our turns while sitting in the
        // exclusion's own blind spot. The ledger cannot feed that loop back:
        // it only ever records a tool call WE made.
        const ours = ownEditedFiles(state, relOwn);
        for (const other of others) {
          // A sibling's COMPLETED turns…
          for (const m of other.completedPromptMappings || []) {
            for (const f of m.filesChanged || []) {
              const r = rel(f);
              if (!ours.has(r)) set.add(r);
            }
          }
          // …and its turn IN FLIGHT. Its mappings are only written at ITS
          // Stop, so while it is mid-turn its edits are invisible here — and
          // mid-turn is exactly when our own turn is diffing the tree it is
          // writing to. b629d2cb was credited with 97ad4482's
          // commit-attribution.test.ts for precisely this reason: no sibling
          // mapping claimed it yet, so nothing excluded it.
          for (const f of liveEditedFiles(other, rel)) {
            if (!ours.has(f)) set.add(f);
          }
          // …and the write it has ANNOUNCED but not yet completed. Its ledger
          // entry lands after the bytes do, so between those two moments this
          // claim is the only thing that says the file is theirs.
          for (const f of pendingWriteFiles(other, rel)) {
            if (!ours.has(f)) set.add(f);
          }
        }
      }
    }
  } catch { /* listActiveSessions is best-effort */ }
  return Array.from(set);
}

// Session-aware amend rescue. For each SHA already in
// state.sessionCommitShas (post-commit hook recorded these — so they
// genuinely belong to THIS session), check if it's still reachable
// from HEAD. If NOT — typical signal of `git commit --amend`, which
// orphans the pre-amend SHA and creates a new commit with the same
// parent — find the replacement (same parent, reachable from HEAD)
// and substitute it in place.
//
// Critically: this NEVER adds a SHA we didn't already own. The
// previous helper walked `git log session-start..HEAD` and added
// every reachable commit, which silently picked up concurrent
// sessions' work and polluted pc.diff. This version only ever
// MUTATES entries; it never inflates the list.
/** Order-preserving, case-insensitive sha dedupe. First occurrence wins so the
 *  session's commit ORDER (oldest-first) survives. */
function dedupeShas(shas: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of shas || []) {
    const k = String(s).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/** One commit's patch-id — stable across a rebase, because it hashes the DIFF,
 *  not the parent pointers or the sha. Empty when git cannot answer (a merge,
 *  a pruned orphan). */
function commitPatchId(repoPath: string, sha: string): string {
  try {
    const show = execFileSync('git', ['show', '--no-color', sha], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 64 * 1024 * 1024,
    }).toString();
    const out = execFileSync('git', ['patch-id', '--stable'], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8', input: show,
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    }).toString().trim();
    return out.split(/\s+/)[0] || '';
  } catch { return ''; }
}

/** Subject line + the set of paths a commit touches. The fallback identity for
 *  a rebase copy whose patch-id MOVED: this repo bumps the CLI version on every
 *  rebase, so the rewritten commit carries two extra changed lines and hashes
 *  differently while being the same piece of work. */
function commitShape(repoPath: string, sha: string): { subject: string; files: string } | null {
  try {
    const out = execFileSync(
      'git', ['show', '--no-renames', '--name-only', '--format=%s', sha],
      { windowsHide: true, cwd: repoPath, encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
    ).toString().split('\n');
    const subject = (out[0] || '').trim();
    const files = out.slice(1).map((l) => l.trim()).filter(Boolean).sort().join('\n');
    if (!subject) return null;
    return { subject, files };
  } catch { return null; }
}

/**
 * Is `orphan` the pre-rebase copy of `candidate`?
 *
 * Identical patch-id is proof — `git patch-id --stable` hashes the diff, so a
 * rebase that only moves a commit onto a new base leaves it unchanged.
 *
 * When the patch-id MOVED we fall back to subject + changed-path set, because
 * a rebase here is rarely pure: resolving the version-file conflict re-bumps
 * `packages/cli/package.json`, so the rewritten commit differs by exactly the
 * version lines. Requiring BOTH the subject and the full path set to match
 * keeps that from collapsing two genuinely different commits — they would have
 * to share a subject AND touch exactly the same files.
 */
export function isRewriteOf(repoPath: string, orphan: string, candidate: string, reads?: CommitReads): boolean {
  // Shape first, patch-id second — same OR semantics, but the cheap test runs
  // on every candidate and the expensive one only on the survivors. The search
  // below scans a whole branch window, so computing a patch-id per candidate
  // would mean a full `git show` per commit.
  const shape = (sha: string) => (reads ? reads.shape(sha) : commitShape(repoPath, sha));
  const patchId = (sha: string) => (reads ? reads.patchId(sha) : commitPatchId(repoPath, sha));
  const sa = shape(orphan);
  const sb = shape(candidate);
  if (sa && sb && sa.subject === sb.subject && sa.files === sb.files && sa.files) return true;
  const a = patchId(orphan);
  const b = patchId(candidate);
  return !!a && !!b && a === b;
}

/**
 * Is every commit in this turn's window a REWRITE of a commit an EARLIER turn
 * of this session already produced?
 *
 * A rebase moves work it did not author. `git rebase` replaces sha A with a new
 * sha B carrying the same change, and B is created inside whatever turn ran the
 * rebase — so `baseline..HEAD` for that turn reports a diff, a file list and a
 * commit, none of which the turn wrote. Session b0c86852 turn 3 did nothing but
 * rebase, push and merge, and was billed turn 1's +99/-11 a second time under
 * the rewritten sha f9f7557d.
 *
 * `commitTurns` is what makes this answerable: it records every commit this
 * session produced against the turn that produced it, and it keeps the
 * PRE-rebase entry (21bd0037) alongside the rewrite (f9f7557d) — `git` itself
 * has forgotten the first, but we have not. A window commit that matches an
 * earlier turn's commit is that turn's work wearing a new sha.
 *
 * `isRewriteOf` is the same test the commit-identity rescue uses, and it is the
 * right one here for the reason its own docstring gives: on the real pair above
 * the patch-ids DIFFER (rebasing onto a new base moved them) while subject and
 * changed-path set match exactly.
 *
 * Deliberately ALL-or-nothing. A window holding one rewrite and one genuinely
 * new commit is a turn that really did author something, and must keep its
 * capture. This only answers "the whole window is somebody else's turn, moved".
 *
 * Requires a non-empty window: with nothing to explain there is no rebase to
 * find, and returning true would silence turns for the wrong reason.
 */
export function windowIsRebaseOfEarlierTurns(
  isRewrite: (priorSha: string, windowSha: string) => boolean,
  windowShas: string[],
  commitTurns: Array<{ sha?: string; turnId?: string }> | null | undefined,
  currentTurnId: string | null | undefined,
): boolean {
  const window = (windowShas || []).map((s) => (s || '').trim()).filter(Boolean);
  if (window.length === 0) return false;
  // Commits this session recorded against some OTHER turn. Same-turn entries
  // are excluded because the rewrite itself is one of them: post-commit files
  // the new sha under the turn the rebase ran in, so matching a commit against
  // its own row would let any commit explain itself.
  const prior = (commitTurns || [])
    .filter((c) => c && typeof c.sha === 'string' && c.sha
      && (!currentTurnId || c.turnId !== currentTurnId))
    .map((c) => (c.sha as string).trim());
  if (prior.length === 0) return false;
  return window.every((sha) =>
    prior.some((p) => p !== sha && isRewrite(p, sha)));
}

/** Commits reachable from HEAD in this session's window, newest-first — the
 *  pool a rebase's rewrites actually live in. Bounded: a long-lived branch
 *  should not turn the rescue into a full-history walk. */
function reachableWindowShas(repoPath: string, state: SessionState, gitOpts: any): string[] {
  const start = state.sessionStartShadowSha || state.headShaAtStart || '';
  const range = /^[a-fA-F0-9]{7,40}$/.test(start) ? `${start}..HEAD` : 'HEAD';
  for (const spec of [range, 'HEAD']) {
    try {
      const args = spec === 'HEAD'
        ? ['rev-list', '-n', '200', 'HEAD']
        : ['rev-list', '-n', '200', spec];
      const out = execFileSync('git', args, gitOpts).toString().trim();
      const list = out ? out.split('\n').map((l: string) => l.trim()).filter(Boolean) : [];
      if (list.length > 0) return list;
    } catch { /* range unreadable (rebased-away start) — fall through to HEAD */ }
  }
  return [];
}

/** The per-commit reads the rescue below compares commits with. */
export interface CommitReads {
  shape(sha: string): { subject: string; files: string } | null;
  patchId(sha: string): string;
  /** `rev-parse --verify --quiet <spec>`; '' when git cannot answer. */
  revParse(spec: string): string;
}

/**
 * The second parent of the LAST merge among `commits` (oldest first) — the
 * main a branch took in most recently. Empty when none of them is a merge or
 * git cannot answer. One git process.
 */
function lastAbsorbedParent(repoPath: string, commits: string[]): string {
  if (commits.length === 0) return '';
  try {
    const out = execFileSync('git', ['log', '--no-walk=unsorted', '--format=%H %P', ...commits], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000,
    }).toString();
    const second = new Map<string, string>();
    for (const line of out.split('\n')) {
      const [sha, , p2] = line.trim().split(' ');
      if (sha && p2) second.set(sha, p2);
    }
    let absorbed = '';
    for (const c of commits) if (second.has(c)) absorbed = second.get(c)!;
    return absorbed;
  } catch {
    return '';
  }
}

/**
 * The patch-id of `from..to` as ONE diff — what a squash of that range carries.
 * Empty when git cannot answer or the range changes nothing.
 */
function rangePatchId(repoPath: string, from: string, to: string): string {
  try {
    const diff = execFileSync('git', ['diff', '--no-color', '--no-renames', from, to], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 64 * 1024 * 1024,
    }).toString();
    if (!diff.trim()) return '';
    const out = execFileSync('git', ['patch-id', '--stable'], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8', input: diff,
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 16 * 1024 * 1024,
    }).toString().trim();
    return out.split(/\s+/)[0] || '';
  } catch {
    return '';
  }
}

/**
 * Answer those reads for many commits in four git processes.
 *
 * The rescue compares every orphan against every commit in the session window,
 * and each comparison used to spawn `git show` twice plus a `git show | git
 * patch-id` pair per side, answering the same commit again for the next orphan.
 * A squash-merged session leaves every commit an orphan, so the cost grew with
 * each commit made and was paid on every prompt submit: session d18ecaa2
 * (2026-09-14), 8 orphans, 1,448 git processes, 22 s of user-prompt-submit.
 *
 * Each batched answer is the one the per-commit read gives, because each is the
 * same git output, concatenated. Only exact 40-hex shas are looked up in the
 * batch; anything else (a short or dead sha, a spec the batch does not cover, a
 * batch git refused) falls back to the per-commit read, memoized.
 */
function prefetchCommitReads(repoPath: string, shas: string[]): CommitReads {
  const opts = {
    windowsHide: true, cwd: repoPath, encoding: 'utf-8' as const,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    timeout: 30000, maxBuffer: 256 * 1024 * 1024,
  };
  const FULL = /^[a-f0-9]{40}$/;
  const wanted = [...new Set(shas.map((s) => String(s || '').toLowerCase()).filter((s) => FULL.test(s)))];
  const rows = new Map<string, { tree: string; parent: string }>();
  const shapes = new Map<string, { subject: string; files: string } | null>();
  const patchIds = new Map<string, string>();
  if (wanted.length > 0) {
    try {
      // --ignore-missing: one pruned sha must not empty the whole batch.
      const out = execFileSync('git', ['log', '--ignore-missing', '--no-walk=unsorted', '--format=%H %T %P', ...wanted], opts).toString();
      for (const line of out.split('\n')) {
        const [full, tree = '', parent = ''] = line.trim().split(' ');
        if (full && FULL.test(full)) rows.set(full, { tree, parent });
      }
    } catch { rows.clear(); }
  }
  const existing = [...rows.keys()];
  if (existing.length > 0) {
    try {
      const out = execFileSync('git', ['show', '--no-renames', '--name-only', '--format=%x1e%H%x1f%s', ...existing], opts).toString();
      for (const chunk of out.split('\x1e')) {
        if (!chunk) continue;
        const lines = chunk.split('\n');
        const [full = '', subjectRaw = ''] = (lines[0] || '').split('\x1f');
        if (!FULL.test(full)) continue;
        const subject = subjectRaw.trim();
        const files = lines.slice(1).map((l) => l.trim()).filter(Boolean).sort().join('\n');
        shapes.set(full, subject ? { subject, files } : null);
      }
    } catch { shapes.clear(); }
    try {
      const show = execFileSync('git', ['show', '--no-color', ...existing], opts).toString();
      const ids = execFileSync('git', ['patch-id', '--stable'], { ...opts, input: show }).toString();
      for (const line of ids.split('\n')) {
        const [pid, commit] = line.trim().split(/\s+/);
        if (pid && commit && FULL.test(commit)) patchIds.set(commit, pid);
      }
      // A commit patch-id is silent about (no textual diff) reads '' per commit too.
      for (const full of existing) if (!patchIds.has(full)) patchIds.set(full, '');
    } catch { patchIds.clear(); }
  }
  const memo = new Map<string, unknown>();
  const once = <T>(key: string, read: () => T): T => {
    if (!memo.has(key)) memo.set(key, read());
    return memo.get(key) as T;
  };
  return {
    shape: (sha) => {
      const k = String(sha || '').toLowerCase();
      return shapes.has(k) ? shapes.get(k)! : once(`shape:${sha}`, () => commitShape(repoPath, sha));
    },
    patchId: (sha) => {
      const k = String(sha || '').toLowerCase();
      return patchIds.has(k) ? patchIds.get(k)! : once(`patch:${sha}`, () => commitPatchId(repoPath, sha));
    },
    revParse: (spec) => {
      const m = /^([a-fA-F0-9]{40})(\^|\^\{tree\}|\^\{commit\})$/.exec(spec);
      const row = m ? rows.get(m[1].toLowerCase()) : undefined;
      if (m && row) {
        if (m[2] === '^{commit}') return m[1].toLowerCase();
        if (m[2] === '^{tree}') return row.tree;
        return row.parent; // '' for a root commit, as `rev-parse --verify <root>^` fails
      }
      return once(`rev:${spec}`, () => {
        try { return execFileSync('git', ['rev-parse', '--verify', '--quiet', spec], { ...opts, timeout: 5000 }).toString().trim(); } catch { return ''; }
      });
    },
  };
}

/**
 * How many of the session's other trees the rescue will read a HEAD from.
 *
 * `discoveredWorkTrees` is capped per prompt but never across a session, and
 * `writeTrees` holds up to MAX_WRITE_TREES, so a long session with sub-agents
 * can accumulate dozens; each tree this repository does not list costs a
 * `rev-parse` inside a hook Codex kills at 10s. The session's own roots come
 * first and the freshest trees next, because a tree nothing has touched in
 * hours is the least likely to still be standing on a commit of ours.
 */
const RESCUE_MAX_OTHER_TREES = 8;

/**
 * The HEAD of every OTHER working tree this session is known to work in —
 * its home tree, its other repo roots, the worktrees its turns discovered, and
 * the trees it has WRITTEN in — excluding `repoPath`'s own HEAD. A tree that is
 * gone or unreadable is left out: it stands on nothing.
 *
 * `writeTrees` is the list that matters for sub-agents. `discoveredWorkTrees`
 * only holds paths a shell command literally named, so a harness-created
 * `.claude/worktrees/agent-*` checkout never appears there — which is how a
 * sub-agent's commit was invisible to this guard (#1708). Read HERE and not in
 * `sessionTrees()`, which also backs `siblingSharesOurTree`, where "this
 * session works here too" is a different question with its own evidence rules.
 *
 * AGE IS DELIBERATELY IGNORED. A `writeTrees` entry expires after three hours
 * because it stops being evidence that a NEW commit there is this session's.
 * The question here is the opposite and is not about the session at all: does
 * some checkout still have this commit at its HEAD? A tree the session last
 * wrote in four hours ago answers that exactly as well as one it wrote in a
 * minute ago — and if it is gone, the existence check below drops it anyway.
 * Freshness only orders the list, so the cap keeps the likeliest trees.
 */
function headsOfOtherSessionTrees(repoPath: string, state: SessionState): string[] {
  // Roots first, then the freshest write trees, then the newest discovered.
  const roots = [state.repoPath, ...(state.repoPaths || [])];
  const written = [...(state.writeTrees || [])]
    .filter((w) => w && typeof w.path === 'string' && w.path)
    .sort((a, b) => (Date.parse(b.at || '') || 0) - (Date.parse(a.at || '') || 0))
    .map((w) => w.path);
  const discovered = (state.discoveredWorkTrees || []).map((w) => w?.path).reverse();
  const seen = new Set<string>();
  const trees: string[] = [];
  for (const tree of [...roots, ...written, ...discovered]) {
    if (!tree || samePath(tree, repoPath)) continue;
    const key = path.resolve(tree);
    if (seen.has(key)) continue;
    seen.add(key);
    trees.push(tree);
    if (trees.length >= RESCUE_MAX_OTHER_TREES) break;
  }
  if (trees.length === 0) return [];
  const git = (cwd: string, args: string[]): string => {
    try {
      return execFileSync('git', args, {
        windowsHide: true, cwd, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 2000,
      }).toString();
    } catch { return ''; }
  };
  // One spawn for every linked worktree of this repository and the commit each
  // one is standing on. A per-tree `rev-parse` is the fallback for a tree this
  // repository does not list — another repo of a multi-repo session, or a path
  // that is no longer a worktree.
  const listed = new Map<string, string>();
  let cur = '';
  for (const line of git(repoPath, ['worktree', 'list', '--porcelain']).split('\n')) {
    const [key, value = ''] = line.trim().split(' ');
    if (key === 'worktree') cur = value;
    else if (key === 'HEAD' && cur) { listed.set(path.resolve(cur), value.trim().toLowerCase()); cur = ''; }
  }
  const headOf = (tree: string): string => {
    const known = listed.get(path.resolve(tree));
    if (known) return known;
    if (!fs.existsSync(tree)) return '';
    return git(tree, ['rev-parse', '--verify', '--quiet', 'HEAD']).trim().toLowerCase();
  };
  const own = headOf(repoPath);
  const heads = new Set<string>();
  for (const tree of trees) {
    const head = headOf(tree);
    if (/^[a-f0-9]{40,64}$/.test(head) && head !== own) heads.add(head);
  }
  return [...heads];
}

/**
 * Take out of `replacements` every pair that points BACKWARDS.
 *
 * The same patch, the same tree, or a reflog chain proves two commits are
 * copies of one piece of work. It does not say which one replaced the other:
 * the rescue takes "HEAD cannot reach it" for the old side, and that answer
 * changes with the tree the rescue runs from. Session df8cc9aa turn 26
 * committed 5ab32f7b in its worktree; GitHub squash-merged it as 8497e852.
 * A rescue run from a tree on main recorded 5ab32f7b -> 8497e852; the next one,
 * run from the worktree still standing on 5ab32f7b, found 8497e852 unreachable
 * there and recorded 8497e852 -> 5ab32f7b. Both pairs rode every Stop, the
 * server retired each commit in favour of the other, and the turn showed no
 * commit at all (the same happened to eba6027b/deff77d0 and 6f67706e/d7d6ec99).
 *
 * A rewrite is made after what it rewrites, so its committer time is never
 * earlier: a pair whose `to` was committed before its `from` is refused, and
 * so is one that would close a cycle with the pairs already recorded (git's
 * post-rewrite pairs are the record; the rescue only infers). A time git
 * cannot read refuses nothing.
 */
function dropBackwardReplacements(repoPath: string, state: SessionState, replacements: Map<string, string>): void {
  if (replacements.size === 0) return;
  const known = state.rewrittenCommits || [];
  const same = (a: string, b: string) => {
    const x = a.toLowerCase(); const y = b.toLowerCase();
    return x === y || (x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x)));
  };
  const times = new Map<string, number>();
  const shas = [...new Set([...replacements].flat())];
  try {
    const out = execFileSync('git', ['log', '--no-walk=unsorted', '--format=%H %ct', ...shas], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
    }).toString();
    for (const line of out.split('\n')) {
      const [sha, ct] = line.trim().split(' ');
      if (sha && ct && /^\d+$/.test(ct)) times.set(sha.toLowerCase(), Number(ct));
    }
  } catch { /* unreadable: the time rule refuses nothing */ }
  const timeOf = (sha: string): number | undefined => {
    for (const [full, t] of times) if (same(full, sha)) return t;
    return undefined;
  };
  const refused: string[] = [];
  for (const [from, to] of [...replacements]) {
    const tf = timeOf(from);
    const tt = timeOf(to);
    const backwards = tf !== undefined && tt !== undefined && tt < tf;
    const cycle = same(finalRewriteOf(to, known), from);
    if (backwards || cycle) {
      replacements.delete(from);
      refused.push(`${from.slice(0, 8)}→${to.slice(0, 8)}${cycle ? ' (cycle)' : ''}`);
    }
  }
  if (refused.length > 0) {
    debugLog('rescue', 'refused rewrite pairs that point backwards', { sessionId: state.sessionId, refused });
  }
}

function rescueAmendedCommitShas(repoPath: string, state: SessionState): void {
  if (!state.sessionCommitShas || state.sessionCommitShas.length === 0) return;
  const gitOpts = {
    windowsHide: true,
    cwd: repoPath,
    encoding: 'utf-8' as const,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
    timeout: 5000,
  };
  const replacements = new Map<string, string>();
  // "HEAD cannot reach it" is only evidence of a rewrite in the tree the commit
  // was made in. The session's other trees are checkouts of their own, and a
  // commit one of them still stands on was rewritten by nobody.
  //
  // Session fd13f970 (2026-09-17) committed turns 0 and 1 in worktree A, and a
  // subagent then committed in worktree B, cut from a main that held the
  // squash of A's PR. Its post-commit ran this rescue from B: neither of A's
  // commits was reachable from B's HEAD, the squash had their parent and final
  // tree, so both were recorded as squashed into it and `commitTurns` folded
  // onto that one sha under turn 0. Turn 1 was left owning no commit, and every
  // later Stop in A — where both commits were still on HEAD — sent the ledger's
  // one-file rendering in place of turn 1's three-file commit patch.
  let otherHeadsCache: string[] | null = null;
  const otherHeads = (): string[] => (otherHeadsCache ??= headsOfOtherSessionTrees(repoPath, state));
  // Memoized: the shape rungs below ask about the same sha more than once, and
  // each answer is a merge-base per tree.
  const liveCache = new Map<string, boolean>();
  const liveInAnotherTree = (sha: string): boolean => {
    const key = String(sha || '').toLowerCase();
    const known = liveCache.get(key);
    if (known !== undefined) return known;
    const live = otherHeads().some((head) => {
      try { execFileSync('git', ['merge-base', '--is-ancestor', sha, head], gitOpts); return true; } catch { return false; }
    });
    liveCache.set(key, live);
    return live;
  };
  // Computed once: the rescue may examine every orphan against this pool.
  const reachablePool = reachableWindowShas(repoPath, state, gitOpts);
  // Shape, patch-id, parent and tree for the window and our own commits, read
  // once in a batch, and only when an orphan first needs them.
  let readsCache: CommitReads | null = null;
  const reads = (): CommitReads =>
    (readsCache ??= prefetchCommitReads(repoPath, [...reachablePool, ...(state.sessionCommitShas || [])]));
  // Starts EMPTY. Seeding it with every recorded sha would block the case
  // #1360 exists for — where BOTH the orphan and its rewrite were recorded and
  // the rewrite is the correct target. It only records targets already taken.
  const claimed = new Set<string>();
  // What git's reflogs say was rewritten, read once and only when an orphan
  // first needs it.
  let reflogCache: ReflogRewrites | null = null;
  const reflog = (): ReflogRewrites => (reflogCache ??= readReflogRewrites(repoPath));
  const fullOf = (sha: string): string => (reads().revParse(`${sha}^{commit}`) || sha).toLowerCase();
  // Which commit each rebase and cherry-pick step replayed, worked out once the
  // orphans are known, and only when one needs it.
  const orphans: string[] = [];
  let proofCache: ReplayProof | null = null;
  const proof = (): ReplayProof => (proofCache ??= proveReplays(
    repoPath, reflog(),
    new Set(reachablePool.map((c) => c.toLowerCase())),
    new Set(orphans.map(fullOf)),
  ));
  const gitRewrote = (from: string, to: string): boolean => {
    const f = fullOf(from);
    const t = fullOf(to);
    // Amends alone first: they need no further git process.
    return rewriteReaches(reflog(), null, f, t) || rewriteReaches(reflog(), proof(), f, t);
  };
  const samePatch = (a: string, b: string): boolean => {
    const pa = reads().patchId(a);
    return !!pa && pa === reads().patchId(b);
  };
  const sameTree = (a: string, b: string): boolean => {
    const ta = reads().revParse(`${a}^{tree}`);
    return !!ta && ta === reads().revParse(`${b}^{tree}`);
  };
  // A rewrite is what GIT proves, never what the session infers. Sharing a
  // parent is what an amend leaves — and equally what `git reset --soft
  // HEAD~1 && git reset` followed by a different commit leaves. Session
  // 874ff028 did exactly that, and the old same-turn rung paired the abandoned
  // "wip" commits with later, different commits (650598eb → ca004579 →
  // d518fbf4 → b316816f) because a commit post-commit filed under no turn
  // counted as "same turn" as anything. The server then moved turn 5 onto a
  // commit turn 8 made. Sibling branches cut from one base (049d69db) and a
  // squash-merged sibling (936ac5d1) look the same, and a shared subject
  // ("wip") proves nothing either.
  //
  // Proof is: the reflog recorded `commit (amend)` from one to the other
  // (through any chain of amends), or the two carry the same patch or the same
  // tree.
  const provenAmend = (orphan: string, candidate: string): boolean =>
    samePatch(orphan, candidate)
    || sameTree(orphan, candidate)
    || rewriteReaches(reflog(), null, fullOf(orphan), fullOf(candidate));
  for (const sha of state.sessionCommitShas) {
    if (!/^[a-fA-F0-9]{7,40}$/.test(sha)) continue;
    // Is the recorded sha still reachable from HEAD? merge-base
    // --is-ancestor exits 0 = ancestor, 1 = not ancestor, 2+ = error.
    let reachable = true;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], gitOpts);
    } catch (err: any) {
      // execFileSync throws on non-zero exit. Status 1 = not reachable
      // (likely amended/rebased). Any other status (commit missing
      // from object DB, repo corrupt) — skip; we have nothing to do.
      reachable = false;
      if (err?.status !== undefined && err.status !== 1) continue;
    }
    if (reachable) continue;
    // Orphaned commit. Look for the amend replacement: same parent,
    // reachable from HEAD. We can still read the orphan's parent from
    // the object DB until git gc prunes it.
    let parent = '';
    try {
      parent = execFileSync('git', ['rev-parse', `${sha}^`], gitOpts).toString().trim();
    } catch { continue; }
    if (!parent || !/^[a-fA-F0-9]{7,40}$/.test(parent)) continue;
    orphans.push(sha);
    // Walk first-parent history from parent..HEAD and take the first
    // commit whose parent matches `parent`. `--first-parent` keeps us
    // on the main line (avoids picking up merge-side commits as
    // amend candidates). If multiple amends stacked, the rescue
    // walks one step; subsequent calls would walk further if state
    // is persisted between captures.
    try {
      const out = execFileSync(
        'git',
        ['log', `${parent}..HEAD`, '--first-parent', '--format=%H %P'],
        gitOpts,
      ).toString().trim();
      for (const line of out.split('\n')) {
        const [candidate, ...parents] = line.split(' ');
        if (!/^[a-fA-F0-9]{7,40}$/.test(candidate || '')) continue;
        // Same parent is NECESSARY but not sufficient. After a rebase the
        // commit now sitting on the orphan's old parent is usually somebody
        // else's — the very commit main moved forward by — and mapping our
        // orphan onto it credits this session with another session's work.
        // Confirm it is actually a rewrite of ours before substituting.
        if (parents[0] !== parent) continue;
        // An amend usually changes the subject or the path set — prod vodka
        // 5adc4b18 amended a 3-file commit into a 4-file one — so shape is not
        // the test here; git's own record of the amend is (see provenAmend).
        // The candidate replaces an entry and is never appended, so the
        // rescue's founding rule — never add a sha we did not already own —
        // still holds.
        if (provenAmend(sha, candidate)) {
          replacements.set(sha, candidate);
          break;
        }
      }
    } catch { /* parent unreachable — orphan irrecoverable */ }
  }

  // ── Rebase, not amend ──────────────────────────────────────────────
  // The walk above matches on SAME PARENT, which is what an amend
  // preserves. A rebase moves the whole branch onto a new base, so every
  // rewritten commit has a different parent and the walk finds nothing —
  // the orphan stayed in the list while the rewritten copy was recorded
  // separately, and the session counted the same work twice.
  //
  // Measured on session 92e45049: three rebases onto a moving main turned
  // 4 real commits into 14 rows, four of them sharing one patch-id
  // (81e24d414357). The page then showed a turn reading +46/-14 above
  // "2 commits total +313/-13" — badges for work already counted under
  // earlier turns.
  //
  // Candidates are drawn ONLY from shas this session already owns and that
  // are still reachable. That keeps the rescue's founding rule intact: it
  // never adds a sha we did not already have, so a concurrent session's
  // commit can never be pulled in as a "replacement".
  //
  // Search the BRANCH, not just our own recorded shas.
  //
  // #1360 looked for the replacement among `sessionCommitShas`. That can
  // never find a rebase's rewrite: after a rebase the session still holds
  // the PRE-rebase shas and never recorded the rewritten ones, so the pool
  // it searched contained only other orphans. Session a77105c0 had 6 of its
  // 7 recorded commits orphaned and the rescue collapsed nothing — the
  // rewrites were sitting on the branch, unlooked-at, while the orphans'
  // patches kept being concatenated into the session diff (five blocks of
  // one version bump, +12/-12 of pure re-count).
  //
  // Candidates are reachable commits in this session's own window, so the
  // pool is the branch this session worked on rather than all of history.
  // `claimed` keeps two orphans from mapping onto one rewrite — after a
  // rebase the mapping is 1:1 unless git recorded a fixup or squash, and
  // letting two collapse onto the same commit would delete a real one.
  //
  // Two passes, so a guess never takes a copy git can prove belongs to another
  // orphan. First what git proves: the same patch, or a reflog chain of amend,
  // rebase and cherry-pick steps from the orphan to the candidate (a fixup
  // folds several orphans into one copy, so that proof ignores `claimed`).
  // Then the shape rule below.
  const unplaced = () => orphans.filter((sha) => !replacements.has(sha));
  for (const sha of unplaced()) {
    for (const candidate of reachablePool) {
      if (candidate === sha) continue;
      if ((!claimed.has(candidate) && samePatch(sha, candidate)) || gitRewrote(sha, candidate)) {
        replacements.set(sha, candidate);
        claimed.add(candidate);
        break;
      }
    }
  }
  for (const sha of unplaced()) {
    // Shape is not proof, and a commit another tree of this session still
    // stands on was rewritten by nobody — see liveInAnotherTree. The rungs
    // ABOVE stay unguarded on purpose: git's own record of the amend, the same
    // patch and the same tree prove a rewrite wherever the rescue runs from,
    // and a rebase inside a subagent's own worktree is exactly that (session
    // 92e45049's double count is what happens when such a pair is refused).
    if (liveInAnotherTree(sha)) continue;
    for (const candidate of reachablePool) {
      if (candidate === sha || claimed.has(candidate)) continue;
      // When resolving a conflict moved the patch and the author time was not
      // carried (`--reset-author-date`): the same subject and path set on a
      // commit a rebase step produced — from a run that replayed THIS orphan.
      // Shape alone is not proof: an abandoned "wip" and a later "wip" touching
      // the same files share it, and a rebase of the later one made a copy
      // with that shape which the abandoned one claimed first.
      if (reflog().rebaseDerived.has(fullOf(candidate))
        && replayedInto(proof(), fullOf(sha), fullOf(candidate))
        && isRewriteOf(repoPath, sha, candidate, reads())) {
        replacements.set(sha, candidate);
        claimed.add(candidate);
        break;
      }
    }
  }
  // A SQUASH: `git reset --soft HEAD~N` and one new commit. No hook fires for
  // the reset, and neither rung above can see it — the new commit is not a
  // rewrite of ANY one orphan (its patch-id and file set are the union of
  // several). Prod vodka 944f7048: two commits, reset, one commit; the two
  // orphans stayed owned, the turn chip read "3 commits total +260/-72" for
  // +130/-36 of work and the header counted four commits for two.
  //
  // The shape is exact and cheap to test: a run of orphans chained by
  // parentage, and a reachable commit whose PARENT is the run's parent and
  // whose TREE is the run's last tree — the same end state, one commit.
  {
    const revParse = (spec: string): string => reads().revParse(spec);
    // Every orphan, INCLUDING ones the amend rung already mapped: the head
    // of a reset-squashed run sits on the same parent as the squash and the
    // amend rung claims it first, and a chain walk that skipped it could no
    // longer reach the run's later members — they would stay owned.
    const orphans = state.sessionCommitShas.filter((sha) => {
      if (!/^[a-fA-F0-9]{7,40}$/.test(sha)) return false;
      try { execFileSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], gitOpts); return false; } catch { return true; }
    });
    const orphanFull = new Map<string, string>();
    for (const o of orphans) { const full = revParse(`${o}^{commit}`); if (full) orphanFull.set(o, full); }
    const shortByFull = new Map<string, string>();
    for (const [o, full] of orphanFull) shortByFull.set(full, o);
    const parentOf = (full: string): string => revParse(`${full}^`);
    for (const o of orphans) {
      if (!orphanFull.has(o)) continue;
      // Only a run's HEAD starts a walk: an orphan whose parent is itself an
      // orphan is reached from that parent.
      const parentShort = shortByFull.get(parentOf(orphanFull.get(o)!));
      if (parentShort && orphanFull.has(parentShort)) continue;
      // Walk the run forward: o, then any orphan whose parent is the previous.
      const run: string[] = [o];
      let tip = orphanFull.get(o)!;
      for (let grew = true; grew;) {
        grew = false;
        for (const [full, short] of shortByFull) {
          if (run.includes(short)) continue;
          if (parentOf(full) === tip) { run.push(short); tip = full; grew = true; break; }
        }
      }
      // A single orphan the amend rung already placed is not a run to squash.
      if (run.length === 1 && replacements.has(o)) continue;
      // The run's TIP decides whether this shape is a squash at all: the
      // candidate below has to carry the tip's tree, so a tip another tree of
      // this session still stands on means that end state is still live and
      // nothing was reset away. Asked of the tip ALONE — every member is
      // walked into the run first, because dropping a guarded member from the
      // walk would break the parentage chain and strand the run's later
      // commits (a sibling detached mid-run is exactly that shape).
      if (liveInAnotherTree(tip)) continue;
      const base = parentOf(orphanFull.get(o)!);
      const endTree = revParse(`${tip}^{tree}`);
      if (!base || !endTree) continue;
      let squash = reachablePool.find((candidate) =>
        !claimed.has(candidate) && !shortByFull.has(candidate)
        && parentOf(candidate) === base && revParse(`${candidate}^{tree}`) === endTree);
      // A squash the FORGE made sits on main as it was at merge time, not on
      // the run's base — and when the branch merged main in first, its tree
      // also differs from nothing we hold. Session d027b430, PR #1929: turn 7's
      // 133fa563, turn 8's merge of main 0bee0765 and bump fe322fac, squashed
      // on GitHub as 291c3fdd5 onto the main 0bee0765 had absorbed. None of
      // them was ever replaced, so the commit that landed carried no session
      // (`origin why` on its lines: "committed without an active Origin
      // session"). Its patch is the run's net change against the last main the
      // run took in — or against the run's own base when it merged nothing in —
      // and patch-id equality of that whole range is proof, not shape.
      // Three git processes per run that got here: the run's parents in one
      // read, then one range diff and its patch-id. Candidates are compared on
      // the batched patch-ids, and only a match is asked whether it is a merge.
      // A run every member of which an earlier rung already placed has nothing
      // left to find.
      if (!squash && run.length > 1 && run.some((m) => !replacements.has(m))) {
        const absorbed = lastAbsorbedParent(repoPath, run.map((m) => orphanFull.get(m)!));
        const net = rangePatchId(repoPath, absorbed || base, tip);
        if (net) {
          squash = reachablePool.find((candidate) =>
            !claimed.has(candidate) && !shortByFull.has(candidate)
            && reads().patchId(candidate) === net && !revParse(`${candidate}^2`));
        }
      }
      if (!squash) continue;
      for (const member of run) replacements.set(member, squash);
      claimed.add(squash);
    }
  }
  dropBackwardReplacements(repoPath, state, replacements);
  if (replacements.size === 0) {
    // Still worth collapsing exact repeats: the same sha can be recorded by
    // both the post-commit hook and a later git-capture walk.
    const deduped = dedupeShas(state.sessionCommitShas);
    if (deduped.length !== state.sessionCommitShas.length) {
      state.sessionCommitShas = deduped;
      try { saveSessionState(state, state.repoPath || '', state.sessionTag); } catch { /* best-effort */ }
    }
    return;
  }
  // Remember the pairs, for the server — dropping the orphan locally is only
  // half the job: the server merges sha lists by union and keeps the orphan's
  // Commit row on the session unless told which sha replaced it — and move
  // every local reading of an orphan onto its FINAL survivor: the sha list
  // (deduped: both the orphan and its rewrite were in it, which is the
  // duplication itself) and the turn attestation. `commitTurns` rides every
  // Stop and session end, and the server badges each attested sha AFTER
  // applying the supersession, so an attestation still naming an orphan
  // re-badged the turn with a sha the same payload had just declared
  // replaced (session 8a06aaf6: "3 commits total +517/-29" for one squash).
  //
  // Final, not one hop. The pairs already on the state matter as much as
  // this rescue's: a chain rebase → amend → amend → rebase → squash is five
  // pairs found across several Stops (and by the post-rewrite hook), and a
  // reading mapped through only the newest pair stopped on an intermediate
  // copy that itself had been rewritten — the same session kept two of them.
  // Name the swap. It moves a turn's commit onto another sha and nothing said
  // so: session ad95e766 row 4 went dd191f59 → 81eda7e7 (GitHub's squash of its
  // own one-commit PR, same patch-id) and the only trace was one Stop's
  // commit-patch line naming the old sha and the next naming the new one.
  debugLog('rescue', 'session commits replaced by their rewrites', {
    sessionId: state.sessionId,
    pairs: [...replacements].slice(0, 20).map(([from, to]) => `${from.slice(0, 8)}→${to.slice(0, 8)}`),
    count: replacements.size,
  });
  applyRewritePairsToState(state, [...replacements].map(([from, to]) => ({ from, to })));
  try {
    saveSessionState(state, state.repoPath || '', state.sessionTag);
  } catch { /* best-effort persistence */ }
}

/** One commit's own authored content, in a format the downstream parsers read.
 *  A merge is asked the narrower question — what it RESOLVED, not what it
 *  absorbed — because `git show <merge>` emits an unparseable `--cc` diff and
 *  the first-parent view is the whole other branch. See mergeOwnDiff. */
function commitOwnDiff(repoPath: string, sha: string): string {
  const merge = mergeOwnDiff(repoPath, sha);
  if (merge) return merge.diff;
  try {
    return execFileSync(
      'git',
      ['show', sha, '--format=', '--no-color'],
      { windowsHide: true, cwd: repoPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000 },
    ).toString().trim();
  } catch { return ''; /* commit may have been removed by a rebase */ }
}

/**
 * Which of these commits are MERGES, from one git process instead of one per
 * commit.
 *
 * Every caller below has to ask that question before it can render a commit,
 * because a merge takes the `mergeOwnDiff` path and everything else takes
 * `git show`. Asking it per commit — which is what `mergeOwnDiff` ->
 * `commitParents` does — is a `git rev-list` spawn per sha, and these walks run
 * over the session's WHOLE commit list on every post-commit, and paid again on
 * the next commit. Batching both halves takes that walk from 781ms to 442ms at
 * 30 commits on this repo, and from 1572ms to 955ms at 60.
 *
 * `--no-walk=unsorted` is what keeps the answer addressable: it emits one line
 * per named commit, in the order asked, and nothing else. The plain `--no-walk`
 * would re-sort by commit date, and a walk would print ancestors we never asked
 * about.
 *
 * `--ignore-missing` matters more than it looks. `sessionCommitShas` can hold a
 * sha a rebase rewrote away, and without it ONE such entry makes git exit
 * non-zero and the whole list goes unclassified. The map is therefore allowed
 * to be PARTIAL: a sha with no entry falls through to the per-commit path,
 * which is what it needs anyway — that path already answers '' for a commit
 * that no longer exists.
 */
function commitParentCounts(repoPath: string, shas: string[]): Map<string, number> | null {
  if (shas.length === 0) return new Map();
  let out: string;
  try {
    out = execFileSync(
      'git',
      ['rev-list', '--ignore-missing', '--no-walk=unsorted', '--parents', ...shas],
      { windowsHide: true, cwd: repoPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 },
    ).toString();
  } catch { return null; /* git unusable here; caller keeps the per-sha path */ }
  // "<full sha> <parent>…" per line. Callers hold ABBREVIATED shas, so pair by
  // prefix in both directions — the same match `sessionScopedCommittedDiff`
  // uses against rev-list output a few lines down.
  const rows: Array<{ full: string; parents: number }> = [];
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0 || !/^[a-fA-F0-9]{40}$/.test(parts[0])) continue;
    rows.push({ full: parts[0].toLowerCase(), parents: parts.length - 1 });
  }
  const counts = new Map<string, number>();
  for (const sha of shas) {
    const s = sha.toLowerCase();
    const row = rows.find((r) => r.full === s || r.full.startsWith(s));
    if (row) counts.set(sha, row.parents);
  }
  return counts;
}

/**
 * `git show` over many commits in one process — exactly what git does with
 * several revs, so the content is the per-commit outputs concatenated.
 *
 * It is not quite byte-identical to the loop it replaces, and the difference is
 * worth naming. That loop `.trim()`ed EACH commit's output before joining, so a
 * commit whose diff ended on a blank CONTEXT line (a bare " ") lost that line.
 * Batched, it survives. Over 30 commits of this repo's own history that is the
 * whole of the difference: 2 lines, both blank context, with the +/- counts and
 * all 160 `diff --git` sections identical and in the same order. Keeping them is
 * the more faithful rendering — a trimmed hunk is one context line short of
 * what git wrote — and nothing downstream counts or splits on them.
 *
 * Returns null if the batch fails, so the caller can retry the run one sha at a
 * time and still skip only the sha a rebase removed.
 */
function showCommitsBatched(repoPath: string, shas: string[], extraArgs: string[]): string | null {
  try {
    return execFileSync(
      'git',
      ['show', ...extraArgs, '--format=', '--no-color', ...shas],
      {
        windowsHide: true, cwd: repoPath, encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'], timeout: 20000, maxBuffer: 64 * 1024 * 1024,
      },
    ).toString();
  } catch { return null; }
}

/** Every path the given commits touch, BOTH sides of a rename included.
 *  `--no-renames` is what makes a rename list as delete+add here; the caller's
 *  `git diff` then has both paths in its pathspec and re-detects the rename
 *  itself, instead of reporting the new path as a whole-file insertion.
 *  A merge contributes only the paths it resolved — `--name-only` on one lists
 *  nothing at all, which used to leave the pathspec silently short.
 *
 *  The result is a SET, so the non-merges are batched into one `git show`
 *  without any ordering concern. */
function ownedCommitPaths(repoPath: string, shas: string[]): string[] {
  const paths = new Set<string>();
  const valid = shas.filter((sha) => /^[a-fA-F0-9]{7,40}$/.test(sha));
  const counts = commitParentCounts(repoPath, valid);
  const plain: string[] = [];
  const addNames = (out: string) => {
    for (const line of out.split('\n')) {
      const p = line.trim();
      if (p) paths.add(p);
    }
  };
  const showOne = (sha: string) => {
    const out = showCommitsBatched(repoPath, [sha], ['--no-renames', '--name-only']);
    if (out) addNames(out);
    /* else: commit may have been removed by a rebase; skip */
  };
  for (const sha of valid) {
    // No classification (batch failed) means asking mergeOwnDiff itself, which
    // is the pre-batching behaviour for that sha and nothing more.
    const parents = counts?.get(sha);
    if (parents === undefined) {
      const merge = mergeOwnDiff(repoPath, sha);
      if (merge) { for (const p of merge.filesChanged) paths.add(p); continue; }
      showOne(sha);
      continue;
    }
    if (parents >= 2) {
      const merge = mergeOwnDiff(repoPath, sha);
      if (merge) for (const p of merge.filesChanged) paths.add(p);
      continue;
    }
    plain.push(sha);
  }
  if (plain.length > 0) {
    const out = showCommitsBatched(repoPath, plain, ['--no-renames', '--name-only']);
    // One sha a rebase removed fails the whole batch. Retry per sha so the
    // survivors still land — the old loop skipped only the missing one.
    if (out !== null) addNames(out);
    else for (const sha of plain) showOne(sha);
  }
  return [...paths];
}

// The recorded commits git proves the session reset away (abandoned-commits.ts).
// Asked twice in one hook run — by the session-level render below and by
// sessionAuthoredSnapshot, which sends the list — so it is kept per state
// object until the recorded list or the rewrite pairs change.
const abandonedMemo = new WeakMap<object, { key: string; shas: string[] }>();
export function sessionAbandonedCommits(repoPath: string, state: SessionState): string[] {
  const key = JSON.stringify([repoPath, state.sessionCommitShas || [], state.rewrittenCommits || []]);
  const hit = abandonedMemo.get(state);
  if (hit && hit.key === key) return hit.shas;
  let shas: string[] = [];
  try {
    shas = provenAbandonedCommits(
      repoPath, state.sessionCommitShas || [], state.rewrittenCommits || [], () => readReflogRewrites(repoPath),
    );
  } catch { shas = []; }
  abandonedMemo.set(state, { key, shas });
  return shas;
}

// The session's records without the commits it reset away. Every producer that
// hands a commit to a turn — the attestation the server re-badges from, the
// per-turn commit patch, the edit reconstruction — reads these, so a commit
// that is gone is no turn's work.
export function liveCommitTurns(repoPath: string | null | undefined, state: SessionState): NonNullable<SessionState['commitTurns']> {
  const turns = state.commitTurns || [];
  if (!repoPath || turns.length === 0) return turns;
  const gone = sessionAbandonedCommits(repoPath, state);
  return gone.length === 0 ? turns : turns.filter((c) => !gone.some((g) => sameSha(g, c.sha)));
}
export function liveSessionCommitShas(repoPath: string | null | undefined, state: SessionState): string[] {
  const shas = state.sessionCommitShas || [];
  if (!repoPath || shas.length === 0) return shas;
  const gone = sessionAbandonedCommits(repoPath, state);
  return gone.length === 0 ? shas : shas.filter((sha) => !gone.some((g) => sameSha(g, sha)));
}

// Files only a commit the session reset away ever changed: named by an
// abandoned commit, by none of the session's live ones, and not changed in the
// tree against the session's start. The transcript still lists them as
// written, so the session's file list would keep naming work that is gone.
// Fails closed (keeps every file) when the start is unknown or git cannot say.
const abandonedFilesMemo = new WeakMap<object, { key: string; files: string[] }>();
export function abandonedOnlyFiles(repoPath: string | null | undefined, state: SessionState): string[] {
  if (!repoPath || !state.headShaAtStart) return [];
  const gone = sessionAbandonedCommits(repoPath, state);
  if (gone.length === 0) return [];
  const key = JSON.stringify([repoPath, gone, state.sessionCommitShas || []]);
  const hit = abandonedFilesMemo.get(state);
  if (hit && hit.key === key) return hit.files;
  const opts = { windowsHide: true, cwd: repoPath, encoding: 'utf-8' as const, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 64 * 1024 * 1024 };
  const lines = (args: string[]): Set<string> | null => {
    try {
      return new Set(execFileSync('git', args, opts).toString().split('\n').map((l) => l.trim()).filter(Boolean));
    } catch { return null; }
  };
  let files: string[] = [];
  const touched = lines(['show', '--name-only', '--no-renames', '--format=', ...gone]);
  const live = liveSessionCommitShas(repoPath, state).filter((sha) => /^[a-fA-F0-9]{7,40}$/.test(sha));
  const kept = live.length > 0 ? lines(['show', '--name-only', '--no-renames', '--format=', ...live]) : new Set<string>();
  if (touched && touched.size > 0 && kept) {
    const candidates = [...touched].filter((f) => !kept.has(f));
    const changed = candidates.length > 0 ? lines(['diff', '--name-only', state.headShaAtStart, '--', ...candidates]) : new Set<string>();
    const untracked = candidates.length > 0 ? lines(['ls-files', '--others', '--exclude-standard', '--', ...candidates]) : new Set<string>();
    // git's untracked list is not "is it there": `ls-files --others
    // --exclude-standard` never names an IGNORED file. A path force-added into
    // the WIP commit (`git add -f`), reset away, and then written again by the
    // agent is on disk and invisible to that command — and everything fed by
    // this list treats it as proof, down to dropping a `tool_call` edit of it.
    // So the filesystem answers too, with the same three-valued rule as
    // vanished-watched-files: only a proven absence is an absence.
    if (changed && untracked) {
      files = candidates.filter((f) => !changed.has(f) && !untracked.has(f) && repoEntryExists(repoPath, f) === false);
    }
  }
  abandonedFilesMemo.set(state, { key, files });
  return files;
}

// True only when git proves the session authored nothing: no commit of it
// renders, and the tree — committed and uncommitted — is its start's.
// Pre-session dirt, an unknown start or any git failure answers false.
export function sessionAuthoredNothing(repoPath: string | null | undefined, state: SessionState): boolean {
  if (!repoPath || !state.headShaAtStart) return false;
  try {
    const authored = sessionAuthoredSnapshot(repoPath, state);
    if (authored.source !== 'none' || authored.diff) return false;
    const opts = { windowsHide: true, cwd: repoPath, encoding: 'utf-8' as const, stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], timeout: 10000 };
    // Exit 0 from `git diff --quiet <start>`: HEAD and the tracked tree match the start.
    execFileSync('git', ['diff', '--quiet', state.headShaAtStart], opts);
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], opts)
      .toString().split('\n').map((l) => l.trim()).filter(Boolean);
    // Origin's OWN context file is not the session's work. session-start writes
    // CLAUDE.md / AGENTS.md / … into the repo, so in a repo that does not track
    // one this list is never empty and the proof was unobtainable in real life
    // (RCCE-423, live session cd52a877: the SessionDiff post-commit wrote
    // BEFORE the reset survived, and the page kept the thrown-away file).
    //
    // Only a file that is ENTIRELY our block passes: whatever a person or the
    // agent wrote around it is work, and so is any other untracked path. A file
    // we cannot read is dirt too — absence of evidence is not evidence of
    // absence, and this proof is what empties a stored session diff.
    return untracked.every((file) => {
      if (!isOriginAutoManagedPath(file)) return false;
      try {
        return stripOriginManagedBlock(fs.readFileSync(path.join(repoPath, file), 'utf-8')) === '';
      } catch { return false; }
    });
  } catch { return false; }
}

// Compute the committed-side diff scoped to commits THIS session authored.
// Replaces `git diff prePromptSha...HEAD`, which picks up commits made by
// concurrently-running sessions once HEAD moves past this session's commits.
// Returns empty string when the session hasn't committed anything yet.
//
// rescueAmendedCommitShas runs FIRST so `git commit --amend` doesn't
// silently drop the session's committed work from blame. It only mutates
// SHAs we already owned; it never adds unrelated commits (that was the
// 3153d3b pollution mistake that broke every multi-session repo).
// `sinceSha` narrows the walk to the commits that landed in ONE TURN'S window
// (sinceSha..HEAD) instead of the whole session.
//
// Without it every per-turn mapping got the CUMULATIVE session diff. Prod
// session 0f3b1e69: capture c_04135e01 wrote the same 82,367-byte, 4-file diff
// onto rows 1, 2 AND 13; rows 6/7 shared one, 4/5 shared another. Each turn was
// handed everything the session had committed so far, so turns duplicated each
// other and every one of them overstated its own work.
//
// Keeping the SESSION-owned sha list as the source (rather than a plain
// baseline..HEAD range) is what still keeps a concurrently-running agent's
// commits out — the reason this function exists at all.
export function sessionScopedCommittedDiff(
  repoPath: string,
  state: SessionState,
  sinceSha?: string | null,
): string {
  rescueAmendedCommitShas(repoPath, state);
  let shas = state.sessionCommitShas || [];
  // The SESSION-level render replays every recorded sha, and `git show` still
  // reads a commit the session reset away. Its work is not the session's: drop
  // it before rendering, so the diff, files and counts describe the same
  // commits the sha list names. Asked after the rescue, which has already made
  // every rewrite git proves into a pair. A turn's window cannot reach one.
  if (!sinceSha && shas.length > 0) {
    const gone = sessionAbandonedCommits(repoPath, state);
    if (gone.length > 0) shas = shas.filter((sha) => !gone.some((g) => sameSha(g, sha)));
  }
  if (shas.length === 0) return '';
  // The newest commit of the turn's window, and whether EVERY commit in that
  // window is one of ours — both needed by the baseline-relative render below.
  let windowHead: string | null = null;
  let windowIsAllOurs = false;
  if (sinceSha && /^[a-fA-F0-9]{7,40}$/.test(sinceSha)) {
    try {
      const list = execFileSync('git', ['rev-list', `${sinceSha}..HEAD`], {
        windowsHide: true, cwd: repoPath, encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
      }).toString().split('\n').map((l) => l.trim()).filter(Boolean);
      const inWindow = new Set(list);
      // Prefix match in both directions: sessionCommitShas may be short.
      shas = shas.filter((sha) =>
        [...inWindow].some((full) => full === sha || full.startsWith(sha) || sha.startsWith(full)));
      const owned = shas.map((s) => s.toLowerCase());
      windowIsAllOurs = list.length > 0 && list.every((full) =>
        owned.some((o) => full.toLowerCase().startsWith(o) || o.startsWith(full.toLowerCase())));
      windowHead = list[0] || null; // rev-list is newest-first
    } catch {
      // Range unreadable (shallow clone, rebased baseline) — fall back to the
      // whole session rather than silently emptying the turn.
    }
  }
  if (shas.length === 0) return '';
  // ── Baseline-relative render ───────────────────────────────────────────
  // `git show <sha>` is the commit against its PARENT, which is the wrong
  // question for a turn: a `git commit -a` sweeps up everything that was
  // already dirty — an earlier turn's uncommitted work, and dirt that
  // predates the session entirely — and hands all of it to whichever turn
  // happened to run the commit.
  //
  // Prod 7a0a9efc (baton, Cursor): turn 1 wrote +68/-2, then committed. Its
  // row was re-captured at the next user-prompt-submit as the whole of
  // e2d4842 — 13 files, +256/-2 — which is turn 1's own 68 lines plus turn
  // 0's 68 uncommitted lines plus ~120 lines of pre-session dirt. Turn 0
  // still carried its own +68, so the two turns double-counted it.
  //
  // The turn's baseline (`sinceSha`) is a shadow commit whose tree IS the
  // working tree at turn start, so diffing FROM it subtracts exactly what
  // the turn did not author. Restricted to the paths our own commits touched
  // so a file left dirty in some OTHER file can't show up as a phantom
  // reversal, and gated on the window holding none but our commits so a
  // concurrent agent's work still can't leak in — the reason this function
  // walks an owned sha list in the first place.
  if (sinceSha && windowIsAllOurs && windowHead) {
    const paths = ownedCommitPaths(repoPath, shas);
    // An enormous commit would blow the argv limit; the per-commit walk below
    // is the safe answer there.
    if (paths.length > 0 && paths.length <= 500) {
      try {
        return dropBookkeepingSections(execFileSync(
          'git',
          ['diff', '--no-color', sinceSha, windowHead, '--', ...paths],
          {
            windowsHide: true, cwd: repoPath, encoding: 'utf-8',
            stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000, maxBuffer: 64 * 1024 * 1024,
          },
        ).toString().trim());
      } catch { /* fall through to the per-commit walk */ }
    }
  }
  // ── Per-commit walk ───────────────────────────────────────────────────
  // Consecutive non-merges go to git in ONE `git show`; git concatenates them
  // itself, which is what the old per-sha loop was joining by hand (see
  // showCommitsBatched for the one blank-context-line difference). Runs —
  // rather than a partition — are what keep a merge in its place in the
  // sequence, which matters because every downstream consumer (the byte budget
  // above all) cuts this text in order.
  const valid = shas.filter((sha) => /^[a-fA-F0-9]{7,40}$/.test(sha));
  const counts = commitParentCounts(repoPath, valid);
  const parts: string[] = [];
  let run: string[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    const batched = run.length > 1 ? showCommitsBatched(repoPath, run, []) : null;
    if (batched !== null) {
      const out = batched.trim();
      if (out) parts.push(out);
    } else {
      // A sha a rebase removed fails the whole batch; per-sha skips only it.
      for (const sha of run) {
        const out = commitOwnDiff(repoPath, sha);
        if (out) parts.push(out);
      }
    }
    run = [];
  };
  for (const sha of valid) {
    const parents = counts?.get(sha);
    if (parents === undefined || parents >= 2) {
      // Unclassified or a merge: both are exactly the old single-sha path.
      flushRun();
      const out = commitOwnDiff(repoPath, sha);
      if (out) parts.push(out);
      continue;
    }
    run.push(sha);
  }
  flushRun();
  let walked = parts.join('\n').trim();
  // The SESSION-level render (no turn baseline) still answers "what is in
  // these commits" per commit, and a `git add -A` commits whatever was already
  // lying in the tree before the session began. Drop the files the session
  // provably never changed: dirty at session start, and byte-identical at HEAD
  // to the session-start shadow. Per-turn callers pass `sinceSha` — a shadow
  // that already contains the dirt — and need nothing here.
  if (!sinceSha && walked) {
    const unchanged = preSessionDirtCommittedUnchanged(repoPath, state, filesNamedInDiff(walked));
    if (unchanged.size > 0) walked = dropDiffSectionsForFiles(walked, unchanged);
  }
  return dropBookkeepingSections(walked);
}

/**
 * What the turn rows never count, dropped from the committed walk too: the
 * lockfiles and build output the default ignore patterns cover, and the
 * context files Origin itself writes (CLAUDE.md, AGENTS.md, …). Every turn
 * capture strips both; a `git add -A` commits both; and the header, rendered
 * from the commits, then claimed them. The real-binary e2e caught it on a
 * merge turn: the session's turns summed to +6 while the header read +22 —
 * the 16 lines of Origin's own `<!-- origin-managed -->` block that
 * session-start had written and turn 2 had swept into its commit. That is
 * exactly the shape `origin verify-capture` flags (a header claiming more
 * than its turns), on a session whose turns were right.
 */
function dropBookkeepingSections(diff: string): string {
  if (!diff) return diff;
  // stripIgnoredSectionsFromDiff already reduces a context file to the lines
  // outside Origin's block, or drops it when the section cannot be split.
  return stripIgnoredSectionsFromDiff(diff);
}

/**
 * Files that were dirty (modified or untracked) when the session started and
 * that HEAD now holds byte-for-byte as the session-start shadow does.
 *
 * Such a file was swept into a commit — `git add -A`, "commit everything" —
 * without the session writing a line of it. Prod bc4a1438 (vodka): hello.py
 * had been untracked for weeks; the agent's commit picked it up and the
 * session header credited its ten lines as authored. The commit genuinely
 * contains the file; the SESSION did not write it.
 *
 * Compares blob ids, not content: one `ls-tree` per side over the candidate
 * paths, no file reads.
 */
export function preSessionDirtCommittedUnchanged(
  repoPath: string,
  state: { sessionStartShadowSha?: string | null; sessionStartDirtyFiles?: string[] },
  files: Iterable<string>,
): Set<string> {
  const out = new Set<string>();
  const shadow = state.sessionStartShadowSha;
  const dirty = new Set(state.sessionStartDirtyFiles || []);
  if (!shadow || !/^[a-fA-F0-9]{7,40}$/.test(shadow) || dirty.size === 0) return out;
  const candidates = [...new Set(files)].filter((f) => dirty.has(f));
  if (candidates.length === 0 || candidates.length > 500) return out;
  const blobs = (rev: string): Map<string, string> => {
    const m = new Map<string, string>();
    try {
      const text = execFileSync('git', ['ls-tree', '-r', '-z', rev, '--', ...candidates], {
        ...GIT_READ_OPTS, cwd: repoPath, maxBuffer: 16 * 1024 * 1024,
      }).toString();
      for (const entry of text.split('\0')) {
        const mm = entry.match(/^\d+ blob ([0-9a-f]{40})\t(.+)$/);
        if (mm) m.set(mm[2], mm[1]);
      }
    } catch { /* rev unreadable — treat as no match */ }
    return m;
  };
  const before = blobs(shadow);
  if (before.size === 0) return out;
  const now = blobs('HEAD');
  for (const f of candidates) {
    const a = before.get(f);
    if (a && a === now.get(f)) out.add(f);
  }
  return out;
}

/** Remove every `diff --git` section that describes one of `files`. */
export function dropDiffSectionsForFiles(diff: string, files: Set<string>): string {
  if (!diff || files.size === 0) return diff;
  const kept: string[] = [];
  for (const part of diff.split(/(?=^diff --git )/m)) {
    const m = part.match(/^diff --git a\/(.*?) b\//);
    if (m && m[1] && files.has(m[1])) continue;
    kept.push(part);
  }
  return kept.join('').trim();
}

/** Test seam for the shell-window capture. The turn-0 erasure it guards
 *  against is only observable against a real repo with real dirt. */
export function __testRecordShellWindowEdits(
  state: any, repoPath: string, promptIndex: number, baselineSha: string,
): boolean {
  return recordShellWindowEdits(state as SessionState, repoPath, promptIndex, baselineSha);
}

/** Test seam for the amend/rebase rescue. A rebase can only be exercised
 *  against real git — mocking it would test the mock. */
export function __testRescueCommitShas(repoPath: string, state: any): string[] {
  rescueAmendedCommitShas(repoPath, state as SessionState);
  return state.sessionCommitShas;
}

/** Test seam: the batched commit reads beside the per-commit reads they replace. */
export function __testCommitReads(repoPath: string, shas: string[]): { batched: CommitReads; direct: CommitReads } {
  return {
    batched: prefetchCommitReads(repoPath, shas),
    direct: {
      shape: (sha) => commitShape(repoPath, sha),
      patchId: (sha) => commitPatchId(repoPath, sha),
      revParse: (spec) => {
        try {
          return execFileSync('git', ['rev-parse', '--verify', '--quiet', spec], {
            windowsHide: true, cwd: repoPath, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
          }).toString().trim();
        } catch { return ''; }
      },
    },
  };
}

/** Test seam for the rebase-window check, wired to the REAL `isRewriteOf` the
 *  Stop path uses. Injecting a stub would prove only that the loop iterates:
 *  the thing worth pinning is that git's own view of a rebased commit still
 *  identifies it, which needs a real rebase. */
export function __testWindowIsRebaseOfEarlierTurns(
  repoPath: string, windowShas: string[],
  commitTurns: Array<{ sha?: string; turnId?: string }>,
  currentTurnId?: string | null,
): boolean {
  return windowIsRebaseOfEarlierTurns(
    (prior, cand) => isRewriteOf(repoPath, prior, cand),
    windowShas, commitTurns, currentTurnId,
  );
}

/** Test seam for sessionScopedCommittedDiff — the window scoping is the whole
 *  point of the function and is otherwise only reachable through a live hook. */
export function __testSessionScopedCommittedDiff(
  repoPath: string, state: any, sinceSha?: string | null,
): string {
  return sessionScopedCommittedDiff(repoPath, state as SessionState, sinceSha);
}

/** The ids THIS session answers to in a trailer: its current id and the
 *  `local-` id it ran under before promotion (prepare-commit-msg stamped that
 *  one into every commit made while it was local). Lower-cased. */
export function sessionOwnIds(state: { sessionId?: string; localSessionId?: string }): string[] {
  return [state.sessionId, state.localSessionId]
    .filter((id): id is string => typeof id === 'string' && !!id)
    .map((id) => id.toLowerCase());
}

/** True when a commit's `Origin-Session` trailer id belongs to `state` — its
 *  current id, its pre-promotion `local-` id, or the session it chained from.
 *  Trailers are truncated ("7bfbac34-0cd", "local-3f9a1c"), so match by prefix
 *  in either direction, ignoring case. */
export function commitTrailerBelongsToSession(
  commitBody: string,
  state: { sessionId?: string; localSessionId?: string; previousSessionId?: string },
): 'self' | 'other' | 'none' {
  const m = commitBody.match(/^Origin-Session:\s*([^\s|]+)/mi);
  if (!m) return 'none';
  const owner = m[1].trim().toLowerCase();
  const selves = [...sessionOwnIds(state), ...(state.previousSessionId ? [state.previousSessionId.toLowerCase()] : [])];
  for (const id of selves) {
    if (id === owner || id.startsWith(owner) || owner.startsWith(id)) return 'self';
  }
  return 'other';
}

/**
 * Does any `Origin-Session:` line in this commit name THIS session AND the
 * given 1-based turn (`… | turn N`)? A squash carries one line per squashed
 * commit, so every line is read, not only the first.
 */
export function trailerNamesSessionTurn(
  commitBody: string,
  state: { sessionId?: string; localSessionId?: string; previousSessionId?: string },
  turnNumber: number,
): boolean {
  if (!Number.isInteger(turnNumber) || turnNumber <= 0) return false;
  for (const m of commitBody.matchAll(/^Origin-Session:\s*(.+)$/gmi)) {
    const line = m[1];
    if (commitTrailerBelongsToSession(`Origin-Session: ${line}`, state) !== 'self') continue;
    if (line.split('|').some((part) => part.trim() === `turn ${turnNumber}`)) return true;
  }
  return false;
}

export const GIT_READ_OPTS = {
  windowsHide: true, encoding: 'utf-8' as const,
  stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'], timeout: 5000,
};

/** One commit's ownership facts; null when it cannot be read. */
export function readCommitOwnershipFacts(repoPath: string, sha: string): CommitOwnershipFacts | null {
  try {
    // The body is last because it is the only multi-line field.
    const raw = execFileSync('git', ['show', '-s', '--format=%ce%n%ct%n%B', sha], { ...GIT_READ_OPTS, cwd: repoPath }).toString();
    const [emailLine = '', ctLine = '', ...bodyLines] = raw.split('\n');
    return {
      committerEmail: emailLine.trim().toLowerCase(),
      committedAtMs: Number(ctLine.trim()) * 1000,
      body: bodyLines.join('\n'),
    };
  } catch { return null; }
}

/**
 * Does this commit belong to THIS session? The single ownership predicate —
 * both the per-turn capture and the session-level range use it, because they
 * were answering the same question two different ways and only one of them
 * had the full answer.
 *
 * Ours when the post-commit hook recorded it on this session, or when the
 * `Origin-Session` trailer names us. A trailer naming a DIFFERENT session is
 * decisive the other way.
 *
 * The NO-TRAILER case is where this gets interesting. Treating it as ours is
 * right for the reason that default exists — a commit our own hook missed
 * (sandboxed Codex) carries no trailer — but it also waves through everything
 * that arrived by `git pull`, which is not local work at all. So an untrailered
 * commit is ours only when its COMMITTER is the local git identity: a
 * hook-missed local commit was committed by us, while a pulled one was
 * committed by GitHub (`noreply@github.com`) on squash-merge, or by whoever
 * authored it upstream. AUTHOR is not the signal — a squash-merge of your own
 * PR keeps you as author. With no local identity configured there is nothing
 * to compare against, so the generous default stands.
 *
 * Two bounds sit above all of that. A commit committed BEFORE `startedAt` is
 * never ours — it entered the range because HEAD moved, not because we made
 * it. And a trailer naming `previousSessionId` is ours only for a local
 * commit made during this session while that session is not live here; the
 * previous session's own merged PRs carry the same trailer and are not.
 */
export function commitBelongsToSession(
  repoPath: string,
  sha: string,
  state: SessionState,
  localEmail: string,
  // The commit's facts when the caller already read them in a batch; null
  // means the read failed. Omitted, the commit is read here.
  facts?: CommitOwnershipFacts | null,
  // The repo's git common dir, for a caller asking about many commits — see
  // `gitCommonDirOnce`. Omitted, each commit that needs it spawns the lookup.
  commonDir?: () => string | null,
): boolean {
  const read = facts === undefined ? readCommitOwnershipFacts(repoPath, sha) : facts;
  if (!read) return true; // unreadable — keep it rather than guess work away
  const { body, committerEmail, committedAtMs } = read;

  // A trailer naming THIS session is decisive — including a squash-merge of
  // our own PR that GitHub committed and a pull brought back; supersession
  // owns the rewrite.
  // Its pre-promotion `local-` id is this session too: the commits it made
  // while local carry that id, and are no less its own after promotion.
  if (commitTrailerBelongsToSession(body, { sessionId: state.sessionId, localSessionId: state.localSessionId }) === 'self') return true;

  // Nothing this session did can be committed before the session started.
  // A commit older than that is in the range because HEAD MOVED — a
  // checkout, a pull, a rebase onto upstream — not because we made it.
  // Session e1095412 (2026-09-08) ran `git checkout --detach origin/main`
  // before its first commit; `headShaAtStart..HEAD` became every commit on
  // main its branch lacked, and the header read +6634 across 9 commits that
  // were not its work. Rewrites only move a committer date FORWARD, so our
  // own amended or rebased commits keep passing. `startedAt` is written once
  // at session creation and never bumped, so it is a safe lower bound —
  // floored to the second, which is all the resolution a committer date has.
  const startedAtMs = state.startedAt ? Math.floor(Date.parse(state.startedAt) / 1000) * 1000 : NaN;
  if (Number.isFinite(startedAtMs) && Number.isFinite(committedAtMs) && committedAtMs < startedAtMs) return false;

  const recorded = (state.sessionCommitShas || []).map((c) => c.toLowerCase());
  const weRecordedIt = recorded.includes((sha || '').toLowerCase());

  // The floor makes the start SECOND ambiguous: a commit made just before the
  // session, in the same second, passes the bound above. That second holds
  // none of our work — no prompt has run yet — so a commit dated inside it is
  // ours only when this session recorded it. capture-e2e-rebase-replays-
  // earlier-turn-commit failed whenever the fixture's upstream commit and
  // session start shared a second: upstream read as the session's own, the
  // rebasing turn was measured from upstream's tree, and the pick that
  // replayed turn 0's lines was billed to it.
  if (Number.isFinite(startedAtMs) && committedAtMs === startedAtMs && !weRecordedIt) return false;

  const ownership = commitTrailerBelongsToSession(body, state);
  if (ownership === 'self') {
    // Reached only through `previousSessionId` — the last session that wrote
    // memory in this repo, ANY conversation, not one we resumed. It counted as
    // "self" outright since #804, for the one shape that needs it: our own
    // commit that prepare-commit-msg trailered with the id of a session we
    // chained from. That shape is a LOCAL commit made during this session
    // while the previous session is not itself running here. Everything else
    // the rule let through was somebody else's: the previous session's PRs,
    // squash-merged with their trailer intact and reached by the checkout
    // above (GitHub committed those), or a sibling still live in this tree
    // whose own commit we would take over the moment it landed.
    if (localEmail && committerEmail && committerEmail !== localEmail) return false;
    return !trailerNamesAKnownSession(repoPath, body, state, commonDir);
  }

  // When our own record and a foreign trailer disagree, WHICH id the trailer
  // names decides it — a blanket priority either way gets one case wrong:
  //
  //   - Amend/rebase leaves a STALE trailer naming an id nothing on this
  //     machine answers to. The commit is ours, our record says so, and
  //     disowning it loses real work. (This is why the record used to win
  //     outright.)
  //   - A trailer naming a REAL, different session is not stale, it is the
  //     owner saying so at commit time. Our record is the weaker witness here
  //     because the post-commit hook has to guess which of several live
  //     sessions a commit belongs to, and it guesses wrong: session 81d65cb5
  //     held 7998ece8, trailered `Origin-Session: de0785ac-812`, and showed it
  //     under a prompt that had made no commit at all.
  if (ownership === 'other') {
    if (!weRecordedIt) return false;
    return !trailerNamesAKnownSession(repoPath, body, state, commonDir);
  }
  // No trailer at all. Our own record does NOT settle it, and used to:
  // `if (weRecordedIt) return true;` stood here and short-circuited both
  // checks below.
  //
  // That made the record its own proof. `sessionCommitShas` is written by the
  // post-commit hook, which has to GUESS which of several live sessions a
  // commit belongs to — the guess this predicate exists to audit. Letting it
  // return early meant a wrong guess could never be corrected by the two
  // signals that are not guesses.
  //
  // Measured on session 6e9947a5, which recorded bc324e14 — a GitHub
  // squash-merge of PR #1214 that arrived by `git pull`. Both guards below
  // catch it: session 3b276b1f had also recorded it, and its committer is
  // `noreply@github.com`, which is precisely the pulled-commit signature the
  // committer check was written for. Neither ran. The turn was credited with
  // nine files it never touched.
  //
  // Nothing is lost for a commit we really made: a hook-missed local commit
  // (sandboxed Codex, a shell `git commit`) carries no trailer but IS
  // committed by the local identity, so it still returns true below.
  if (anotherSessionRecordedCommit(repoPath, sha, state, commonDir)) return false;
  if (!localEmail || !committerEmail) return true;
  return committerEmail === localEmail;
}

/**
 * `getGitCommonDir(repoPath)`, looked up on first use and then remembered.
 *
 * For a caller that asks `commitBelongsToSession` about a whole window: every
 * untrailered commit reads the sibling session states, and each read spawned
 * `git rev-parse --git-common-dir` — 300 spawns for a 300-commit window, all
 * with the same answer. Scope one to the loop, not the process: a repo can be
 * created or moved between hooks.
 */
export function gitCommonDirOnce(repoPath: string): () => string | null {
  let looked = false;
  let dir: string | null = null;
  return () => {
    if (!looked) { dir = getGitCommonDir(repoPath); looked = true; }
    return dir;
  };
}

/**
 * The commits a session may write its `refs/notes/origin` note on.
 *
 * `writeGitNotes` writes ONE payload onto every sha it is handed. Session end
 * handed it the whole `headShaAtStart..HEAD` range whenever the authored
 * snapshot came back empty — a session that pulled main and committed nothing
 * — so it stamped itself onto every squash-merge the pull brought in. Stop did
 * the same with its turn window until #1114. Measured on refs/notes/origin
 * (2026-09-16): 15 such bursts, 330 notes, not one on a commit the session
 * authored — 116 at once from session 79164ad3, 115 from 7dbef779.
 *
 * Two rules. The commit must be this session's by `commitBelongsToSession`.
 * And a note already naming ANOTHER real session is left alone unless the
 * commit's own trailer names us: the other session wrote it at commit time,
 * we are guessing at the end. An `unknown`/`detected-*` placeholder is not a
 * session and may be replaced.
 */
export function commitsThisSessionMayNote(repoPath: string, state: SessionState, shas: string[]): string[] {
  const wanted = [...new Set(shas.filter((s) => /^[a-fA-F0-9]{7,40}$/.test(s)))];
  if (wanted.length === 0) return [];
  const facts = readCommitOwnershipFactsBatch(repoPath, wanted);
  const factsFor = (sha: string): CommitOwnershipFacts | undefined => {
    const lower = sha.toLowerCase();
    if (facts.has(lower)) return facts.get(lower);
    for (const [full, f] of facts) if (full.startsWith(lower)) return f;
    return undefined;
  };
  let localEmail = '';
  try { localEmail = localCommitterEmail(repoPath); } catch { localEmail = ''; }
  const commonDir = gitCommonDirOnce(repoPath);
  return wanted.filter((sha) => {
    // A failed batch read leaves `facts` empty: undefined makes the predicate read the commit itself.
    const f = factsFor(sha);
    if (!commitBelongsToSession(repoPath, sha, state, localEmail, f, commonDir)) return false;
    const existing = existingNoteSessionId(repoPath, sha);
    if (!existing || existing === state.sessionId || !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(existing)) return true;
    const body = f?.body ?? readCommitOwnershipFacts(repoPath, sha)?.body ?? '';
    return commitTrailerBelongsToSession(body, { sessionId: state.sessionId, localSessionId: state.localSessionId }) === 'self';
  });
}

function existingNoteSessionId(repoPath: string, sha: string): string | null {
  try {
    const raw = execFileSync('git', ['notes', '--ref=origin', 'show', sha], { ...GIT_READ_OPTS, cwd: repoPath }).toString();
    const id = JSON.parse(raw)?.origin?.sessionId;
    return typeof id === 'string' ? id : null;
  } catch { return null; }
}

/**
 * Does this commit's trailer name a session that actually EXISTS on this
 * machine, other than us?
 *
 * Separates the two ways a foreign trailer arises. A stale one — left by an
 * amend or rebase, naming an id no session answers to — must not disown work
 * our own record claims. A trailer naming a live sibling is the real owner
 * speaking, and outranks a record the post-commit hook had to guess.
 *
 * Ids in trailers are truncated (`Origin-Session: de0785ac-812`), so matching
 * is by prefix in both directions. Best-effort: if nothing can be read, we
 * report "not known", which keeps the previous record-wins behaviour.
 */
export function trailerNamesAKnownSession(
  repoPath: string, commitBody: string, state: SessionState, commonDir?: () => string | null,
): boolean {
  const m = commitBody.match(/^Origin-Session:\s*([^\s|]+)/mi);
  const id = (m?.[1] || '').toLowerCase();
  if (!id) return false;
  const selves = sessionOwnIds(state);
  try {
    for (const other of allSessionStatesForRepo(repoPath, commonDir)) {
      if (!other?.sessionId) continue;
      const oid = String(other.sessionId).toLowerCase();
      const tag = String(other.sessionTag || '').toLowerCase();
      // A leftover row still holding our own pre-promotion id (a reservation
      // mirror) is us, not a sibling.
      if (selves.includes(oid)) continue;
      if (oid.startsWith(id) || id.startsWith(oid) || (tag && (tag.startsWith(id) || id.startsWith(tag)))) {
        return true;
      }
      // A sibling that was promoted answers to its old `local-` id too: a
      // trailer naming that id is the sibling's commit, not a stale one.
      const olocal = String(other.localSessionId || '').toLowerCase();
      if (olocal && !selves.includes(olocal) && (olocal.startsWith(id) || id.startsWith(olocal))) return true;
    }
  } catch { /* best-effort */ }
  // A session ended by hand inside its turn has no `.git` state file any more
  // (`sessions end` archives it), yet prepare-commit-msg still names it on the
  // commits that turn goes on to make (#1918, #1919). Read as stale, that
  // trailer handed the commit to the live sibling in the same tree: 46bb8093,
  // trailered `Origin-Session: c085f0af-6f5`, was recorded on b300fdf0 and
  // sent as its prompt 13's work (2026-09-26 19:45Z).
  try {
    for (const endedId of manuallyEndedSessionIds()) {
      const oid = endedId.toLowerCase();
      if (selves.includes(oid)) continue;
      if (oid.startsWith(id) || id.startsWith(oid)) return true;
    }
  } catch { /* best-effort */ }
  return false;
}

/**
 * Every session state on this repo, ENDED ones included.
 *
 * `listActiveSessions` filters ENDED out, which is right for "who is running"
 * and wrong for "who owns this commit" — a session that has since finished
 * still owns what it committed.
 */
function allSessionStatesForRepo(repoPath: string, commonDir?: () => string | null): SessionState[] {
  const out: SessionState[] = [];
  try {
    const gitDir = commonDir ? commonDir() : getGitCommonDir(repoPath);
    if (!gitDir) return out;
    for (const entry of fs.readdirSync(gitDir)) {
      if (!entry.startsWith('origin-session') || !entry.endsWith('.json')) continue;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(gitDir, entry), 'utf-8'));
        if (st && typeof st === 'object' && st.sessionId) {
          if (!st.sessionTag) {
            const tm = entry.match(/^origin-session-(.+)\.json$/);
            if (tm) st.sessionTag = tm[1];
          }
          out.push(st);
        }
      } catch { /* skip unreadable */ }
    }
  } catch { /* best-effort */ }
  return out;
}

/**
 * True when a DIFFERENT session's state file already recorded this commit.
 *
 * The untrailered-commit default ("committed by the local identity, so ours")
 * is right for a lone session whose hook missed a commit, and wrong the moment
 * the same human has two agents running: both match the committer, so both
 * claim it. Session 81d65cb5 took ff844650 — a pipe-stall test commit from a
 * sibling session — exactly this way.
 *
 * Best-effort and deliberately one-directional: it only ever REMOVES a claim,
 * never adds one, so a failed read or a missing state file leaves the previous
 * behaviour untouched.
 */
function anotherSessionRecordedCommit(
  repoPath: string, sha: string, state: SessionState, commonDir?: () => string | null,
): boolean {
  const target = (sha || '').toLowerCase();
  if (!target) return false;
  try {
    // listActiveSessions skips ENDED sessions, so a commit whose owner has
    // already finished is not caught here — the trailer check above is what
    // covers that case, and it is the decisive one.
    for (const other of listActiveSessions(repoPath, commonDir?.())) {
      if (!other || other.sessionId === state.sessionId) continue;
      const shas = (other.sessionCommitShas || []).map((c) => String(c).toLowerCase());
      if (shas.some((c) => c === target || (c.length >= 7 && target.startsWith(c)) || target.length >= 7 && c.startsWith(target))) {
        return true;
      }
    }
  } catch { /* best-effort */ }
  return false;
}

// ─── Session Write Helper ─────────────────────────────────────────────────

import type { ParsedTranscript, PromptFileMapping } from '../transcript.js';
// Moved to ./hooks/antigravity.ts — imported for the dispatcher, re-exported so
// every existing `from './commands/hooks.js'` import keeps resolving.
import { AGY_CACHE_MAX_AGE_MS, AGY_WATCH_LOCK_FRESH_MS, MAX_PENDING_PROMPT_CHANGES, agyDetectSessionCommit, agyEvaluatePreTool, agyGlobToRegex, agyOpenTurn, agyRulesCachePath, agySessionTag, agyToolPaths, discoverLatestAgyConversation, dropPhantomNestedRepoDeletions, handleAntigravity, mergePendingPromptChanges, pruneAgyRulesCaches, readAgyRulesCache, registerAgySessionState, spawnAgyContextRefresh, spawnAgyWatcher, writeAgyRulesCache } from './hooks/antigravity.js';
import { newCaptureStamp } from '../capture-stamp.js';
import { localCommitterEmail, readCommitOwnershipFactsBatch, type CommitOwnershipFacts } from '../commit-ownership-facts.js';
import { replayCreatedCommits } from '../commit-replay.js';
import { recordHookFired } from '../machine-health.js';
import { attestCommitsMadeWhileEnded } from '../commits-while-ended.js';
export { localCommitterEmail, readCommitOwnershipFactsBatch, type CommitOwnershipFacts } from '../commit-ownership-facts.js';
export { AGY_CACHE_MAX_AGE_MS, AGY_WATCH_LOCK_FRESH_MS, MAX_PENDING_PROMPT_CHANGES, agyDetectSessionCommit, agyEvaluatePreTool, agyGlobToRegex, agyOpenTurn, agyRulesCachePath, agySessionTag, agyToolPaths, discoverLatestAgyConversation, dropPhantomNestedRepoDeletions, handleAntigravity, mergePendingPromptChanges, pruneAgyRulesCaches, readAgyRulesCache, registerAgySessionState, spawnAgyContextRefresh, spawnAgyWatcher, writeAgyRulesCache };
export type { AgyRulesCache } from './hooks/antigravity.js';

// ─── Stdin Reader ──────────────────────────────────────────────────────────

// Cursor on Windows writes its hook payload as UTF-8 *with BOM*, and JSON.parse
// rejects a leading U+FEFF outright. Every Cursor hook on this platform was
// silently no-oping: beforeSubmitPrompt never created the session, so the
// poll-based transcript watcher noticed it only after the turn ended and took
// its headShaAtStart from a HEAD that already contained the agent's commit —
// the commit then fell outside the session walk and the turn read "uncommitted".
// Strip the BOM (and surrounding whitespace) before parsing. Written as a code
// point rather than a literal so the character stays visible in this source.
const BOM = 0xfeff;
export function stripBom(s: string): string {
  const t = s.trim();
  return t.charCodeAt(0) === BOM ? t.slice(1).trim() : t;
}

// How long stdin may stay silent before we stop waiting for it. An agent that
// never closes its end of the pipe (or a hook run with an inherited, idle pipe)
// would otherwise block the hook until the agent kills it. This is an IDLE
// timeout — reset on every chunk — not a total cap, so a large payload (e.g. a
// transcript) arriving slowly in many chunks is never cut short.
export const STDIN_IDLE_TIMEOUT_MS = 3000;

export function readStdin(
  stream: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  idleTimeoutMs: number = STDIN_IDLE_TIMEOUT_MS,
): Promise<Record<string, any>> {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (reason: 'end' | 'idle') => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      if (reason === 'idle') {
        // Stop holding the pipe open so the process can exit on its own.
        try { stream.pause(); } catch { /* ignore */ }
        try { (stream as any).unref?.(); } catch { /* ignore */ }
        if (data.length > 0) {
          debugLog('stdin', 'WARNING: stdin went idle without closing — using what arrived', { dataLength: data.length, idleTimeoutMs });
        } else {
          debugLog('stdin', 'no stdin data before idle timeout, resolving empty', { idleTimeoutMs });
        }
      }
      if (data.length === 0) { resolve({}); return; }
      try {
        const parsed = JSON.parse(stripBom(data));
        debugLog('stdin', 'parsed', { keys: Object.keys(parsed), cwd: parsed.cwd, session_id: parsed.session_id, model: parsed.model });
        resolve(parsed);
      } catch {
        debugLog('stdin', 'parse-failed', { dataLength: data.length, preview: redactSecrets(data.slice(0, 200)).redacted });
        resolve({});
      }
    };
    const armIdle = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish('idle'), idleTimeoutMs);
    };
    const onData = (chunk: string | Buffer) => { data += chunk.toString(); armIdle(); };
    const onEnd = () => finish('end');

    // A TTY means nobody is piping a payload in.
    if (stream.isTTY) {
      debugLog('stdin', 'isTTY=true, resolving empty');
      done = true;
      resolve({});
      return;
    }
    stream.setEncoding('utf-8');
    stream.on('data', onData);
    stream.on('end', onEnd);
    armIdle();
  });
}

// Read the hook payload. Normally it comes on stdin, but the detached
// background hook (spawnBackgroundHook) can't inherit a stdin pipe, so it hands
// the already-parsed payload to its child via a temp file named in
// ORIGIN_HOOK_INPUT_FILE. The child reads (and deletes) it instead of blocking
// on a closed stdin.
export async function readHookInput(): Promise<Record<string, any>> {
  const file = process.env.ORIGIN_HOOK_INPUT_FILE;
  if (file) {
    try {
      const input = JSON.parse(stripBom(fs.readFileSync(file, 'utf-8')));
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return input;
    } catch {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return {};
    }
  }
  return readStdin();
}

// Re-dispatch a hook event to a DETACHED background process and return
// immediately. Used for Copilot's user-prompt-submit: Copilot runs its hooks
// synchronously and blocks the user's prompt until the hook process exits, so
// the 6-14s capture path (session auto-create, shadow commit, policy fetch,
// context build) froze Copilot on every message. The background child performs
// the identical capture with no one waiting on it — the same off-to-the-side
// model the Codex/Cursor watchers already use. The payload is passed via a temp
// file (a detached child has no stdin), and ORIGIN_HOOK_BG=1 stops it from
// re-backgrounding. Throws on spawn failure so the caller can fall back to
// running inline.
/** Does the journal already carry a mark for this turn id? */
export function journalHasMark(journalPath: string, turnId: string | undefined): boolean {
  if (!turnId) return false;
  try {
    return turnIdsInJournal(readJournalEntries(journalPath)).includes(turnId);
  } catch {
    return false;
  }
}

/**
 * Open the NEXT turn in the write journal before a background prompt-submit
 * gets around to it.
 *
 * Copilot blocks the prompt on this hook, so the capture runs detached and
 * returns instantly — and the turn mark, written at the end of that capture,
 * landed 6-14s after the agent had already started writing. Everything in
 * that gap fell into the previous turn's span. This does the cheap half
 * inline: find the session, mint the id the background handler will find at
 * `prompts.length` and adopt, start the journal, mark. No network, no
 * transcript. Never throws — a miss here costs a boundary, not the prompt.
 */
export function preMarkTurnForBackgroundSubmit(agentSlug: string, input: Record<string, any>): boolean {
  try {
    const hookCwd = normalizeWorkspaceRoot(input.cwd) || process.cwd();
    const found = findStateForHookInput(hookCwd, input, agentSlug);
    if (!found?.state) return false;
    const state = found.state;
    const idx = state.prompts?.length || 0;
    if (!state.promptTurnIds) state.promptTurnIds = [];
    if (!state.promptTurnIds[idx]) {
      state.promptTurnIds[idx] = `t_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    }
    // This IS the submit moment; the background capture arrives seconds later.
    recordPromptSubmittedAt(state, idx);
    ensureWriteJournal(state, agentSlug);
    if (!state.writeJournalPath) return false;
    if (!journalHasMark(state.writeJournalPath, state.promptTurnIds[idx])) {
      markTurn(state.writeJournalPath, state.promptTurnIds[idx], Date.now());
    }
    saveSessionState(state, found.saveCwd, state.sessionTag);
    debugLog('user-prompt-submit', 'turn pre-marked ahead of the background capture', {
      promptIndex: idx, turnId: state.promptTurnIds[idx],
    });
    return true;
  } catch (err: unknown) {
    debugLog('user-prompt-submit', 'turn pre-mark failed (non-fatal)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function spawnBackgroundHook(agentSlug: string, event: string, input: Record<string, any>): void {
  const bin = process.argv[1];
  if (!bin) throw new Error('no cli entry (process.argv[1])');
  const tmp = path.join(os.tmpdir(), `origin-hook-${agentSlug}-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(tmp, JSON.stringify(input), { mode: 0o600 });
  const child = spawn(process.execPath, [bin, 'hooks', agentSlug, event], {
    detached: true,
    stdio: 'ignore',
    // See the heartbeat spawn in session-state.ts — without this a detached
    // console app pops its own terminal window on Windows.
    windowsHide: true,
    env: { ...process.env, ORIGIN_HOOK_BG: '1', ORIGIN_HOOK_INPUT_FILE: tmp },
  });
  child.unref();
}

// ─── Shell Escape ─────────────────────────────────────────────────────────

// escapeShellArg removed — execFileSync handles argument escaping safely

// ─── Agent-Model Mapping ──────────────────────────────────────────────────

/**
 * Bare agent-brand strings we stamp on a session at session-start when the
 * real model isn't known yet (e.g. claude-code's hook stdin has no `model`
 * field, so we fall back to "claude"). These are NOT real model identifiers.
 */
// (BARE_BRAND_MODELS / isSpecificModel moved to agents/registry.ts)



// (AGENT_MODEL_PATTERNS moved to agents/registry.ts as AgentDefinition.modelPattern)

/**
 * Check if a session's model field matches the given agent slug.
 */
// (sessionMatchesAgent moved to agents/registry.ts)

export { ORIGIN_MANAGED_MARKER } from '../managed-block-diff.js';

/**
 * Every repo-resident context file Origin manages with an
 * `<!-- origin-managed -->` block, relative to the repo root.
 *
 * Each agent reads its own file natively (Codex/Antigravity → AGENTS.md,
 * Gemini → GEMINI.md, …), but the block Origin owns inside each one is
 * IDENTICAL — it's the same session context rendered for whoever opens the
 * repo next. So they are refreshed together: see writeAgentRulesFile.
 *
 * `.windsurfrules` is legacy (pre-Devin rebrand) and is no longer a write
 * target for any agent, but repos still carry one — keep it refreshed rather
 * than leaving a file full of months-old "recent activity" behind.
 *
 * Cursor's `~/.cursor/rules/origin.md` is deliberately absent: it lives in
 * $HOME, not the repo, and Origin owns the whole file (no marker).
 */
export const MANAGED_REPO_CONTEXT_PATHS: string[] = [
  'CLAUDE.md',
  'AGENTS.md',
  'GEMINI.md',
  path.join('.devin', 'rules', 'origin.md'),
  path.join('.github', 'copilot-instructions.md'),
  '.windsurfrules',
];

/**
 * The context file a given agent reads natively, or null for agents that get
 * their context over the hook's stdout channel instead.
 */
export function agentRulesTarget(
  agentSlug: string,
  repoPath: string,
): { target: string; useMarker: boolean } | null {
  switch (agentSlug) {
    case 'claude-code': {
      // Claude Code reads .claude/settings.local.json instructions, but the most
      // reliable way to inject rules is via the project-level CLAUDE.md file.
      // Use a marker to manage our section without clobbering user content.
      //
      // Except in a repo that keeps its instructions in AGENTS.md alone: since
      // 2.1.277 Claude Code reads AGENTS.md only when a folder has NO CLAUDE.md,
      // so creating one for our notice would hide the user's whole AGENTS.md
      // from Claude. Claude gets everything over the hook anyway; an AGENTS.md
      // that already carries our block is still refreshed as a sibling.
      const claudeMd = path.join(repoPath, 'CLAUDE.md');
      if (!fs.existsSync(claudeMd) && fs.existsSync(path.join(repoPath, 'AGENTS.md'))) return null;
      return { target: claudeMd, useMarker: true };
    }
    case 'cursor':
      // Home-dir rules file — Origin owns it outright, so no marker.
      return { target: path.join(os.homedir(), '.cursor', 'rules', 'origin.md'), useMarker: false };
    case 'codex':
    case 'antigravity':
      // Codex and Antigravity both read AGENTS.md from the project root.
      return { target: path.join(repoPath, 'AGENTS.md'), useMarker: true };
    case 'devin':
      // Devin (formerly Windsurf) reads always-on rules from .devin/rules/.
      // Devin Desktop has no third-party hooks, so this rules file is Origin's
      // only context-injection surface there; the Devin CLI reads it too.
      return { target: path.join(repoPath, '.devin', 'rules', 'origin.md'), useMarker: true };
    case 'gemini':
      return { target: path.join(repoPath, 'GEMINI.md'), useMarker: true };
    case 'copilot':
      // Copilot CLI + VS Code read repo custom instructions from
      // .github/copilot-instructions.md. Managed-marker section keeps user content.
      return { target: path.join(repoPath, '.github', 'copilot-instructions.md'), useMarker: true };
    default:
      return null;
  }
}

/**
 * Replace (or append) the `<!-- origin-managed -->` block in `target`,
 * preserving anything the user wrote outside it. Returns true if the file
 * changed on disk.
 */
/**
 * Compute the new contents of an origin-managed context file. Pure + exported
 * for testing; writeManagedBlock does the IO around it.
 *
 * The managed region is delimited by a PAIR of `<!-- origin-managed -->`
 * markers. Three shapes have to be handled, and the third is the one that used
 * to fail silently:
 *
 *  - No marker → append the block (or become the file, when it is empty).
 *  - Two or more markers → replace from the FIRST to the LAST, so the file
 *    always converges on exactly one well-formed block. The old code replaced
 *    each lazily-matched PAIR instead, which left a third marker in place
 *    indefinitely.
 *  - Exactly ONE marker → the block was damaged (a user deleting half of it, or
 *    a torn write — this file is written whole, not atomically). The old code
 *    took the replace branch, the pair regex matched nothing, the result was
 *    byte-identical to the input, and writeManagedBlock returned false. Nothing
 *    logged it, because the sibling-refresh loop only reports a `true`. That
 *    file's Origin context was then frozen forever: never refreshed, never
 *    repaired, and reporting no error while the agent read stale memory.
 *
 * Repairing the one-marker case means deciding what the text after the orphan
 * is. If it carries Origin's own preamble it is unambiguously ours, so we
 * replace from the orphan to end-of-file. If it does not, it may be the user's
 * prose and must not be touched: drop the orphan marker line alone and append a
 * fresh block. Deleting a user's notes to fix our own bookkeeping would be a
 * far worse failure than the stale block we are repairing.
 */
export function renderManagedFile(existing: string, systemMsg: string): string {
  const content = `${ORIGIN_MANAGED_MARKER}\n${systemMsg}\n${ORIGIN_MANAGED_MARKER}`;
  const first = existing.indexOf(ORIGIN_MANAGED_MARKER);

  if (first < 0) return existing.trim() ? existing + '\n\n' + content : content;

  const last = existing.lastIndexOf(ORIGIN_MANAGED_MARKER);
  if (last !== first) {
    // Well-formed (or over-marked): everything between the outermost markers is
    // the managed region.
    return existing.slice(0, first) + content + existing.slice(last + ORIGIN_MANAGED_MARKER.length);
  }

  // Exactly one marker — damaged block.
  const tail = existing.slice(first + ORIGIN_MANAGED_MARKER.length);
  if (tail.includes(PREAMBLE_VISIBLE_ANCHOR)) {
    // The tail is demonstrably Origin's own text; reclaim it.
    return existing.slice(0, first) + content;
  }
  // Ambiguous: keep every line the user might have written, drop only the
  // orphan marker, and append a fresh block.
  const withoutOrphan = existing
    .split('\n')
    .filter((line) => line.trim() !== ORIGIN_MANAGED_MARKER)
    .join('\n');
  return withoutOrphan.trim() ? withoutOrphan.trimEnd() + '\n\n' + content : content;
}

function writeManagedBlock(target: string, systemMsg: string): boolean {
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf-8') : '';
  const next = renderManagedFile(existing, systemMsg);
  if (next === existing) return false;
  fs.writeFileSync(target, next);
  return true;
}

/**
 * Does the agent that natively reads this managed file get its context over
 * the hook channel instead?
 *
 * The mirror of agentReadsContextFromHook, keyed by FILE rather than by agent —
 * because the sibling refresh knows the path it is about to write and not who
 * will open it. Only the repo-root files with a hook-reading owner qualify:
 * CLAUDE.md (claude-code) and GEMINI.md (gemini). AGENTS.md is Codex and
 * Antigravity, whose file IS their only channel; .devin, copilot-instructions
 * and legacy .windsurfrules likewise.
 *
 * Cursor's own file is absent from MANAGED_REPO_CONTEXT_PATHS entirely — it
 * lives in $HOME — so it is never reached by that loop.
 */
export function siblingReadsContextFromHook(rel: string): boolean {
  return rel === 'CLAUDE.md' || rel === 'GEMINI.md';
}

/** Files whose presence makes Claude Code skip a folder's AGENTS.md. */
const CLAUDE_INSTRUCTION_FILES = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md'];

/** The first Claude Code release that reads AGENTS.md. */
const CLAUDE_AGENTS_MD_SINCE = [2, 1, 277];

/**
 * Claude Code's version, from the path of the binary it runs hooks from
 * (`…/claude-code/2.1.286/…`, `…/versions/2.1.286`). null when the path does
 * not say — callers must then assume the oldest behaviour.
 */
export function claudeCodeVersion(env: NodeJS.ProcessEnv = process.env): number[] | null {
  const m = /(?:^|[\\/])(\d+)\.(\d+)\.(\d+)(?:[\\/]|$)/.exec(env.CLAUDE_CODE_EXECPATH || '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * The AGENTS.md mode a settings file sets for Claude Code's built-in AGENTS.md
 * plugin (its `instructionFiles` option, or the older `projectInstructions`),
 * wherever under `pluginConfigs` it sits. undefined when the file sets none.
 */
function agentsMdModeIn(settingsFile: string): string | undefined {
  let found: string | undefined;
  const walk = (v: unknown): void => {
    if (!v || typeof v !== 'object' || found !== undefined) return;
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if ((k === 'instructionFiles' || k === 'projectInstructions') && typeof child === 'string') { found = child; return; }
      walk(child);
    }
  };
  try { walk(JSON.parse(fs.readFileSync(settingsFile, 'utf-8'))?.pluginConfigs); } catch { /* absent or unreadable */ }
  return found;
}

/**
 * Will THIS Claude Code session load the repo's AGENTS.md as its instructions?
 *
 * Only a yes is acted on (the hook then leaves out what the file already
 * carries), so every doubt answers no: an unknown or pre-2.1.277 version, a
 * CLAUDE.md / .claude/CLAUDE.md / CLAUDE.local.md that wins over AGENTS.md, or
 * any settings file that picks a mode other than the two that load AGENTS.md.
 */
export function claudeLoadsAgentsMd(repoPath: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const version = claudeCodeVersion(env);
  if (!version) return false;
  for (let i = 0; i < 3; i++) {
    if (version[i] !== CLAUDE_AGENTS_MD_SINCE[i]) {
      if (version[i] < CLAUDE_AGENTS_MD_SINCE[i]) return false;
      break;
    }
  }
  if (!fs.existsSync(path.join(repoPath, 'AGENTS.md'))) return false;
  if (CLAUDE_INSTRUCTION_FILES.some((rel) => fs.existsSync(path.join(repoPath, rel)))) return false;
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const settings = [
    path.join(home, '.claude', 'settings.json'),
    path.join(repoPath, '.claude', 'settings.json'),
    path.join(repoPath, '.claude', 'settings.local.json'),
  ];
  const loads = new Set(['claude-md-or-agents-md', 'claude-md-and-agents-md', 'agents-fallback', 'both']);
  if (!settings.every((f) => {
    const mode = agentsMdModeIn(f);
    return mode === undefined || loads.has(mode);
  })) return false;
  // The rules above are a prediction. Claude Code can switch its AGENTS.md
  // loading off remotely, or move the setting, and the prediction would still
  // say yes — leaving Claude with Origin's context from neither the file nor
  // the hook. The last session on this machine that could look recorded what
  // actually happened (recordAgentsMdObservation); a "not loaded" there wins.
  return readAgentsMdObservation(env)?.loaded !== false;
}

/** Where the last observed answer to "did Claude load AGENTS.md?" is kept. */
function agentsMdObservationFile(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.origin', 'claude-agents-md.json');
}

export function readAgentsMdObservation(env: NodeJS.ProcessEnv = process.env): { loaded: boolean; at: string; claudeVersion?: string } | null {
  try {
    const o = JSON.parse(fs.readFileSync(agentsMdObservationFile(env), 'utf-8'));
    return typeof o?.loaded === 'boolean' ? o : null;
  } catch {
    return null;
  }
}

export function recordAgentsMdObservation(loaded: boolean, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const file = agentsMdObservationFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const version = claudeCodeVersion(env);
    fs.writeFileSync(file, JSON.stringify({ loaded, at: new Date().toISOString(), ...(version && { claudeVersion: version.join('.') }) }) + '\n');
  } catch { /* best-effort — the next session observes again */ }
}

/** Should Claude Code load this repo's AGENTS.md at all — AGENTS.md present, no CLAUDE.md-family file? */
export function agentsMdExpected(repoPath: string): boolean {
  return fs.existsSync(path.join(repoPath, 'AGENTS.md'))
    && !CLAUDE_INSTRUCTION_FILES.some((rel) => fs.existsSync(path.join(repoPath, rel)));
}

/**
 * Did this Claude Code session load the repo's AGENTS.md? Read from the
 * transcript, which records the instruction files it loaded as an
 * `instructions` attachment before the first reply (2.1.286; the
 * InstructionsLoaded hook does NOT fire for AGENTS.md).
 *
 * true  — an `instructions` attachment lists <repo>/AGENTS.md;
 * false — the first assistant reply came with no such attachment;
 * null  — no reply yet, so nothing to tell. The attachment is written just
 *         AFTER the first prompt's UserPromptSubmit hook, so that hook always
 *         sees null; the second prompt's sees the answer.
 */
export function agentsMdLoadedInTranscript(transcriptPath: string, repoPath: string): boolean | null {
  let text: string;
  try { text = fs.readFileSync(transcriptPath, 'utf-8'); } catch { return null; }
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  const target = real(path.join(repoPath, 'AGENTS.md'));
  for (const line of text.split('\n')) {
    if (!line.includes('"instructions"') && !line.includes('"assistant"')) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type === 'attachment' && entry.attachment?.type === 'instructions') {
      const files: any[] = Array.isArray(entry.attachment.files) ? entry.attachment.files : [];
      if (files.some((f) => typeof f?.path === 'string' && real(f.path) === target)) return true;
    } else if (entry?.type === 'assistant') {
      return false;
    }
  }
  return null;
}

export { ORIGIN_ONLY_CLAUDE_MD_WARNING, originOnlyClaudeMdHidesAgentsMd } from '../managed-block-diff.js';

export function writeAgentRulesFile(
  agentSlug: string,
  systemMsg: string,
  repoPath: string,
  ownFileMsg?: string,
): void {
  if (!systemMsg) return;

  const written = new Set<string>();

  // `ownFileMsg` is what the RUNNING agent's own file gets, when that differs
  // from what the siblings get. It exists to stop double-delivery: an agent
  // that already receives the repo-context block over the hook channel would
  // otherwise read the very same block again out of its own always-loaded
  // rules file (CLAUDE.md et al), paying twice for one copy of the
  // information. Siblings keep the FULL text — those files are the ONLY
  // delivery channel for the file-driven agents that read them (Codex reads
  // AGENTS.md and gets no hook payload at all), so trimming them would be a
  // real loss rather than a dedupe.
  const own = agentSlug ? agentRulesTarget(agentSlug, repoPath) : null;
  if (own) {
    const ownMsg = ownFileMsg || systemMsg;
    try {
      fs.mkdirSync(path.dirname(own.target), { recursive: true });
      if (own.useMarker) writeManagedBlock(own.target, ownMsg);
      else fs.writeFileSync(own.target, ownMsg);
      written.add(path.resolve(own.target));
      debugLog('session-start', 'agent rules file written', { agent: agentSlug, path: own.target });
    } catch (err: any) {
      // Non-fatal — a failure here must not stop the sibling refresh below.
      debugLog('session-start', 'agent rules file write failed', { path: own.target, message: err?.message });
    }
  }

  for (const rel of MANAGED_REPO_CONTEXT_PATHS) {
    const target = path.join(repoPath, rel);
    if (written.has(path.resolve(target))) continue;
    try {
      if (!fs.existsSync(target)) continue;
      if (!fs.readFileSync(target, 'utf-8').includes(ORIGIN_MANAGED_MARKER)) continue;
      // A sibling whose owner reads its context over the HOOK gets the durable
      // half too — the same subtraction its own session would have applied.
      //
      // This loop used to write the full text everywhere, which quietly undid
      // the dedupe across agents: when a Cursor session ran, CLAUDE.md was a
      // SIBLING, so it received the whole volatile digest. The next Claude
      // session then loaded that file as always-on context and read a digest
      // written for someone else's task — and, because the file is only
      // rewritten once this hook gets that far, a digest that is now stale.
      //
      // Observed: a claude-code session opened carrying "93% of recent commits
      // (28/30)" and "19 sessions, 183 commit records" from CLAUDE.md while
      // the hook block delivered "97% (29/30)" and "182 commit records" for
      // the same repo in the same turn. Two disagreeing digests, one context.
      //
      // File-driven agents (Codex/Antigravity via AGENTS.md, Devin, Copilot,
      // legacy .windsurfrules) still get the FULL text: their file is the only
      // delivery channel Origin has, so trimming it is a real loss.
      const durable = ownFileMsg && siblingReadsContextFromHook(rel) ? ownFileMsg : systemMsg;
      if (writeManagedBlock(target, durable)) {
        debugLog('session-start', 'refreshed sibling origin-managed file', {
          agent: agentSlug, path: target, durable: durable !== systemMsg,
        });
      }
      written.add(path.resolve(target));
    } catch (err: any) {
      // One unreadable/read-only file must not block the rest.
      debugLog('session-start', 'sibling refresh failed', { path: target, message: err?.message });
    }
  }
}

// ─── Origin authoring framework guidance ──────────────────────────────────
//
// Short instruction block appended to every agent's system prompt
// (and to AGENTS.md / GEMINI.md / .windsurfrules for file-driven
// agents) telling the model to emit structured [Origin: …] markers
// as it works. Path A of "GitHub for agents" — agents EMIT the
// reviewer-facing structure inline; the server-side synthesis
// (pr-reviewer-brief.ts) remains as a fallback for sessions whose
// agents didn't comply.
//
// Kept terse on purpose. Verbose instructions get diluted in long
// contexts; this fits in ~150 tokens. The marker names match the
// section headers on the reviewer's brief UI so the agent's mental
// model maps 1:1 to what the reviewer will see.
export function buildOriginFrameworkGuidance(): string {
  return [
    'Origin authoring framework — when there is real signal worth surfacing to the human reviewer, emit these markers inline in your responses. Don\'t force one per turn; skip a marker entirely if you have nothing real for it.',
    '',
    'REPLACE each <…> below with your own words. Never emit a marker with the angle-bracket placeholder still in it, and never copy this template block verbatim — a marker whose content is still a <…> placeholder is discarded as noise.',
    '',
    '  [Origin: Intent] <one sentence on WHY you\'re making this change>',
    '  [Origin: Decision] <choice you made> — <why>',
    '  [Origin: Open] <P1, P2, P3 or P4> <short title of work someone still has to do> — <what is wrong or wanted, where it is, and how to tell it is done>',
    '  [Origin: Verify] <something a human reviewer should check>',
    '  [Origin: Closes] <id of an open TODO above that this change finishes>',
    '',
    'Filled example: [Origin: Decision] used bcrypt over argon2 — broader Node compatibility.',
    '',
    'Every [Origin: Open] becomes a task card on the Issues tab that someone with none of your context picks up — so a caveat or an observation goes in Verify or your prose instead. Start it with its priority: P1 critical (broken or losing data now), P2 high (a real bug, or it blocks other work), P3 normal, P4 low (nice to have). Then a short title, a dash, and the card body: what is wrong or wanted, where (files, functions), and how to tell it is done. Make it self-contained: name the concrete subject, not "fix that"/"it should …" — a vague or deictic item is dropped as noise. Filled example: [Origin: Open] P2 Retry loop double-sends on a timeout — sendWithRetry in src/queue/retry.ts re-enqueues before the first attempt is cancelled; done when the timeout test sees one delivery. When you have the add_todo tool, use it instead: it takes the same card with a full Markdown description.',
    '',
    '[Origin: Closes] is the only marker that looks BACKWARDS — at the open TODOs listed above, which are what earlier sessions left unfinished. Emit it in the turn you finish the item, naming its id. Origin records it at Stop as a claim and confirms it when the change reaches the default branch. If you find it was ALREADY done and change nothing, name what did it on the same line — `[Origin: Closes] <id> — already done in <commit sha or #PR>` — and it closes as soon as that is on the default branch. If the leftover is already on the default branch, also run `origin todo done <id>` so the list updates immediately.',
    '',
    'Markers are parsed verbatim — keep the bracket format exact. Multi-line content is fine; the marker line itself must stay on one line. Be honest: do not claim verifications you didn\'t do. These appear on the PR review surface alongside Origin\'s server-synthesized summary; agent-emitted markers take precedence.',
  ].join('\n');
}

// Anchor where the human-facing portion of the preamble begins — defined
// beside the managed-block reader, which needs it too.
export { PREAMBLE_VISIBLE_ANCHOR } from '../managed-block-diff.js';

// ─── Concurrent Session State Lookup ──────────────────────────────────────

/**
 * Find the correct session state for a hook invocation.
 *
 * With concurrent session support, each Claude Code window has its own
 * state file (tagged by sessionTag). This helper finds the right one by:
 * 1. Exact match on claudeSessionId (current or stored in state)
 * 2. Agent-filtered match using model patterns (when agentSlug is provided)
 * 3. Single active session (unambiguous — safe to use)
 * 4. Returns null when multiple sessions exist and no reliable match is found,
 *    to avoid misattributing commits to the wrong session.
 *
 * Returns the state and the resolved cwd to use for saving.
 */

// Agents whose stdin `session_id` is STABLE for the whole conversation
// (Claude Code, Windsurf). For every other agent the id is per-turn (Codex)
// or changes when the conversation is RESUMED in a new launch (Gemini), so
// passing it to findStateForHook forces an exact match that fails on resume.
// For those agents we pass `undefined`, which makes findStateForHook resolve
// via the agent-filtered fallback (the still-active same-agent session) instead
// of aborting.
//
// Cursor is the exception among the "unstable session_id" agents: its
// `session_id` rotates per turn, but `conversation_id` is stable per chat
// (the `agent-transcripts/<id>/` directory). Passing the rotating id made
// every lookup miss and fall through to "newest Cursor session in this
// git dir" — sibling worktrees share `.git/origin-session-*.json`, so a
// second Cursor chat's Stop wrote onto the first chat's row (prod: 8i6u
// conversation e2efa52c landed on t09w session 562314d8). When the
// conversation id is present, look up on THAT, not on session_id.
//
// Bug this fixes: a resumed Gemini session stopped capturing per-prompt diffs.
// UserPromptSubmit already gated the id this way, but Stop / SessionEnd /
// PreToolUse passed the raw id — so after resume (new Gemini id) Stop hit
// "no exact match for stable claudeSessionId — new session needed" and
// ABORTed, never writing completedPromptMappings / advancing prePromptSha.
// Prompts kept growing (UserPromptSubmit worked) while diffs froze.
export const STABLE_SESSION_ID_AGENTS = ['claude-code', 'devin', 'copilot'];

/**
 * An archived session NAMES a different conversation than the hook's — for an
 * agent whose id is stable per conversation, that is proof it is someone
 * else's, and recovering it would hand this conversation's prompts and commits
 * to them. Prod 2026-10-02: Stop found its own archive skipped and adopted a
 * 7-second Claude session that had opened and closed in the same worktree 20
 * minutes earlier; that session took prompts 1–3 and their commit. Same rule
 * findStateForHook already applies to live state ("no exact match for stable
 * claudeSessionId — new session needed"). Unknown ids on either side decide
 * nothing.
 */
export function archiveIsAnotherConversation(
  agentSlug: string | undefined,
  incomingChatId: string | undefined | null,
  archivedChatId: string | undefined | null,
): boolean {
  if (!STABLE_SESSION_ID_AGENTS.includes(agentSlug || '')) return false;
  return !!incomingChatId && !!archivedChatId && incomingChatId !== archivedChatId;
}
export function hookLookupSessionId(
  sessionId: string | undefined,
  agentSlug?: string,
  conversationId?: string,
  turnId?: string,
): string | undefined {
  if ((agentSlug || '').toLowerCase() === 'cursor') {
    const conv = typeof conversationId === 'string' ? conversationId.trim() : '';
    return conv || undefined;
  }
  if (hasNativeCodexIdentity(agentSlug, { session_id: sessionId, turn_id: turnId })) return sessionId;
  return STABLE_SESSION_ID_AGENTS.includes(agentSlug || '') ? sessionId : undefined;
}

/** Older Codex hooks rotated session_id. Native hooks separate session and turn. */
export function hasNativeCodexIdentity(agentSlug: string | undefined, input: Record<string, any>): boolean {
  return agentSlug === 'codex' && typeof input.session_id === 'string' && !!input.session_id.trim()
    && typeof input.turn_id === 'string' && !!input.turn_id.trim();
}

/** Native identities must never fall through to a sibling's active session. */
export function findStateForHookInput(hookCwd: string, input: Record<string, any>, agentSlug?: string): { state: SessionState; saveCwd: string } | null {
  const native = hasNativeCodexIdentity(agentSlug, input);
  const id = hookLookupSessionId(input.session_id, agentSlug, input.conversation_id, input.turn_id);
  const found = findStateForHook(hookCwd, id, agentSlug, native);
  if (found || !native) return found;
  return resumeEndedConversationState(hookCwd, id, agentSlug, 'codex-native-resume', true);
}

function sessionMatchesLookupId(s: SessionState, id: string): boolean {
  if (!id) return false;
  if (s.claudeSessionId === id) return true;
  const agentId = (s as { agentSessionId?: string }).agentSessionId;
  return !!agentId && agentId === id;
}

/**
 * Bring back this conversation's OWN ended state.
 *
 * The heartbeat retires a hook-driven session after 90 silent minutes, and a
 * conversation can be silent that long while still open: this session
 * (1b7b5ffe, 2026-09-09) asked the user a question at 03:50 and got its answer
 * at 14:34. Claude Code fires no UserPromptSubmit for an answer, only tool
 * hooks — and every tool hook found the state ENDED, said "new session
 * needed", and aborted. The commit made at 14:41 then had no live session to
 * attach to; the server injected it by time window, with no turn. The prompt
 * hook at 14:51 auto-created a SECOND state file for the same session, so the
 * turn history stayed behind in the first.
 *
 * A stable per-conversation id names the state positively — the same rule the
 * Cursor archive resume uses. Reopen it in place: status back to RUNNING,
 * endedAt cleared, the heartbeat restarted. Never a row the web archived or
 * deleted (`serverTerminal`), never another agent's, never a Cursor row
 * (claudeSessionId is empty there; Cursor has its own resume).
 */
export function resumeEndedConversationState(
  hookCwd: string,
  conversationId: string | undefined,
  agentSlug: string | undefined,
  scope: string,
  nativeCodex = false,
): { state: SessionState; saveCwd: string } | null {
  if (!conversationId) return null;
  const repoPath = discoverGitRoot(hookCwd) || hookCwd;
  const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
  const candidates: SessionState[] = [];
  const consider = (raw: unknown, tagFromName?: string) => {
    const s = raw as (SessionState & { serverTerminal?: boolean; endedAt?: string }) | null;
    if (!s || typeof s !== 'object' || !s.sessionId) return;
    if (String(s.status || '').toUpperCase() !== 'ENDED') return;
    if (s.serverTerminal === true) return;
    if (nativeCodex ? s.agentSessionId !== conversationId : s.claudeSessionId !== conversationId) return;
    if (agentSlug && !sessionMatchesAgent(s, agentSlug)) return;
    const started = s.startedAt ? Date.parse(s.startedAt) : NaN;
    if (!nativeCodex && (!Number.isFinite(started) || Date.now() - started > MAX_AGE_MS)) return;
    if (!s.sessionTag && tagFromName) s.sessionTag = tagFromName;
    candidates.push(s);
  };
  try {
    const gitDir = getGitCommonDir(repoPath) || getGitDir(repoPath);
    if (gitDir) {
      const dir = path.isAbsolute(gitDir) ? gitDir : path.resolve(repoPath, gitDir);
      for (const entry of fs.readdirSync(dir)) {
        const m = entry.match(/^origin-session-(.+)\.json$/);
        if (!m) continue;
        try { consider(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf-8')), m[1]); } catch { /* skip */ }
      }
    }
  } catch { /* no git dir */ }
  if (candidates.length === 0) {
    try {
      const mirrorDir = path.join(os.homedir(), '.origin', 'sessions');
      for (const entry of fs.readdirSync(mirrorDir)) {
        if (!entry.endsWith('.json')) continue;
        try { consider(JSON.parse(fs.readFileSync(path.join(mirrorDir, entry), 'utf-8'))); } catch { /* skip */ }
      }
    } catch { /* no mirror dir */ }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => Date.parse((b as { endedAt?: string }).endedAt || b.startedAt || '') - Date.parse((a as { endedAt?: string }).endedAt || a.startedAt || ''));
  const state = candidates[0];
  const endedAt = (state as { endedAt?: string }).endedAt;
  state.status = 'RUNNING';
  delete (state as { endedAt?: string }).endedAt;
  // Commits its sub-agents made while it was ended carry its trailer and no
  // turn; give each the turn that wrote its files (commits-while-ended.ts).
  let attestedWhileEnded = 0;
  try { attestedWhileEnded = attestCommitsMadeWhileEnded(state, endedAt); } catch { /* resume regardless */ }
  const saveCwd = state.repoPath || repoPath;
  try { saveSessionState(state, saveCwd, state.sessionTag); } catch { /* best effort */ }
  debugLog(scope, 'resuming ended session (same conversation)', {
    sessionId: state.sessionId, tag: state.sessionTag, conversationId, endedAt,
    prompts: state.prompts?.length || 0, activeTurn: (state as { activeTurn?: { index?: number } | null }).activeTurn?.index ?? null,
    attestedWhileEnded,
  });
  try {
    const config = loadConfig();
    if (isConnectedMode() && config?.apiKey && !isProvisionalSessionId(state.sessionId) && !isHeartbeatAlive(state.sessionId)) {
      startHeartbeat(state.sessionId, config.apiUrl || 'https://getorigin.io', config.apiKey, getStatePath(saveCwd, state.sessionTag), agentSlug);
    }
  } catch { /* the next hook restarts it */ }
  return { state, saveCwd };
}

/**
 * May a row recovered from the global mirror serve a Cursor hook for chat
 * `incomingChatId`? Yes when it names that chat, names no chat at all, or is
 * the empty, young main-checkout handshake that the worktree-bootstrap rule
 * lets the chat's first prompt adopt. A row that names a DIFFERENT chat and
 * has prompts is another conversation — never a fallback for this one.
 */
export function mirrorRowAdoptableForChat(
  s: { claudeSessionId?: string; agentSessionId?: string; prompts?: unknown[]; startedAt?: string },
  incomingChatId: string,
  nowMs: number,
): boolean {
  if (!incomingChatId) return true;
  if (s.claudeSessionId === incomingChatId || s.agentSessionId === incomingChatId) return true;
  if (!s.agentSessionId && !s.claudeSessionId) return true;
  if ((s.prompts?.length || 0) > 0) return false;
  const started = s.startedAt ? Date.parse(s.startedAt) : NaN;
  return Number.isFinite(started) && nowMs - started >= 0 && nowMs - started <= WORKTREE_BOOTSTRAP_MAX_AGE_MS;
}

// Every narrowing rule in listSessionsForGitHook routes through this, and it
// compares two strings from DIFFERENT sources: `hookTree` is whatever
// `git rev-parse --show-toplevel` said, while `lastCwd`/`repoPath` are whatever
// the agent's own process reported. Cross-source is exactly where a hand-rolled
// path comparison breaks — `fs.realpathSync` resolves symlinks but leaves 8.3
// SHORT components alone, so `C:\Users\RUNNER~1\…` and the long form git
// answers with stayed two directories. Then `exact`, `inHookTree` AND
// `unknownCwd` all come back empty at once and the function returns [] — the
// same "commit credited to nobody" outcome the three cases below exist to
// prevent, arriving by a route none of them checks for. Windows-only, and
// git-hook-session-candidates.test.ts caught it there.
//
// samePath (paths.ts) is the repo's one path comparison: .native short-name
// expansion, separator normalisation, case folding where the filesystem is
// case-insensitive. session-worktree.ts's copy of this same helper was already
// converged onto it; this was the last one left.
export function sameDir(a?: string | null, b?: string | null): boolean {
  return samePath(a, b);
}

// Exported for tests only (same reason as hookLookupSessionId): every hook that
// captures work routes through here, and its failure mode is silent — an ABORT
// in the log and a turn that never reaches the dashboard.
export function findStateForHook(hookCwd: string, claudeSessionId?: string, agentSlug?: string, strictIdentity = false): { state: SessionState; saveCwd: string } | null {
  // OR-70 R8: a session in a Mercurial repository or a Subversion working
  // copy is stored at that root (session-start), so a hook fired in a
  // subdirectory looks there too.
  const repoPath = discoverGitRoot(hookCwd) || findNonGitVcsRoot(hookCwd)?.root || hookCwd;

  // Scan ONCE and reuse. This used to call listActiveSessions twice purely to
  // log the counts, then step 2 below called it a third time for the real work.
  // Each call resolves the git dir via `git rev-parse`, so on this blocking path
  // that was three redundant git round-trips before any decision was made —
  // measured at 3.15s of the 11.4s hook on a loaded Windows box.
  const sessionsInHookCwd = listActiveSessions(hookCwd);
  const sessionsInRepoPath = hookCwd !== repoPath ? listActiveSessions(repoPath) : [];
  // Last resort: the durable mirror outside `.git` — same recovery the git-hook
  // lookup already does, which this path was missing.
  //
  // listActiveSessions returns EARLY from its git-dir branch, so a session whose
  // state never reached `.git` is invisible here even though ~/.origin/sessions
  // holds it. That is not hypothetical: a Cursor session on `baton` (13:43:41,
  // prod unreachable) had its state written to the mirror and not to `.git`
  // until 13:45:55 — the file's birthtime. For those two minutes every
  // after-file-edit hook logged
  //   scanning {"sessionsInHookCwd":0,"sessionsInRepoPath":0,"tags":[]}
  //   ABORT: no session state
  // and the whole turn (src/index.js, src/parseArgs.test.js, README.md) was
  // dropped. The mirror had the session the entire time.
  //
  // listMirroredSessionsForTree is itself strict about ownership — it
  // matches on repoPath/lastCwd/canonicalRepoPath for THIS tree only.
  // The git-dir scan returns EVERY origin-session in the common git dir —
  // other agents' chats in sibling worktrees — so it is almost never empty
  // in this repo. The old gate (both scans empty) therefore never opened
  // the mirror, and a Cursor worktree whose own state lived only in
  // ~/.origin/sessions never matched. Session c1e361a4: after-file-edit
  // scanned five foreign tags, skipped the mirror, and this chat's turns
  // stored no diffs (header +0/−0, commit "not linked to a turn").
  //
  // Consult the mirror when git is empty (the baton case) OR when we have
  // a conversation id that the git scan did not carry — never as a way
  // to displace a live in-repo row for that same id.
  let sessionsInMirror: SessionState[] = [];
  const gitScanEmpty = sessionsInHookCwd.length === 0 && sessionsInRepoPath.length === 0;
  const gitHasThisId = !!(claudeSessionId && (
    sessionsInHookCwd.some((s) => sessionMatchesLookupId(s, claudeSessionId))
    || sessionsInRepoPath.some((s) => sessionMatchesLookupId(s, claudeSessionId))
  ));
  if (gitScanEmpty || (claudeSessionId && !gitHasThisId)) {
    sessionsInMirror = listMirroredSessionsForTree(repoPath);
    if (sessionsInMirror.length === 0 && !samePathNormalized(hookCwd, repoPath)) {
      sessionsInMirror = listMirroredSessionsForTree(hookCwd);
    }
    // The mirror is global and the Cursor lookup falls through on an id
    // mismatch, so a mirror row for ANOTHER chat is one agent-filtered match
    // away from adopting this hook. Prod 2026-09-09: the real chat's row was
    // idle-reaped (ENDED, invisible to the git scan); its next file edits and
    // Stop fell to the mirror, where the archived twin's leftover RUNNING
    // mirror (composer id, six copied prompts) won on recency, and the turn's
    // capture re-opened the archived row on the server. Only a row that names
    // this chat, names no chat yet, or is the empty main-checkout handshake
    // the worktree-bootstrap rule adopts, is a candidate.
    if (claudeSessionId && (agentSlug || '').toLowerCase() === 'cursor' && sessionsInMirror.length > 0) {
      const foreign = sessionsInMirror.filter((s) => !mirrorRowAdoptableForChat(s, claudeSessionId, Date.now()));
      if (foreign.length > 0) {
        debugLog('findStateForHook', 'mirror rows for another chat are not candidates', {
          incoming: claudeSessionId,
          skipped: foreign.map((s) => ({ id: s.sessionId, chat: (s as { agentSessionId?: string }).agentSessionId, prompts: s.prompts?.length || 0 })),
        });
        sessionsInMirror = sessionsInMirror.filter((s) => !foreign.includes(s));
      }
    }
  }
  debugLog('findStateForHook', 'scanning', {
    hookCwd, repoPath,
    sessionsInHookCwd: sessionsInHookCwd.length,
    sessionsInRepoPath: sessionsInRepoPath.length,
    sessionsInMirror: sessionsInMirror.length,
    tags: [...sessionsInHookCwd, ...sessionsInRepoPath, ...sessionsInMirror].map(s => s.sessionTag),
  });

  // 1. If we have a claude session ID, try exact match.
  // The caller only passes claudeSessionId for agents with STABLE per-conversation
  // ids (Claude Code, Windsurf). If exact match fails for a stable agent, the
  // conversation is genuinely new — DO NOT fall through to "most recent active",
  // which silently merges unrelated Claude Code windows into one platform session.
  //
  // Codex 0.130 is special: its stdin `session_id` is the PER-TURN thread id,
  // which differs between SessionStart and Stop for the same codex launch. So
  // when codex's stop hook fires with an ID that doesn't match what
  // SessionStart saved, that's NOT a new conversation — it's the same codex
  // window's next turn. Fall through to agent-filtered match instead of
  // dropping the hook (which used to abort handleStop with "no exact match",
  // leaving the session's tool calls / diffs unattached on the dashboard).
  if (claudeSessionId) {
    // Cursor session-start stores the conversation on `agentSessionId` and
    // leaves `claudeSessionId` empty (Cursor is not a STABLE_SESSION_ID
    // agent). findSessionByClaudeId only reads claudeSessionId, so a lookup
    // keyed on conversation_id would miss the row and fall through to
    // "newest same-agent session" — the sibling-worktree steal. Scan the
    // already-loaded lists for either field first.
    const inScan =
      sessionsInHookCwd.find((s) => sessionMatchesLookupId(s, claudeSessionId))
      || sessionsInRepoPath.find((s) => sessionMatchesLookupId(s, claudeSessionId))
      || sessionsInMirror.find((s) => sessionMatchesLookupId(s, claudeSessionId))
      || null;
    const inRepo = findSessionByClaudeId(claudeSessionId, hookCwd)
      || (repoPath !== hookCwd ? findSessionByClaudeId(claudeSessionId, repoPath) : null);
    // findSessionByClaudeId reads the same repo-scoped state listActiveSessions
    // does, so it is blind in exactly the same way. Match the mirror on the
    // unified agent id too — otherwise a stable-id agent whose `.git` state is
    // missing returns null below ("new session needed") and starts a duplicate.
    const found = inScan || inRepo || null;
    if (found) {
      debugLog('findStateForHook', 'exact match', { claudeSessionId, sessionId: found.sessionId, tag: found.sessionTag });
      return { state: found, saveCwd: found.repoPath || repoPath };
    }
    if (!strictIdentity && (agentSlug === 'codex' || (agentSlug || '').toLowerCase() === 'cursor')) {
      // Codex: stdin session_id is per-turn. Cursor: conversation_id is stable
      // per chat, but older auto-create rows stored the rotating session_id
      // (or nothing) on claudeSessionId / agentSessionId, so a lookup keyed
      // on conversation_id misses and must not ABORT the Stop. Fall through
      // to the agent-filtered match, which now disambiguates sibling
      // worktrees by repoPath — not "newest Cursor row in this git dir".
      debugLog('findStateForHook', 'id mismatch — falling through to agent-filtered match', {
        claudeSessionId, agentSlug,
      });
    } else {
      debugLog('findStateForHook', 'no exact match for stable claudeSessionId — new session needed', { claudeSessionId, agentSlug });
      return null;
    }
  }

  // 2. Fall back to active sessions for this repo — reusing the scan above.
  let sessions = sessionsInHookCwd;
  if (sessions.length === 0 && repoPath !== hookCwd) {
    sessions = sessionsInRepoPath;
  }
  if (sessions.length === 0 && sessionsInMirror.length > 0) {
    sessions = sessionsInMirror;
    debugLog('findStateForHook', 'recovered session from the durable mirror — repo state was missing', {
      hookCwd, repoPath, count: sessions.length, sessionIds: sessions.map((s) => s.sessionId),
    });
  }

  if (sessions.length > 0) {
    sessions.sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());

    // Whenever the caller knows the agent slug, ONLY accept a session whose
    // own slug matches. Previously a single-active-session shortcut returned
    // the existing session unconditionally — that caused a fresh Cursor hook
    // to attach its prompt to a still-active Gemini session in the same repo
    // and the new turn ended up rendered as Gemini.
    if (agentSlug) {
      let matching = sessions.filter(s => sessionMatchesAgent(s, agentSlug));
      if (matching.length > 1) {
        // Same-agent tie (e.g. two Gemini windows): prefer the session whose
        // last-seen lifecycle cwd matches this hook's cwd — disambiguates
        // parallel worktrees, where each session works in its own directory.
        // Cursor auto-create often never stamps lastCwd (the git-hook tests
        // call that out). It DOES stamp repoPath to the worktree it started
        // in. Matching only lastCwd left two Cursor chats in sibling
        // worktrees indistinguishable, so the newest one ate the other's Stop.
        const cwdMatched = matching.filter(s => sameDir(s.lastCwd, hookCwd) || sameDir(s.repoPath, hookCwd));
        if (cwdMatched.length > 0) matching = cwdMatched;
        // Two files for ONE session survived the merge guards (they race) —
        // take the one holding the turns, not whichever sorted first.
        matching = preferRicherSameSessionState(matching);
      }
      if (matching.length > 0) {
        const best = matching[0]; // already sorted by startedAt desc
        debugLog('findStateForHook', 'agent-filtered match', {
          agentSlug,
          model: best.model,
          sessionId: best.sessionId,
          tag: best.sessionTag,
          candidateCount: matching.length,
          totalSessions: sessions.length,
        });
        return { state: best, saveCwd: best.repoPath || repoPath };
      }
      // No matching-agent session — fall through to legacy path / auto-create.
      // Returning the most-recent session of a *different* agent would cause
      // cross-agent prompt mixing (the bug we just fixed).
      debugLog('findStateForHook', 'no matching-agent session', {
        agentSlug,
        totalSessions: sessions.length,
        sessionAgents: sessions.map(s => ({ id: s.sessionId, slug: s.agentSlug, model: s.model })),
      });
      return null;
    }

    // No agent slug from the caller. Single session with unknown agent is
    // safe to use; multiple is ambiguous and bails so the caller can decide.
    if (sessions.length === 1) {
      const best = sessions[0];
      debugLog('findStateForHook', 'single active session (no agent slug)', { sessionId: best.sessionId, model: best.model, tag: best.sessionTag });
      return { state: best, saveCwd: best.repoPath || repoPath };
    }

    // Multiple sessions, no agent slug: a session whose last-seen lifecycle
    // cwd matches this hook's cwd is unambiguous (parallel-worktree case —
    // each session works in its own directory).
    const cwdMatched = sessions.filter(s => sameDir(s.lastCwd, hookCwd));
    if (cwdMatched.length === 1) {
      const best = cwdMatched[0];
      debugLog('findStateForHook', 'disambiguated by lastCwd', {
        hookCwd, sessionId: best.sessionId, model: best.model, tag: best.sessionTag,
      });
      return { state: best, saveCwd: best.repoPath || repoPath };
    }

    debugLog('findStateForHook', 'ambiguous: multiple sessions, no agent slug', {
      claudeSessionId,
      totalSessions: sessions.length,
      sessionModels: sessions.map(s => ({ id: s.sessionId, model: s.model })),
    });
    return null;
  }

  // 3. Legacy: try untagged state file (backward compat before concurrent support)
  const legacy = loadSessionState(hookCwd) || (repoPath !== hookCwd ? loadSessionState(repoPath) : null);
  if (legacy) {
    debugLog('findStateForHook', 'legacy untagged match', { sessionId: legacy.sessionId });
    return { state: legacy, saveCwd: legacy.repoPath || repoPath };
  }

  debugLog('findStateForHook', 'no state found', { hookCwd, repoPath, claudeSessionId });
  return null;
}

// Entrypoint for the detached child (`origin hooks memory-brief-backfill`).
// Re-checks the cache before calling out: concurrent session starts race to
// spawn, and the first one home makes the rest a no-op.
export async function handleMemoryBriefBackfill(): Promise<void> {
  const repoPath = process.env.ORIGIN_BRIEF_REPO || getGitRoot(process.cwd());
  if (!repoPath || !isConnectedMode()) return;
  // A forced run comes from the REFRESH path, which already decided the cached
  // brief is stale — bailing on "one exists" would make every refresh a no-op.
  const force = process.env.ORIGIN_BRIEF_FORCE === '1';
  if (!force && readMemoryBrief(repoPath)) return;
  await maybeRefreshMemoryBrief(
    repoPath, true, 'memory-brief-backfill', process.env.ORIGIN_BRIEF_DIFF || undefined,
  );
}

// Entrypoint for the detached child (`origin hooks git-history-sync`).
// Re-checks the gate via syncRepoHistory (concurrent session starts race to
// spawn; the backfill lock serializes them) and runs the full
// advertise-and-backfill round with the long backfill timeout.
export async function handleHistorySync(): Promise<void> {
  const hookCwd = process.env.ORIGIN_HISTORY_CWD || process.cwd();
  const repoPath = process.env.ORIGIN_HISTORY_REPO || getGitRoot(hookCwd);
  if (!repoPath || !isConnectedMode()) return;
  try {
    const outcome = await syncRepoHistory({
      repoPath,
      hookCwd,
      ingest: (data) => api.ingestCommits(data, { timeoutMs: BACKFILL_TIMEOUT_MS }),
      log: (message, data) => debugLog('history-sync', message, data),
    });
    debugLog('history-sync', 'round complete', { ...outcome });
  } catch (err: any) {
    debugLog('history-sync', 'round failed (non-fatal)', { message: err?.message });
  }
}

/**
 * Normalize a workspace path as an agent reports it into one the OS accepts.
 *
 * Cursor sends its roots URI-style, so on Windows `C:\soft\origin-demo-1`
 * arrives as `/C:/soft/origin-demo-1` — the leading slash makes every
 * `getGitRoot()` probe fail. Because Cursor also runs hooks from `~/.cursor`
 * rather than the project dir, failing that probe silently fell through to
 * `process.cwd()`, i.e. `~/.cursor` — so the hook auto-created a session against
 * the wrong repo (or none at all) instead of the workspace the user was in.
 *
 * Strips the slash only for the `/<drive>:/…` shape, so POSIX paths and plain
 * Windows paths both pass through untouched.
 */
export function normalizeWorkspaceRoot(p: unknown): string | null {
  if (typeof p !== 'string' || !p) return null;
  let out = p;
  try { out = decodeURIComponent(out); } catch { /* not percent-encoded — use as-is */ }
  out = out.replace(/^file:\/\//i, '');
  const m = out.match(/^\/([A-Za-z]:[\\/].*)$/);
  return m ? m[1] : out;
}

// Regenerate the cross-session continuation brief for the NEXT agent — a handoff
// of what recent sessions DID + what's in flight — using the org's AI-provider
// LLM key (server-side; the key never reaches the CLI). `recentDiff` (bounded) is
// the just-ended / just-committed code so the brief is grounded in real code, not
// only prior summaries. Gated on memorySummary=llm + connected + the underlying
// sessions actually changing (signature). Non-fatal — the deterministic
// distillation is the injection fallback. Shared by session-end AND the commit
// paths, so commit-and-go agents (memoryUpdate=commit, which never reach a clean
// session end) get a fresh brief too.
async function maybeRefreshMemoryBrief(repoPath: string, connected: boolean, source: string, recentDiff?: string): Promise<void> {
  if (!connected || memorySummaryMode() !== 'llm') return;
  try {
    // With prompt text off the brief is written from prompt-free entries, so
    // it can travel with the memory (scrubPromptTextFromMemory drops one that
    // is not).
    const promptFree = !shouldIncludePromptText(repoPath);
    const entries = readAllSessionMemory(repoPath).map((e) => (promptFree ? withoutPromptText(e) : e));
    const sig = memoryBriefSignature(entries);
    const current = readMemoryBrief(repoPath);
    if (current?.signature === sig && (!promptFree || current.promptFree)) return; // unchanged since the last brief
    const { sessions: sessionsForBrief, sourceSessionIds } = memoryBriefInputs(entries);
    if (sessionsForBrief.length === 0) return;
    const boundedDiff = recentDiff ? recentDiff.slice(0, 8000) : undefined;
    const res = await api.generateMemoryBrief({ sessions: sessionsForBrief, recentDiff: boundedDiff }) as { brief?: string | null };
    const brief = (res?.brief || '').trim();
    // Said out loud: a silent null left the origin repo's brief 32 days stale
    // while the org's Anthropic key answered "credit balance is too low".
    if (!brief) debugLog(source, 'memory brief: server returned none (no org LLM key, or the provider refused the call)', {});
    if (brief) {
      writeMemoryBrief(repoPath, {
        version: 1, brief, signature: sig, generatedAt: new Date().toISOString(),
        sourceSessionIds,
        ...(promptFree ? { promptFree: true } : {}),
      });
      debugLog(source, 'memory continuation brief refreshed', { len: brief.length });
      // The brief lives in its own notes ref; a fresh one is worthless on this
      // machine alone. Push it and let the dashboard re-read it.
      await publishMemoryNotes(repoPath, source);
    }
  } catch (err: any) {
    debugLog(source, 'memory brief refresh error (non-fatal)', { message: err?.message });
  }
}

// ─── Live edit capture (PostToolUse ledger) ───────────────────────────────
//
// Record each Edit/Write/MultiEdit the instant its PostToolUse hook fires,
// stamped with the active prompt. This is the authoritative source for
// per-prompt blame: the exact tool inputs, before the transcript can
// truncate them, drift in format, or lag behind on disk. Merged with the
// transcript capture at Stop/session-end so shell/commit edits are still
// covered. Kill-switch: ORIGIN_LIVE_CAPTURE=0.
// Largest single edit (old + new content) we keep in the ledger. Bigger
// edits are SKIPPED, not clamped: a clamped copy would no longer byte-match
// the transcript's full record of the same tool call, so the merge couldn't
// dedupe them and the file would be counted twice. Skipping lets the
// transcript capture (full content) own oversized edits cleanly.
export const LIVE_EDIT_CONTENT_MAX = 96 * 1024;      // hard cap on ledger entry count
// Total content-byte budget for the ledger. The state file is rewritten on
// every tool call AND re-read on every hook, so an unbounded ledger would
// drag the agent down. Past this, new edits fall back to the transcript
// capture (no data loss — the transcript still records them).
export const LIVE_EDIT_MAX_TOTAL_BYTES = 6 * 1024 * 1024;

export function liveCaptureEnabled(): boolean {
  return process.env.ORIGIN_LIVE_CAPTURE !== '0';
}

export function editContentBytes(e: { oldContent?: string; newContent?: string }): number {
  return (e.oldContent?.length || 0) + (e.newContent?.length || 0);
}

// Rough content-byte size of the existing ledger. Bounded by the entry cap,
// so this stays cheap (a few thousand string-length reads at worst).
export function liveLedgerBytes(state: SessionState): number {
  let n = 0;
  for (const entry of state.liveEdits || []) {
    for (const e of entry.edits) n += editContentBytes(e);
    n += entry.writePreImage?.length || 0;
  }
  return n;
}

/**
 * Derive this turn's SHELL writes from its git window and append them to the
 * live ledger, so the turn ships real `edits` instead of the `edits: []` that
 * every read surface has to guess about (see shell-write-capture.ts).
 *
 * Runs at Stop, which is the moment the window is exactly this turn's work:
 * `baselineSha` was snapshotted when the turn started and the tree in front
 * of us is where the turn left it. Files the ledger already covers with a
 * real tool call are never re-derived — the agent's own edit payload is more
 * precise than a whole-file pair.
 *
 * Idempotent: a re-fired Stop replaces this turn's window edits rather than
 * appending a second copy.
 */
// The working tree this session is writing in — `state.repoPath` unless it
// moved into a linked worktree of the same repo. Resolved fresh rather than
// stored: a session can move between turns, and a stale value would point the
// window at a tree the turn never touched.
export function currentSessionWorkTree(state: SessionState): string {
  try {
    return sessionWorkTree(state.repoPath, state.lastCwd, {
      gitRoot: getWorkingGitRoot,
      gitCommonDir: getGitCommonDir,
    });
  } catch {
    return state.repoPath || '';
  }
}

// Agents that expose a per-tool or per-edit hook. They already produce
// evidence, so the journal is redundant cost for them; everything else has
// only the turn window and is exactly who the journal exists for.
/**
 * Escape hatch: `ORIGIN_WRITE_JOURNAL=0` turns the watcher off entirely.
 *
 * The journal costs one hash and one deduped write per observed file change,
 * debounced, with build output and `.git` excluded. That is small, but it is
 * not nothing on a very large repo, and a user who hits a pathological case
 * needs a way out that does not involve downgrading. Capture then falls back to
 * the pre-ledger behaviour, which is exactly what every session ran on before.
 */
function writeJournalDisabled(): boolean {
  const v = String(process.env.ORIGIN_WRITE_JOURNAL ?? '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off';
}

/** How long a journal watcher stays alive with no session activity. */
const JOURNAL_WATCH_IDLE_MS = 30 * 60 * 1000;

/**
 * Make sure a write-journal watcher is running for this session.
 *
 * Runs for EVERY agent as of stage 2. It used to skip agents that emit
 * per-tool hooks (claude-code, cursor, gemini, antigravity) because the journal
 * existed only to give hookless agents something better than the turn window.
 * That reasoning does not survive the ledger: a tool hook says a file was
 * edited, the ledger says what its content BECAME, and only the second lets a
 * turn's diff be read instead of reconstructed. Agents with hooks have exactly
 * the same cumulative-diff and stale-baseline defects — stage 0 measured them
 * on claude-code and cursor sessions.
 *
 * Hooks are short-lived processes, so the watcher has to be detached and
 * outlive them — the same shape as the agy transcript watcher. A lock file
 * whose mtime the watcher refreshes keeps one per session; a lock older than
 * the refresh interval is treated as a dead watcher and replaced.
 *
 * Best-effort throughout: if the spawn fails, or the platform cannot watch
 * recursively, the session simply keeps the turn window it always had.
 */
export function ensureWriteJournal(state: SessionState, agentSlug: string | undefined): boolean {
  try {
    const repoPath = currentSessionWorkTree(state) || state.repoPath;
    if (!repoPath) return false;
    const tag = state.sessionTag || state.sessionId.slice(0, 12);
    const paths = ensureDetachedJournalWatcher(tag, repoPath);
    if (!paths) return false;
    const { journalPath, snapshotDir } = paths;

    let mutated = false;
    // samePath, not !==: this is built from os.homedir(), which can come back
    // in short form on one run and long form on another. Raw inequality would
    // rewrite the state file every hook for no reason.
    if (!samePath(state.writeJournalPath, journalPath)) {
      state.writeJournalPath = journalPath;
      mutated = true;
    }
    if (!samePath(state.writeSnapshotDir, snapshotDir)) {
      state.writeSnapshotDir = snapshotDir;
      mutated = true;
    }
    return mutated;
  } catch (err: unknown) {
    debugLog('journal', 'write-journal watcher spawn failed (non-fatal)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * The detached watcher, keyed on a session TAG rather than a SessionState.
 *
 * Split out of ensureWriteJournal so a producer that keeps no SessionState —
 * the Antigravity handler, which has only its per-conversation cache — can
 * ask for the same watcher under the same tag derivation. Returns the journal
 * paths (whether a watcher was spawned or one was already live), or null when
 * journalling is off for this process.
 */
export function ensureDetachedJournalWatcher(
  tag: string,
  repoPath: string,
): { journalPath: string; snapshotDir: string } | null {
  try {
    if (!liveCaptureEnabled()) return null;
    if (writeJournalDisabled()) return null;
    if (!tag || !repoPath) return null;
    if (process.env.ORIGIN_JOURNAL_IS_WATCHER === '1') return null;

    const dir = path.join(os.homedir(), '.origin', 'journals');
    // Derived in ONE place so every reader resolves the same two paths.
    const { journalPath, snapshotDir, lockPath } = journalPathsForTag(tag, repoPath);
    fs.mkdirSync(dir, { recursive: true });
    const paths = { journalPath, snapshotDir };

    // A fresh lock means a live watcher; anything older is a corpse.
    try {
      const age = Date.now() - fs.statSync(lockPath).mtimeMs;
      if (age <= JOURNAL_WATCH_LOCK_STALE_MS) return paths;
    } catch { /* no lock — spawn */ }

    // Same as every other detached spawn here: re-invoke this very script.
    const bin = process.argv[1];
    if (!bin) return paths;
    const child = spawn(process.execPath, [bin, 'hooks', 'journal-watch'], {
      detached: true,
      stdio: 'ignore',
      // Without this a detached console app pops a terminal window on Windows.
      windowsHide: true,
      env: {
        ...process.env,
        ORIGIN_JOURNAL_IS_WATCHER: '1',
        ORIGIN_JOURNAL_REPO: repoPath,
        ORIGIN_JOURNAL_PATH: journalPath,
        ORIGIN_JOURNAL_LOCK: lockPath,
        ORIGIN_JOURNAL_SNAPSHOTS: snapshotDir,
      },
    });
    child.unref();
    // Publish the child's pid NOW, before it has booted. The child writes
    // `.lock` only from refresh(), after Node has started, loaded the CLI and
    // won the `.writer` lease. Until then the watcher is invisible to anything
    // that reads `.lock`: the freshness check at the top of this function (so
    // every hook inside that window spawns another child) and any teardown that
    // stops the recorder by pid. On a slow runner the window is wide enough for
    // a turn to be journalled by a watcher its caller believed it had already
    // stopped — the e2e `chat-only-turn-claims-session-files` does exactly that
    // on Linux. main wrote this line for the same boot window.
    //
    // The lease still decides ownership. If this child loses the race, the
    // winner's first refresh() rewrites `.lock` with its own pid, so a losing
    // child's pid is visible only briefly, and naming a process that is about to
    // exit is harmless both to the freshness check and to a stop.
    try { if (lockPath) fs.writeFileSync(lockPath, String(child.pid || 0)); } catch { /* the child will write it */ }
    debugLog('journal', 'write-journal watcher spawned', { repoPath, journalPath, pid: child.pid });
    return paths;
  } catch (err: unknown) {
    debugLog('journal', 'write-journal watcher spawn failed (non-fatal)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** A lock this old means the watcher that wrote it is gone. */

/**
 * The detached watcher itself. Refreshes its lock so a sibling hook can tell
 * it is alive, and exits once the session has been quiet long enough that
 * nothing will ask for its journal again.
 */
export async function runJournalWatcher(): Promise<void> {
  const repoPath = process.env.ORIGIN_JOURNAL_REPO || '';
  const journalPath = process.env.ORIGIN_JOURNAL_PATH || '';
  const lockPath = process.env.ORIGIN_JOURNAL_LOCK || '';
  const snapshotDir = process.env.ORIGIN_JOURNAL_SNAPSHOTS || '';
  if (!repoPath || !journalPath) return;

  // A watcher must never RESURRECT the home it was spawned for.
  //
  // The spawn is detached and the hook returns immediately, so there is a
  // window between "watcher spawned" and "watcher runs". Anything that tears
  // the home down inside that window — a test's `finally`, a cleanup sweep, a
  // session-end — loses the race: startWriteJournal opens with
  // `mkdirSync(recursive)`, which silently rebuilds `<home>/.origin/journals`
  // and starts appending to a home nobody is going to read again.
  //
  // Measured on one developer machine: 87 leaked `origin-hook-home-*` trees,
  // 79 still holding a live journal, and 24 live watcher processes — the
  // oldest 57 minutes, against a 30-minute idle window it could never reach.
  // A watcher pointed at a busy repo refreshes `idleSince` every time its
  // journal grows, so once resurrected it is effectively immortal, holding a
  // recursive watch over the whole tree and appending forever.
  //
  // `<home>/.origin` is the test: it is created by `origin enable` long before
  // any hook runs and by the test harness's own isolate-home, so its absence
  // never means "first run" — it means the home is gone.
  const originDir = path.dirname(path.dirname(journalPath));
  if (!fs.existsSync(originDir)) {
    debugLog('journal-watch', 'home went away before the watcher started, exiting', {
      repoPath, journalPath, originDir,
    });
    return;
  }

  const watcher = startWriteJournal(repoPath, journalPath, { snapshotDir: snapshotDir || undefined, lockPath: lockPath || undefined });
  if (!watcher) {
    // No recursive watch on this platform — say so once and leave, rather than
    // holding a process open that records nothing.
    debugLog('journal-watch', 'recursive watch unavailable, exiting', { repoPath });
    return;
  }

  let lastSize = -1;
  let idleSince = Date.now();
  const timer = setInterval(() => {
    // Same rule as the startup guard, for a teardown that lands AFTER we are
    // up. Checked before the lock is rewritten, because writing the lock is
    // itself a way to recreate the directory we are testing for.
    if (!fs.existsSync(originDir)) {
      clearInterval(timer);
      watcher.stop();
      debugLog('journal-watch', 'home removed under a running watcher, exiting', { originDir });
      process.exit(0);
    }
    try {
      const size = fs.statSync(journalPath).size;
      if (size !== lastSize) { lastSize = size; idleSince = Date.now(); }
    } catch { /* ignore */ }
    if (Date.now() - idleSince > JOURNAL_WATCH_IDLE_MS) {
      clearInterval(timer);
      try { compactJournal(journalPath, Date.now(), snapshotDir || undefined); } catch { /* ignore */ }
      watcher.stop();
      process.exit(0);
    }
  }, 15_000);
  // Keep the interval from holding a finished process open indefinitely.
  timer.unref?.();
  await new Promise(() => { /* run until the idle check exits us */ });
}

/** Owned commits inside a turn's window that are MERGES. Scoped to the
 *  session's own commit list for the same reason sessionScopedCommittedDiff is:
 *  a concurrent agent's merge is not this turn's to explain away. */
/** Every commit reachable from HEAD (or `end`) but not from the turn's baseline. */
function shasInWindow(repoPath: string, baselineSha: string | null | undefined, end?: string | null): string[] {
  if (!baselineSha || !/^[a-fA-F0-9]{7,40}$/.test(baselineSha)) return [];
  const to = end && /^[a-fA-F0-9]{7,40}$/.test(end) ? end : 'HEAD';
  try {
    return execFileSync('git', ['rev-list', `${baselineSha}..${to}`], {
      windowsHide: true, cwd: repoPath, encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 5000,
    }).toString().split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Files in a turn's window that git brought in rather than the turn wrote:
 * what an owned merge absorbed, and what someone else's commits (a pull, a
 * rebase, a merge this session never recorded) left exactly as they wrote it.
 *
 * The same two exclusions recordShellWindowEdits applies, for the write
 * journal: it runs FIRST and claims files the window then skips, and it never
 * asked — so an agent with no tool hooks was billed a merge it ran.
 * Codex session efd40ad9 (2026-10-29) ran `git merge --no-edit origin/main` on
 * a Dependabot branch: its header (from its commit) read +396/-150, its one
 * turn +2853/-80 — 43 files, nearly all main's.
 */
export function filesGitBroughtIntoWindow(
  repoPath: string, state: SessionState, baselineSha: string | null | undefined,
): Set<string> {
  const absorbed = new Set<string>();
  for (const sha of mergeShasInWindow(repoPath, state, baselineSha)) {
    for (const f of mergeAbsorbedFiles(repoPath, sha)) absorbed.add(f);
  }
  for (const f of filesLeftByForeignCommits(repoPath, state, baselineSha)) absorbed.add(f);
  return absorbed;
}

function mergeShasInWindow(
  repoPath: string, state: SessionState, baselineSha: string | null | undefined,
): string[] {
  const owned = state.sessionCommitShas || [];
  if (owned.length === 0) return [];
  const inWindow = shasInWindow(repoPath, baselineSha);
  if (inWindow.length === 0) return [];
  return owned.filter((sha) => inWindow.some(
    (full) => full === sha || full.startsWith(sha) || sha.startsWith(full),
  ));
}

/**
 * Files the turn's window shows as changed ONLY because someone else's commit
 * arrived in it.
 *
 * The window is `baseline..working-tree`, which answers "did the repo move",
 * not "did I write this". A `git merge` is already handled above, but a REBASE
 * or a fast-forward `git pull` brings commits in with no merge commit to find,
 * and the rebase also re-parents the turn's shadow baseline onto a lineage the
 * incoming work is not in — so every file those commits touched reads as this
 * turn's writes.
 *
 * Session 3dbff831 turn 1 ran `git rebase origin/main`, which fast-forwarded
 * PR #1371 into the window. The turn — which authored a one-line version bump
 * — was credited with 3 files and +108/-22, all of it that PR's:
 * codex-rollout-patches.test.ts +102/-20, codex-watch.test.ts +5/-1, and the
 * bump. (codex.ts escaped only because it tripped the byte cap.)
 *
 * Ownership is `commitBelongsToSession`, the single predicate the per-turn and
 * session-level commit paths already share; it is deliberately generous, so a
 * commit is treated as foreign only when it can be shown not to be ours.
 *
 * The test is per FILE and by CONTENT, not "this commit is foreign, drop
 * everything it touched": a file the turn ALSO edited must survive. #1371
 * bumped package.json too, and this turn really did bump it again — its
 * working-tree content differs from what the foreign commit left, so it stays.
 * Only a file the working tree still holds exactly as the foreign commit wrote
 * it is unexplainable as this turn's work.
 */
export function filesLeftByForeignCommits(
  repoPath: string, state: SessionState, baselineSha: string | null | undefined,
): Set<string> {
  const pulled = new Set<string>();
  const inWindow = shasInWindow(repoPath, baselineSha);
  if (inWindow.length === 0) return pulled;
  let localEmail = '';
  try { localEmail = localCommitterEmail(repoPath); } catch { localEmail = ''; }
  const commonDir = gitCommonDirOnce(repoPath);
  // One git process for the window's facts, not a `git show` per commit. A sha
  // the batch did not return (or a failed batch) is read per commit, as before.
  const facts = inWindow.length >= 2 ? readCommitOwnershipFactsBatch(repoPath, inWindow) : new Map<string, CommitOwnershipFacts>();
  return filesTheWorkingTreeStillHolds(repoPath, inWindow,
    (sha) => !commitBelongsToSession(repoPath, sha, state, localEmail, facts.get(sha.toLowerCase()), commonDir));
}

/**
 * The walk both `filesLeftBy…` exclusions share: newest first, for each commit
 * `include` accepts, each file it changed whose working-tree content is still
 * exactly what that commit left — within FOREIGN_WINDOW_FILE_BUDGET file visits.
 *
 * It read one `diff-tree` per commit and one `git show <sha>:<path>` per file:
 * ~330 spawns for a window of 300 pulled commits. The commits' file lists and
 * the files' bytes are now read in batches, and the walk is run twice — once
 * to name the reads, once to compare — because the budget is spent per file
 * visit before anything is compared, so where it runs out does not depend on
 * what the reads return. Whatever a batch does not answer is read as before.
 */
function filesTheWorkingTreeStillHolds(
  repoPath: string, inWindow: string[], include: (sha: string) => boolean,
): Set<string> {
  const out = new Set<string>();
  const included = new Map<string, boolean>();
  const includes = (sha: string): boolean => {
    if (!included.has(sha)) included.set(sha, include(sha));
    return included.get(sha)!;
  };
  let exact: boolean | undefined;
  const batchesAreExact = (): boolean => (exact ??= batchedReadsMatchPerCommitReads(repoPath));
  // File lists in chunks from the commit the walk reached, so a budget spent
  // on the first commits does not ask ownership of the whole window.
  const names = new Map<string, string[]>();
  const namesOf = (sha: string): string[] => {
    if (!names.has(sha)) {
      const at = inWindow.indexOf(sha);
      const chunk = inWindow.slice(at, at + 100).filter((c) => !names.has(c) && includes(c));
      if (chunk.length >= 2 && batchesAreExact()) {
        for (const [commit, files] of commitChangedFilesBatch(repoPath, chunk)) names.set(commit, files);
      }
      if (!names.has(sha)) names.set(sha, commitChangedFiles(repoPath, sha));
    }
    return names.get(sha)!;
  };
  const walk = (visit: (sha: string, file: string) => void): void => {
    let budget = FOREIGN_WINDOW_FILE_BUDGET;
    for (const sha of inWindow) {
      if (budget <= 0) break;
      if (!includes(sha)) continue;
      for (const file of namesOf(sha)) {
        if (budget-- <= 0) break;
        visit(sha, file);
      }
    }
  };
  const pairs: Array<[string, string]> = [];
  walk((sha, file) => pairs.push([sha, file]));
  const bytes = pairs.length >= 2 && batchesAreExact() ? readFilesAtRevBatch(repoPath, pairs) : new Map<string, string | null>();
  walk((sha, file) => {
    if (out.has(file)) return;
    const key = `${sha}:${file}`;
    const atCommit = bytes.has(key) ? bytes.get(key)! : readFileAtRev(repoPath, sha, file);
    let working: string | null;
    try {
      const abs = path.join(repoPath, file);
      working = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : null;
    } catch { return; }
    if (atCommit === working) out.add(file);
  });
  return out;
}

/**
 * Files the window would re-claim from a commit THIS SESSION already made on an
 * EARLIER turn.
 *
 * `filesLeftByForeignCommits` asks "is this commit someone else's?" and skips
 * every commit that is ours. But ours is not one bucket: a commit made on turn
 * 3 is already attributed to turn 3, and a later turn diffing from a baseline
 * that predates it sees its content as work done now. The line count is then
 * recorded twice under one session.
 *
 * Session 04bfe29c is the shape. Turn 8 merged a PR, pulled, deployed — it ran
 * no edit tool at all — and stored 10 files / +235/-19, exactly
 * `git show --numstat e8c57189a` over those files: turn 3's own commit, which
 * turn 3 had already captured in full (14 files, +894/-34). The baseline shadow
 * the window diffed against (`ed932bbbfe17`) had turn 3's parent as ITS parent,
 * so every file that commit touched read as changed-since-baseline.
 *
 * The fix is deliberately at the ATTRIBUTION layer rather than the baseline
 * one. A baseline can go stale in more ways than anyone can enumerate — adopted
 * from a sibling tree, cut before a re-attach, left behind by a killed prompt
 * hook — and each of those produces this same double count. Asking "did an
 * earlier turn already account for this?" is one question that covers all of
 * them, and `state.commitTurns` already records the answer.
 *
 * Content equality is the test, exactly as in the foreign case: the file is
 * absorbed only if it still holds what that commit left. A file the current
 * turn genuinely edited on top of an earlier commit differs, and stays.
 */
export function filesLeftByOwnEarlierCommits(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  baselineSha: string | null | undefined,
  promptIndex: number,
): Set<string> {
  const out = new Set<string>();
  const mappings = state.commitTurns || [];
  if (mappings.length === 0) return out;
  const inWindow = shasInWindow(repoPath, baselineSha);
  if (inWindow.length === 0) return out;
  // The turn being closed. Its OWN commit must stay in the window — a turn that
  // commits its work is still the turn that wrote it.
  const thisTurnId = (state.promptTurnIds || [])[promptIndex];
  return filesTheWorkingTreeStillHolds(repoPath, inWindow, (sha) => {
    // Through the rewrite chain: a commit a later rebase or squash replaced is
    // still the turn's that made it (commitTurnOf).
    const owner = commitTurnOf(state, sha);
    // No mapping means we do not know which turn made it; that is the foreign
    // check's question, not this one. Silence here, not a guess.
    if (!owner?.turnId) return false;
    return !(thisTurnId && owner.turnId === thisTurnId);
  });
}

/**
 * Before-states for the files this turn INHERITED — see
 * inherited-window-baseline.ts for the shape of the problem.
 *
 * The two exclusions above answer the FILE half: a file whose working content
 * still equals what an incoming commit left is dropped. They cannot answer the
 * LINE half, because a file the turn edited ON TOP of the incoming commit
 * survives them by design, and is then still measured from a baseline cut
 * before that commit landed. Session a073a85b turn 1 reported +195 for a +4/-3
 * edit to `prefer-shadow-range.test.ts` for exactly that reason, and 10 files
 * / +574 for a turn whose commit was five files and +20/-10.
 *
 * Naming the inherited commit once answers both halves with one fact: a file
 * only received cancels to netZero and drops out, and a file edited on top
 * reports the edit alone.
 */
export function inheritedBaselineForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  baselineSha: string | null | undefined,
  promptIndex: number,
): string | null {
  try {
    return inheritedBaseline(baselineSha, inheritedWindowDeps(repoPath, state, promptIndex, [baselineSha]));
  } catch {
    return null;
  }
}

export function inheritedBeforeStatesForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  baselineSha: string | null | undefined,
  promptIndex: number,
): Map<string, string | null> {
  try {
    return inheritedBeforeStates(baselineSha, inheritedWindowDeps(repoPath, state, promptIndex, [baselineSha]));
  } catch (err) {
    // Too many to read is an answer the ledger must act on, not "nothing inherited".
    if (err instanceof InheritedTooLarge) throw err;
    return new Map();
  }
}

/**
 * Before-states for the files a STOPPED merge, rebase pick, cherry-pick or
 * revert left in the turn's tree — the bytes git put there, recorded by
 * endShellProbe (git-moved-files.ts, TODO 1de72a6e).
 *
 * The inherited before-states above read a file at the commit that brought
 * it; a stopped operation has no such commit, and what it left — one side, or
 * both sides and the markers — is the state the turn's resolving write really
 * changed. Measured from the turn's start instead, that write billed the turn
 * the incoming branch's lines it kept (session 8a0a80ae turn 1), and the files
 * the operation merged cleanly read as the turn's creations.
 *
 * A file that ends the turn as it began it is left out: the turn put it back
 * (an abort by hand) or resolved it to exactly its start, and the usual rules
 * then find it unchanged. `promptIndex` is LOCAL.
 */
export function gitLeftBeforeStatesForTurn(
  repoPath: string,
  state: SessionState,
  baselineSha: string | null | undefined,
  promptIndex: number,
): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const blobs = gitLeftBlobsForTurn(state, promptIndex, repoPath);
    if (blobs.size === 0) return out;
    const endShadow = (state.turnEndShadows || []).find((s) => s.promptIndex === promptIndex)?.shadowSha;
    for (const [file, blob] of blobs) {
      let now: string | null = null;
      if (endShadow) {
        now = readFileAtRev(repoPath, endShadow, file);
      } else {
        try {
          const abs = path.join(repoPath, file);
          now = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : null;
        } catch { now = null; }
      }
      const started = baselineSha ? readFileAtRev(repoPath, baselineSha, file) : null;
      if (now === started) continue;
      const left = readBlobContent(repoPath, blob);
      if (left !== null) out.set(file, left);
    }
  } catch {
    return new Map();
  }
  return out;
}

/**
 * `diffText` — a baseline..working-tree diff of the turn — with each file a
 * stopped merge or pick left in the tree re-measured from what git left
 * (gitLeftBeforeStatesForTurn), full-file context as the shadow diff carries.
 *
 * The safety-net row Stop builds when the ledger declines is this diff, and
 * measured from the turn's start it billed the turn the merge's clean files
 * and the incoming branch's lines in the file it resolved (TODO 1de72a6e).
 * A file that ends as git left it drops out; one the turn wrote on top keeps
 * that write alone. Unchanged when the turn has no such file.
 */
export function diffMeasuredFromGitLeft(
  repoPath: string,
  state: SessionState,
  baselineSha: string | null | undefined,
  promptIndex: number,
  diffText: string,
  // Where the diff ends: a closed turn's end shadow, or null for the live
  // worktree.
  endSha: string | null = null,
): string {
  if (!diffText) return diffText;
  const left = gitLeftBeforeStatesForTurn(repoPath, state, baselineSha, promptIndex);
  if (left.size === 0) return diffText;
  let out = filterUncommittedDiff(diffText, [...left.keys()]);
  for (const [file, before] of left) {
    let after: string | null = null;
    if (endSha) {
      after = readFileAtRev(repoPath, endSha, file);
    } else {
      try {
        const abs = path.join(repoPath, file);
        // `before` is a blob (git's line endings); the working file may be CRLF.
        after = withGitLineEndings(before, fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : null);
      } catch { after = null; }
    }
    const section = renderFileDiff({ file, before, after }, Number.MAX_SAFE_INTEGER);
    if (!section) continue;
    out = out ? `${out}${out.endsWith('\n') ? '' : '\n'}${section}` : section;
  }
  return out;
}

/**
 * `inheritedFileSources` for a turn, with the SAME reads post-commit gives it
 * (`scopedCommitForTurn`) — which is the whole point of sharing the resolver.
 *
 * The three overrides are not incidental:
 *
 *   • `listWindowTouching` narrows the window by pathspec. Without it the walk
 *     is every commit between the shadow and the window's end, with a
 *     `git show --name-only` for each, once per committed turn in the payload
 *     — hundreds of spawns inside a Stop hook that is already on a timeout.
 *     It is also a correctness gate, not only a cost one: `inheritedFileSources`
 *     abandons a window longer than the file budget and returns NOTHING, so a
 *     turn that merged a busy main got no per-file answer at all.
 *   • `isMerge` is what makes a file the turn's OWN merge resolved take the
 *     side the turn stood on (#1650, #1655) instead of being handed to one
 *     inherited line. Without it that branch can never fire, and Stop
 *     contradicts post-commit about the same file on the same turn.
 *   • `head` bounds the window at what the turn actually produced. The default
 *     is the NEXT turn's shadow, so a later turn's commits sit inside this
 *     turn's walk and can move the side a conflict resolves to.
 *
 * `endSha` is the turn's own last commit where the caller knows it (the
 * commit-patch pass); omitted, the window keeps its default end.
 *
 * NULL, not an empty map, when the resolver gave up (over budget, or a read
 * failed): the caller then has no per-file answer at all and must not treat
 * the silence as "every file was measured from the turn's shadow".
 */
export function inheritedFileSourcesForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  baselineSha: string | null | undefined,
  promptIndex: number,
  files: string[],
  endSha?: string | null,
): Map<string, string> | null {
  try {
    const opts = { ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8' as const };
    const base = inheritedWindowDeps(repoPath, state, promptIndex, [baselineSha]);
    const end = endSha && /^[a-fA-F0-9]{7,40}$/.test(endSha) ? endSha : null;
    let gaveUp = false;
    const sources = inheritedFileSources(baselineSha, files, {
      ...base,
      ...(end ? { head: () => end } : {}),
      listWindowTouching: (sha, paths) => {
        const to = end || base.head!();
        const window = execFileSync('git', ['rev-list', `${sha}..${to}`, '--', ...paths], opts)
          .split('\n').map((s) => s.trim()).filter(Boolean);
        // `isOwnWork` and `changedFiles` are asked of these; read them at once.
        base.primeOwnership(window);
        base.noteRange(sha, to);
        base.noteWindow(window);
        return window;
      },
    }, () => { gaveUp = true; });
    return gaveUp ? null : sources;
  } catch {
    return null;
  }
}

/**
 * post-commit's view of a commit as one turn's work: `baseline → commit`,
 * restricted to the commit's files, with each file the turn INHERITED measured
 * from the commit it came from rather than from the turn's shadow.
 *
 * Session c5487aa9 turn 2 checked out another session's PR branch (which
 * created a test file), merged origin/main, and committed +2/-1 to that file.
 * The shadow was cut before the checkout, so the file read as created: the
 * turn was sent +64/-0. See `inheritedFileSources` for why this is asked per
 * file and not through `inheritedBaseline`.
 */
export function scopedCommitForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  promptIndex: number,
  baselineSha: string | null | undefined,
  commitSha: string,
  files: string[],
): (NonNullable<ReturnType<typeof commitDiffScopedToPrompt>> & { inheritedFiles: string[] }) | null {
  let inherited = new Map<string, string>();
  if (baselineSha && files.length > 0) {
    try {
      const opts = { ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8' as const };
      const deps = inheritedWindowDeps(repoPath, state, promptIndex, [baselineSha]);
      inherited = inheritedFileSources(baselineSha, files, {
        ...deps,
        // The window this commit closes, whichever turn is open now.
        head: () => commitSha,
        listWindowTouching: (sha, paths) => {
          const window = execFileSync('git', ['rev-list', `${sha}..${commitSha}`, '--', ...paths], opts)
            .split('\n').map((s) => s.trim()).filter(Boolean);
          deps.primeOwnership(window);
          deps.noteRange(sha, commitSha);
          deps.noteWindow(window);
          return window;
        },
      });
    } catch { inherited = new Map(); }
  }
  const scoped = commitDiffScopedToPrompt(repoPath, baselineSha, commitSha, files, MAX_DIFF_SIZE, inherited);
  return scoped ? { ...scoped, inheritedFiles: [...inherited.keys()] } : null;
}

/**
 * Did commits this turn did not make land between two of its shadows?
 *
 * The shadow-window pass replaces a turn's row with `shadow → next shadow`
 * (or the live worktree for the turn still open). That delta holds whatever a
 * `git pull`, checkout, rebase or merge wrote to disk, and the producers that
 * already subtract inherited commits — the ledger's before-states, the shell
 * window's foreign-file drop — lose their answer to it. Session 9f8501f7 turn
 * 2: a fast-forward of #1593 (24 files) turned a ledger row of 4 files into
 * 26 files, +602/-88.
 *
 * Only the commits BETWEEN the two shadows count: a commit after the window
 * closed belongs to a later turn and says nothing about this one. Leaving the
 * start's line altogether (a backward or divergent checkout) inherits a tree
 * nobody in the window wrote. Any failure answers false — today's behaviour.
 */
export function windowInheritsCommitsForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  fromShadow: string,
  toShadow: string | null,
  promptIndex: number,
): boolean {
  try {
    const deps = inheritedWindowDeps(repoPath, state, promptIndex, [fromShadow, toShadow]);
    const start = deps.baselineCommit!(fromShadow);
    const end = toShadow ? deps.baselineCommit!(toShadow) : deps.head!();
    const hex = /^[a-fA-F0-9]{7,40}$/;
    if (!hex.test(start) || !hex.test(end) || start === end) return false;
    if (!deps.isAncestor(start, end)) return true;
    const shas = execFileSync('git', ['rev-list', `${start}..${end}`], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).split('\n').map((s) => s.trim()).filter(Boolean);
    deps.primeOwnership(shas);
    return shas.some((sha) => !deps.isOwnWork(sha));
  } catch {
    return false;
  }
}

/**
 * Files commits a turn did not make changed between two of its shadows and
 * left exactly as they wrote them at the window's end — what a checkout, pull
 * or merge inside the turn put on disk, as opposed to what the turn wrote.
 *
 * Same window and ownership rules as `windowInheritsCommitsForTurn`, compared
 * by content like `filesLeftByForeignCommits`, but against the END shadow's
 * tree rather than the live worktree, so it answers for a turn that has
 * closed. A divergent window lists the end side of the fork; a backward
 * checkout names no commit to compare with, so it answers nothing. Any failure
 * answers nothing — today's behaviour.
 */
export function inheritedFilesForTurn(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  fromShadow: string,
  toShadow: string,
  promptIndex: number,
): Set<string> {
  const out = new Set<string>();
  try {
    const deps = inheritedWindowDeps(repoPath, state, promptIndex, [fromShadow, toShadow]);
    const start = deps.baselineCommit!(fromShadow);
    const end = deps.baselineCommit!(toShadow);
    const hex = /^[a-fA-F0-9]{7,40}$/;
    if (!hex.test(start) || !hex.test(end) || start === end) return out;
    // A turn that leaves the start's line (`git checkout main && git pull` from
    // a PR branch) still brought in every commit on the END's side of the fork,
    // which `start..end` lists exactly. Prod 6b770703 turn 29 (e87a35d5):
    // started on an abandoned PR head, pulled main, and was billed two files of
    // another session's #1750 because this answered nothing for any window that
    // was not a straight line. A backward checkout still lists no commit.
    const divergent = !deps.isAncestor(start, end);
    const shas = execFileSync('git', ['rev-list', `${start}..${end}`], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).split('\n').map((s) => s.trim()).filter(Boolean);
    deps.primeOwnership(shas);
    // The window's foreign commits' file lists, then every file's bytes at its
    // commit and at the end shadow, each in one git process — a merged main of
    // 300 commits cost a `diff-tree` per commit and two `git show` per file.
    // Whatever a batch does not answer is read the old way.
    const exact = batchedReadsMatchPerCommitReads(repoPath);
    let foreign = shas.filter((sha) => !deps.isOwnWork(sha));
    // Leaving a PR branch for main is also how a turn lands its OWN PR: commit,
    // squash-merge on GitHub, check out main. The squash is a new sha with
    // GitHub as committer, so isOwnWork calls it foreign, and only a
    // `commitTurns` record of the branch commit kept the turn's files — one
    // that goes missing when post-commit stalls (~29% of committing sessions).
    //
    // A divergent window keeps any commit carrying this session's trailer. A
    // straight-line one (the turn branched from main, landed the PR, pulled
    // main) keeps only a commit whose trailer names THIS turn (`turn N`): a
    // later turn that pulls an EARLIER turn's squash did not write it, and
    // would otherwise be billed for it again wherever its window saw a net
    // change. A trailer from before `turn N` existed proves no turn, so a
    // straight-line window still treats it as inherited.
    if (foreign.length > 0) {
      const thisTurn = serverRowForLocalTurn(promptIndex, state.promptIndexBase) + 1;
      const facts = readCommitOwnershipFactsBatch(repoPath, foreign);
      foreign = foreign.filter((sha) => {
        const f = facts.get(sha.toLowerCase());
        if (!f) return true;
        return divergent
          ? commitTrailerBelongsToSession(f.body, state) !== 'self'
          : !trailerNamesSessionTurn(f.body, state, thisTurn);
      });
    }
    const names = exact ? commitChangedFilesBatch(repoPath, foreign) : new Map<string, string[]>();
    const pairs: Array<[string, string]> = [];
    let budget = FOREIGN_WINDOW_FILE_BUDGET;
    const seen = new Set<string>();
    // Newest first: the last commit to touch a file is the one whose bytes the
    // end of the window can still hold.
    walk: for (const sha of foreign) {
      for (const file of names.get(sha) ?? deps.changedFiles(sha)) {
        if (seen.has(file)) continue;
        seen.add(file);
        if (budget-- <= 0) break walk;
        pairs.push([sha, file]);
      }
    }
    const blobs = exact
      ? readFilesAtRevBatch(repoPath, pairs.flatMap(([sha, file]) => [[sha, file], [toShadow, file]] as Array<[string, string]>))
      : new Map<string, string | null>();
    const at = (rev: string, file: string): string | null => {
      const key = `${rev}:${file}`;
      return blobs.has(key) ? blobs.get(key)! : deps.readAtRev(rev, file);
    };
    for (const [sha, file] of pairs) {
      if (at(sha, file) === at(toShadow, file)) out.add(file);
    }
    return out;
  } catch {
    return new Set();
  }
}

/**
 * Whether one `git log --name-only` and one `git cat-file --batch` answer
 * exactly what `commitChangedFiles` and `readFileAtRev` do per commit. Those
 * run `diff-tree` and `git show <rev>:<path>`, which ignore or apply config the
 * batch reads would not: a textconv driver rewrites what `git show` prints for
 * a blob, and an order file or `diff.relative` reshapes porcelain name lists.
 * With any of those set, callers keep the per-commit reads.
 */
function batchedReadsMatchPerCommitReads(repoPath: string): boolean {
  try {
    const out = execFileSync('git', ['config', '--get-regexp', '^diff\\.(orderfile|relative|.*\\.textconv)$'], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    });
    return out.trim() === '';
  } catch (err: any) {
    // `--get-regexp` exits 1 when nothing matches, which is the answer we want.
    return err?.status === 1 && !String(err?.stdout || '').trim();
  }
}

/**
 * `commitChangedFiles` for many commits in one git process, keyed by the sha
 * as given. A commit missing from the result — or every commit, when the read
 * fails — is for the caller to read per commit.
 *
 * `diff-tree -r --root` lists nothing for a merge and `commitChangedFiles`
 * then lists its first-parent diff; `--diff-merges=first-parent` gives that
 * list in the same pass, and for any other commit the same one diff-tree does.
 */
export function commitChangedFilesBatch(repoPath: string, shas: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const wanted = [...new Set(shas.filter((s) => /^[a-fA-F0-9]{7,40}$/.test(s)))];
  if (wanted.length < 2) return out;
  try {
    const raw = execFileSync('git', [
      '-c', 'diff.ignoreSubmodules=none', '-c', 'core.quotePath=false', 'log', '--no-walk=unsorted', '--stdin', '--no-show-signature',
      '--format=%x1e%H', '--name-only', '--no-renames', '--root', '--diff-merges=first-parent',
    ], { ...GIT_READ_OPTS, timeout: READ_BATCH_TIMEOUT_MS, cwd: repoPath, encoding: 'utf-8', input: wanted.join('\n') + '\n', maxBuffer: 256 * 1024 * 1024 });
    const byFull = new Map<string, string[]>();
    for (const record of raw.split('\x1e').slice(1)) {
      const newline = record.indexOf('\n');
      const full = (newline < 0 ? record : record.slice(0, newline)).trim().toLowerCase();
      // Trimmed as a whole, as `gitOrNull` trims `commitChangedFiles`' output.
      const block = newline < 0 ? '' : record.slice(newline + 1);
      if (/^[a-f0-9]{40,64}$/.test(full)) byFull.set(full, block.trim().split('\n').filter(Boolean));
    }
    for (const sha of wanted) {
      const matches = [...byFull.keys()].filter((full) => full.startsWith(sha.toLowerCase()));
      if (matches.length === 1) out.set(sha, byFull.get(matches[0])!);
    }
  } catch { return new Map(); }
  return out;
}

// One batched read stands in for hundreds of per-commit reads, each of which
// had its own few-second allowance. A batch that still runs out is read the
// old way, so this only decides how long before falling back.
const READ_BATCH_TIMEOUT_MS = 20_000;

// `readFileAtRev` reads at most this many bytes of one file; past it the read
// fails and answers null.
const READ_AT_REV_MAX_BYTES = 10 * 1024 * 1024;
// Most file bytes one batched read holds in memory at once. Blobs past it are
// read per file, as they were.
const READ_AT_REV_BATCH_MAX_BYTES = 64 * 1024 * 1024;

/**
 * `readFileAtRev` for many (rev, path) pairs in two git processes, keyed
 * `${rev}:${path}`. Only pairs whose answer is certain are returned: a blob
 * (its bytes, or null past `readFileAtRev`'s size limit), a path absent at
 * that rev (null), or a pair `readFileAtRev` refuses outright (null). Anything
 * else — a tree or submodule at that path, a path git cannot take on stdin, a
 * failed read — is left out for the caller to read per file.
 */
export function readFilesAtRevBatch(repoPath: string, pairs: Array<[string, string]>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const specs: string[] = [];
  const queued = new Set<string>();
  for (const [rev, file] of pairs) {
    const key = `${rev}:${file}`;
    if (out.has(key) || queued.has(key)) continue;
    if (!rev || !/^[a-fA-F0-9]+$/.test(rev) || isUnsafeGitShowPath(file)) { out.set(key, null); continue; }
    if (/[\r\n]/.test(file)) continue;
    queued.add(key);
    specs.push(key);
  }
  if (specs.length < 2) return out;
  try {
    const checked = execFileSync('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
      ...GIT_READ_OPTS, timeout: READ_BATCH_TIMEOUT_MS, cwd: repoPath, encoding: 'utf-8', input: specs.join('\n') + '\n', maxBuffer: 64 * 1024 * 1024,
    }).split('\n');
    const toRead: Array<{ key: string; oid: string; size: number }> = [];
    let batchBytes = 0;
    specs.forEach((key, i) => {
      const line = checked[i] || '';
      if (line === `${key} missing`) { out.set(key, null); return; }
      const [oid = '', type = '', size = ''] = line.split(' ');
      if (type !== 'blob' || !/^[a-f0-9]{40,64}$/.test(oid)) return;
      const bytes = Number(size);
      if (bytes > READ_AT_REV_MAX_BYTES) { out.set(key, null); return; }
      if (batchBytes + bytes > READ_AT_REV_BATCH_MAX_BYTES) return;
      batchBytes += bytes;
      toRead.push({ key, oid, size: bytes });
    });
    if (toRead.length === 0) return out;
    const oids = [...new Set(toRead.map((r) => r.oid))];
    // No encoding: blob bytes are decoded per file below, exactly as each
    // `git show` decoded its own output.
    const { encoding: _utf8, ...bytesOpts } = GIT_READ_OPTS;
    const raw: Buffer = execFileSync('git', ['cat-file', '--batch'], {
      ...bytesOpts, timeout: READ_BATCH_TIMEOUT_MS, cwd: repoPath,
      input: oids.join('\n') + '\n', maxBuffer: batchBytes + oids.length * 128 + 1024,
    });
    const content = new Map<string, string>();
    let pos = 0;
    for (const oid of oids) {
      const eol = raw.indexOf(0x0a, pos);
      if (eol < 0) break;
      const [name, type, size] = raw.subarray(pos, eol).toString('utf-8').split(' ');
      if (name !== oid || type !== 'blob') break;
      const start = eol + 1;
      const end = start + Number(size);
      content.set(oid, raw.subarray(start, end).toString('utf-8'));
      pos = end + 1;
    }
    for (const { key, oid } of toRead) {
      if (content.has(oid)) out.set(key, content.get(oid)!);
    }
  } catch { /* the caller reads what is not here */ }
  return out;
}

/**
 * `readFileAtRev` that can be told which (rev, path) pairs are coming and then
 * reads them in one batch — for a loop that reads a file per iteration. A pair
 * the batch did not answer, or one nobody announced, is read as before.
 */
export function batchedReadAtRev(repoPath: string): {
  prime: (pairs: Array<[string, string]>) => void;
  read: (rev: string, file: string) => string | null;
} {
  const known = new Map<string, string | null>();
  let exact: boolean | undefined;
  return {
    prime: (pairs) => {
      const missing = pairs.filter(([rev, file]) => !known.has(`${rev}:${file}`));
      if (missing.length < 2) return;
      if (!(exact ??= batchedReadsMatchPerCommitReads(repoPath))) return;
      for (const [key, content] of readFilesAtRevBatch(repoPath, missing)) known.set(key, content);
    },
    read: (rev, file) => {
      const key = `${rev}:${file}`;
      return known.has(key) ? known.get(key)! : readFileAtRev(repoPath, rev, file);
    },
  };
}

/** The reads both resolvers above share, bound to one repo and one turn.
 *  `primeOwnership` batch-reads the facts `isOwnWork` needs for a list of
 *  commits, so a window of hundreds costs one git process, not two each. */
function inheritedWindowDeps(
  repoPath: string,
  state: SessionState & { commitTurns?: Array<{ sha?: string; turnId?: string }>; promptTurnIds?: string[] },
  promptIndex: number,
  // The shadows the caller will hand `baselineCommit`, so they are read in the
  // same git process as the next turn's shadow.
  shadows: Array<string | null | undefined> = [],
): InheritedWindowDeps & {
  primeOwnership: (shas: string[]) => void;
  /** A range a caller listed itself, so the graph reads can cover it. */
  noteRange: (from: string, to: string) => void;
  /** A window a caller listed itself, so its changed files are read at once. */
  noteWindow: (shas: string[]) => void;
} {
  const mappings = state.commitTurns || [];
  const thisTurnId = (state.promptTurnIds || [])[promptIndex];
  let localEmail = '';
  try { localEmail = localCommitterEmail(repoPath); } catch { localEmail = ''; }
  // Subject and parents per commit, as `git show -s --format=%s%n%P` splits
  // them. A closed turn's resolvers asked for the next shadow here, then again
  // as `toShadow`, then for `fromShadow` — one `git show` each, repeats included.
  const commitHeads = new Map<string, string[]>();
  const primeHeads = (shas: Array<string | null | undefined>): void => {
    const wanted = [...new Set(shas.filter((s): s is string => !!s && /^[a-fA-F0-9]{7,40}$/.test(s) && !commitHeads.has(s)))];
    if (wanted.length < 2) return;
    try {
      const raw = execFileSync('git', ['log', '--no-walk=unsorted', '--stdin', '--format=%H%x00%s%x00%P%x1e'], {
        ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8', input: wanted.join('\n') + '\n',
      });
      const byFull = new Map<string, string[]>();
      for (const record of raw.split('\x1e')) {
        const [full = '', subject = '', parents = ''] = record.replace(/^\n/, '').split('\0');
        if (/^[a-f0-9]{40,64}$/.test(full.trim())) byFull.set(full.trim(), `${subject}\n${parents}`.trim().split('\n'));
      }
      // A requested sha may be abbreviated; git resolved it to one commit.
      for (const sha of wanted) {
        const matches = [...byFull.keys()].filter((full) => full.startsWith(sha.toLowerCase()));
        if (matches.length === 1) commitHeads.set(sha, byFull.get(matches[0])!);
      }
    } catch { /* read per sha below, as before */ }
  };
  const baselineCommit = (sha: string): string => {
    let record = commitHeads.get(sha);
    if (!record) {
      record = execFileSync('git', ['show', '-s', '--format=%s%n%P', sha], {
        ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
      }).trim().split('\n');
      commitHeads.set(sha, record);
    }
    return record[0].startsWith('origin shadow ') ? record[1].split(' ')[0] : sha;
  };
  // A COMPLETED turn's window closes at the next turn's shadow, exactly as
  // `windowInheritsCommitsForTurn` bounds it. Listing `baseline..HEAD` instead
  // put every LATER turn's commit in an earlier turn's window, where — being
  // attributed to another turn — it counted as inherited. capture-e2e-cursor-binary:
  // turn 3 ran `git add -A && git commit`, the ledger re-captured turns 1 and 2
  // against that commit's bytes (`inherited:3, files:0, netZero:1`), and both
  // were sent as files [] +0/-0 over their real edits. Only the turn still in
  // flight (no next shadow) reads up to HEAD. An unresolvable next shadow
  // keeps today's behaviour.
  const nextShadow = (state.promptShadows || []).find((ps) => ps.promptIndex === promptIndex + 1)?.shadowSha;
  primeHeads([nextShadow, ...shadows]);
  let windowEnd: string | null = null;
  if (nextShadow) {
    try { windowEnd = baselineCommit(nextShadow); } catch { windowEnd = null; }
  }
  // `isOwnWork` is asked of every commit in the window. Read their facts in one
  // git process when the window is listed, and per commit only for a sha the
  // listing did not name (a first-parent walk past the window, say).
  const ownershipFacts = new Map<string, CommitOwnershipFacts | null>();
  const primeOwnership = (shas: string[]): void => {
    const missing = shas.filter((sha) => !ownershipFacts.has(sha.toLowerCase()));
    if (missing.length < 2) return;
    for (const [sha, facts] of readCommitOwnershipFactsBatch(repoPath, missing)) ownershipFacts.set(sha, facts);
  };
  const commonDir = gitCommonDirOnce(repoPath);
  // The resolvers ask `changedFiles`, `isAncestor`, `isMerge` and `firstParent`
  // one commit or one pair at a time — ~85 spawns for a turn that merged a
  // 300-commit main. Each window they list is remembered, and past the first
  // question one read answers the rest:
  //
  // - `rev-list --parents from..to` gives every commit of the range with its
  //   parents. For two commits of one range, ancestry never leaves the range:
  //   every commit between them descends from the older (so is not behind
  //   `from`) and is behind the newer (so is behind `to`). A commit of the
  //   range is also never behind `from` itself, or behind the commit a shadow
  //   `from` stands on — the range excludes exactly those.
  // - One `git log --name-only` lists the window's changed files.
  //
  // A question those cannot answer — a commit outside every range read, a root
  // commit's parent — is asked the old way.
  const ranges: Array<{ from: string; to: string }> = [];
  const graphs: Array<{ from: string; to: string; commits: Map<string, string[]> }> = [];
  const failedRanges = new Set<string>();
  const readRangeGraph = (from: string, to: string): Map<string, string[]> => {
    const built = graphs.find((g) => g.from === from && g.to === to);
    if (built) return built.commits;
    const commits = new Map<string, string[]>();
    const out = execFileSync('git', ['rev-list', '--parents', `${from}..${to}`], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    });
    for (const line of out.split('\n')) {
      const [commit, ...parents] = line.trim().split(/\s+/);
      if (commit) commits.set(commit, parents);
    }
    graphs.push({ from, to, commits });
    return commits;
  };
  const noteRange = (from: string, to: string): void => {
    if (!ranges.some((r) => r.from === from && r.to === to)) ranges.push({ from, to });
  };
  let graphQuestions = 0;
  // The graph holding every sha, reading a noted range only from the second
  // question on, so a resolver that asks once spawns no more than it did.
  const graphHolding = (...shas: string[]): { from: string; commits: Map<string, string[]> } | null => {
    const holds = (g: { commits: Map<string, string[]> }) => shas.every((sha) => g.commits.has(sha));
    const known = graphs.find(holds);
    if (known) return known;
    if (++graphQuestions < 2) return null;
    for (const r of ranges) {
      const key = `${r.from}..${r.to}`;
      if (failedRanges.has(key) || graphs.some((g) => g.from === r.from && g.to === r.to)) continue;
      try { readRangeGraph(r.from, r.to); } catch { failedRanges.add(key); }
    }
    return graphs.find(holds) ?? null;
  };
  const reachCache = new WeakMap<Map<string, string[]>, Map<string, Set<string>>>();
  const ancestorsInGraph = (commits: Map<string, string[]>, sha: string): Set<string> => {
    let byTip = reachCache.get(commits);
    if (!byTip) { byTip = new Map(); reachCache.set(commits, byTip); }
    let reach = byTip.get(sha);
    if (!reach) {
      reach = new Set<string>();
      const stack = [sha];
      while (stack.length) {
        const cur = stack.pop()!;
        if (reach.has(cur) || !commits.has(cur)) continue;
        reach.add(cur);
        for (const parent of commits.get(cur)!) stack.push(parent);
      }
      byTip.set(sha, reach);
    }
    return reach;
  };
  const windows: string[][] = [];
  const changedFilesCache = new Map<string, string[]>();
  let batchedReadsExact: boolean | undefined;
  const noteWindow = (shas: string[]): void => { if (shas.length >= 2) windows.push(shas); };
  const changedFilesFor = (sha: string): string[] => {
    const cached = changedFilesCache.get(sha);
    if (cached) return [...cached];
    const window = windows.find((w) => w.includes(sha));
    if (window) {
      windows.splice(windows.indexOf(window), 1);
      if (batchedReadsExact === undefined) batchedReadsExact = batchedReadsMatchPerCommitReads(repoPath);
      if (batchedReadsExact) {
        for (const [commit, files] of commitChangedFilesBatch(repoPath, window.filter((c) => !changedFilesCache.has(c)))) {
          changedFilesCache.set(commit, files);
        }
      }
      const batched = changedFilesCache.get(sha);
      if (batched) return [...batched];
    }
    return commitChangedFiles(repoPath, sha);
  };
  const reads = batchedReadAtRev(repoPath);
  // When this turn began: its prompt shadow's capture time. A shadow cut after
  // the turn had started (cutAfterTurnStart) is no start time to compare with.
  const turnShadow = (state.promptShadows || []).find((ps) => ps.promptIndex === promptIndex);
  const turnStartSec = turnShadow && !turnShadow.cutAfterTurnStart
    ? Math.floor(Date.parse(turnShadow.capturedAt) / 1000)
    : NaN;
  let replays: Map<string, number> | null | undefined;
  const replayedFromBeforeTurn = (sha: string): boolean => {
    if (!Number.isFinite(turnStartSec)) return false;
    if (replays === undefined) replays = replayCreatedCommits(repoPath);
    if (!replays) return false;
    const key = sha.toLowerCase();
    let at = replays.get(key);
    if (at === undefined && key.length < 40) {
      for (const [full, t] of replays) if (full.startsWith(key)) { at = t; break; }
    }
    return at !== undefined && at < turnStartSec;
  };
  const factsFor = (sha: string): CommitOwnershipFacts | null => {
    const key = sha.toLowerCase();
    if (!ownershipFacts.has(key)) ownershipFacts.set(key, readCommitOwnershipFacts(repoPath, sha));
    return ownershipFacts.get(key) ?? null;
  };
  return {
    ownCommits: mappings.filter((m) => m.sha && thisTurnId && m.turnId === thisTurnId).map((m) => m.sha!),
    baselineCommit,
    head: () => windowEnd || execFileSync('git', ['rev-parse', 'HEAD'], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).trim(),
    firstParent: (sha) => {
      const parents = graphHolding(sha)?.commits.get(sha);
      if (parents && parents.length > 0) return parents[0];
      return execFileSync('git', ['rev-parse', `${sha}^1`], {
        ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
      }).trim();
    },
    changedFilesBetween: (from, to) => execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', from, to, '--'], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).split('\0').filter(Boolean),
    listWindow: (sha) => {
      const window = shasInWindow(repoPath, sha, windowEnd);
      noteRange(sha, windowEnd || 'HEAD');
      noteWindow(window);
      primeOwnership(window);
      return window;
    },
    primeOwnership,
    noteRange,
    noteWindow,
    // The same range as listWindow, with parents: ancestry among the window's
    // commits in one read rather than one merge-base spawn per pair.
    windowParents: (sha) => {
      noteRange(sha, windowEnd || 'HEAD');
      return new Map(readRangeGraph(sha, windowEnd || 'HEAD'));
    },
    isOwnWork: (sha) => {
      // Read through the rewrite chain: `commitTurns` names survivors, and a
      // commit a later rebase or squash replaced still sits in this window.
      // Matched raw, it fell to the session-level test below and read as THIS
      // turn's — 127d3303 turn 1 was billed turn 0's rebased lines.
      const owner = commitTurnOf(state, sha);
      // Attributed: this turn's own commit stops the walk, another turn's does
      // not — an earlier turn's work is inherited by this one exactly as a
      // stranger's is.
      if (owner?.turnId) return !!thisTurnId && owner.turnId === thisTurnId;
      // Whoever committed it, the turn being closed did not TYPE a commit that
      // this machine did not make. GitHub's squash of our own PR keeps the
      // branch commits' `Origin-Session` trailer, so the session-level
      // predicate below calls it ours — rightly, it is this session's work —
      // and the per-turn question then inherits an answer to a different
      // question. Session a7740ea3 turn 15 merged main into its PR branch, the
      // squash of turn 13's #1659 came in with it, every window commit counted
      // as this turn's own, and the walk fell through to the checkout-boundary
      // rule and handed back the squash's PARENT: main before the PR. The turn
      // was measured from before its own session's earlier work and re-reported
      // it, +284/-9.
      //
      // Committer, not author: a squash-merge of your own PR keeps you as its
      // author and `noreply@github.com` as its committer, which is the same
      // line `commitBelongsToSession` draws for an untrailered commit. With no
      // local identity configured there is nothing to compare, so the generous
      // default stands.
      const facts = factsFor(sha);
      if (localEmail) {
        const committer = facts?.committerEmail || '';
        if (committer && committer !== localEmail) return false;
      }
      // A replay of work committed before this turn began is not this turn's.
      // With git hooks installed, post-rewrite's pairs put the copy under the
      // turn that made the original (commitTurnOf above). Without them the
      // copy is unattributed and the generous test below called it this
      // turn's own: prod f0bf6c29 turn 11 rebased v1..v3 onto main and was
      // billed the whole branch, 14 files +634/-189. The copy keeps the
      // original's author time; a pick of a commit this same turn made is
      // authored inside the turn and stays its own.
      if (replayedFromBeforeTurn(sha)) return false;
      // Unattributed: `commitBelongsToSession` is the generous predicate the
      // rest of this file shares, and generous is the right direction here.
      // Re-baselining PAST work the turn authored would erase it from the
      // record; declining to re-baseline only leaves today's behaviour.
      return commitBelongsToSession(repoPath, sha, state, localEmail, facts, commonDir);
    },
    changedFiles: changedFilesFor,
    // A turn that inherited more than one line (checkout, then merge main)
    // started from all of them merged, not from whichever is newest by date.
    ancestryInWindow: (baseline, sha) => execFileSync('git', ['rev-list', `${baseline}..${sha}`], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).split('\n').map((s) => s.trim()).filter(Boolean),
    independent: (shas) => execFileSync('git', ['merge-base', '--independent', ...shas], {
      ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
    }).split('\n').map((s) => s.trim()).filter(Boolean),
    combineTips: (tips, side) => commitCombiningTips(repoPath, tips, side),
    // When git cannot merge the inherited lines, the tree is assembled file by
    // file instead (`fileByFileTree`), which asks `inheritedFileSources` — so
    // it needs the reads post-commit gives that resolver: the window narrowed
    // by pathspec, and which merges were the turn's and what they resolved.
    listWindowTouching: (sha, paths) => {
      const window = execFileSync(
        'git', ['rev-list', `${sha}..${windowEnd || 'HEAD'}`, '--', ...paths],
        { ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8' },
      ).split('\n').map((s) => s.trim()).filter(Boolean);
      noteRange(sha, windowEnd || 'HEAD');
      noteWindow(window);
      return window;
    },
    isMerge: (sha) => {
      const parents = graphHolding(sha)?.commits.get(sha);
      if (parents) return parents.length > 1;
      return execFileSync('git', ['rev-list', '--parents', '-n', '1', sha], {
        ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
      }).trim().split(/\s+/).length > 2;
    },
    mergeConflicts: (sha) => {
      const parents = execFileSync('git', ['rev-list', '--parents', '-n', '1', sha], {
        ...GIT_READ_OPTS, cwd: repoPath, encoding: 'utf-8',
      }).trim().split(/\s+/).slice(1);
      if (parents.length !== 2) return null;
      const merged = mergeTreeOf(repoPath, parents[0], parents[1], { cwd: repoPath });
      return merged ? (merged.clean ? [] : merged.conflicted) : null;
    },
    commitWithFiles: (base, sources) => commitWithInheritedFiles(repoPath, base, sources),
    readAtRev: reads.read,
    primeReadAtRev: reads.prime,
    isAncestor: (a, b) => {
      const both = graphHolding(a, b);
      if (both) return a === b || ancestorsInGraph(both.commits, b).has(a);
      // `b` is the start of a range `a` belongs to (or the commit that start's
      // shadow stands on): the range left out everything behind it.
      const ofA = graphs.find((g) => g.commits.has(a));
      if (ofA && (b === ofA.from || (commitHeads.has(ofA.from) && baselineCommit(ofA.from) === b))) return false;
      try {
        execFileSync('git', ['merge-base', '--is-ancestor', a, b], { ...GIT_READ_OPTS, cwd: repoPath });
        return true;
      } catch { return false; }
    },
    fileBudget: FOREIGN_WINDOW_FILE_BUDGET,
  };
}

// Ceiling on the file reads the exclusion above will do in a Stop hook. A
// rebase across a long-running branch can pull in hundreds of commits; past
// this the turn keeps today's behaviour rather than stalling the hook.
const FOREIGN_WINDOW_FILE_BUDGET = 300;

/**
 * May the shell-window capture run for this turn?
 *
 * `shellWriteTurns` is a HEURISTIC — it means "a Bash command in this turn
 * looked like it wrote a file". It used to be the sole gate, and when it missed
 * the turn got no window capture at all. That is not recoverable later: the
 * Stop that ends a turn anchors the NEXT turn's baseline at the current tree,
 * so uncaptured work is inside that baseline and every subsequent diff
 * correctly reports it as unchanged.
 *
 * Prod a77105c0 turn 0 ended `final-state hunks {prompts:0, shadows:1}` while
 * the very next line logged `anchored next-prompt baseline {dirtyCount:3}` —
 * three source files (+87/-79) erased in one step. They were in no turn, and no
 * later pass could find them: turn 1 diffing from that baseline was right to
 * say nothing had changed.
 *
 * So the heuristic may VETO only a turn that already captured something. A turn
 * that captured NOTHING always gets the window, because a non-empty diff from
 * the turn's own baseline is harder evidence than a probe that did not fire.
 *
 * Safe in the two directions that matter:
 *  - PRE-SESSION dirt is already inside the turn's baseline (session start
 *    snapshots a dirty tree into `sessionStartShadowSha`), so it cannot be
 *    attributed here.
 *  - A CONCURRENT agent's work is excluded by `foreignFiles` at the call site,
 *    the same exclusion the uncommitted path uses.
 * A genuinely chat-only turn simply produces an empty window and stays empty.
 */
export function shouldRunShellWindow(
  state: { liveEdits?: Array<{ promptIndex: number; edits?: unknown[] }>; shellWriteTurns?: number[] },
  promptIndex: number,
): boolean {
  const capturedSomething = (state.liveEdits || []).some(
    (e) => e.promptIndex === promptIndex && (e.edits || []).length > 0,
  );
  if (!capturedSomething) return true;
  return (state.shellWriteTurns || []).includes(promptIndex);
}

export function recordShellWindowEdits(
  state: SessionState,
  repoPath: string,
  promptIndex: number,
  baselineSha: string | null | undefined,
): boolean {
  try {
    if (!liveCaptureEnabled() || !repoPath || !baselineSha) return false;
    if (promptIndex < 0) return false;
    if (!shouldRunShellWindow(state, promptIndex)) return false;
    // Share the ledger's byte budget: the state file is re-read on every hook,
    // so a fat window would tax every subsequent tool call. Past the ceiling
    // the turn keeps the git-captured pc.diff it has always had.
    if (liveLedgerBytes(state) >= LIVE_EDIT_MAX_TOTAL_BYTES) {
      debugLog('stop', 'live ledger full, skipping shell window', { promptIndex });
      return false;
    }

    // The ledger already measures a checkout/pull/rebase from
    // inheritedBaselineForTurn. The shell window was still diffing the
    // pre-checkout shadow, so session 9a1ef9e3 prompt 6 inferred the API
    // files it reverted by leaving the previous branch (+138/-132 vs a
    // commit of +120/-12). Same fact, same producer — not a third rule.
    const inherited = inheritedBaselineForTurn(repoPath, state, baselineSha, promptIndex);
    const windowBaseline = inherited || baselineSha;
    // Re-baselining only ever NARROWS the window: it gives a file the turn
    // changed the before-state the checkout left, and it must never name a
    // file the turn's own shadow shows unchanged. Session c5487aa9 turn 10
    // checked out main's squash of its own PR (c04e7809, the same tree as the
    // branch it left). The squash carries this session's trailer, so the
    // inherited rule re-baselined to the squash's parent — main before the PR
    // — and the window credited the turn with the PR's 7 files, already
    // counted on the turn that wrote them. shadow → worktree was empty.
    const shadowChanged = inherited ? new Set(filesChangedSinceShadow(repoPath, baselineSha)) : null;
    if (inherited) {
      debugLog('stop', 'shell window using inherited checkout baseline', {
        promptIndex,
        shadow: String(baselineSha).slice(0, 12),
        inherited: inherited.slice(0, 12),
        shadowChanged: shadowChanged?.size ?? 0,
      });
    }

    const covered: string[] = [];
    for (const entry of state.liveEdits || []) {
      if (entry.promptIndex !== promptIndex) continue;
      for (const e of entry.edits || []) {
        if (!e.source || e.source === 'tool_call') covered.push(e.file);
      }
    }
    // A `git merge` rewrites every file it absorbs, so the window below sees
    // the other branch's work as writes THIS turn made. Those land in the
    // turn's editsJson, and the session header is synthesized from exactly
    // that — prod f7881a6e read +1607/-119 when its own commits hold +1074/-69,
    // the difference being eight files three merges brought in. What a merge
    // RESOLVED stays: that part the merging turn did author.
    const absorbed = new Set<string>();
    for (const sha of mergeShasInWindow(repoPath, state, windowBaseline)) {
      for (const f of mergeAbsorbedFiles(repoPath, sha)) absorbed.add(f);
    }
    if (absorbed.size > 0) {
      debugLog('stop', 'merge-absorbed files excluded from the shell window', {
        promptIndex, count: absorbed.size,
      });
    }
    // The same question a merge asks, for the commits a rebase or a
    // fast-forward pull brings in — see filesLeftByForeignCommits.
    const pulled = filesLeftByForeignCommits(repoPath, state, windowBaseline);
    for (const f of pulled) absorbed.add(f);
    if (pulled.size > 0) {
      debugLog('stop', 'pulled foreign-commit files excluded from the shell window', {
        promptIndex, count: pulled.size, files: [...pulled].slice(0, 20),
      });
    }
    // And the same question asked of OUR OWN commits: an earlier turn's commit
    // is already attributed to that turn, so re-claiming it here counts the
    // lines twice under one session.
    const alreadyOurs = filesLeftByOwnEarlierCommits(repoPath, state, windowBaseline, promptIndex);
    for (const f of alreadyOurs) absorbed.add(f);
    if (alreadyOurs.size > 0) {
      debugLog('stop', 'files already attributed to an earlier turn excluded from the shell window', {
        promptIndex, count: alreadyOurs.size, files: [...alreadyOurs].slice(0, 20),
      });
    }

    // Every listed file is read at the baseline; read them in one batch.
    const baselineReads = batchedReadAtRev(repoPath);
    // A file a stopped merge or pick left in the tree is read from what git
    // left, not from the baseline — the same before-state the probe and the
    // ledger use for it (TODO 1de72a6e).
    const leftByGit = gitLeftBeforeStatesForTurn(repoPath, state, baselineSha, promptIndex);
    if (leftByGit.size > 0) {
      debugLog('stop', 'shell window reading stopped-operation files from what git left', {
        promptIndex, files: leftByGit.size,
      });
    }
    const { edits, skipped } = shellWindowEdits(
      {
        listChangedFiles: (sha) => {
          const files = filesChangedSinceShadow(repoPath, sha)
            .filter((f) => !absorbed.has(f) && (!shadowChanged || shadowChanged.has(f)));
          baselineReads.prime(files.filter((f) => !leftByGit.has(f)).map((f) => [sha, f]));
          return files;
        },
        readAtRev: (sha, file) => leftByGit.get(file) ?? baselineReads.read(sha, file),
        readWorking: (file) => {
          try {
            const abs = path.join(repoPath, file);
            if (!fs.existsSync(abs)) return null;
            return fs.readFileSync(abs, 'utf-8');
          } catch { return null; }
        },
      },
      {
        baselineSha: windowBaseline,
        coveredFiles: covered,
        isIgnored: (file) => isOriginAutoManagedPath(file) || shouldIgnoreFile(file),
        // The window is a bare baseline..working-tree diff, so on a shared
        // checkout it holds every other agent's in-progress work too. This is
        // the same exclusion the uncommitted-diff path uses; without it, three
        // rounds of making that exclusion smarter changed nothing for a
        // shell-heavy turn, because this path never asked.
        foreignFiles: uncommittedExcludeUnion(state),
        maxFileBytes: LIVE_EDIT_CONTENT_MAX,
        maxTotalBytes: Math.max(0, LIVE_EDIT_MAX_TOTAL_BYTES - liveLedgerBytes(state)),
      },
    );
    // Drop a previous run's window edits for this turn before re-adding, so a
    // second Stop doesn't double-count the same file.
    const prior = (state.liveEdits || []).length;
    state.liveEdits = (state.liveEdits || []).filter(
      (entry) => !(entry.promptIndex === promptIndex && entry.toolName === SHELL_WINDOW_TOOL),
    );
    const replaced = prior !== state.liveEdits.length;
    if (edits.length === 0) {
      if (skipped.length > 0 || replaced) {
        debugLog('stop', 'shell window produced no edits', {
          promptIndex, skipped: skipped.length, replaced,
        });
      }
      return replaced;
    }
    state.liveEdits.push({
      promptIndex,
      toolName: SHELL_WINDOW_TOOL,
      capturedAt: new Date().toISOString(),
      edits,
    });
    // Skip REASONS, not just a count. A bare `skipped: 7` is what this line
    // used to say, and it is unreadable at exactly the moment it matters: prod
    // a77105c0 dropped three real source files here (+87/-79) and the only
    // record was that number. Four of those seven skips were correct (three
    // Origin-managed context files and a lockfile) and three were the bug —
    // indistinguishable without the reasons.
    //
    // `ignored` is the boring, expected bucket, so it is summarised as a count;
    // every other reason names its files, because those are the ones that
    // silently lose a developer's work. Capped so a pathological turn cannot
    // flood the log.
    const skipsByReason: Record<string, string[]> = {};
    for (const sk of skipped) {
      const reason = (sk as { reason?: string }).reason || 'unknown';
      const file = (sk as { file?: string }).file || '?';
      (skipsByReason[reason] ||= []).push(file);
    }
    debugLog('stop', 'shell window edits captured', {
      promptIndex,
      files: edits.length,
      skipped: skipped.length,
      source: SHELL_WINDOW_SOURCE,
      baseline: String(windowBaseline).slice(0, 12),
      inherited: inherited ? inherited.slice(0, 12) : undefined,
      skipReasons: Object.fromEntries(
        Object.entries(skipsByReason).map(([reason, files]) => [
          reason,
          reason === 'ignored' ? files.length : files.slice(0, 20),
        ]),
      ),
    });
    return true;
  } catch (err: unknown) {
    debugLog('stop', 'shell window capture failed (non-fatal)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// Ledger `toolName` for shell-window entries. Distinct from a real tool name
// so the entries can be found and replaced on a re-fired Stop.
const SHELL_WINDOW_TOOL = 'origin:shell-window';

// Map finding type names to API types
function mapFindingType(name: string): string {
  const map: Record<string, string> = {
    'AWS Access Key': 'AWS_SECRET', 'AWS Secret Key': 'AWS_SECRET',
    'Private Key': 'PRIVATE_KEY', 'GitHub Token': 'API_KEY', 'GitHub PAT': 'API_KEY', 'Origin Git Password': 'PASSWORD',
    'OpenAI Key': 'API_KEY', 'Anthropic Key': 'API_KEY', 'Stripe Key': 'API_KEY',
    'Slack Token': 'API_KEY', 'JWT Token': 'JWT_TOKEN',
    'Connection String': 'CONNECTION_STRING', 'API Key': 'API_KEY',
    'Hardcoded Password': 'PASSWORD', 'npm Token': 'API_KEY', 'Bearer Token': 'API_KEY',
  };
  return map[name] || 'GENERIC_SECRET';
}
export { isNonSecretAssignmentValue } from '../secret-rules.js';

// ─── Main Entry Point ──────────────────────────────────────────────────────

/**
 * Self-heal duplicate Origin hook registrations across settings layers.
 *
 * Claude Code merges hooks from ~/.claude/settings.json (user) with
 * <cwd>/.claude/settings.json and ancestor directories. When `origin enable`
 * was run at multiple layers, the same `origin hooks claude-code <event>`
 * command ended up registered in both — and Claude fired the hook once per
 * registration. Every API call doubled, every state-file write doubled,
 * every heartbeat doubled. We saw the symptom as consecutive-PID twin
 * invocations on every event in ~/.origin/hooks.log.
 *
 * Resolution: user-level wins (broader scope, what `origin enable` defaults
 * to). If the local layer also has Origin hooks, strip them and write the
 * file back. Idempotent — once cleaned, subsequent invocations skip the
 * write. Claude won't re-read settings.json mid-session, so the current
 * conversation still doubles; the next session-start picks up the cleaned
 * config.
 */
function dedupeOriginHookLayers(event: string): void {
  const userSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  // Read user-level. Bail unless it has Origin hooks — without a user-level
  // registration there's nothing to dedupe against.
  let userHasOrigin = false;
  try {
    const raw = fs.readFileSync(userSettingsPath, 'utf-8');
    const parsed = JSON.parse(raw);
    userHasOrigin = settingsHaveOriginClaudeHooks(parsed);
  } catch { /* user file missing or unreadable — skip dedupe */ }
  if (!userHasOrigin) return;

  // Walk up from cwd looking for .claude/settings.json files at the project
  // root and any intermediate worktree. Cap at 8 levels — repos don't nest
  // deeper than that in practice and infinite-loop protection is cheap.
  const visited = new Set<string>();
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (visited.has(dir)) break;
    visited.add(dir);
    const localSettingsPath = path.join(dir, '.claude', 'settings.json');
    if (localSettingsPath !== userSettingsPath && fs.existsSync(localSettingsPath)) {
      try {
        const raw = fs.readFileSync(localSettingsPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (settingsHaveOriginClaudeHooks(parsed)) {
          stripOriginClaudeHooksFromSettings(parsed);
          fs.writeFileSync(localSettingsPath, JSON.stringify(parsed, null, 2) + '\n');
          debugLog(event, 'AUTO-DEDUPED Origin hooks from local settings (user-level kept)', {
            removedFrom: localSettingsPath,
          });
        }
      } catch { /* unreadable — leave alone, user can fix manually */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function settingsHaveOriginClaudeHooks(parsed: any): boolean {
  if (!parsed || typeof parsed !== 'object' || !parsed.hooks) return false;
  for (const event of Object.keys(parsed.hooks)) {
    const entries = parsed.hooks[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry?.hooks || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) {
        if (typeof h?.command === 'string' && h.command.includes('origin hooks claude-code')) {
          return true;
        }
      }
    }
  }
  return false;
}

function stripOriginClaudeHooksFromSettings(parsed: any): void {
  if (!parsed?.hooks) return;
  for (const event of Object.keys(parsed.hooks)) {
    const entries = parsed.hooks[event];
    if (!Array.isArray(entries)) continue;
    parsed.hooks[event] = entries.filter((entry: any) => {
      if (!entry?.hooks || !Array.isArray(entry.hooks)) return true;
      return !entry.hooks.some((h: any) =>
        typeof h?.command === 'string' && h.command.includes('origin hooks claude-code')
      );
    });
    // Drop the event key entirely when nothing else lives there — keeps
    // settings.json clean rather than leaving { "SessionStart": [] }.
    if (parsed.hooks[event].length === 0) {
      delete parsed.hooks[event];
    }
  }
}

/**
 * Self-heal for agents whose hook config is a flat JSON file at a known path.
 * Cursor / Windsurf use .cursor/hooks.json and .windsurf/hooks.json respectively.
 * Both files use the same schema: { version, hooks: { eventName: [{command}] } }
 * The dedup logic is simpler than Claude's layered settings: we check if BOTH the
 * user-level file (~/<dir>/hooks.json) AND a project-level file (./<dir>/hooks.json)
 * contain Origin commands for the same agent. If so, strip the project-level copy
 * (user-level wins, same rationale as the Claude dedupe).
 */
function dedupeAgentFlatHooks(event: string, agentDir: string, agentSlug: string): void {
  const userHooksPath = path.join(os.homedir(), agentDir, 'hooks.json');
  const originCmdSubstring = `origin hooks ${agentSlug}`;

  let userHasOrigin = false;
  try {
    const raw = fs.readFileSync(userHooksPath, 'utf-8');
    const parsed = JSON.parse(raw);
    userHasOrigin = flatHooksHaveOriginCommand(parsed, originCmdSubstring);
  } catch { return; }
  if (!userHasOrigin) return;

  // Walk cwd → root looking for project-level copies.
  const visited = new Set<string>();
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    if (visited.has(dir)) break;
    visited.add(dir);
    const localPath = path.join(dir, agentDir, 'hooks.json');
    if (localPath !== userHooksPath && fs.existsSync(localPath)) {
      try {
        const raw = fs.readFileSync(localPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (flatHooksHaveOriginCommand(parsed, originCmdSubstring)) {
          stripFlatHooksOriginCommand(parsed, originCmdSubstring);
          fs.writeFileSync(localPath, JSON.stringify(parsed, null, 2) + '\n');
          debugLog(event, `AUTO-DEDUPED ${agentSlug} hooks from local file (user-level kept)`, {
            removedFrom: localPath,
          });
        }
      } catch { /* unreadable — skip */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function flatHooksHaveOriginCommand(parsed: any, substring: string): boolean {
  if (!parsed?.hooks || typeof parsed.hooks !== 'object') return false;
  for (const entries of Object.values(parsed.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const h of entries) {
      if (typeof h?.command === 'string' && h.command.includes(substring)) return true;
    }
  }
  return false;
}

function stripFlatHooksOriginCommand(parsed: any, substring: string): void {
  if (!parsed?.hooks) return;
  for (const eventName of Object.keys(parsed.hooks)) {
    const entries = parsed.hooks[eventName];
    if (!Array.isArray(entries)) continue;
    parsed.hooks[eventName] = entries.filter(
      (h: any) => !(typeof h?.command === 'string' && h.command.includes(substring))
    );
    if (parsed.hooks[eventName].length === 0) delete parsed.hooks[eventName];
  }
}

// agy fires no "turn complete" event, so trailing output generated AFTER the
// last tool call (a final answer, or a no-tool prompt) isn't synced until the
// next tool call or agy exit. A short-lived detached watcher closes that gap:
// after a tool call it polls the transcript until it goes quiet, then re-syncs.
// Poll cadence: fast while a turn is in flight, slow once idle (the process
// just sleeps + stats a file, so even an all-day session is negligible).
const AGY_WATCH_POLL_ACTIVE_MS = 1500;
const AGY_WATCH_POLL_IDLE_MS = 5000;
const AGY_WATCH_ACTIVE_WINDOW_MS = 60_000; // "active" = a transcript change within the last minute
const AGY_WATCH_STABLE_MS = 5000;          // file quiet this long → a turn settled
// The watcher lives until the turn closes: agy's Stop drops a `.done` sentinel,
// and the watcher drains whatever landed after Stop's own read before exiting
// (the next turn's PostToolUse spawns another). On older agy builds — which fire
// Stop only when the process exits — the same watcher covers the whole session,
// so trailing read-only prompts are caught no matter how long the user idles.
// The idle backstop only fires if agy died WITHOUT any Stop (crash / kill) —
// long enough that a normal think-pause never trips it. A hard cap bounds a
// truly stuck watcher.
const AGY_WATCH_IDLE_BACKSTOP_MS = 4 * 60 * 60 * 1000; // 4h with zero transcript activity → assume agy is gone
const AGY_WATCH_MAX_MS = 12 * 60 * 60 * 1000; // a live watcher refreshes its lock every poll; older than this = dead → respawn

export function agyWatchLockPath(cid: string): string {
  return path.join(os.homedir(), '.origin', 'agy-watch', `${cid}.lock`);
}
// Sentinel written by the Stop hook so the watcher knows the turn closed and can
// exit promptly instead of waiting out the idle backstop.
export function agyWatchDonePath(cid: string): string {
  return path.join(os.homedir(), '.origin', 'agy-watch', `${cid}.done`);
}

/**
 * The durable, session-independent half of Origin's preamble, for a rules file
 * written outside any session — agy's refresh below, and `origin enable`.
 *
 * Deliberately NOT the same text handleSessionStart writes. That message is
 * assembled from live session state (budget banners, the server's active-policy
 * list, the agent's own system prompt); none of it exists here, and inventing
 * placeholders for it would put stale claims in a checked-in file. What is left
 * is what a rules file is actually for: the tracking notice, the repo-context
 * section including the startup directive, and the authoring framework.
 *
 * `omitRepoContext` drops the volatile half for the agents that receive it over
 * the hook channel on every turn (see agentReadsContextFromHook) — the same
 * subtraction durableRulesFileMessage performs at session start, and for the
 * same reason: an always-loaded rules file that repeats what the hook just
 * delivered makes one digest arrive twice per turn, forever.
 */
export function buildDurableContextMessage(repoPath: string, omitRepoContext = false): string {
  const safeCtx = (fn: () => string | null): string | null => { try { return fn(); } catch { return null; } };
  let msg = 'Origin: Session tracking active — prompts, files, and tokens will be captured.';
  if (!isConnectedMode()) msg += ' (standalone mode)';
  const repoContext = omitRepoContext || !variantAllowsRepoContext() ? null : assembleRepoContext({
    brief: safeCtx(() => buildRepoBriefContext(repoPath)),
    attribution: safeCtx(() => buildAttributionContext(repoPath)),
    memory: safeCtx(() => buildMemoryBriefContext(repoPath)) || safeCtx(() => buildMemoryContext(repoPath)),
    memoryPointer: safeCtx(() => buildMemoryPointerContext(repoPath)),
    todos: safeCtx(() => buildOpenTodosContext(repoPath)),
    handoff: safeCtx(() => buildHandoffContext(repoPath)),
    startupCheck: safeCtx(() => buildStartupCheckContext(repoPath)),
  });
  if (repoContext) msg += '\n\n' + repoContext;
  msg += '\n\n' + buildOriginFrameworkGuidance();
  return msg;
}

/**
 * Refresh entrypoint (`origin hooks antigravity __refresh-context`). Runs
 * detached, reads its target from env like the watcher does, and does the two
 * session-start chores agy never gets: pull the remote notes down (and fold any
 * left staged by a killed post-checkout), then rewrite the Origin block in the
 * repo's agent rules files from what those notes now say.
 */
async function runAgyContextRefresh(): Promise<void> {
  const repoPath = process.env.ORIGIN_AGY_REFRESH_REPO || '';
  if (!repoPath) return;
  try {
    syncNotesForSessionStart(repoPath);
      // Memory written here earlier and still not on the remote: publish it now.
      try { publishLeftovers(repoPath); } catch { /* the next session start tries again */ }
  } catch {
    // Non-fatal — the refresh below still writes whatever notes are local.
  }
  try {
    const msg = buildDurableContextMessage(repoPath);
    // 'antigravity' targets AGENTS.md; writeAgentRulesFile's second pass also
    // refreshes any OTHER origin-managed file already in the repo, so an agy
    // session now keeps its siblings current too — the reciprocal of agy having
    // depended on their sessions for its own block.
    writeAgentRulesFile('antigravity', msg, repoPath);
    debugLog('__refresh-context', 'antigravity rules files refreshed', { repoPath, length: msg.length });
  } catch (err: any) {
    debugLog('__refresh-context', 'refresh failed (non-fatal)', { message: err?.message });
  }
}

// Watcher entrypoint (run as a detached `origin hooks antigravity __watch`).
// Polls the transcript so trailing prompts that fire no hook — including a
// read-only prompt sent after a long idle — are still synced. Exits once agy
// fires Stop (drops a `.done` sentinel), after one final drain, or after a long
// idle backstop / hard cap if agy died without ever firing one.
async function runAgyWatcher(): Promise<void> {
  const cid = process.env.ORIGIN_AGY_WATCH_CID || '';
  const repoPath = process.env.ORIGIN_AGY_WATCH_REPO || '';
  const transcriptPath = process.env.ORIGIN_AGY_WATCH_TRANSCRIPT || '';
  if (!cid || !transcriptPath) return;
  if (!isConnectedMode()) return;
  const lock = agyWatchLockPath(cid);
  const donePath = agyWatchDonePath(cid);
  try {
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    try { fs.rmSync(donePath, { force: true }); } catch { /* stale sentinel from a prior run */ }
    fs.writeFileSync(lock, String(process.pid));
  } catch { /* non-fatal */ }

  const started = Date.now();
  let lastMtime = -1;
  let lastChange = Date.now();
  let syncedMtime = -2;
  try { lastMtime = fs.statSync(transcriptPath).mtimeMs; } catch { /* file may not exist yet */ }

  try {
    while (Date.now() - started < AGY_WATCH_MAX_MS) {
      const idleNow = Date.now() - lastChange;
      const pollMs = idleNow < AGY_WATCH_ACTIVE_WINDOW_MS ? AGY_WATCH_POLL_ACTIVE_MS : AGY_WATCH_POLL_IDLE_MS;
      await new Promise((r) => setTimeout(r, pollMs));
      try { fs.utimesSync(lock, new Date(), new Date()); } catch { /* ignore — keeps the lock "live" for concurrent spawns */ }

      // A turn just closed (Stop hook). Stop captured the transcript as it stood
      // when the hook fired; anything agy wrote in the moments after — the tail
      // of a final answer — would otherwise wait for the next turn. Let the file
      // settle, flush it if it grew, then exit. The next turn's PostToolUse
      // spawns a fresh watcher.
      if (fs.existsSync(donePath)) {
        await new Promise((r) => setTimeout(r, AGY_WATCH_STABLE_MS));
        let post = -1;
        try { post = fs.statSync(transcriptPath).mtimeMs; } catch { /* transcript gone */ }
        if (post !== -1 && post !== syncedMtime) {
          try {
            await handleAntigravity('post-tool-use', { conversationId: cid, workspacePaths: [repoPath], transcriptPath });
            debugLog('__watch', 'antigravity post-stop trailing sync', { cid });
          } catch { /* non-fatal */ }
        }
        debugLog('__watch', 'antigravity watcher exiting — turn closed', { cid });
        break;
      }

      let m = -1;
      try { m = fs.statSync(transcriptPath).mtimeMs; } catch { /* transcript gone */ }

      if (m !== lastMtime) { lastMtime = m; lastChange = Date.now(); continue; } // still being written

      const idleFor = Date.now() - lastChange;
      if (idleFor >= AGY_WATCH_STABLE_MS && syncedMtime !== m) {
        // Settled on new content → re-sync the turn (post-tool-use keeps it RUNNING).
        try {
          await handleAntigravity('post-tool-use', { conversationId: cid, workspacePaths: [repoPath], transcriptPath });
          debugLog('__watch', 'antigravity trailing sync', { cid });
        } catch { /* non-fatal */ }
        syncedMtime = m;
      }
      // Backstop: no transcript activity for hours → agy likely died without a
      // clean Stop. Exit; the next tool call respawns a watcher if it's alive.
      if (idleFor >= AGY_WATCH_IDLE_BACKSTOP_MS) break;
    }
  } finally {
    try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(donePath, { force: true }); } catch { /* ignore */ }
  }
}

/**
 * Recover the TRUE git root for an Antigravity session.
 *
 * agy's `workspacePaths[0]` is unreliable — it is frequently the workspace or
 * project NAME (e.g. "origin-demo-12"), not the folder the edits landed in
 * (e.g. /Users/.../origin-demo-1). Sent verbatim as repoPath, the server can't
 * match a registered repo → 403 → the session is kept local and invisible. So
 * we prefer the git root of the files the session ACTUALLY touched (absolute
 * paths from the transcript's tool_calls), and fall back to the workspace path /
 * cwd only when no such path exists. Every candidate is normalized to its git
 * toplevel (getGitRoot) so the server's path lookup matches a registered repo.
 */
export function deriveAgyRepoPath(filePaths: string[], workspacePath: string | undefined, cwd: string): string {
  return deriveAgyRoots(filePaths, workspacePath, cwd).repoPath;
}

/**
 * The same derivation, but keeping BOTH roots apart.
 *
 * Antigravity runs its agent turns inside its OWN linked git worktree —
 * ~/.gemini/antigravity/worktrees/<project>/<branch> — so the working tree the
 * edits land in is not the main checkout. `repoPath` collapses that to the
 * canonical repo (right for NAMING: repo identity, session/commit ingest,
 * memory). `workRoot` is the worktree itself, and is the only correct cwd for
 * git operations that CAPTURE the work: the baseline shadow, the working-tree
 * snapshot, the diff, commit detection, the branch label.
 *
 * Collapsing both to the canonical root is what emptied worktree turns: the
 * shadow baseline snapshotted the MAIN checkout's tree, `captureAgyDiff` then
 * snapshotted that same untouched tree, and the delta was empty — a turn that
 * created a file reported 0 files / +0 −0, under the main checkout's branch.
 * Mirrors the repoPath-vs-canonicalRepoPath split the Claude Code path uses.
 */
/**
 * The working git root for one path agy touched — which may be a FILE or a
 * DIRECTORY.
 *
 * This used to be `getWorkingGitRoot(path.dirname(p))` unconditionally. That is
 * right for a file and wrong for a directory: `list_dir` reports the directory
 * itself, so dirname() climbs one level ABOVE it. For an agy worktree at
 * ~/.gemini/antigravity/worktrees/<project>/<branch> that lands on
 * .../worktrees/<project>, which is not a git repo at all — so the one piece of
 * real evidence the transcript had was thrown away, and the caller fell through
 * to agy's workspacePaths[0] instead.
 *
 * Try the path itself when it is a directory, then dirname, then the path again
 * (paths from an older transcript may no longer exist, so a failed stat must not
 * be fatal).
 */
function workRootForPath(p: string): string | null {
  const candidates: string[] = [];
  try { if (fs.statSync(p).isDirectory()) candidates.push(p); } catch { /* may not exist any more */ }
  candidates.push(path.dirname(p), p);
  for (const c of candidates) {
    try { const r = getWorkingGitRoot(c); if (r) return r; } catch { /* try the next */ }
  }
  return null;
}

export function deriveAgyRoots(
  filePaths: string[],
  workspacePath: string | undefined,
  cwd: string,
): { repoPath: string; workRoot: string } {
  const roots = (workRoot: string): { repoPath: string; workRoot: string } => ({
    repoPath: getCanonicalRepoPath(workRoot),
    workRoot,
  });
  // 1. Most-touched working git root among the files agy actually edited/read.
  const counts = new Map<string, number>();
  for (const p of filePaths) {
    if (!path.isAbsolute(p)) continue;
    const root = workRootForPath(p);
    if (root) counts.set(root, (counts.get(root) || 0) + 1);
  }
  if (counts.size > 0) {
    let best = ''; let bestN = -1;
    for (const [root, n] of counts) if (n > bestN) { best = root; bestN = n; }
    if (best) return roots(best);
  }
  // 2. Workspace path — but ONLY if it resolves to a real git root. This is
  //    where a bare project name ("origin-demo-12") gets rejected instead of
  //    silently becoming the repo identity.
  if (workspacePath) {
    let wsRoot: string | null = null;
    try { wsRoot = getWorkingGitRoot(workspacePath); } catch { wsRoot = null; }
    if (wsRoot) return roots(wsRoot);
  }
  // 3. cwd's git root, then raw fallbacks (preserve prior behaviour for a
  //    genuinely non-git workspace rather than inventing a path).
  //
  //    agy runs a hook with cwd set to the DIRECTORY CONTAINING hooks.json, not
  //    the workspace. For a global install that is ~/.gemini/config — never a
  //    repo. So when the transcript has no absolute file path yet and agy sends
  //    `workspacePaths: []` (it does, on its first steps), the raw-cwd fallback
  //    used to hand back "~/.gemini/config" as the repo identity: the server
  //    rejected it as unregistered and the capture was queued offline against a
  //    path no repo will ever match. Refuse that candidate and report "unknown"
  //    instead — an honest blank the caller can skip on.
  let cwdRoot: string | null = null;
  try { cwdRoot = getWorkingGitRoot(cwd); } catch { cwdRoot = null; }
  const workFallback = cwdRoot || workspacePath || cwd;
  // Guard on the CANONICAL path, not the working one: an agy worktree legally
  // lives under ~/.gemini, and rejecting it here would refuse the very sessions
  // this split exists to capture. Only a candidate whose canonical repo is
  // still inside the agent's config tree is genuinely not a repo.
  const repoFallback = cwdRoot ? getCanonicalRepoPath(cwdRoot) : workFallback;
  if (isAgentConfigPath(repoFallback)) return { repoPath: '', workRoot: '' };
  return { repoPath: repoFallback, workRoot: workFallback };
}

// True for a path inside the agent's own config/state tree (~/.gemini/...).
// Such a path is agy's plumbing, never the user's repo.
function isAgentConfigPath(p: string): boolean {
  if (!p || !path.isAbsolute(p)) return false;
  // Compare RESOLVED paths. process.cwd() hands back a symlink-resolved path
  // while os.homedir() hands back $HOME verbatim, so on macOS (where /var and
  // /tmp are symlinks into /private) the same directory compares as two
  // different ones and the guard silently misses. realpath both sides; fall
  // back to the raw string when a path does not exist.
  const real = (q: string): string => { try { return fs.realpathSync(q); } catch { return q; } };
  const geminiRoot = real(path.join(os.homedir(), '.gemini'));
  const rel = path.relative(geminiRoot, real(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Dual-hook collision guard: is THIS payload from a different agent than the
 * slug the hook was invoked with?
 *
 * Cursor fires Claude-Code-compatible hooks out of ~/.claude/settings.json IN
 * ADDITION to its own ~/.cursor/hooks.json, so one Cursor turn runs BOTH
 * `origin hooks cursor <event>` and `origin hooks claude-code <event>` with the
 * SAME stdin payload ~100ms apart (observed live: one session-start logged
 * agentSlug "cursor" and "claude-code" back-to-back on identical inputKeys).
 * That twin can never resolve the Cursor session state — `sessionMatchesAgent`
 * rejects it on the slug, and claude-code being in STABLE_SESSION_ID_AGENTS
 * forces an exact match on Cursor's PER-TURN-ROTATING session_id, which fails
 * ("no exact match for stable claudeSessionId — new session needed"). So the
 * tool-use events ABORT with "no session state" and Stop mints a WHOLE NEW
 * session tagged agentSlug "claude-code" while carrying a Cursor model
 * ("cursor-grok-4.6-high-fast"). Six of those accumulated in
 * ~/.origin/sessions on the reporting machine. They landed there with `local-`
 * ids only because that machine's session/start calls were falling back — on a
 * healthy connected machine the twin gets a REAL server session and reaches the
 * dashboard as a duplicate turn-for-turn Cursor chat mislabeled "Claude Code".
 *
 * `cursor_version` is the discriminator: Cursor stamps it on every hook payload
 * and Claude Code never sends it. Note this is the OPPOSITE move from the
 * Devin/Windsurf dual-hook fix (retagDevinFromProcess), which RE-TAGS the
 * claude-code fire as devin — correct there because Devin CLI has no separate
 * hook of its own to capture the run. Cursor does: `origin enable cursor` writes
 * ~/.cursor/hooks.json, and that fire already captures the turn correctly, so
 * the claude-code twin is pure duplicate and must be dropped. Re-tagging it
 * instead would risk double-capturing onto the REAL Cursor session (the existing
 * dual-hook dedup keys on prompt_id/turn_id, neither of which Cursor sends).
 *
 * Returns the real agent's slug when a foreign payload is detected, else null.
 */
export function detectForeignHookPayload(
  agentSlug: string | undefined,
  input: Record<string, any> | null | undefined,
): { foreignSlug: string; discriminator: string } | null {
  // Only the Claude-Code hook is hijacked this way (it's the config surface
  // other agents re-implement); never second-guess any other slug.
  if (agentSlug !== 'claude-code' && agentSlug !== 'claude') return null;
  if (!input || typeof input !== 'object') return null;
  if (typeof input.cursor_version === 'string' && input.cursor_version) {
    return { foreignSlug: 'cursor', discriminator: 'cursor_version' };
  }
  return null;
}

export async function hooksCommand(event: string, agentSlug?: string): Promise<void> {
  // Evidence for the Rollout view's machine health: this agent's hooks DO run
  // here, wherever its config lives (machine-health.ts, recordHookFired).
  recordHookFired(agentSlug);
  // FIX 1 — Codex capture hooks must ALWAYS exit 0.
  //
  // Codex reads our stdout for context injection but treats a non-zero exit as
  // a FAILED hook and surfaces a red "SessionStart hook (failed) / hook exited
  // with code 1" on the user's turn — even when the capture actually succeeded
  // and the session reached the dashboard. Capture is best-effort and must
  // never fail or decorate the user's turn with an error.
  //
  // Root cause of the stray non-zero: `program.parse()` (index.ts) runs command
  // actions WITHOUT awaiting them, so any promise rejection escaping this async
  // handler — a late throw after capture completed, a rejected fire-and-forget,
  // or a detached-spawn error — becomes an `unhandledRejection`, which Node
  // (>=15) turns into process exit code 1. Running the command manually with an
  // empty `{}` payload happens to take a code path that never throws, which is
  // why it exits 0 by hand but 1 under a real Codex payload.
  //
  // Neutralize this for CODEX ONLY. Other agents keep exact exit semantics —
  // notably the intentional `process.exit(2)` budget/session-limit blocks, which
  // are gated on BUDGET_BLOCKING_AGENTS (claude-code, gemini, devin) and so never fire
  // for codex anyway. stdout (context injection) is untouched; only the exit
  // code is forced to 0.
  if (agentSlug === 'codex') {
    const forceZero = (why: string) => (err: any) => {
      try {
        debugLog(event, `codex hook: swallowed ${why} — forcing exit 0 (capture is best-effort)`, {
          message: err?.message || String(err),
          stack: err?.stack,
        });
      } catch { /* debug log must never itself break the hook */ }
      process.exitCode = 0;
    };
    // Guard against late/detached rejections that surface AFTER this handler
    // returns (index.ts never awaits us). Without these, Node exits 1.
    process.on('unhandledRejection', forceZero('unhandledRejection'));
    process.on('uncaughtException', forceZero('uncaughtException'));
    try {
      await runHookEvent(event, agentSlug);
    } catch (err: any) {
      forceZero('thrown error')(err);
    }
    process.exitCode = 0;
    return;
  }
  await runHookEvent(event, agentSlug);
}

async function runHookEvent(event: string, agentSlug?: string): Promise<void> {
  debugLog(event, '=== HOOK INVOKED ===', { pid: process.pid, argv: process.argv, cwd: process.cwd() });

  // Claude Code's `Notification` (agent waiting on its human). Handled first
  // and alone: no sqlite, no Devin sync, no hook lock, no state writes — just
  // the forward (short timeout) and the opt-in desktop popup (agent-notify.ts).
  if (event === 'notification') {
    try {
      const input = await readHookInput();
      // Cursor fires the claude-code hooks too; its own hook is the real one.
      if (!detectForeignHookPayload(agentSlug, input)) {
        const r = await handleAgentNotificationHook(input);
        debugLog(event, 'agent notification', r);
      }
    } catch { /* never fail the agent */ }
    debugLog(event, '=== HOOK COMPLETE ===');
    return;
  }

  // Cursor's preToolUse (matcher Shell|Grep): the code map's answer for a
  // searched name, and nothing else. No capture, no session state, no git, no
  // network, so it adds no work beyond the node start. Printing nothing lets
  // Cursor run the tool unchanged; `additional_context` is the field Cursor
  // shows the agent (codemap/cursor-hint.ts).
  if (event === 'code-map-hint') {
    try {
      const input = await readHookInput();
      // Each agent reads the answer from a different field (checked with the
      // real agents): Cursor's preToolUse `additional_context`, Copilot's
      // preToolUse top-level `additionalContext`, Devin's PostToolUse
      // `hookSpecificOutput.additionalContext`.
      let text: string | null = null;
      if (variantAllowsFileCards()) {
        if (agentSlug === 'cursor') {
          text = cursorCodeMapHint(input);
          if (text) process.stdout.write(JSON.stringify({ additional_context: text }));
        } else if (agentSlug === 'copilot') {
          text = copilotCodeMapHint(input);
          if (text) process.stdout.write(JSON.stringify({ additionalContext: text }));
        } else if (agentSlug === 'devin') {
          text = devinCodeMapHint(input, process.env.DEVIN_PROJECT_DIR || process.cwd());
          if (text) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }));
        }
      }
      debugLog(event, text ? 'code map hint injected' : 'no hint', { tool: input?.tool_name ?? input?.toolName });
    } catch { /* never fail the agent */ }
    debugLog(event, '=== HOOK COMPLETE ===');
    return;
  }

  // agy's PreInvocation (before the model's next step): hand over the code map
  // answers its PreToolUse queued, as one ephemeralMessage. agy parses the
  // reply as ONE JSON object, so it is always written, `{}` when there is
  // nothing, and nothing else ever reaches stdout (codemap/agy-hint.ts).
  if (agentSlug === 'antigravity' && event === 'pre-invocation') {
    let out = '{}';
    try {
      out = agyPreInvocationOutput(await readHookInput());
      debugLog(event, out === '{}' ? 'no hint' : 'code map hint delivered');
    } catch { /* still answer agy */ }
    process.stdout.write(out + '\n');
    debugLog(event, '=== HOOK COMPLETE ===');
    return;
  }

  // Select the SQLite backend once (sqlite3 CLI on mac/linux, in-process
  // sql.js on native Windows) so the synchronous Cursor/Codex model readers
  // downstream have a backend ready. Cheap + idempotent; a failure just leaves
  // model detection degraded, exactly as on a Windows box without sqlite3.
  await ensureSqlite();

  // Opportunistic Devin Desktop sync. Desktop fires no hooks, so we piggyback
  // on any Origin hook to push its (metadata-only) sessions to the dashboard.
  // Internally throttled to once per 5 min and a no-op when Devin Desktop isn't
  // installed, so this adds latency to at most one hook every few minutes.
  try { await maybeSyncDevinDesktop(); } catch { /* best-effort */ }

  // Internal: the detached agy transcript watcher. Reads its target from env,
  // not stdin, so handle it before readStdin() (which would otherwise block).
  if (agentSlug === 'antigravity' && event === '__watch') {
    await runAgyWatcher();
    return;
  }
  // Internal: agy's detached session-start stand-in (notes sync + rules-file
  // refresh). Same reason as above — env-driven, so it must not fall through to
  // readStdin(), which would block forever on a detached process with no stdin.
  if (agentSlug === 'antigravity' && event === '__refresh-context') {
    await runAgyContextRefresh();
    return;
  }

  // Self-heal duplicate registrations. Each agent has its own dedupe strategy:
  //   claude-code  — layered .claude/settings.json across user / project /
  //                  worktree layers (Claude merges all of them)
  //   cursor       — flat .cursor/hooks.json at user vs project level
  //   windsurf     — flat .windsurf/hooks.json at user vs project level
  //   gemini/codex — their settings files don't layer the same way; the
  //                  installer already dedupes on write, so skip here.
  // All paths are cheap (2-3 stat calls + maybe one read) and only write
  // when a duplicate actually exists.
  if (agentSlug === 'claude-code') {
    try { dedupeOriginHookLayers(event); } catch (err: any) {
      debugLog(event, 'dedupe check failed (non-fatal)', { message: err?.message });
    }
  } else if (agentSlug === 'cursor') {
    try { dedupeAgentFlatHooks(event, '.cursor', 'cursor'); } catch (err: any) {
      debugLog(event, 'cursor dedupe check failed (non-fatal)', { message: err?.message });
    }
  }
  // devin — .devin/hooks.v1.json (Claude-Code shape, not the flat Cascade
  // format dedupeAgentFlatHooks expects); the installer dedupes on write, so
  // no self-heal branch here.

  const input = await readHookInput();

  // ── Dual-hook collision guard ───────────────────────────────────────────
  // Bail BEFORE any handler runs (and before the queue drains below touch the
  // network) when this claude-code invocation is really another agent's turn
  // arriving through ~/.claude/settings.json. The agent's own hook captures it.
  const foreign = detectForeignHookPayload(agentSlug, input);
  if (foreign) {
    debugLog(event, `ABORT: ${foreign.foreignSlug} payload on the ${agentSlug} hook (dual-hook collision)`, {
      discriminator: foreign.discriminator,
      sessionId: input.session_id,
      model: input.model,
      cwd: process.cwd(),
    });
    debugLog(event, '=== HOOK COMPLETE ===');
    return;
  }

  // The Copilot CLI delivers its hook payload in camelCase (sessionId,
  // transcriptPath, stopReason); the rest of this pipeline is Claude-Code-shaped
  // and reads snake_case. Normalize the fields we depend on so session identity
  // and transcript discovery work without special-casing every read site.
  // (prompt / cwd share the same name across both.)
  if (agentSlug === 'copilot') {
    if (input.session_id == null && input.sessionId != null) input.session_id = input.sessionId;
    if (input.transcript_path == null && input.transcriptPath != null) input.transcript_path = input.transcriptPath;
    if (input.stop_reason == null && input.stopReason != null) input.stop_reason = input.stopReason;
    // Copilot wraps the user's prompt in its own envelope blocks — a
    // <copilot_tauri_workspace>/<copilot_working_context>/<copilot_artifacts>/
    // <branch_rename_request> preamble on the FIRST prompt of a Desktop chat,
    // <system_notification> reminders ("call rename_session") on later ones.
    // Strip them all: what we store has to equal the transcript's clean text,
    // or reconcilePromptHistory() loses the overlap and starts concatenating
    // the whole history onto itself every turn. See stripCopilotEnvelopes().
    if (typeof input.prompt === 'string') {
      input.prompt = stripCopilotEnvelopes(input.prompt);
    }
    // Log the transcript shape (path + head) so we can wire Copilot response/tool
    // capture to its actual on-disk format (undocumented — needs a real sample).
    let transcriptInfo: Record<string, any> = { path: input.transcript_path || null };
    try {
      if (input.transcript_path && fs.existsSync(input.transcript_path)) {
        transcriptInfo = { path: input.transcript_path, exists: true, head: fs.readFileSync(input.transcript_path, 'utf-8').slice(0, 500) };
      } else {
        transcriptInfo.exists = false;
      }
    } catch (err: any) { transcriptInfo.err = err?.message; }
    debugLog(event, 'copilot payload', { keys: Object.keys(input), hasSession: !!input.session_id, hasPrompt: !!input.prompt, transcript: transcriptInfo });
    // The desktop app's chat-naming side session is not the user's work.
    if (skipCopilotTitleSessionHook(input)) {
      debugLog(event, 'SKIP: copilot chat-naming session', { sessionId: input.session_id });
      debugLog(event, '=== HOOK COMPLETE ===');
      return;
    }
    // A sub-agent's hooks, re-emitted on the parent: its work is already in
    // the parent's events.jsonl.
    if (isCopilotSubagentHook(input)) {
      debugLog(event, 'SKIP: copilot sub-agent hook', { sessionId: input.session_id, transcript: input.transcript_path || null });
      debugLog(event, '=== HOOK COMPLETE ===');
      return;
    }
  }

  if (skipManuallyEndedHook(event, input, agentSlug)) {
    debugLog(event, 'capture explicitly ended; waiting for a new user prompt');
    return;
  }

  // Antigravity (agy) has its own event set + payload shape — handle it on a
  // dedicated path instead of the SessionStart-based handlers below.
  if (agentSlug === 'antigravity') {
    await handleAntigravity(event, input);
    debugLog(event, '=== HOOK COMPLETE ===');
    return;
  }

  // Replay any capture uploads a previous hook failed to deliver (API down,
  // deploy window, offline). Fire-and-forget and only on the slow lifecycle
  // events — pre-tool-use/user-prompt-submit stay latency-clean.
  if (event === 'session-start' || event === 'stop' || event === 'session-end') {
    drainQueueFromHook((e, m, d) => debugLog(e, m, d)).catch(() => {});
  }

  // Devin writes its ATIF transcript only when a CONVERSATION ends, so a turn's
  // response / real tokens / tool count usually aren't readable at its own Stop.
  // Those turns queue themselves; drain here — by now the conversation that
  // produced them has ended and its transcript exists on disk. Deliberately NOT
  // gated on agentSlug: Devin fires the claude-code hooks, and a queue that is
  // empty (the common case, and every non-Devin user) costs one failed readdir.
  if (event === 'session-start' || event === 'stop' || event === 'session-end') {
    try {
      const res = await drainDevinBackfills(
        (id, data) => api.updateSession(id, data),
        { log: (m, d) => debugLog(event, m, d) },
      );
      if (res.patched > 0 || res.expired > 0) {
        debugLog(event, 'devin backfill drain', res);
      }
    } catch { /* never break the hook */ }
  }

  await withClaudeHookLock(agentSlug, event, input.session_id, async () => {
    switch (event) {
      case 'session-start':
        await handleSessionStart(input, agentSlug);
        break;
      case 'user-prompt-submit':
        // Copilot ONLY: it blocks the user's prompt until this hook exits, and the
        // capture path below takes 6-14s — so run it detached and return instantly
        // (the child re-enters here with ORIGIN_HOOK_BG=1 and runs it inline). Any
        // spawn failure falls through to the normal synchronous path. Every other
        // agent is unaffected.
        if (agentSlug === 'copilot' && process.env.ORIGIN_HOOK_BG !== '1') {
          try {
            // The journal boundary cannot wait for the background process: that
            // one takes 6-14s to reach its mark, and Copilot starts writing the
            // moment this hook returns. A write landing before the mark belongs
            // to the PREVIOUS turn's span. Mint the id and mark it here — cheap,
            // no network — and the background handler adopts the id it finds.
            preMarkTurnForBackgroundSubmit(agentSlug, input);
            spawnBackgroundHook(agentSlug, event, input);
            debugLog(event, 'copilot: dispatched to background (non-blocking)');
            break;
          } catch (err: any) {
            debugLog(event, 'copilot background dispatch failed — running inline', { message: err?.message });
          }
        }
        await handleUserPromptSubmit(input, agentSlug);
        break;
      case 'stop':
        await handleStop(input, agentSlug);
        break;
      case 'session-end':
        await handleSessionEnd(input, agentSlug);
        break;
      case 'pre-tool-use':
        await handlePreToolUse(input, agentSlug);
        break;
      case 'post-tool-use':
        await handlePostToolUse(input, agentSlug);
        break;
      case 'post-tool-use-failure':
        await handlePostToolUseFailure(input, agentSlug);
        break;
      case 'after-file-edit':
        await handleAfterFileEdit(input, agentSlug);
        break;
      default:
        debugLog(event, 'unknown event');
        process.stderr.write(`[origin] unknown hook event: ${event}\n`);
    }
  });

  debugLog(event, '=== HOOK COMPLETE ===');
}
