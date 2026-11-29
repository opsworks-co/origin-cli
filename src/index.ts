#!/usr/bin/env node
import { Command, Help, Option } from 'commander';
import { BUILD_INFO } from './build-info.js';
import { readFileSync, writeSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

// Every command module loads on first use, not at startup. Claude Code runs
// `origin hooks …` twice per tool call (PreToolUse + PostToolUse), and statically
// importing ~90 command modules to dispatch one of them was most of the cost of
// each invocation. `lazy` keeps the call sites below unchanged: each name is a
// stand-in that imports its module and forwards the call.
type AnyFn = (...args: any[]) => any;
function lazy<M, K extends keyof M>(load: () => Promise<M>, name: K) {
  return async function (this: unknown, ...args: any[]): Promise<any> {
    return ((await load())[name] as unknown as AnyFn).apply(this, args);
  };
}
const loginCommand = lazy(() => import('./commands/login.js'), 'loginCommand');
const statusCommand = lazy(() => import('./commands/status.js'), 'statusCommand');
const policiesCommand = lazy(() => import('./commands/policies.js'), 'policiesCommand');
const syncCommand = lazy(() => import('./commands/sync.js'), 'syncCommand');
const codexWatchCommand = lazy(() => import('./codex-watch.js'), 'codexWatchCommand');
const ensureCodexWatchRunning = lazy(() => import('./codex-watch.js'), 'ensureCodexWatchRunning');
const transcriptWatchCommand = lazy(() => import('./transcript-watch.js'), 'transcriptWatchCommand');
const ensureTranscriptWatchRunning = lazy(() => import('./transcript-watch.js'), 'ensureTranscriptWatchRunning');
const whoamiCommand = lazy(() => import('./commands/whoami.js'), 'whoamiCommand');
const sessionsCommand = lazy(() => import('./commands/sessions.js'), 'sessionsCommand');
const sessionDetailCommand = lazy(() => import('./commands/sessions.js'), 'sessionDetailCommand');
const sessionEndCommand = lazy(() => import('./commands/sessions.js'), 'sessionEndCommand');
const sessionCleanCommand = lazy(() => import('./commands/sessions.js'), 'sessionCleanCommand');
const sessionsSyncCommand = lazy(() => import('./commands/sessions.js'), 'sessionsSyncCommand');
const sessionsImportCommand = lazy(() => import('./commands/sessions.js'), 'sessionsImportCommand');
const sessionsForgetCommand = lazy(() => import('./commands/sessions.js'), 'sessionsForgetCommand');
const reviewCommand = lazy(() => import('./commands/review.js'), 'reviewCommand');
const reviewPRCommand = lazy(() => import('./commands/review-pr.js'), 'reviewPRCommand');
const intentReviewCommand = lazy(() => import('./commands/intent-review.js'), 'intentReviewCommand');
const preReviewCommand = lazy(() => import('./commands/pre-review.js'), 'preReviewCommand');
const agentsCommand = lazy(() => import('./commands/agents.js'), 'agentsCommand');
const agentCreateCommand = lazy(() => import('./commands/agents.js'), 'agentCreateCommand');
const agentsCheckAction = lazy(() => import('./commands/agent-setup.js'), 'agentsCheckAction');
const agentsLoginAction = lazy(() => import('./commands/agent-setup.js'), 'agentsLoginAction');
const reposCommand = lazy(() => import('./commands/repos.js'), 'reposCommand');
const repoAddCommand = lazy(() => import('./commands/repos.js'), 'repoAddCommand');
const auditCommand = lazy(() => import('./commands/audit.js'), 'auditCommand');
const statsCommand = lazy(() => import('./commands/stats.js'), 'statsCommand');
const recapCommand = lazy(() => import('./commands/recap.js'), 'recapCommand');
const xrayCommand = lazy(() => import('./commands/xray.js'), 'xrayCommand');
const enableCommand = lazy(() => import('./commands/enable.js'), 'enableCommand');
const disableCommand = lazy(() => import('./commands/disable.js'), 'disableCommand');
const enableCloudCommand = lazy(() => import('./cloud-session.js'), 'enableCloudCommand');
const cloudBootstrapCommand = lazy(() => import('./cloud-session.js'), 'cloudBootstrapCommand');
const benchmarkBakeoffCreateCommand = lazy(() => import('./commands/benchmark-bakeoff.js'), 'benchmarkBakeoffCreateCommand');
const benchmarkRunnerCommand = lazy(() => import('./commands/benchmark-runner.js'), 'benchmarkRunnerCommand');
const benchmarkKeyCommand = lazy(() => import('./commands/benchmark-runner.js'), 'benchmarkKeyCommand');
const benchmarkSyncCommand = lazy(() => import('./commands/benchmark.js'), 'benchmarkSyncCommand');
const benchmarkReplayCommand = lazy(() => import('./commands/benchmark-replay.js'), 'benchmarkReplayCommand');
const benchmarkReplaySyncCommand = lazy(() => import('./commands/benchmark-replay.js'), 'benchmarkReplaySyncCommand');
const mcpServeCommand = lazy(() => import('./commands/mcp.js'), 'mcpServeCommand');
const mcpInstallCommand = lazy(() => import('./commands/mcp-install.js'), 'mcpInstallCommand');
const mcpStatusCommand = lazy(() => import('./commands/mcp-install.js'), 'mcpStatusCommand');
const linkCommand = lazy(() => import('./commands/link.js'), 'linkCommand');
const hooksCommand = lazy(() => import('./commands/hooks.js'), 'hooksCommand');
const handlePostCommit = lazy(() => import('./commands/hooks.js'), 'handlePostCommit');
const handleGitPostCheckout = lazy(() => import('./commands/hooks.js'), 'handleGitPostCheckout');
const handleGitPostMerge = lazy(() => import('./commands/hooks.js'), 'handleGitPostMerge');
const handlePrePush = lazy(() => import('./commands/hooks.js'), 'handlePrePush');
const handlePreCommit = lazy(() => import('./commands/hooks.js'), 'handlePreCommit');
const handleCommitMsg = lazy(() => import('./commands/hooks.js'), 'handleCommitMsg');
const handlePrepareCommitMsg = lazy(() => import('./commands/hooks.js'), 'handlePrepareCommitMsg');
const handleHistorySync = lazy(() => import('./commands/hooks.js'), 'handleHistorySync');
const handleMemoryBriefBackfill = lazy(() => import('./commands/hooks.js'), 'handleMemoryBriefBackfill');
const explainCommand = lazy(() => import('./commands/explain.js'), 'explainCommand');
const askCommand = lazy(() => import('./commands/ask.js'), 'askCommand');
const promptsCommand = lazy(() => import('./commands/prompts.js'), 'promptsCommand');
const whyCommand = lazy(() => import('./commands/why.js'), 'whyCommand');
const devinSessionsCommand = lazy(() => import('./commands/devin.js'), 'devinSessionsCommand');
const devinSyncCommand = lazy(() => import('./commands/devin.js'), 'devinSyncCommand');
const chatCommand = lazy(() => import('./commands/chat.js'), 'chatCommand');
const webCommand = lazy(() => import('./commands/web.js'), 'webCommand');
const doctorCommand = lazy(() => import('./commands/doctor.js'), 'doctorCommand');
const verifyCaptureCommand = lazy(() => import('./commands/verify-capture.js'), 'verifyCaptureCommand');
const resetCommand = lazy(() => import('./commands/reset.js'), 'resetCommand');
const cleanCommand = lazy(() => import('./commands/clean.js'), 'cleanCommand');
const configGetCommand = lazy(() => import('./commands/config-cmd.js'), 'configGetCommand');
const configSetCommand = lazy(() => import('./commands/config-cmd.js'), 'configSetCommand');
const configListCommand = lazy(() => import('./commands/config-cmd.js'), 'configListCommand');
const resumeCommand = lazy(() => import('./commands/resume.js'), 'resumeCommand');
const shareCommand = lazy(() => import('./commands/share.js'), 'shareCommand');
const blameCommand = lazy(() => import('./commands/blame.js'), 'blameCommand');
const scrubNotesCommand = lazy(() => import('./commands/scrub-notes.js'), 'scrubNotesCommand');
const notesScrubCommand = lazy(() => import('./commands/scrub-notes.js'), 'notesScrubCommand');
const pushMetadataCommand = lazy(() => import('./commands/push-metadata.js'), 'pushMetadataCommand');
const notesRepairCommand = lazy(() => import('./commands/notes-repair.js'), 'notesRepairCommand');
const commitCommand = lazy(() => import('./commands/commit.js'), 'commitCommand');
const diffCommand = lazy(() => import('./commands/diff.js'), 'diffCommand');
const searchCommand = lazy(() => import('./commands/search.js'), 'searchCommand');
const searchHistoryCommand = lazy(() => import('./commands/search-history.js'), 'searchHistoryCommand');
const rewindCommand = lazy(() => import('./commands/rewind.js'), 'rewindCommand');
const trailCommand = lazy(() => import('./commands/trail.js'), 'trailCommand');
const trailListCommand = lazy(() => import('./commands/trail.js'), 'trailListCommand');
const trailCreateCommand = lazy(() => import('./commands/trail.js'), 'trailCreateCommand');
const trailUpdateCommand = lazy(() => import('./commands/trail.js'), 'trailUpdateCommand');
const trailAssignCommand = lazy(() => import('./commands/trail.js'), 'trailAssignCommand');
const trailLabelCommand = lazy(() => import('./commands/trail.js'), 'trailLabelCommand');
const ciCheckCommand = lazy(() => import('./commands/ci.js'), 'ciCheckCommand');
const ciSquashMergeCommand = lazy(() => import('./commands/ci.js'), 'ciSquashMergeCommand');
const ciGenerateWorkflowCommand = lazy(() => import('./commands/ci.js'), 'ciGenerateWorkflowCommand');
const ciSessionCheckCommand = lazy(() => import('./commands/ci.js'), 'ciSessionCheckCommand');
const pluginListCommand = lazy(() => import('./commands/plugin.js'), 'pluginListCommand');
const pluginInstallCommand = lazy(() => import('./commands/plugin.js'), 'pluginInstallCommand');
const pluginRemoveCommand = lazy(() => import('./commands/plugin.js'), 'pluginRemoveCommand');
const upgradeCommand = lazy(() => import('./commands/upgrade.js'), 'upgradeCommand');
const analyzeCommand = lazy(() => import('./commands/analyze.js'), 'analyzeCommand');
const handoffShowCommand = lazy(() => import('./commands/handoff.js'), 'handoffShowCommand');
const handoffClearCommand = lazy(() => import('./commands/handoff.js'), 'handoffClearCommand');
const memoryShowCommand = lazy(() => import('./commands/memory.js'), 'memoryShowCommand');
const memoryClearCommand = lazy(() => import('./commands/memory.js'), 'memoryClearCommand');
const briefCommand = lazy(() => import('./commands/repo-brief.js'), 'briefCommand');
const mapOverviewCommand = lazy(() => import('./commands/map.js'), 'mapOverviewCommand');
const mapFindCommand = lazy(() => import('./commands/map.js'), 'mapFindCommand');
const mapShowCommand = lazy(() => import('./commands/map.js'), 'mapShowCommand');
const mapBuildCommand = lazy(() => import('./commands/map.js'), 'mapBuildCommand');
const mapUploadCommand = lazy(() => import('./commands/map.js'), 'mapUploadCommand');
const todoListCommand = lazy(() => import('./commands/todo.js'), 'todoListCommand');
const todoDoneCommand = lazy(() => import('./commands/todo.js'), 'todoDoneCommand');
const todoShowCommand = lazy(() => import('./commands/todo.js'), 'todoShowCommand');
const todoAddCommand = lazy(() => import('./commands/todo.js'), 'todoAddCommand');
const todoRemoveCommand = lazy(() => import('./commands/todo.js'), 'todoRemoveCommand');
const explainCompareCommand = lazy(() => import('./commands/explain.js'), 'explainCompareCommand');
const dbImportCommand = lazy(() => import('./commands/db.js'), 'dbImportCommand');
const dbStatsCommand = lazy(() => import('./commands/db.js'), 'dbStatsCommand');
const proxyInstallCommand = lazy(() => import('./commands/proxy.js'), 'proxyInstallCommand');
const proxyUninstallCommand = lazy(() => import('./commands/proxy.js'), 'proxyUninstallCommand');
const proxyStatusCommand = lazy(() => import('./commands/proxy.js'), 'proxyStatusCommand');
const verifyCommand = lazy(() => import('./commands/verify.js'), 'verifyCommand');
const verifyInstallCommand = lazy(() => import('./commands/verify-install.js'), 'verifyInstallCommand');
const repairHooksCommand = lazy(() => import('./commands/repair-hooks.js'), 'repairHooksCommand');

/**
 * OR-51/OR-71: install or remove the Mercurial `commit`, `txnclose` and `post-graft` hooks when the current
 * directory is in a Mercurial repository (not Git). True when it was one.
 */
async function syncHgHook(action: 'install' | 'remove'): Promise<boolean> {
  try {
    const hg = await import('./hg-attribution.js');
    const root = hg.findHgRoot(process.cwd());
    if (!root) return false;
    const changed = action === 'install' ? hg.installHgHook(root, hg.originCommandForHook()) : hg.removeHgHook(root);
    console.log(`  Mercurial hooks ${action === 'install' ? 'installed in' : 'removed from'} ${root}/.hg/hgrc${changed ? '' : ' (no change)'}`);
    return true;
  } catch (err: any) {
    console.error(`  Could not update the Mercurial hooks: ${err?.message ?? err}`);
    return true;
  }
}
const ignoreListCommand = lazy(() => import('./commands/ignore.js'), 'ignoreListCommand');
const ignoreAddCommand = lazy(() => import('./commands/ignore.js'), 'ignoreAddCommand');
const ignoreRemoveCommand = lazy(() => import('./commands/ignore.js'), 'ignoreRemoveCommand');
const ignoreTestCommand = lazy(() => import('./commands/ignore.js'), 'ignoreTestCommand');
const ignoreRepoListCommand = lazy(() => import('./commands/ignore.js'), 'ignoreRepoListCommand');
const ignoreRepoAddCommand = lazy(() => import('./commands/ignore.js'), 'ignoreRepoAddCommand');
const ignoreRepoRemoveCommand = lazy(() => import('./commands/ignore.js'), 'ignoreRepoRemoveCommand');
const exportCommand = lazy(() => import('./commands/export.js'), 'exportCommand');
const compareCommand = lazy(() => import('./commands/compare.js'), 'compareCommand');
const reworkCommand = lazy(() => import('./commands/rework.js'), 'reworkCommand');
const reportCommand = lazy(() => import('./commands/report.js'), 'reportCommand');
const logCommand = lazy(() => import('./commands/log.js'), 'logCommand');
const showCommand = lazy(() => import('./commands/show.js'), 'showCommand');
const attachCommand = lazy(() => import('./commands/attach.js'), 'attachCommand');
const recaptureCommand = lazy(() => import('./commands/recapture.js'), 'recaptureCommand');
const repairMergesCommand = lazy(() => import('./commands/repair-merges.js'), 'repairMergesCommand');
const backfillCommand = lazy(() => import('./commands/backfill.js'), 'backfillCommand');
const snapshotSaveCommand = lazy(() => import('./commands/snapshot.js'), 'snapshotSaveCommand');
const snapshotListCommand = lazy(() => import('./commands/snapshot.js'), 'snapshotListCommand');
const snapshotRestoreCommand = lazy(() => import('./commands/snapshot.js'), 'snapshotRestoreCommand');
const snapshotCleanCommand = lazy(() => import('./commands/snapshot.js'), 'snapshotCleanCommand');
const revertPromptCommand = lazy(() => import('./commands/revert-prompt.js'), 'revertPromptCommand');
const promptStatusCommand = lazy(() => import('./commands/prompt-status.js'), 'promptStatusCommand');
const shellPromptCommand = lazy(() => import('./commands/shell-prompt.js'), 'shellPromptCommand');
const issueCreateCommand = lazy(() => import('./commands/issue.js'), 'issueCreateCommand');
const issueListCommand = lazy(() => import('./commands/issue.js'), 'issueListCommand');
const issueShowCommand = lazy(() => import('./commands/issue.js'), 'issueShowCommand');
const issueUpdateCommand = lazy(() => import('./commands/issue.js'), 'issueUpdateCommand');
const issueCloseCommand = lazy(() => import('./commands/issue.js'), 'issueCloseCommand');
const issueReadyCommand = lazy(() => import('./commands/issue.js'), 'issueReadyCommand');
const issueBlockedCommand = lazy(() => import('./commands/issue.js'), 'issueBlockedCommand');
const issueDepAddCommand = lazy(() => import('./commands/issue.js'), 'issueDepAddCommand');
const issueDepRemoveCommand = lazy(() => import('./commands/issue.js'), 'issueDepRemoveCommand');
const issueDepTreeCommand = lazy(() => import('./commands/issue.js'), 'issueDepTreeCommand');
const issueLinkCommand = lazy(() => import('./commands/issue.js'), 'issueLinkCommand');
const issueStartAction = lazy(() => import('./commands/issue-start.js'), 'issueStartAction');
const issueRunsAction = lazy(() => import('./commands/issue-start.js'), 'issueRunsAction');
const issueAnswerAction = lazy(() => import('./commands/issue-start.js'), 'issueAnswerAction');
const issueRaceAction = lazy(() => import('./commands/issue-race.js'), 'issueRaceAction');
const issueRunEpicAction = lazy(() => import('./commands/issue-run-epic.js'), 'issueRunEpicAction');
const issueCloudAction = lazy(() => import('./commands/issue-cloud.js'), 'issueCloudAction');
const replayTasksAction = lazy(() => import('./commands/issue-replay-tasks.js'), 'replayTasksAction');
const runEndedAction = lazy(() => import('./headless-run-end.js'), 'runEndedAction');
const runSuperviseAction = lazy(() => import('./background-supervisor.js'), 'runSuperviseAction');
const urlHandlerAction = lazy(() => import('./commands/url-handler.js'), 'urlHandlerAction');
const openUrlAction = lazy(() => import('./commands/url-handler.js'), 'openUrlAction');
const reviewRunAction = lazy(() => import('./commands/review-run.js'), 'reviewRunAction');
const reviewRunnerAction = lazy(() => import('./commands/review-runner.js'), 'reviewRunnerAction');
const orchestratorScopeAction = lazy(() => import('./commands/orchestrator-scope.js'), 'orchestratorScopeAction');
const orchestratorScopesAction = lazy(() => import('./commands/orchestrator-scope.js'), 'orchestratorScopesAction');
const orchestratorApproveAction = lazy(() => import('./commands/orchestrator-scope.js'), 'orchestratorApproveAction');
const orchestratorDiscardAction = lazy(() => import('./commands/orchestrator-scope.js'), 'orchestratorDiscardAction');
const orchestratorSplitAction = lazy(() => import('./commands/orchestrator-scope.js'), 'orchestratorSplitAction');
const checkForUpdate = lazy(() => import('./version-check.js'), 'checkForUpdate');

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));

// Install a global sanitizer so every console.error / console.warn goes
// through secret-redaction and home-directory collapsing before hitting
// the user's terminal or shell history.
import { installGlobalConsoleSanitizer } from './error-sanitize.js';
installGlobalConsoleSanitizer();

const program = new Command();

// `--version` prints the package version. `--version --verbose` (or the
// dedicated `version` subcommand below) additionally prints the git SHA and
// build timestamp captured at build time. This is the only reliable way to
// answer "what exactly is this binary?" after the fact.
const verboseRequested = process.argv.includes('--verbose');
const versionString = verboseRequested
  ? `${pkg.version} (${BUILD_INFO.gitShortSha}${BUILD_INFO.gitDirty ? '-dirty' : ''}, built ${BUILD_INFO.builtAt})`
  : pkg.version;

program
  .name('origin')
  .description('Origin — AI Coding Agent Governance CLI')
  .version(versionString);

program.command('version')
  .description('Show CLI version and build provenance')
  .option('--verbose', 'Include git SHA, branch, and build timestamp')
  .option('--json', 'Output as JSON')
  .action((opts: { verbose?: boolean; json?: boolean }) => {
    if (opts.json) {
      const { version: _bv, ...rest } = BUILD_INFO;
      console.log(JSON.stringify({ version: pkg.version, ...rest }, null, 2));
      return;
    }
    console.log(`origin ${pkg.version}`);
    if (opts.verbose) {
      console.log(`  git:    ${BUILD_INFO.gitSha}${BUILD_INFO.gitDirty ? ' (dirty)' : ''}`);
      console.log(`  branch: ${BUILD_INFO.gitBranch}`);
      console.log(`  built:  ${BUILD_INFO.builtAt}`);
    }
  });

// ─── Setup ────────────────────────────────────────────────────────────────

program.command('login')
  .description('Login to Origin')
  .option('--key <apiKey>', 'API key (skip interactive prompt)')
  .option('--token <installToken>', 'One-time install token from the dashboard (used by the one-line installer)')
  .option('--url <apiUrl>', 'API URL (default: https://getorigin.io)')
  .option('--profile <name>', 'Save as named profile (default: auto-detect "dev" or "team")')
  .option('--browser', 'Force browser device-code flow (used by auto-relogin)')
  .action(loginCommand);
program.command('enable')
  .description('Register this machine + install Origin git hooks (defaults to machine-wide so every repo is tracked)')
  .option('-a, --agent <agent>', 'Agent to enable (claude-code, cursor, gemini, devin, aider). Auto-detects if omitted.')
  .option('--local', 'Install hooks for the current repo only (default: machine-wide)')
  .option('--standalone', 'Force standalone mode (skip API, even when logged in)')
  .option('-g, --global', 'Deprecated — global is now the default; flag kept for back-compat (no-op)')
  .option('-l, --link <slug>', 'Link this repo to an Origin agent by slug (writes .origin.json)')
  .option('-s, --agent-slug <slug>', 'Override agent slug for this tool (e.g. cursor-frontend). Saved to config.')
  .option('--no-chain', 'Replace existing hooks instead of chaining')
  .option('--no-mcp', 'Skip registering the MCP server with detected agents')
  .option('--cloud', 'Add hooks to this repo so Claude Code cloud sessions are captured (commit them; they do nothing locally)')
  .option('--api-url <url>', 'With --cloud: the Origin server cloud sessions report to (default: your login\'s)')
  .action(async (opts: any) => {
    if (opts.cloud) return enableCloudCommand({ apiUrl: opts.apiUrl });
    if (opts.local) {
      // OR-51: `--local` in a Mercurial repository installs only its hg hook;
      // the Git enable would stop at "Not inside a git repository".
      const { findHgRoot } = await import('./hg-attribution.js');
      if (findHgRoot(process.cwd())) { await syncHgHook('install'); return; }
    }
    await enableCommand(opts);
    await syncHgHook('install');
  });
program.command('statusline')
  .description('Claude Code status line that saves plan limits (5-hour / weekly use) for the dashboard; set up by enable, runs your own status line after')
  .option('--install', 'Make Claude Code run this as its status line again after --uninstall (keeps your current one)')
  .option('--uninstall', 'Put your previous status line back, and keep enable/upgrade from setting it again')
  .action(async (opts: { install?: boolean; uninstall?: boolean }) => {
    const m = await import('./commands/statusline.js');
    if (opts.install) await m.installStatusLine();
    else if (opts.uninstall) m.uninstallStatusLine();
    else m.statuslineCommand();
  });
program.command('git-credential', { hidden: true })
  .description('Internal: git credential helper for Origin-hosted repos (installed by login and enable)')
  .argument('<action>', 'get, store or erase')
  .action(async (action: string) => {
    const m = await import('./commands/git-credential.js');
    await m.gitCredentialCommand(action);
    // A stalled socket must not keep git waiting: leave once stdout is flushed.
    process.stdout.write('', () => process.exit(0));
  });
program.command('runner-git-credential', { hidden: true })
  .description("Internal: git credential helper for a runner's checkouts (written into a clone by runner setup)")
  .argument('<action>', 'get, store or erase')
  .action(async (action: string) => {
    const m = await import('./runner-git-access.js');
    let stdin = '';
    if (action === 'get') { try { stdin = (await import('fs')).readFileSync(0, 'utf-8'); } catch { stdin = ''; } }
    await m.runnerGitCredential(action, {
      stdin,
      out: (s) => process.stdout.write(s),
      token: async (repo, host) => {
        const { api } = await import('./api.js');
        const r = await api.runnerGitToken(repo, host);
        if (typeof r?.token !== 'string' || !r.token) return null;
        return host ? { token: r.token, username: typeof r.username === 'string' ? r.username : undefined } : r.token;
      },
    });
    // A stalled socket must not keep git waiting: leave once stdout is flushed.
    process.stdout.write('', () => process.exit(0));
  });
program.command('cloud')
  .description('Internal: Claude Code cloud session support')
  .command('bootstrap')
  .description('Set up a cloud VM for capture: key, git hooks, notes (run by .claude/hooks/origin-cloud.sh)')
  .option('--api-url <url>', 'Origin server (default: $ORIGIN_API_URL or https://getorigin.io)')
  .action((opts: { apiUrl?: string }) => cloudBootstrapCommand(opts));
const benchmark = program.command('benchmark')
  .description('Agent benchmarking helpers');
benchmark.command('bakeoff')
  .description('Set up a bake-off: run the same prompt through N agents in isolated worktrees')
  .option('--prompt <text>', 'The task prompt every agent gets (omit when using --id)')
  .option('--agents <slugs>', 'Comma-separated agent slugs (e.g. claude-code,codex,cursor) (omit when using --id)')
  .option('--id <shortId>', 'Run an EXISTING bake-off created in the web UI (getorigin.io/benchmarks/bakeoffs) — sets up its worktrees instead of creating a new one')
  .option('--title <text>', 'Optional bake-off title')
  .option('--run', 'Drive each agent headless in its worktree automatically (autonomous edits + commits, sandboxed to each worktree)')
  .action((opts: { prompt?: string; agents?: string; id?: string; title?: string; run?: boolean }) => benchmarkBakeoffCreateCommand(opts));
benchmark.command('runner')
  .description('Run queued/scheduled bake-offs for this repo — polls Origin and drives the agents locally')
  .option('--once', 'Drain one queued bake-off then exit (for cron/CI) instead of polling forever')
  .option('--interval <seconds>', 'Poll interval when idle (default 15)')
  .action((opts: { once?: boolean; interval?: string }) => benchmarkRunnerCommand(opts));
benchmark.command('replay')
  .description('Replay past tasks under different context variants (none, baseline, file-cards, search) and grade each by the task commit\'s own tests')
  .requiredOption('--tasks <file>', 'JSON task file: { repo?, tasks: [{ id, commit, prompt, tests, testCommand, setupCommand? }] }')
  .option('--variants <list>', 'Comma-separated context variants: none, baseline, file-cards, search (default none,baseline,file-cards)')
  .option('--repeats <n>', 'Runs per task and variant (default 2)')
  .option('--model <model>', 'Model passed to the agent')
  .option('--only <ids>', 'Comma-separated task ids to run')
  .option('--validate', 'Check each task instead: its tests must fail on the parent and pass on the commit. Runs no agent')
  .option('--keep', 'Keep each arm\'s working copy after grading')
  .option('--timeout-min <n>', 'Per-arm agent timeout in minutes (default 30)')
  .action((opts) => benchmarkReplayCommand(opts));
benchmark.command('replay-tasks')
  .description('Turn closed issues whose PR merged into a replay task file: the merge commit is the answer, the issue is the prompt, the tests it added or changed grade each run')
  .option('--issues <ids>', 'Comma-separated issue ids (default: every closed issue with a merged PR)')
  .option('--out <file>', 'Where to write the task file (default replay-tasks.json)')
  .option('--test-command <cmd>', 'Test command for every task, with {tests} for the test files (default: inferred — vitest / jest from the nearest package.json, pytest for Python)')
  .option('--test-dir <dir>', 'With --test-command: the repo-relative directory it runs in')
  .option('--setup <cmd>', 'Run once before the arms (default: the lockfile\'s install)')
  .action(replayTasksAction);
benchmark.command('replay-sync')
  .description('Upload the results of replay runs on this machine to Origin (Benchmarks → Replays)')
  .option('--only <runIds>', 'Comma-separated run ids to upload')
  .option('--repo <path>', 'Repo the runs replayed, for runs that did not record it (default: the current repo)')
  .action((opts: { only?: string; repo?: string }) => benchmarkReplaySyncCommand(opts));
benchmark.command('key <provider> [key]')
  .description('Set a LOCAL agent API key (anthropic|openai) for the runner — overrides the server-stored key, never uploaded')
  .option('--clear', 'Remove the local key')
  .action((provider: string, key: string | undefined, opts: { clear?: boolean }) => benchmarkKeyCommand(provider, key, opts));
benchmark.command('sync')
  .description('Measure code-survival for this repo\'s benchmarked sessions and report it to Origin')
  .action(benchmarkSyncCommand);

program.command('disable')
  .description('Stop tracking: remove Origin\'s agent hooks and MCP server from this repo (or machine-wide with --global)')
  .option('-g, --global', 'Remove the machine-wide agent hooks in your home directory (~/.claude, ~/.cursor, ~/.gemini, ~/.codex, …) instead of this repo\'s')
  .action(async (opts: any) => {
    // OR-51: in a Mercurial repository only its `.hg/hgrc` hook is Origin's to remove.
    if (!opts?.global && (await syncHgHook('remove'))) return;
    await disableCommand(opts);
  });
program.command('link [slug]')
  .description('Link this repo to an Origin agent (set .origin.json)')
  .option('--clear', 'Remove agent mapping')
  .option('--list', 'Show the current link and change nothing')
  .option('--unlink', 'Same as --clear')
  .action(linkCommand);
program.command('attach [agent]')
  .description('Attach Origin tracking to an already-running AI agent session')
  .action(attachCommand);
program.command('status')
  .description('Show current status (active session, branch, repo info)')
  .option('-g, --global', 'Show active sessions from EVERY repo on this machine, not just the current directory')
  .option('--all', 'Alias for --global')
  .action(statusCommand);
program.command('prompt-status')
  .description('Output a short PS1/prompt string for the current session state (fast, local-only)')
  .action(promptStatusCommand);
program.command('shell-prompt')
  .description('Output shell integration script to stdout — pipe to eval in .bashrc/.zshrc')
  .action(shellPromptCommand);
program.command('whoami').description('Show current user and org info').action(whoamiCommand);

// ─── Session Management ──────────────────────────────────────────────────

program.command('explain [sessionId]')
  .description('Explain a coding session (prompts, files, cost, review)')
  .option('-c, --commit <sha>', 'Look up session by commit SHA (via git notes)')
  .option('-s, --short', 'Short output (skip prompt-change mapping)')
  .option('--summarize', 'Generate AI-powered summary (intent, outcome, learnings, friction)')
  .option('--json', 'Output as JSON')
  .action(explainCommand);
program.command('ask <query>')
  .description('Ask about AI-generated code — find the session and prompts behind any file or change')
  .option('-f, --file <path>', 'Ask about a specific file')
  .option('-l, --line <n>', 'Focus on a specific line number')
  .option('-s, --session <id>', 'Search within a specific session')
  .option('--limit <n>', 'Max results', '5')
  .action(askCommand);

program.command('prompts <file-or-session-id>')
  .description('Show AI prompts for a file or session — pass a file path or session ID')
  .option('-e, --expand', 'Show the actual code diff for each prompt')
  .option('--limit <n>', 'Max entries to show', '10')
  .action(promptsCommand);

program.command('why [file[:line]]')
  .description('Which AI session/prompt wrote a line — or a whole stack trace (--trace)')
  .option('--trace [file]', 'Resolve a stack trace: read from a file, or pipe it via stdin')
  .option('--pr-comment [number]', 'Post the trace provenance onto a PR (CI). PR # from the flag or ORIGIN_PR_NUMBER/GITHUB_REF')
  .option('--json', 'With --trace: emit machine-readable provenance (for a CI/agent fix-forward step)')
  .action((input, opts) => whyCommand(input, { trace: opts.trace, prComment: opts.prComment, json: opts.json }));

program.command('chat')
  .description('Interactive AI assistant — ask questions about your AI-authored code in natural language')
  .option('-q, --question <text>', 'Ask a single question (non-interactive)')
  .action(chatCommand);

program.command('web')
  .description('Launch local web dashboard — AI attribution, sessions, and prompts in the browser')
  .option('-p, --port <n>', 'Port number', '3141')
  .action(webCommand);

program.command('doctor')
  .description('Scan for and fix stuck/orphaned sessions')
  .option('-f, --fix', 'Auto-fix issues found')
  .option('-v, --verbose', 'Show detailed diagnostic info')
  .action(doctorCommand);
program.command('verify-capture')
  .description('Check stored captures for rows that contradict themselves')
  .option('--json', 'Emit the full record as JSON')
  .option('-s, --session <id>', 'Only this session (id prefix)')
  .option('-a, --agent <slug>', 'Only sessions from this agent')
  .option('--all', 'Include sessions with no violations')
  .option('--since <when>', 'Only sessions started since an ISO date or <N>d (e.g. 7d); invalid values exit 3')
  .option('--fail-on-contradiction', 'Exit 1 when any contradiction is found')
  .option('--fail-on-incomplete-evidence', 'Exit 2 when selected capture evidence is still mutable or unavailable')
  .option('--waiver', 'Print the record a release shipping these unread should carry')
  .action(verifyCaptureCommand);
program.command('reset')
  .description('Clear local session state for this repo')
  .option('-f, --force', 'Force clear even if session looks active')
  .action(resetCommand);
program.command('clean')
  .description('Remove orphaned branches, stale sessions, temp files')
  .option('--shadow-refs', 'Only clean unreferenced Origin shadow refs older than 30 days')
  .option('--dry-run', 'Show what would be cleaned without deleting')
  .option('-f, --force', 'Skip confirmation')
  .action(cleanCommand);

// ─── Cross-Agent Handoff ─────────────────────────────────────────────────

// Deprecated aliases — folded under `origin context`. Kept working for muscle
// memory / scripts but hidden from help and the docs command reference. The
// `{ hidden: true }` opts form both hides them at runtime AND drops them from
// the static docs extractor (which skips commands marked `hidden: true`).
const handoff = program.command('handoff', { hidden: true }).description('Deprecated — use `origin context handoff`');
handoff.action(handoffShowCommand);
handoff.command('show', { hidden: true })
  .description('Deprecated — use `origin context handoff`')
  .action(handoffShowCommand);
handoff.command('clear', { hidden: true })
  .description('Deprecated — use `origin context clear --handoff-only`')
  .action(handoffClearCommand);

// ─── Session Memory ─────────────────────────────────────────────────────

const memory = program.command('memory', { hidden: true }).description('Deprecated — use `origin context memory`');
memory.action(memoryShowCommand);
memory.command('show', { hidden: true })
  .description('Deprecated — use `origin context memory`')
  .option('-l, --limit <n>', 'Number of sessions to show', '10')
  .action(memoryShowCommand);
memory.command('clear', { hidden: true })
  .description('Deprecated — use `origin context clear --memory-only`')
  .action(memoryClearCommand);

// ─── AI TODO Tracker ─────────────────────────────────────────────────────

const todo = program.command('todo').description('AI-extracted TODO tracker across sessions');
todo.action(todoListCommand);
todo.command('list')
  .description('List open TODOs')
  .option('-a, --all', 'Show TODOs from all repos')
  .option('-d, --done', 'Show completed TODOs')
  .action(todoListCommand);
todo.command('done <id>')
  .description('Mark a TODO as complete')
  .action(todoDoneCommand);
todo.command('show <id>')
  .description('Show details of a TODO')
  .action(todoShowCommand);
todo.command('add <text>')
  .description('Manually add a TODO')
  .action(todoAddCommand);
todo.command('remove <id>')
  .description('Remove a TODO')
  .action(todoRemoveCommand);

// ─── Pull requests ──────────────────────────────────────────────────────

const pr = program.command('pr').description('Pull requests on Origin');
pr.command('create')
  .description('Open a pull request for the current branch and print its Origin link')
  .requiredOption('-t, --title <title>', 'Pull request title')
  .option('-b, --body <text>', 'Description')
  .option('-F, --body-file <file>', 'Read the description from a file (- for stdin)')
  .option('-B, --base <branch>', 'Branch to merge into (default: the repo\'s default branch)')
  .option('-H, --head <branch>', 'Branch to open it from (default: the current branch)')
  .option('-d, --draft', 'Open it as a draft')
  .option('--json', 'Print the result as JSON')
  .action(async (opts) => {
    const { prCreateCommand } = await import('./commands/pr.js');
    await prCreateCommand(opts);
  });

// ─── AI Issue Tracker ───────────────────────────────────────────────────

const issue = program.command('issue').description('AI-native issue tracker — git-tracked, dependency-aware');
issue.action(issueListCommand);

issue.command('create <title>')
  .description('Create a new issue')
  .option('-t, --type <type>', 'Issue type: bug, feature, task, chore', 'task')
  .option('-p, --priority <n>', 'Priority: 1 (critical) to 4 (low)', '3')
  .option('-l, --label <labels...>', 'Labels')
  .option('-d, --dep <ids...>', 'Depends on issue IDs')
  .option('--description <text>', 'Description')
  .option('--json', 'Output as JSON')
  .action(issueCreateCommand);

issue.command('list')
  .description('List issues')
  .option('-s, --status <status>', 'Filter by status: open, in-progress, blocked, closed')
  .option('-p, --priority <n>', 'Filter by priority')
  .option('-l, --label <label>', 'Filter by label')
  .option('-t, --type <type>', 'Filter by type')
  .option('--json', 'Output as JSON')
  .action(issueListCommand);

issue.command('show <id>')
  .description('Show issue details')
  .option('--json', 'Output as JSON')
  .action(issueShowCommand);

issue.command('update <id>')
  .description('Update an issue')
  .option('-s, --status <status>', 'New status: open, in-progress, blocked, closed')
  .option('-p, --priority <n>', 'New priority')
  .option('-t, --title <title>', 'New title')
  .option('--type <type>', 'New type')
  .option('-l, --label <labels...>', 'Replace labels')
  .option('--description <text>', 'New description')
  .option('--json', 'Output as JSON')
  .action(issueUpdateCommand);

issue.command('close <id>')
  .description('Close an issue')
  .option('--json', 'Output as JSON')
  .action(issueCloseCommand);

issue.command('ready')
  .description('Show issues with no unresolved dependencies — ready to work on')
  .option('--json', 'Output as JSON')
  .action(issueReadyCommand);

issue.command('blocked')
  .description('Show issues blocked by unresolved dependencies')
  .option('--json', 'Output as JSON')
  .action(issueBlockedCommand);

issue.command('link <id> <sessionId>')
  .description('Link a session to an issue')
  .option('--json', 'Output as JSON')
  .action(issueLinkCommand);

issue.command('start <id>')
  .description('Hand an issue to an agent: check out issue/<id>-<slug>, build its prompt with the relevant repo memory, and launch the agent (its session links to the issue)')
  .option('-a, --agent <agent>', 'claude | codex | gemini | cursor | copilot | antigravity | print (print, or an agent whose CLI is missing, shows the prompt instead of launching)', 'claude')
  .option('-b, --branch <name>', 'Branch to work on (default: issue/<id>-<slug>)')
  .option('--no-branch', 'Stay on the current branch')
  .option('-w, --worktree [path]', 'Work in a separate worktree of the branch (default: <repo>-worktrees/<branch> beside the repo), so this checkout can stay dirty and agents on different issues don\'t share one')
  .option('--background', 'Run the agent headless and detached in its worktree (implies --worktree): no terminal, output to a log; see `origin issue runs`')
  .option('--timeout <minutes>', 'With --background: stop the agent if it is still running after this many minutes (default 120; 0 = no limit)')
  .option('--force', 'Start even when someone (or another agent) is already working on the issue')
  .option('-m, --model <model>', 'The model the agent runs on, as its own --model takes it (default: the agent\'s own setting)')
  .option('--repo-id <id>', 'Read the issue from this Origin repo instead of the one this checkout\'s captures go to (the orchestrator passes it when the same repo is in two workspaces)')
  .option('--no-publish', 'Leave the work on this machine: by default, when the agent exits cleanly, its branch is pushed and a pull request opened (never merged)')
  .option('--no-preflight', 'With --background: skip the read-only check of the issue against the code that runs first (it asks here, or on the issue, what it can\'t settle)')
  .option('--no-resume', 'With --background: start a fresh agent session, even when the one that stopped on a question could go on with your answer')
  // `origin review runner` passes it for an issue started on this machine from the web's Start menu.
  .addOption(new Option('--run-id <id>', 'Report the run as this run a runner claimed').hideHelp())
  // With --branch: one arm of a race the web queued on this machine (Race agents…).
  .addOption(new Option('--race-arm', 'Work as one arm of a race, on --branch').hideHelp())
  .action(issueStartAction);

issue.command('answer <id> <answer...>')
  .description('Answer the question an agent asked on an issue (the newest open one) — the next `origin issue start` carries it, and goes on with the session that asked')
  .option('--question <qid>', 'Answer the question with this id instead of the newest open one')
  .action(issueAnswerAction);

issue.command('run-supervise <record>', { hidden: true })
  .description('Internal: run a background agent to the end or its time limit, then end its session')
  .action(runSuperviseAction);

issue.command('run-ended <record>', { hidden: true })
  .description('Internal: end the Origin session of a background run whose agent exited')
  .action(runEndedAction);

issue.command('cloud <id>')
  .description('Hand an issue to Codex cloud from this machine: submits the task with your own `codex cloud exec` login, reports the run to the issue, and follows the task to its end')
  .option('--env <env>', 'The Codex cloud environment to run in (its id, or its name in `codex cloud`); default: the one Codex has for this repo')
  .option('--runner <runner>', 'The cloud runner (codex)', 'codex')
  .option('--timeout <hours>', 'Stop following the task after this many hours (default 12)')
  .action(issueCloudAction);

issue.command('run-epic <id>')
  .description('Work through an epic one story at a time: claim the next open story under it from the task queue, start the agent on it as `issue start` does, finish or release the claim from how the run ended, then the next, until none is left')
  .option('-a, --agent <agent>', 'claude | codex | gemini | cursor | copilot | antigravity', 'claude')
  .option('--max <n>', 'Stop after this many stories')
  .option('-w, --worktree [path]', 'Each story in a separate worktree of its branch (default: <repo>-worktrees/<branch> beside the repo)')
  .option('--force', 'Start a story even when someone (or another agent) is already working on it')
  .option('--no-publish', 'Leave each story\'s work on this machine: by default a story whose agent exits cleanly has its branch pushed and a pull request opened (never merged)')
  .option('--json', 'Print the stories done and how the loop ended as JSON')
  .action(issueRunEpicAction);

issue.command('race <id>')
  .description('Hand an issue to several agents at once, to compare them: each runs headless in its own worktree on issue/<id>-<slug>-<agent>, from the same base, and shows on the issue\'s Attempts table')
  .requiredOption('--agents <list>', '1–4 agents, comma-separated: claude, codex, gemini, cursor, copilot, antigravity (one: this computer\'s arm of a race whose other arms run on machine runners)')
  .option('--timeout <minutes>', 'Stop an agent still running after this many minutes (default 120; 0 = no limit)')
  .option('--force', 'Start even when someone (or another agent) is already working on the issue')
  .option('--repo-id <id>', 'Read the issue from this Origin repo instead of the one this checkout\'s captures go to (the orchestrator passes it when the same repo is in two workspaces)')
  .option('--no-publish', 'Leave each arm\'s work on this machine: by default an arm whose agent exits cleanly pushes its branch and opens a pull request (never merged)')
  .action(issueRaceAction);

issue.command('runs')
  .description('List agents started with `origin issue start --background`: running, done or failed, with their worktree and log')
  .option('--json', 'Output as JSON')
  .action(issueRunsAction);

program.command('url-handler [action]')
  .description('Let Start on Origin\'s issue pages launch agents here: install | uninstall | status the getorigin:// link handler (install also remembers the current repo\'s checkout)')
  .action(urlHandlerAction);

program.command('open-url <url>', { hidden: true })
  .description('Internal: handle a getorigin:// link (opens a terminal running origin issue start or origin review run)')
  .action(openUrlAction);

const issueDep = issue.command('dep').description('Manage issue dependencies');

issueDep.command('add <id> <blocksId>')
  .description('Add a dependency: <id> depends on <blocksId>')
  .option('--json', 'Output as JSON')
  .action(issueDepAddCommand);

issueDep.command('remove <id> <depId>')
  .description('Remove a dependency')
  .option('--json', 'Output as JSON')
  .action(issueDepRemoveCommand);

issueDep.command('tree <id>')
  .description('Show dependency tree')
  .option('--json', 'Output as JSON')
  .action(issueDepTreeCommand);

// ─── Session Compare ────────────────────────────────────────────────────

program.command('session-compare <id1> <id2>')
  .description('Compare two sessions side by side')
  .action(explainCompareCommand);

// ─── Attribution & Blame ─────────────────────────────────────────────────

const notes = program.command('notes')
  .description('Maintain this repo\'s Origin git notes');
notes.command('repair')
  .description('Drop junk [Origin: …] markers written by the old unanchored parser (dry run by default)')
  .option('--apply', 'Actually rewrite the notes (default is a dry run)')
  .option('--push', 'Force-push the repaired notes ref after applying')
  .option('--remote <name>', 'Remote to push to (default: origin)')
  .option('--ref <name>', 'Only repair one notes ref (origin | origin-memory)')
  .action((opts: { apply?: boolean; push?: boolean; remote?: string; ref?: string }) => notesRepairCommand(opts));

notes.command('scrub')
  .description('For a RhodeCode-governed remote: rewrite refs/notes/origin without prompts or edits (old tip kept on a local backup ref)')
  .option('--remote <name>', 'The governed remote whose rules apply, and the --push target (default: origin)')
  .option('--dry-run', 'Report what would be rewritten; writes nothing')
  .option('--push', 'After the local rewrite, replace refs/notes/origin on --remote (lease-protected; run from a fresh clone)')
  .action((opts: { remote?: string; dryRun?: boolean; push?: boolean }) => notesScrubCommand(opts));

program.command('push-metadata [remote]')
  .description('Publish this repo\'s Origin attribution notes (refs/notes/origin) to a remote')
  .action((remote?: string) => pushMetadataCommand(remote));

program.command('scrub-notes')
  .description('Remove prompt text from this repo\'s Origin git notes (metadata stays)')
  .option('--dry-run', 'Report what would be rewritten; writes nothing and contacts no remote')
  .option('--push', 'After the local rewrite, replace refs/notes/origin on --remote (lease-protected)')
  .option('--remote <name>', 'Configured remote for --push (default: origin)')
  .option('--drop-unprovable-edits', 'Delete each whole editsJson that was truncated with prompt text in it (lossy; check the --dry-run count first)')
  .action((opts) => scrubNotesCommand(opts));

program.command('blame <file>')
  .description('Show AI vs human attribution per line (like git blame)')
  .option('-l, --line <range>', 'Show specific line range (e.g., 10-20)')
  .option('--json', 'Output as JSON')
  .action(blameCommand);

program.command('commit [sha]')
  .description("Show the prompt + Origin metadata stored in the commit's git note (works offline; reads refs/notes/origin)")
  .option('--json', 'Output the raw note payload as JSON')
  .action(commitCommand);

program.command('diff [range]')
  .description('Show diff with AI/human attribution annotations')
  .option('--ai-only', 'Only show AI-authored changes')
  .option('--human-only', 'Only show human-authored changes')
  .option('--json', 'Output as JSON')
  .action(diffCommand);

program.command('stats')
  .description('View attribution statistics for the current repo')
  .option('--local', 'Compute stats from local git data (default when in a repo)')
  .option('--dashboard', 'Show org-wide dashboard stats from Origin API')
  .option('-g, --global', 'Show stats across all repos (default: current repo only)')
  .option('-r, --range <range>', 'Commit range (e.g., HEAD~50..HEAD)')
  .action(statsCommand);

program.command('recap')
  .description('End-of-day summary: sessions, cost, tokens, files, commits, TODOs, top model')
  .option('-d, --days <n>', 'Number of days to include (default: 1 = today only)', '1')
  .action(recapCommand);

program.command('xray')
  .description('How much of this repo AI wrote — and how much of it is still alive (code survival)')
  .option('-d, --days <n>', 'History window in days (default: 90)', '90')
  .action(xrayCommand);

program.command('log')
  .description('Show git log with Origin session info inline (agent, cost, prompts)')
  .option('-l, --limit <n>', 'Max commits to show', '20')
  .option('-a, --all', 'Show all branches')
  .action(logCommand);

program.command('show <commit>')
  .description('Show the Origin session linked to a commit')
  .option('--json', 'Output as JSON')
  .action(showCommand);

program.command('report')
  .description('Generate a markdown sprint report summarizing AI activity')
  .option('-r, --range <range>', 'Date range: 7d, 14d, or 30d', '7d')
  .option('-o, --output <file>', 'Write report to file instead of stdout')
  .option('-f, --format <format>', 'Output format: md, json, or csv', 'md')
  .action(reportCommand);

program.command('verify')
  .description('Health check — show agent config, repo config, mode, sessions, attribution')
  .option('--json', 'Output as JSON')
  .action(verifyCommand);

program.command('verify-install')
  .description('Verify the installed CLI binary against the canonical manifest (tamper check)')
  .option('--json', 'Output as JSON')
  .option('--offline', 'Skip network fetches — only sanity-check what is on disk')
  .action(verifyInstallCommand);

program.command('rework')
  .description('Detect AI-generated code that was reverted or heavily modified (rework hotspots)')
  .option('-d, --days <n>', 'Number of days to look back', '7')
  .option('-l, --limit <n>', 'Max results to show', '20')
  .action(reworkCommand);

program.command('compare <arg1> [arg2]')
  .description('Compare AI attribution between branches or commit ranges')
  .option('--json', 'Output as JSON')
  .action(compareCommand);

program.command('export [range]')
  .description('Export session data as CSV, JSON, or Agent Trace v0.1.0; with a commit range, the canonical attribution records as JSON; with --format=line-claims and one full commit id, its re-anchored line claims')
  .option('-f, --format <format>', 'Output format (json, csv, agent-trace, line-claims); only json with a range, only line-claims with one full commit id', 'json')
  .option('--max-paths <n>', 'With --format=line-claims: resolve at most this many changed paths (1-5000, default 1000)')
  .option('-o, --output <file>', 'Write to file instead of stdout')
  .option('-l, --limit <n>', 'Limit number of sessions')
  .option('-m, --model <name>', 'Filter by model')
  .option('-s, --session <id>', 'Export only a specific session (agent-trace format)')
  .option('--strict', 'With a range: fail the whole export on any unusable attribution record instead of skipping it')
  .action((range: string | undefined, opts) => exportCommand(range, opts));

const ignoreCmd = program.command('ignore').description('Manage file ignore patterns for Origin tracking');
ignoreCmd.action(ignoreListCommand);
ignoreCmd.command('add <pattern>').description('Add an ignore pattern to .origin.json').action(ignoreAddCommand);
ignoreCmd.command('remove <pattern>').description('Remove an ignore pattern').action(ignoreRemoveCommand);
ignoreCmd.command('test <filepath>').description('Test if a file would be ignored').action(ignoreTestCommand);

// `origin ignore repo …` — exclude an ENTIRE repo/workspace from tracking
// (machine-wide, ~/.origin/config.json). No session is created for it.
const ignoreRepoCmd = ignoreCmd.command('repo').description('Ignore an entire repo/workspace — no sessions created (machine-wide)');
ignoreRepoCmd.action(ignoreRepoListCommand); // bare `origin ignore repo` → list
ignoreRepoCmd.command('add [path]').description('Stop tracking a repo (default: current git repo)').action(ignoreRepoAddCommand);
ignoreRepoCmd.command('remove [path]').description('Resume tracking a repo (default: current git repo)').action(ignoreRepoRemoveCommand);
ignoreRepoCmd.command('list').description('List ignored repos').action(ignoreRepoListCommand);

// ─── Backfill ─────────────────────────────────────────────────────────────

program.command('recapture [sessionId]')
  .description('Re-send a session\'s turns from its transcript to remove edits that were rejected but captured as work')
  .option('--apply', 'Actually send the corrected turns (default: dry run)')
  .option('--transcript <path>', 'Transcript to read, when the local state file is gone')
  .option('--turn <n>', 'Repair only this prompt index')
  .action(recaptureCommand);

program.command('repair-merges [sessionId]')
  .description('Heal turns a merge commit corrupted — the merging turn gets what it resolved, and a turn wearing the merge\'s fallout is cleared')
  .option('--apply', 'Actually send the corrected turns (default: dry run)')
  .option('--repo <path>', 'Repo to read the merges from, when the local state file is gone')
  .option('--header-only', 'Correct only the session aggregate, leaving every turn row untouched')
  // NOT `--no-turn-rules`: commander reads a `--no-x` flag as negating `x`, so
  // it would set `turnRules: false` and leave the option this code reads
  // undefined — an inert flag that silently runs the rules it promises to skip.
  .option('--skip-turn-rules', 'Clean stored captures and the aggregate, but never rewrite a row from inference')
  .action(repairMergesCommand);

program.command('backfill')
  .description('Retroactively tag old commits with AI attribution from Origin session records, agent transcripts and commit trailers')
  .option('-d, --days <n>', 'How far back to scan', '90')
  .option('--dry-run', 'Show results without tagging (default behavior)')
  .option('--apply', 'Actually write git notes')
  .option('--push', 'With --apply: push refs/notes/origin to the remote so Origin can read the notes')
  .option('--min-confidence <level>', 'Only tag commits above this confidence: high, medium, low', 'medium')
  .action(backfillCommand);

// ─── Search & Analysis ───────────────────────────────────────────────────

program.command('search <query>')
  .description('Full-text search across all AI prompt history')
  .option('-l, --limit <n>', 'Max results', '20')
  .option('--from <date>', 'Filter by date (e.g., 7d, 2w, 1m, or 2025-01-01)')
  .option('--agent <name>', 'Filter by agent (claude, cursor, gemini, codex, devin, aider)')
  .option('-m, --model <model>', 'Filter by model')
  .option('-r, --repo <path>', 'Filter by repo path')
  .action(searchCommand);

program.command('search-history <query>')
  .description("Ranked search over this repo's recorded history: sessions, commits, decisions, open TODOs, and the prompts behind commits")
  .option('-l, --limit <n>', 'Max results (1-50)', '10')
  .option('-k, --kind <kinds>', 'Only these kinds, comma-separated: session, commit, prompt, decision, todo')
  .option('-r, --repo <path>', 'Repository to search (default: the current one)')
  .option('--json', 'Output as JSON')
  .action(searchHistoryCommand);

program.command('analyze')
  .description('Analyze AI prompting patterns and metrics')
  .option('-d, --days <n>', 'Number of days to analyze', '30')
  .option('-m, --model <model>', 'Filter by model')
  .option('-e, --export <path>', 'Export results to file')
  .option('--json', 'Output as JSON')
  .action(analyzeCommand);

// ─── Session Browsing ────────────────────────────────────────────────────

program.command('resume [branch]')
  .description('Resume an AI session from a previous branch')
  .option('--launch', 'Auto-launch the AI agent with context')
  .option('--json', 'Output context as JSON')
  .action(resumeCommand);

program.command('rewind')
  .description('Rewind to a previous AI snapshot (time travel)')
  .option('-i, --interactive', 'Interactive snapshot browser')
  .option('-t, --to <sha>', 'Rewind to specific commit SHA')
  .option('--soft', 'Restore files into the working tree, leave HEAD alone (default)')
  .option('--hard', 'git reset --hard: also move HEAD, DISCARDING later commits on this branch')
  .option('--list', 'List snapshots without rewinding')
  .action(rewindCommand);

// ─── Snapshots ────────────────────────────────────────────────────────────

const snapshot = program.command('snapshot').description('Mid-session shadow snapshots (no commits)');
snapshot.action(snapshotSaveCommand);
snapshot.command('list')
  .description('List every snapshot in this repo (use --session <tag> to filter)')
  .option('-s, --session <tag>', 'Only show snapshots for this session tag')
  .action(snapshotListCommand);
snapshot.command('restore <id>')
  .description('Restore working tree to a snapshot (or, with --branch/--hard, to a turn from the dashboard)')
  .option('-b, --branch <name>', 'Create a new branch at the snapshot instead; HEAD and the working tree are untouched')
  .option('--hard', 'Reset the current branch to the snapshot; refused unless the working tree is clean')
  .option('--base <sha>', 'Commit the snapshot sat on (parent of the restore commit; where --hard resets to)')
  .option('--session <id>', 'Report the result to this Origin session so the dashboard shows it')
  .option('--turn <n>', 'The turn number being restored (for the report)')
  .action(snapshotRestoreCommand);
snapshot.command('clean')
  .description('Remove all shadow snapshots')
  .action(snapshotCleanCommand);

program.command('revert-prompt <session> <turn>')
  .description("Undo the lines one prompt wrote, as a new branch on the default branch (your checkout is not touched)")
  .option('--base <ref>', 'Branch to revert on (default: origin\'s default branch)')
  .option('-b, --branch <name>', 'Name of the new branch (default: revert/<session>-prompt-<n>)')
  .option('--no-push', 'Create the branch but do not push it')
  .action(revertPromptCommand);

program.command('share <sessionId>')
  .description('Create a shareable prompt bundle from a session')
  .option('-p, --prompt <index>', 'Share a specific prompt by index')
  .option('-o, --output <path>', 'Write to file instead of clipboard')
  .option('--public', 'Create a public share URL (requires platform connection)')
  .action(shareCommand);

// ─── Trail System ────────────────────────────────────────────────────────

// Feature Trails are managed in the Origin dashboard (Sessions → Trails) and
// auto-collect sessions server-side; the CLI is a read-only view now. The
// create/update/assign/label subcommands stay registered (so existing scripts
// don't error) but redirect to the dashboard — the single source of truth.
const trail = program.command('trail').description('View Feature Trails (managed in the Origin dashboard)');
trail.action(trailCommand);
trail.command('list')
  .description("List your org's trails")
  .option('-s, --status <status>', 'Filter by status (active, review, done, paused)')
  .option('-l, --label <label>', 'Filter by label')
  .option('-v, --verbose', 'Show repo, branches, labels, and totals')
  .action(trailListCommand);
trail.command('create <name>')
  .description('(moved) Create trails in the dashboard → Sessions → Trails')
  .option('-p, --priority <priority>', 'Priority (low, medium, high, critical)', 'medium')
  .option('-l, --label <labels...>', 'Labels to add')
  .action(trailCreateCommand);
trail.command('update')
  .description('(moved) Edit trails in the dashboard → Sessions → Trails')
  .option('-s, --status <status>', 'New status (active, review, done, paused)')
  .option('-p, --priority <priority>', 'New priority')
  .option('-t, --title <title>', 'New title')
  .action(trailUpdateCommand);
trail.command('assign <user>')
  .description('(moved) Manage trails in the dashboard → Sessions → Trails')
  .action(trailAssignCommand);
trail.command('label <labels...>')
  .description('(moved) Manage trails in the dashboard → Sessions → Trails')
  .action(trailLabelCommand);

// ─── Config ──────────────────────────────────────────────────────────────

const config = program.command('config').description('Manage Origin configuration');
config.command('get <key>')
  .description('Get a config value')
  .action(configGetCommand);
config.command('set <key> <value>')
  .description('Set a config value')
  .action(configSetCommand);
config.command('list')
  .description('List all config values')
  .action(configListCommand);

// ─── Database ────────────────────────────────────────────────────────────

const db = program.command('db').description('Local prompt database management');
db.command('import')
  .description('Import prompts from origin-sessions branch into local DB')
  .option('-f, --format <format>', 'Import format (default: origin-sessions, or agent-trace)')
  .option('--file <path>', 'Input file (for agent-trace format; otherwise reads stdin)')
  .action(dbImportCommand);
db.command('stats')
  .description('Show local database statistics')
  .action(dbStatsCommand);

// ─── CI/CD Integration ──────────────────────────────────────────────────

const ci = program.command('ci').description('CI/CD integration for AI attribution');
ci.command('check')
  .description('Report AI attribution stats (run in CI)')
  .option('-r, --range <range>', 'Commit range to check')
  .action(ciCheckCommand);
ci.command('squash-merge [baseBranch]')
  .description('Carry attribution from squashed commits to the squash commit (explicit range and target)')
  .option('--range <range>', 'The original commits: <base-before-merge>..<source-tip>')
  .option('--target <sha>', 'The squash commit')
  .option('--skip-unless-squash', 'Exit 0 and write nothing when the target is provably not a squash commit (merge commit, rebased copy)')
  .option('--warn-only', 'Post-merge automation: when the attribution cannot be carried (sources not fetched, empty range, held note lock), warn, write nothing and exit 0')
  .action(ciSquashMergeCommand);
ci.command('generate-workflow')
  .description('Generate GitHub Actions workflow snippet')
  .action(ciGenerateWorkflowCommand);
ci.command('session-check')
  .description('Verify all commits have linked Origin sessions (tamper detection)')
  .option('--since <commit>', 'Check from specific commit instead of branch point')
  .option('--warn-only', 'Exit 0 even if commits lack sessions (print warning only)')
  .option('--json', 'Output results as JSON')
  .action(ciSessionCheckCommand);

// ─── Plugin System ───────────────────────────────────────────────────────

const plugin = program.command('plugin').description('External agent plugin management');
plugin.command('list')
  .description('List installed plugins')
  .action(pluginListCommand);
plugin.command('install <name> <command>')
  .description('Install an external agent plugin')
  .action(pluginInstallCommand);
plugin.command('remove <name>')
  .description('Remove an installed plugin')
  .action(pluginRemoveCommand);

// ─── Git Proxy ───────────────────────────────────────────────────────────

const proxy = program.command('proxy').description('Transparent git proxy for attribution tracking');
proxy.command('install')
  .description('Install git proxy wrapper (adds ~/.origin/bin to PATH)')
  .action(proxyInstallCommand);
proxy.command('uninstall')
  .description('Remove git proxy wrapper')
  .action(proxyUninstallCommand);
proxy.command('status')
  .description('Show proxy installation status')
  .action(proxyStatusCommand);

// ─── Upgrade ─────────────────────────────────────────────────────────────

program.command('upgrade')
  .description('Upgrade Origin CLI to latest version')
  .option('--check', 'Only check for updates, do not install')
  .option('--force', 'Install the server version even if it is OLDER than this one (deliberate rollback)')
  .option('--dry-run', 'Show what would be downloaded and installed without touching anything')
  .option('--rollback', 'Not available — no backup of the previous install is kept; exits without changes (use --force to reinstall the server version)')
  .action(upgradeCommand);

// ─── Internal Hook Handlers ──────────────────────────────────────────────

const devin = program.command('devin').description('Devin Desktop capture (read the VS Code state DB)');
devin.command('sessions').description('List Devin Desktop sessions Origin can read').action(devinSessionsCommand);
devin.command('sync').description('Push Devin Desktop sessions (metadata) to the Origin dashboard').action(devinSyncCommand);

const hooks = program.command('hooks').description('Internal hook handlers (used by AI agents)');
hooks.command('repair')
  .description('Rewrite agent hook configs that no longer match this CLI (run automatically by `origin upgrade`)')
  .option('--check', 'Report drift without rewriting anything')
  .option('--quiet', 'Print nothing')
  .action(async (opts: any) => {
    await repairHooksCommand(opts);
    if (!opts?.check) await syncHgHook('install');
  });
hooks.command('claude-code <event>').description('Handle Claude Code hook event').action((event) => hooksCommand(event, 'claude-code'));
hooks.command('cursor <event>').description('Handle Cursor hook event').action((event) => hooksCommand(event, 'cursor'));
hooks.command('gemini <event>').description('Handle Gemini CLI hook event').action((event) => hooksCommand(event, 'gemini'));
hooks.command('codex <event>').description('Handle Codex CLI hook event').action((event) => hooksCommand(event, 'codex'));
hooks.command('devin <event>').description('Handle Devin hook event').action((event) => hooksCommand(event, 'devin'));
hooks.command('copilot <event>').description('Handle GitHub Copilot hook event').action((event) => hooksCommand(event, 'copilot'));
hooks.command('aider <event>').description('Handle Aider hook event').action((event) => hooksCommand(event, 'aider'));
hooks.command('antigravity <event>').description('Handle Antigravity hook event').action((event) => hooksCommand(event, 'antigravity'));
hooks.command('git-pre-commit').description('Handle git pre-commit hook (secret scan)').action(() => handlePreCommit());
hooks.command('git-commit-msg <msgFile>').description('Handle git commit-msg hook (commit message policies)').action((msgFile: string) => handleCommitMsg(msgFile));
hooks.command('git-prepare-commit-msg <msgFile> [source] [sha]')
  .description('Handle git prepare-commit-msg hook (writes Origin-Session trailer)')
  .action(async (msgFile: string, source?: string) => {
    // A cherry-pick's source exists only while the pick is prepared; post-commit
    // carries its attribution. First, before any skip below. See cherry-pick-source.ts.
    const { rememberCherryPickSource } = await import('./cherry-pick-source.js');
    rememberCherryPickSource(process.cwd());
    // And the commits a pending `git merge --squash` squashed: SQUASH_MSG is
    // gone by post-commit too. See reflog-pickup.ts.
    const { rememberSquashSources } = await import('./reflog-pickup.js');
    rememberSquashSources(process.cwd());
    // Likewise "this commit is a replay": the backgrounded post-commit may start
    // after the replay's own markers are gone. See replay-marker.ts.
    const { rememberReplayInProgress } = await import('./replay-marker.js');
    rememberReplayInProgress(process.cwd());
    await handlePrepareCommitMsg(msgFile, source);
  });
hooks.command('git-post-commit').description('Handle git post-commit hook').action(async () => {
  // Resolved before handlePostCommit consumes ORIGIN_COMMIT_SHA (on a copy of the env).
  const hookCwd = process.cwd();
  let committed = '';
  try {
    const { committedShaForHook } = await import('./commands/hooks/post-commit.js');
    committed = committedShaForHook(hookCwd, { ...process.env });
  } catch { /* no commit to carry to */ }
  // This commit's hook ran: the reflog scan below leaves it to the handler.
  try {
    const { markCommitSeen } = await import('./reflog-pickup.js');
    markCommitSeen(hookCwd, committed);
  } catch { /* the scan only looks at it again */ }
  try {
    await handlePostCommit();
  } finally {
    // After the handler: a note it wrote for this commit is the commit's own,
    // and the carried contributions are added to it rather than replaced by it.
    try {
      const { carryCherryPickAttribution } = await import('./cherry-pick-source.js');
      carryCherryPickAttribution(hookCwd, committed);
    } catch { /* attribution carry is best-effort */ }
    // A local `git merge --squash`, a reset redone, and commits no hook saw —
    // all read from git's own record. See reflog-pickup.ts.
    try {
      const { carryLocalSquashAttribution, carryResetRedoAttribution, pickUpUnseenCommits } = await import('./reflog-pickup.js');
      carryLocalSquashAttribution(hookCwd, committed);
      carryResetRedoAttribution(hookCwd, committed);
      await pickUpUnseenCommits(hookCwd);
    } catch { /* attribution carry is best-effort */ }
  }
});
// Detached child spawned by the session-start hook — runs the local-history
// advertise-and-backfill round without holding the session start open.
program
  .command('isolate')
  .description('Create a git worktree for this session so its file attribution is exact')
  .option('-b, --branch <name>', 'Branch for the new worktree')
  .option('--at <path>', 'Where to create it')
  .action(async (opts) => {
    const { isolateCommand } = await import('./commands/isolate.js');
    await isolateCommand(opts);
  });

hooks.command('git-history-sync').description('Internal: backfill local commit history to Origin').action(() => handleHistorySync());
// The detached write-journal watcher. Records WHEN each file changed, which is
// the only evidence available to agents that expose no tool hooks at all.
hooks.command('journal-watch').description('Internal: watch the repo and journal file writes').action(async () => {
  const { runJournalWatcher } = await import('./commands/hooks.js');
  await runJournalWatcher();
});
// The background half of the upload queue: replays session updates too large to
// land inside a hook's 8s budget, each with a timeout sized to its payload.
/**
 * OR-51/OR-71: what the Mercurial hooks share — publishing a record, its
 * queue, and the local journal a rewrite reads the old record from.
 */
async function hgHookPublishDeps() {
  const hg = await import('./hg-attribution.js');
  const { api } = await import('./api.js');
  const { loadConfig } = await import('./config.js');
  const queue = await import('./update-queue.js');
  const { debugLog } = await import('./debug-log.js');
  const { cliVersion } = await import('./cli-version.js');
  const { fileHgRecordJournal } = await import('./hg-record-journal.js');
  const log = (e: string, m: string, d?: unknown) => debugLog(e, m, d);
  return {
    env: process.env,
    cwd: process.cwd(),
    loggedIn: () => !!loadConfig()?.apiKey,
    defaultPath: hg.hgDefaultPath,
    cliVersion,
    publish: (payload: Record<string, unknown>) => api.publishRevisionAttribution(payload),
    isRetriable: queue.isRetriableApiError,
    enqueue: (sessionId: string, payload: Record<string, unknown>, err: unknown) => {
      queue.enqueueFailedUpdate('publishRevision', sessionId, payload, err, log);
    },
    drain: () => queue.drainQueueFromHook(log),
    log,
    now: () => new Date(),
    journal: fileHgRecordJournal(),
  };
}
// OR-51: run by a Mercurial repository's `[hooks] commit.origin` (hg-attribution.ts).
// Always exits 0 and prints nothing: a hook must never break `hg commit`.
hooks.command('hg-commit').description('Internal: capture a Mercurial changeset\'s attribution record').action(async () => {
  try {
    const hg = await import('./hg-attribution.js');
    const { listAllActiveSessions, getStatePath, saveSessionState } = await import('./session-state.js');
    const vcs = await import('./vcs-line-claims.js');
    const patchSource = await import('./vcs-commit-patch-source.js');
    const shared = await hgHookPublishDeps();
    const log = shared.log;
    // One patch read per changeset, shared by the line claims and diff_stats (OR-108).
    const sources = new Map<string, ReturnType<typeof patchSource.hgCommitPatchSource>>();
    const sourceFor = (root: string) => {
      if (!sources.has(root)) sources.set(root, patchSource.withMemoizedPatch(patchSource.hgCommitPatchSource(root)));
      return sources.get(root)!;
    };
    const { diffStatsFromPatch } = await import('./revision-diff-stats.js');
    const outcome = await hg.runHgCommitHook({
      ...shared,
      diffStats: (node, root) => diffStatsFromPatch(sourceFor(root).patch(node, [], [], undefined)),
      liveSessions: () => listAllActiveSessions() as any,
      // OR-70: the running turn made this changeset; its edits give the lines.
      lineClaims: (session, node, root) => {
        const state = session as any;
        if (vcs.attestVcsCommitTurn(state, 'hg', node)) {
          // Saved only over this session's own state file — never a new file,
          // never another session's (the hook found the state by scanning).
          try {
            const file = getStatePath(state.repoPath, state.sessionTag);
            const onDisk = JSON.parse(readFileSync(file, 'utf-8'));
            if (onDisk?.sessionId === state.sessionId) saveSessionState(state, state.repoPath, state.sessionTag);
          } catch { /* not saved: this record still gets its lines */ }
        }
        return vcs.vcsLineClaims(state, {
          vcs: 'hg', id: node, root, source: sourceFor(root),
          mapPath: vcs.rootRelativePathMapper(state.repoPath || root, root),
        });
      },
    });
    log('hg-commit', outcome);
  } catch { /* never fail the commit */ }
  process.exitCode = 0;
});
// OR-71: run by `[hooks] txnclose.origin` after EVERY Mercurial transaction,
// and by `[hooks] post-graft.origin` after `hg graft` (R1). The early exit
// loads nothing but hg-rewrite-txn.js (E1: ~33 ms); only amend/rebase/cleanup
// and post-graft go on to carry records across the rewrite.
hooks.command('hg-rewrite').description('Internal: carry Mercurial attribution records across amend, rebase, histedit and graft').action(async () => {
  try {
    const { hgRewriteTrigger } = await import('./hg-rewrite-txn.js');
    if (hgRewriteTrigger(process.env)) {
      const rewrite = await import('./hg-rewrite.js');
      const shared = await hgHookPublishDeps();
      shared.log('hg-rewrite', await rewrite.runHgRewriteHook(shared));
    }
  } catch { /* never fail the transaction's command */ }
  process.exitCode = 0;
});
hooks.command('drain-queue').description('Internal: replay queued capture uploads in the background').action(async () => {
  const { drainUpdateQueue } = await import('./update-queue.js');
  const { debugLog } = await import('./debug-log.js');
  await drainUpdateQueue((e, m, d) => debugLog(e, m, d), { background: true });
});
hooks.command('publish-memory <repoPath>').description('Internal: push a repo\'s memory notes until nothing written is left unpublished').action(async (repoPath: string) => {
  const { publishMemoryAction } = await import('./memory-publish-queue.js');
  await publishMemoryAction(repoPath);
});
hooks.command('memory-brief-backfill').description('Internal: generate the continuation brief for a repo that has none').action(() => handleMemoryBriefBackfill());
hooks.command('git-pre-push').description('Handle git pre-push hook').action(() => handlePrePush());
hooks.command('git-post-rewrite').description('Handle git post-rewrite hook (rebase/amend)').action(async () => {
  const { preserveAttributionBatch, parseRewriteInput } = await import('./history-preservation.js');
  const { getGitRoot } = await import('./session-state.js');
  const repoPath = getGitRoot(process.cwd());
  if (!repoPath) return;
  // Read old-sha new-sha pairs from stdin. The imported `readFileSync`, not
  // `require('fs')`: this package is ESM, `require` is undefined here, and the
  // catch below swallowed the ReferenceError — so even a hook that delivered
  // the pairs had them discarded on this line. Two breaks in series; see
  // post-rewrite-hook-stdin.ts for the other one.
  let input = '';
  try {
    input = readFileSync(0, 'utf-8');
  } catch { /* no stdin */ }
  if (input) {
    const mappings = parseRewriteInput(input);
    preserveAttributionBatch(repoPath, mappings);
    // The session's own record of the rewrite — exact, where the rescue's
    // content rungs can only guess. Keyed on the hook's cwd (a linked
    // worktree), not the main repo root.
    try {
      const { recordGitRewrites } = await import('./commands/hooks/post-rewrite.js');
      recordGitRewrites(process.cwd(), mappings);
    } catch { /* attribution notes are already preserved above */ }
  }
  // No cherry-pick here: git never runs post-rewrite for one. Its attribution
  // is carried by prepare-commit-msg + post-commit (cherry-pick-source.ts).
});
hooks.command('git-post-merge')
  .description('Handle git post-merge hook (fold notes fetched by the pull)')
  .action(() => handleGitPostMerge());
hooks.command('git-post-checkout')
  .description('Handle git post-checkout hook (notes on clone; attribution on stash)')
  .action(async () => {
    const args = process.argv.slice(process.argv.indexOf('git-post-checkout') + 1);
    await handleGitPostCheckout(args[0] || '', args[1] || '', args[2] || '');
  });

// ─── Sessions ────────────────────────────────────────────────────────────

const sessions = program.command('sessions').description('List coding sessions');
sessions
  .option('-s, --status <status>', 'Filter by status (unreviewed, approved, rejected, flagged)')
  .option('-m, --model <model>', 'Filter by model')
  .option('-l, --limit <n>', 'Max results', '20')
  .option('-a, --all', 'Show sessions from all repos (default: current repo only)')
  .option('-g, --global', 'Alias for --all')
  .option('--local', 'Show only local sessions (not synced to Origin)')
  .option('--source', 'Show source column (local/origin) for each session')
  .action(sessionsCommand);

program.command('session <id>').description('View session detail').action(sessionDetailCommand);

sessions.command('end <sessionId>').description('End a running session').action(sessionEndCommand);
sessions.command('clean')
  .description('End RUNNING sessions that have been silent for 12h+ (see --older-than)')
  .option('--all', 'Clean sessions across all repos, not just this one')
  .option('-n, --dry-run', 'Show what would be ended without ending anything')
  .option('--older-than <hours>', 'Only end sessions silent for at least this many hours (default 12)')
  .option('--force', 'Ignore the age requirement; a session that is still live is never ended')
  .action(sessionCleanCommand);

sessions.command('sync')
  .description('Re-upload sessions that were kept local while their agent was disabled')
  .option('-q, --quiet', 'Suppress progress output')
  .action(async (opts) => { await sessionsSyncCommand(opts); });

sessions.command('import')
  .description('Bring sessions captured under a previous account into the current one')
  .action(async () => { await sessionsImportCommand(); });

sessions.command('forget')
  .description('Discard queued sessions captured under a previous account')
  .action(async () => { await sessionsForgetCommand(); });

const review = program.command('review <sessionId>')
  .description('Review a coding session')
  .option('--approve', 'Approve the session')
  .option('--reject', 'Reject the session')
  .option('--flag', 'Flag the session for review')
  .option('-n, --note <note>', 'Review note')
  .action(reviewCommand);

// Reviewer agents: the PR page's "Run reviewers" opens a getorigin://review/run
// link, and the handler runs this here (commands/review-run.ts).
review.command('run <runIds...>')
  .description('Run queued reviewer runs here: checks the PR head out in a worktree, runs the reviewer agent read-only, posts its findings to the PR on Origin')
  .option('--keep-worktree', 'Keep the review worktree after the run')
  .option('--json', 'Output as JSON')
  .action(reviewRunAction);

// The daemon side: runs queued by a PR event (Pull requests → Reviewers, trigger
// "when a PR opens" / "on every push") have nobody at a keyboard, so a runner
// on a machine with the checkout claims and runs them (commands/review-runner.ts).
review.command('runner [action]')
  .description('Run reviewer runs queued for this machine\'s repos: polls Origin, checks each PR head out in a worktree, runs the reviewer agent read-only, posts findings. install | uninstall | status it as a background service (launchd on macOS, systemd on Linux) that starts at login and survives upgrades. setup --clone <url...> makes a fresh box a runner: clones the repos, then installs the service (Settings → Runners → Add a host gives the whole command). use-runner-key [--revoke-old] swaps a box\'s personal API key for a runner key that works only for the runner')
  .option('--once', 'Drain one run and exit')
  .option('--interval <seconds>', 'Poll interval (default 15)')
  .option('--parallel <n>', 'Runs at once, each in its own worktree (default 1, at most 8); Settings → Runners overrides it')
  .option('--no-local-ci', 'Never take local checks (the repo\'s test command) — leave them to another runner, e.g. Jenkins')
  .option('--local-ci-only', 'Take only local checks — no reviewer runs or orchestrator issues (for a CI box)')
  .option('--ci-shell', 'Also run .origin/ci.yml jobs that have no image, straight on this machine (jobs with an image always run in Docker)')
  .option('--ci-cpus <n>', 'CPUs each .origin/ci.yml job container may use, e.g. 2')
  .option('--ci-memory <size>', 'Memory each .origin/ci.yml job container may use, e.g. 4g')
  .option('--repo <path...>', 'Checkouts to watch (default: this repo and the ones Origin knows on this machine); put it after the action')
  .option('--scope <scope>', 'Whom a new runner serves: mine (your own runs and PRs) or workspace (every run in the workspaces you administer). Settings → Runners changes it later')
  .option('--clone <url...>', 'With setup: git URLs to clone on this box (each into --dir/<owner>/<name>; an existing checkout is fetched instead)')
  .option('--dir <path>', 'With setup: where the clones go (default ~/origin-runner)')
  .option('--revoke-old', 'With use-runner-key: also delete the personal key this box signed in with')
  .action(reviewRunnerAction);

// The Orchestrator's scopes: a goal split into issues it then works through
// (commands/orchestrator-scope.ts; the server side is services/orchestrator/scopes.ts).
const orchestrator = program.command('orchestrator').description('Hand the Orchestrator a scope: it splits it into issues and agents work through them');
orchestrator.command('scope [text]')
  .description('Split a scope into tasks for this repo. Who splits and whether you approve first are set on the Orchestrator page')
  .option('--epic <id>', 'Split this existing epic instead (its title and description are the scope)')
  .option('--repo-id <id>', 'The Origin repo (default: this checkout\'s)')
  .option('--json', 'Output as JSON')
  .action(orchestratorScopeAction);
orchestrator.command('scopes')
  .description('List scopes: being split, waiting for your approval, or in progress')
  .option('--json', 'Output as JSON')
  .action(orchestratorScopesAction);
orchestrator.command('approve <scopeId>')
  .description('Approve a split: its tasks become issues the Orchestrator takes')
  .action(orchestratorApproveAction);
orchestrator.command('discard <scopeId>')
  .description('Drop a scope that has not become issues')
  .action(orchestratorDiscardAction);
orchestrator.command('split <scopeId>', { hidden: true })
  .description('The runner\'s part: run a read-only agent here and post its tasks')
  .option('--background', 'Return at once; split in a detached process')
  .action(orchestratorSplitAction);

program.command('review-pr <url>')
  .description('Analyze AI sessions behind a GitHub PR')
  .action(reviewPRCommand);

program.command('intent-review [branch]')
  .description('Intent-based review — shows WHY code was written (prompts, reasoning, risk) not just WHAT changed')
  .option('-f, --format <format>', 'Output format: json, md (default: terminal)')
  .option('-o, --output <file>', 'Write output to file')
  .action(intentReviewCommand);

program.command('pre-review')
  .description('AI code review of the working diff before you open a PR. Feeds Claude per-line attribution + prior-session prompts + acceptance rates so it can spot intent drift, not just diff-level issues.')
  .option('-b, --base <ref>', 'Base ref to diff against (default: origin/main, then main, then HEAD~5)')
  .option('-f, --format <format>', 'Output format: terminal | md | json (default: terminal)')
  .option('-o, --output <file>', 'Write review to file instead of stdout')
  .option('-m, --model <model>', 'Override Claude model (default chosen by llm.ts — currently a recent Sonnet)')
  .option('--max-tokens <n>', 'Max output tokens for the review', (v) => parseInt(v, 10))
  .action(preReviewCommand);

// ─── Repos ───────────────────────────────────────────────────────────────

const repos = program.command('repos').description('List repositories');
repos.action(reposCommand);

program.command('repo:add')
  .description('Add a repository')
  .requiredOption('--name <name>', 'Repository name')
  .requiredOption('--path <path>', 'Repository path')
  .option('--provider <provider>', 'Provider (local, github)', 'local')
  .action(repoAddCommand);

program.command('sync').description('Sync session data from current repo').action(syncCommand);

// `--ensure` is the logon-autostart entry point: spawn the daemon detached and
// exit, rather than becoming the daemon. The Startup .cmd calls this so the
// watcher ends up with no console attached and survives that .cmd's console
// closing — running the daemon inline would tie it to a console that is about
// to be destroyed. See utils/logon-autostart.ts.
type WatchOpts = { once?: boolean; quiet?: boolean; ensure?: boolean };

program.command('codex-watch')
  .description('Hook-independent Codex session watcher — captures sessions straight from ~/.codex rollout files')
  .option('--once', 'Run a single poll cycle and exit (testing / cron)')
  .option('--quiet', 'Suppress status output')
  .option('--ensure', 'Spawn a detached watcher if none is running, then exit (logon auto-start)')
  .action(async (opts: WatchOpts) => {
    if (!opts.ensure) return codexWatchCommand(opts);
    const res = await ensureCodexWatchRunning();
    if (!opts.quiet) console.log(res.started ? 'codex-watch: spawned' : `codex-watch: ${res.reason}`);
  });

program.command('transcript-watch')
  .description('Hook-independent multi-agent watcher — captures Claude/Cursor/Antigravity/Gemini/Copilot sessions straight from their on-disk transcripts')
  .option('--once', 'Run a single poll cycle and exit (testing / cron)')
  .option('--quiet', 'Suppress status output')
  .option('--ensure', 'Spawn a detached watcher if none is running, then exit (logon auto-start)')
  .action(async (opts: WatchOpts) => {
    if (!opts.ensure) return transcriptWatchCommand(opts);
    const res = await ensureTranscriptWatchRunning();
    if (!opts.quiet) console.log(res.started ? 'transcript-watch: spawned' : `transcript-watch: ${res.reason}`);
  });

// ─── Agents ──────────────────────────────────────────────────────────────

const agents = program.command('agents').description('List agents');
agents.action(agentsCommand);
agents.command('check')
  .description('Which coding agents are installed here, their version, and the account each is signed in with (Settings → Agents)')
  .option('--json', 'Output as JSON')
  .option('--report', 'Send the result to Origin (email, plan and sign-in method only — never tokens)')
  .option('--quiet', 'Print nothing')
  .action(agentsCheckAction);
agents.command('login <agent>')
  .description('Sign an agent in with its own login (claude, codex, cursor, gemini, copilot, antigravity, devin), then report the result')
  .option('--switch', 'Sign out first, to switch to another account')
  .option('--background', 'No terminal: the sign-in page opens in the browser and a desktop notification says how it ended (not gemini or antigravity)')
  .action(agentsLoginAction);

program.command('agent:create')
  .description('Create a new agent')
  .requiredOption('--name <name>', 'Agent name')
  .requiredOption('--slug <slug>', 'Agent slug')
  .requiredOption('--model <model>', 'AI model')
  .option('--description <desc>', 'Description')
  .action(agentCreateCommand);

// ─── Policies ────────────────────────────────────────────────────────────

program.command('policies').description('List active policies').action(policiesCommand);

// ─── Audit ───────────────────────────────────────────────────────────────

program.command('audit')
  .description('Generate compliance audit trail (SOC 2, ISO 27001, GDPR)')
  .option('--from <date>', 'Start date (YYYY-MM-DD, default: 30 days ago)')
  .option('--to <date>', 'End date (YYYY-MM-DD, default: today)')
  .option('--author <name>', 'Filter by author name')
  .option('--agent <name>', 'Filter by agent name')
  .option('-f, --format <format>', 'Output format: md, json, csv', 'md')
  .option('-o, --output <file>', 'Write to file instead of stdout')
  .action(auditCommand);

// ─── Versioning ──────────────────────────────────────────────────────────

program.command('policy:versions <id>')
  .description('View version history for a policy')
  .action(async (id: string) => {
    const chalk = (await import('chalk')).default;
    const { api } = await import('./api.js');
    try {
      const data = await api.getPolicyVersions(id);
      if (!data.versions?.length) {
        console.log(chalk.gray('No version history.'));
        return;
      }
      for (const v of data.versions) {
        console.log(`${chalk.bold(`v${v.version}`)} ${chalk.gray(v.changeType)} — ${chalk.gray(new Date(v.createdAt).toLocaleString())}`);
      }
    } catch (e: any) { console.error(chalk.red(e.message)); }
  });

program.command('agent:versions <id>')
  .description('View version history for an agent')
  .action(async (id: string) => {
    const chalk = (await import('chalk')).default;
    const { api } = await import('./api.js');
    try {
      const data = await api.getAgentVersions(id);
      if (!data.versions?.length) {
        console.log(chalk.gray('No version history.'));
        return;
      }
      for (const v of data.versions) {
        console.log(`${chalk.bold(`v${v.version}`)} ${chalk.gray(v.changeType)} — ${chalk.gray(new Date(v.createdAt).toLocaleString())}`);
      }
    } catch (e: any) { console.error(chalk.red(e.message)); }
  });

// ─── Notifications ───────────────────────────────────────────────────────

program.command('notifications')
  .description('View notifications')
  .option('--unread', 'Show unread only')
  .option('-l, --limit <n>', 'Max results', '20')
  .action(async (opts: any) => {
    const chalk = (await import('chalk')).default;
    const { api } = await import('./api.js');
    try {
      const params: Record<string, string> = { limit: opts.limit };
      if (opts.unread) params.unread = 'true';
      const data = await api.getNotifications(params);
      if (!data.notifications?.length) {
        console.log(chalk.gray('No notifications.'));
        return;
      }
      for (const n of data.notifications) {
        const unread = n.read ? ' ' : chalk.blue('●');
        console.log(`${unread} ${chalk.bold(n.title)} — ${n.message} ${chalk.gray(new Date(n.createdAt).toLocaleString())}`);
      }
      console.log(chalk.gray(`\n${data.total} total`));
    } catch (e: any) { console.error(chalk.red(e.message)); }
  });

// ─── Team / Users ────────────────────────────────────────────────────────

program.command('team')
  .description('List team members')
  .action(async () => {
    const chalk = (await import('chalk')).default;
    const { api } = await import('./api.js');
    try {
      const data = await api.getUsers();
      if (!data.users?.length) {
        console.log(chalk.gray('No team members.'));
        return;
      }
      for (const u of data.users) {
        const role = u.role === 'OWNER' ? chalk.magenta(u.role) : u.role === 'ADMIN' ? chalk.yellow(u.role) : chalk.blue(u.role);
        console.log(`  ${chalk.bold(u.name)} ${chalk.gray(`<${u.email}>`)} ${role} — ${u.sessions} sessions, ${u.reviews} reviews, $${u.totalCost.toFixed(2)}`);
      }
    } catch (e: any) { console.error(chalk.red(e.message)); }
  });

program.command('user <id>')
  .description('View user detail')
  .action(async (id: string) => {
    const chalk = (await import('chalk')).default;
    const { api } = await import('./api.js');
    try {
      const data = await api.getUser(id);
      const u = data.user;
      console.log(`\n  ${chalk.bold(u.name)} ${chalk.gray(`<${u.email}>`)}`);
      console.log(`  Role: ${u.role}  Member since: ${new Date(u.createdAt).toLocaleDateString()}`);
      console.log(`\n  Sessions: ${u.stats.sessions}  Reviews: ${u.stats.reviews}  Cost: $${u.stats.totalCost.toFixed(2)}  Lines: +${u.stats.linesAdded}`);
      if (data.sessions?.length) {
        console.log(chalk.gray('\n  Recent Sessions:'));
        for (const s of data.sessions.slice(0, 5)) {
          const status = s.review?.status || 'pending';
          console.log(`    ${chalk.blue(s.model)} ${s.repoName || '—'} $${s.costUsd.toFixed(2)} ${chalk.gray(status)} ${chalk.gray(new Date(s.createdAt).toLocaleString())}`);
        }
      }
    } catch (e: any) { console.error(chalk.red(e.message)); }
  });

// ─── Cross-agent context — the single umbrella ──────────────────────────
// `context` is THE surface for cross-agent context: handoff + accumulated
// session memory + the repo brief. The former top-level `handoff` and `memory`
// commands are now deprecated, hidden aliases that delegate here.
const mcp = program.command('mcp')
  .description('Model Context Protocol server — let your agent query Origin directly');
mcp.command('serve')
  .description('Run the MCP server over stdio (agents spawn this; not meant to be run by hand)')
  .action(() => mcpServeCommand());
mcp.command('install')
  .description('Register the MCP server with your agents so they can query Origin')
  .option('--agent <slugs>', 'Comma-separated subset (claude, codex, cursor, gemini, antigravity, copilot)')
  .option('--uninstall', 'Remove Origin\'s MCP registration instead')
  .option('--force', 'Register even if the resolved binary reports no `mcp serve` support')
  .action((opts: { agent?: string; uninstall?: boolean; force?: boolean }) => mcpInstallCommand(opts));
mcp.command('status')
  .description('Show which agents have the Origin MCP server registered')
  .action(() => mcpStatusCommand());

const context = program.command('context')
  .description('Cross-agent context — handoff + accumulated session memory');
context.action(async () => {
  // Default: show both handoff and memory in one view
  console.log('\x1b[2m→ Handoff:\x1b[0m');
  await handoffShowCommand();
  console.log('\n\x1b[2m→ Memory:\x1b[0m');
  await memoryShowCommand({});
});
context.command('show')
  .description('Show handoff + session memory for this repo')
  .option('-l, --limit <n>', 'Number of memory sessions to show', '10')
  .action(async (opts) => {
    console.log('\x1b[2m→ Handoff:\x1b[0m');
    await handoffShowCommand();
    console.log('\n\x1b[2m→ Memory:\x1b[0m');
    await memoryShowCommand(opts);
  });
context.command('handoff')
  .description('Show only cross-agent handoff context')
  .action(handoffShowCommand);
context.command('memory')
  .description('Show only accumulated session memory')
  .option('-l, --limit <n>', 'Number of sessions to show', '10')
  .action(memoryShowCommand);
context.command('brief')
  .description('Repo brief — a cached, LLM-written summary of what this repo is (opt-in)')
  .option('--refresh', 'Generate/regenerate the brief now (uses your Anthropic key)')
  .option('--enable', 'Enable injecting the brief at session start')
  .option('--disable', 'Disable injection')
  .option('--clear', 'Remove the cached brief for this repo')
  .addOption(new Option('--generate', 'internal: background generation worker').hideHelp())
  .action(briefCommand);
const mapCmd = program.command('map')
  .description('Code map — files, symbols, imports and calls, joined to the sessions behind them')
  .action(mapOverviewCommand);
mapCmd.command('find <query>')
  .description('Find symbols by name (file:line  kind  name)')
  .action(mapFindCommand);
mapCmd.command('show <target>')
  .description('Imports, calls and history for <file> or <file>:<symbol>')
  .action(mapShowCommand);
mapCmd.command('build')
  .description('Build or refresh the code map for this repo')
  .addOption(new Option('--background', 'internal: detached build spawned by hooks').hideHelp())
  .action(mapBuildCommand);
mapCmd.command('upload')
  .description('Upload the default branch code map to the dashboard')
  .action(mapUploadCommand);
context.command('clear')
  .description('Clear handoff and memory for this repo')
  .option('--handoff-only', 'Clear only handoff')
  .option('--memory-only', 'Clear only memory')
  .action(async (opts: { handoffOnly?: boolean; memoryOnly?: boolean }) => {
    if (opts.memoryOnly) {
      await memoryClearCommand();
    } else if (opts.handoffOnly) {
      await handoffClearCommand();
    } else {
      await handoffClearCommand();
      await memoryClearCommand();
    }
  });

// ─── Help categorization ────────────────────────────────────────────────
// `origin --help` used to print commander's flat list of ~85 commands AND
// this grouped list below it — every command twice, with internal watchers
// and repair tools mixed in with `login`. The root help now prints ONLY the
// grouped list (commander's flat list is suppressed in formatHelp below),
// everyday commands first.
//
// Rule for picking groups: which primary job does a user have when they reach
// for this command? A command appears in exactly one group. Every user-facing
// command stays listed — hiding them as "aliases" was tried and reverted
// (75fed45b): they each do distinct work.
const COMMAND_GROUPS: Array<{ label: string; commands: string[] }> = [
  {
    label: 'SETUP',
    commands: ['login', 'enable', 'status', 'whoami', 'link', 'attach', 'disable', 'url-handler', 'statusline', 'cloud'],
  },
  {
    label: 'ATTRIBUTION',
    commands: ['blame', 'why', 'ask', 'prompts', 'diff', 'stats', 'search', 'search-history', 'commit', 'xray', 'compare', 'map'],
  },
  {
    label: 'SESSIONS',
    commands: ['sessions', 'session', 'explain', 'log', 'show', 'resume', 'share', 'session-compare', 'isolate'],
  },
  {
    label: 'REVIEW',
    commands: ['review', 'review-pr', 'pr', 'intent-review', 'pre-review'],
  },
  {
    label: 'TRACKING',
    // `handoff`/`memory` are deprecated aliases folded under `context` — omitted.
    commands: ['context', 'issue', 'orchestrator', 'todo', 'trail'],
  },
  {
    label: 'ANALYTICS',
    commands: ['recap', 'report', 'analyze', 'rework', 'benchmark'],
  },
  {
    label: 'TIME TRAVEL',
    commands: ['rewind', 'snapshot', 'revert-prompt'],
  },
  {
    label: 'CHAT / AI',
    commands: ['chat', 'mcp'],
  },
  {
    label: 'DATA',
    commands: ['export', 'backfill', 'push-metadata', 'scrub-notes', 'db'],
  },
  {
    label: 'GOVERNANCE',
    commands: ['policies', 'policy:versions', 'audit', 'ignore'],
  },
  {
    label: 'INTEGRATIONS',
    commands: [
      'repos', 'repo:add', 'agents', 'agent:create', 'agent:versions', 'team', 'user', 'notifications',
      'sync', 'config', 'proxy', 'ci', 'plugin', 'web', 'devin',
    ],
  },
  {
    label: 'HEALTH',
    commands: ['doctor', 'verify', 'verify-install', 'clean', 'reset'],
  },
  {
    label: 'SHELL',
    commands: ['prompt-status', 'shell-prompt'],
  },
  {
    label: 'META',
    commands: ['version', 'upgrade', 'hooks'],
  },
];

// Internal, repair and debug commands: still registered and fully working
// (Origin spawns the watchers by name; support steps name the repair tools),
// just not listed in `origin --help`. Deliberately NOT `{ hidden: true }` —
// that would also drop them from the generated docs reference
// (scripts/cli-docs-extract.mjs), which is meant to cover every command.
const HELP_OMITTED_COMMANDS = new Set([
  'codex-watch', 'transcript-watch', // background watchers Origin spawns itself
  'verify-capture', 'recapture', 'repair-merges', 'notes', // capture/notes repair + debugging
  'help', // commander's implicit `help [command]` — named in the footer instead
]);

program.configureHelp({
  formatHelp(cmd, helper) {
    // Root only: drop commander's flat "Commands:" list; the grouped list
    // (addHelpText below) replaces it. Overriding visibleCommands itself
    // would also empty commander's "Did you mean …?" suggestions.
    if (cmd !== program) return Help.prototype.formatHelp.call(helper, cmd, helper);
    const noCommands = Object.create(helper, { visibleCommands: { value: () => [] } }) as Help;
    return Help.prototype.formatHelp.call(noCommands, cmd, noCommands);
  },
});

program.addHelpText('after', () => {
  const allRegistered = new Map<string, Command>();
  for (const cmd of program.commands) {
    if ((cmd as unknown as { _hidden?: boolean })._hidden) continue;
    allRegistered.set(cmd.name(), cmd);
  }
  // A new command nobody assigned to a group still shows up, under OTHER,
  // rather than silently vanishing from help.
  const grouped = new Set(COMMAND_GROUPS.flatMap((g) => g.commands));
  const ungrouped = [...allRegistered.keys()].filter((n) => !grouped.has(n) && !HELP_OMITTED_COMMANDS.has(n));
  const groups = ungrouped.length > 0 ? [...COMMAND_GROUPS, { label: 'OTHER', commands: ungrouped }] : COMMAND_GROUPS;
  const lines: string[] = ['', 'Commands:'];
  for (const group of groups) {
    const entries = group.commands
      .map((name) => allRegistered.get(name))
      .filter((cmd): cmd is Command => !!cmd)
      .flatMap((cmd) => {
        const desc = (cmd.description() || '').split('\n')[0];
        const row = `    ${cmd.name().padEnd(18)} ${desc}`;
        // Name the subcommands of a parent command.
        //
        // `origin context memory` is the command Origin's own generated
        // CLAUDE.md tells agents to run, and it appeared NOWHERE in
        // `origin --help` — commander only lists subcommands under
        // `origin context --help`, which you have to already suspect exists.
        // An undocumented command in generated instructions is a support
        // burden; worse, an agent that can't find it concludes the memory
        // isn't reachable. Names only (no descriptions) and capped, so this
        // stays one line per parent.
        const subs = cmd.commands
          .filter((sc: Command) => !(sc as unknown as { _hidden?: boolean })._hidden)
          .map((sc: Command) => sc.name());
        if (subs.length === 0) return [row];
        const shown = subs.slice(0, 8).join(', ') + (subs.length > 8 ? ', …' : '');
        return [row, `    ${' '.repeat(18)} └ ${shown}`];
      });
    if (entries.length === 0) continue;
    lines.push('');
    lines.push(`  ${group.label}`);
    lines.push(...entries);
  }
  lines.push('');
  lines.push('Run `origin <command> --help` (or `origin help <command>`) for a command\'s options.');
  return lines.join('\n');
});

// ─── Version Check (post-action) ────────────────────────────────────────

program.hook('postAction', async (thisCommand, actionCommand) => {
  // A hook invocation's stdout is a PROTOCOL, not a console. agy parses it as a
  // single JSON object and a PreToolUse reply decides whether the tool may run,
  // so appending a human notice makes the parse fail and every tool call in the
  // session errors out — the agent breaks, it does not merely go uncaptured.
  // Claude Code tolerates the extra bytes, which is why this hid for so long:
  // it only bites on a strict reader, and only while an update happens to be
  // available. Stay silent for `origin hooks …` on stdout AND stderr — agy
  // surfaces hook stderr to the user as an error.
  if (isMachineReadableInvocation(actionCommand)) return;
  try {
    const result = await checkForUpdate();
    if (result?.updateAvailable) {
      const chalk = (await import('chalk')).default;
      // STDERR, not stdout. A notice is a diagnostic, and stdout belongs to
      // whatever the command was asked to produce. On stdout this corrupted
      // every machine reader that got past the exemption below — for a year it
      // was only agy's hook protocol, then `verify-capture --json` started
      // failing the release-gate test on CI with "Unexpected non-whitespace
      // character after JSON at position 1508", and `--waiver` (captured by
      // release-cli.sh into the annotated tag message with `$(…)`) would have
      // baked "Run: origin upgrade" into a release tag forever.
      //
      // Keeping it off stdout is the structural half of the fix: the exemption
      // has to predict which invocations are machine-read, and it has now been
      // wrong twice. This can't be.
      console.error(chalk.yellow(`\n  Update available: ${result.current} → ${result.latest}`));
      // Below the line-attribution minimum the update is not cosmetic (OR-57).
      const { isBelowMinimum, lineAttributionConsequence } = await import('./version-check.js');
      if (isBelowMinimum(result.current, result.minVersion)) {
        console.error(chalk.yellow(`  ${lineAttributionConsequence()}`));
      }
      console.error(chalk.gray(`  Run: origin upgrade\n`));
    }
  } catch { /* never fail */ }
});

// True when this invocation's output is consumed by a machine rather than read
// by a person, so nothing may be appended to it.
export function isMachineReadableInvocation(actionCommand?: { name(): string; parent?: unknown; args?: unknown[] } | null): boolean {
  // `origin export <range>` is the attribution read boundary (OR-12/A6): its
  // stdout is a JSON document, and it promises to stay offline, so it must not
  // reach getorigin.io for a version check either.
  if (actionCommand?.name() === 'export' && (actionCommand.args?.length ?? 0) > 0) return true;
  // `origin git-credential` speaks git's credential protocol: git reads stdout
  // as the answer, so a banner there would be taken for part of it.
  if (actionCommand?.name() === 'git-credential' || actionCommand?.name() === 'runner-git-credential') return true;
  // Walk to the root command name (`origin hooks antigravity pre-tool-use`
  // dispatches the leaf `pre-tool-use`, whose ancestor is `hooks`).
  let cmd: any = actionCommand;
  while (cmd) {
    if (typeof cmd.name === 'function' && cmd.name() === 'hooks') return true;
    cmd = cmd.parent;
  }
  const argv = process.argv.slice(2);
  // Fall back to argv: a subcommand registered outside the walked chain, or a
  // dispatch path that never populated `parent`, still must not print.
  if (argv.includes('hooks')) return true;
  // `--json` and `--waiver` say outright that the caller is parsing this run's
  // output, so skip the check entirely rather than merely moving the notice:
  // it also costs a network round-trip (up to FETCH_TIMEOUT_MS) on a scripted
  // path, and a notice whose appearance depends on what getorigin.io is
  // currently advertising makes every such run nondeterministic. That is what
  // made the release-gate test fail on an API-only PR: its branch carried the
  // previous version while a release had just published a newer one, so the
  // banner appeared for the minutes in between — and the Windows job, which
  // reaches that file ~13 minutes in, lost the race far more often than the
  // faster Ubuntu one.
  return argv.includes('--json') || argv.includes('--waiver');
}

// ─── Output: write help/errors synchronously ───────────────────────────────
//
// Commander writes help with process.stdout.write and then exits. When stdout is
// a PIPE (`origin --help | less`, CI, anything capturing output) those writes are
// ASYNCHRONOUS, so process.exit() can drop whatever hasn't flushed — the help cuts
// off mid-word. It survives a terminal (writes there are synchronous) and usually
// survives a shell pipe (the whole ~12KB fits the 64KB pipe buffer in one go),
// which is why it looked like a flaky test rather than a real bug: captured under
// load, the output came back 7095 bytes instead of 11977, truncated mid-line.
//
// writeSync blocks until the bytes are gone, so there is nothing left to lose at
// exit. Loop on the return value (a single writeSync may write only part) and
// retry EAGAIN, which a non-blocking pipe can raise under pressure.
function writeAllSync(fd: number, str: string): void {
  const buf = Buffer.from(str, 'utf-8');
  let written = 0;
  while (written < buf.length) {
    try {
      written += writeSync(fd, buf, written);
    } catch (err: any) {
      if (err?.code === 'EAGAIN') continue; // pipe full — try again
      // Last resort: never let a write failure break the command itself.
      try { process.stdout.write(buf.subarray(written).toString('utf-8')); } catch { /* give up */ }
      return;
    }
  }
}

program.configureOutput({
  writeOut: (str) => writeAllSync(1, str),
  writeErr: (str) => writeAllSync(2, str),
});

program.parse();
