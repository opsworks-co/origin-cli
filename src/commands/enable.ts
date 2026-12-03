import crypto from 'crypto';
import { syncNotesFromRemote } from '../git-notes.js';
import { CAPTURE_REWRITES, detachedWithRewrites, withRewritesOnStdin } from '../post-rewrite-hook-stdin.js';
import { DETACH_MARKER, detachedLaunch, hasUnsyncedDetach, indentFragment, syncDetach } from '../hook-detach.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { throughLiveInstall } from '../live-install-path.js';
import chalk from 'chalk';
import { setupGitCredentialHelper } from './git-credential.js';
import { execSync, execFileSync } from 'child_process';
import { run, runDetailed, findExecutable } from '../utils/exec.js';
import { isWindows } from '../utils/platform.js';
import { insertHookBlockAfterShebang } from '../utils/hook-insert.js';
import { loadConfig, saveConfig, saveRepoConfig, isConnectedMode } from '../config.js';
import { api } from '../api.js';
import { getGitRoot } from '../session-state.js';
import { mcpAgentsForEnable, installMcpForAgent, mcpServerCommand, mcpCapable } from '../mcp/install.js';
import { recordEnabledRepo } from '../enabled-repos.js';
import { ensureStatusLine } from './statusline.js';
import { hookToolIds, recognizedHookToolIds } from '../agents/registry.js';
import { CHAINED_HOOKS_PATH_SETTING, PREVIOUS_HOOKS_PATH_FILE, rememberPreviousHooksPath } from '../global-hooks-path.js';
import { parse as parseToml } from 'smol-toml';
import { ensureHooksFeatureFlag, stripOriginTrustTables } from '../codex-config.js';

// ─── PATH Resolution ─────────────────────────────────────────────────────
// Hooks run in a minimal shell environment where `origin` may not be in PATH.
// Resolve the bin directory at install time and embed it in hook commands.

function getOriginBinPath(): string {
  // 1. Resolve from the currently running process (most reliable)
  try {
    const selfBin = process.argv[1];
    if (selfBin) {
      const realSelf = fs.realpathSync(selfBin);
      const dir = path.dirname(realSelf);
      for (const candidate of [path.dirname(selfBin), dir]) {
        if (fs.existsSync(path.join(candidate, 'origin'))) return candidate;
      }
    }
  } catch { /* fallback */ }

  // 2. which/where origin
  try {
    const binPath = findExecutable('origin');
    if (binPath) return path.dirname(binPath);
  } catch { /* fallback */ }

  // 3. Common locations
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin']) {
    if (fs.existsSync(path.join(dir, 'origin'))) return dir;
  }

  // 4. NVM locations
  try {
    const nvmDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
    if (fs.existsSync(nvmDir)) {
      const versions = fs.readdirSync(nvmDir).sort().reverse();
      for (const v of versions) {
        const binDir = path.join(nvmDir, v, 'bin');
        if (fs.existsSync(path.join(binDir, 'origin'))) return binDir;
      }
    }
  } catch { /* fallback */ }

  return '';
}

// Absolute path to the CLI's own JS entry point (dist/index.js), so Windows
// hook commands can invoke `node.exe <entry>` and skip npm's `origin.cmd` batch
// shim (which drags cmd.exe — and a visible console window — into every hook
// fire). Returns '' when it can't be resolved with confidence, in which case
// the caller falls back to the shim.
/**
 * Pure core of cliEntryScript, so the launcher-independence invariant is
 * testable without spawning the CLI two different ways.
 *
 * `argv1` is process.argv[1]; `moduleDir` is the directory this module was
 * loaded from. Either can name the entry — they MUST agree on one answer for a
 * given install, which is the whole point.
 */
export function resolveCliEntry(
  argv1: string | undefined,
  moduleDir: string,
  exists: (p: string) => boolean,
): string {
  if (argv1) {
    const abs = path.resolve(argv1);
    // Only trust a real .js file — `origin` may itself have been launched via
    // the .cmd shim or a bundler stub we shouldn't hard-code into hooks.
    if (abs.toLowerCase().endsWith('.js') && exists(abs)) return abs;
  }
  // argv[1] is NOT a .js file when the CLI was launched through npm's `origin`
  // shim, and this module sits next to index.js in dist/ either way — so
  // resolve it from our own location instead of giving up.
  //
  // Giving up made the answer depend on HOW THIS PROCESS WAS LAUNCHED, which
  // put two writers in permanent disagreement about the same file:
  //   `origin hooks repair`               → entry '' → `& '<bin>/origin' …`
  //   `node <dist/index.js> hooks repair` → entry ok → `& '<node>' '<entry>' …`
  // `origin upgrade` shells out using the second form (upgrade.ts), while
  // `origin status` / `origin doctor` run as whatever the user typed — so every
  // upgrade wrote one shape and the next status call reported it as drift. The
  // warning was permanent and self-inflicted, and each "repair" only flipped it
  // back. (Reported on macOS, where only the `powershell` field differs and
  // nothing executes it; on Windows it decides whether every hook fire spawns a
  // visible cmd window, which is the whole reason `node <entry>` is preferred.)
  //
  // Same fallback transcript-watch.ts and codex-watch.ts already use.
  if (moduleDir) {
    const here = path.join(moduleDir, 'index.js');
    if (exists(here)) return here;
    // commands/ sits one level below dist/ in the built output.
    const parent = path.join(path.dirname(moduleDir), 'index.js');
    if (exists(parent)) return parent;
  }
  return '';
}

function cliEntryScript(): string {
  let moduleDir = '';
  try {
    moduleDir = throughLiveInstall(path.dirname(fileURLToPath(import.meta.url)));
  } catch { /* unresolvable — argv[1] may still answer */ }
  try {
    return resolveCliEntry(process.argv[1], moduleDir, (f) => fs.existsSync(f));
  } catch {
    return '';
  }
}

/**
 * A Windows path that can sit in a hook command WITHOUT quotes.
 *
 * Quoting is the obvious answer and it does not survive. Antigravity documents
 * that it runs a hook's `command` through `cmd /c <string>`, and a quoted token
 * inside that string comes back to cmd escaped — cmd then looks for a program
 * literally named `\"C:\Program Files\nodejs\node.exe\"`:
 *
 *   '\"C:\Program Files\nodejs\node.exe\"' is not recognized as an internal
 *   or external command, operable program or batch file.
 *
 * Live consequence, and the reason this is not cosmetic: PreToolUse runs BEFORE
 * every tool call and a failing handler is a hard block, so the agent could not
 * read a file or run git at all. It reported Node as missing — from a machine
 * where node.exe sits exactly where the command said. Wrapping the whole string
 * in another quote pair (the usual `cmd /c ""x" y"` trick) fares no better; it
 * fails differently ("The network path was not found").
 *
 * The escape is to have nothing worth quoting: 8.3 short names contain no
 * spaces, so `C:\PROGRA~1\nodejs\node.exe` passes through cmd, PowerShell and
 * git-bash untouched. 8.3 generation can be disabled per volume, so a short
 * name is never assumed — when one isn't available we fall back to quoting,
 * which is no worse than what shipped before.
 */
export function unquotedWindowsPath(p: string, toShort: (x: string) => string | null): string {
  if (!/\s/.test(p)) return p;
  try {
    const short = toShort(p);
    if (short && !/\s/.test(short)) return short;
  } catch { /* fall through to quoting */ }
  return `"${p}"`;
}

/**
 * The 8.3 short name for a path, via PowerShell's FileSystemObject.
 *
 * NOT via cmd. The obvious lookup is `cmd /c for %I in ("<p>") do @echo %~sI`,
 * and it is defeated by the very defect this exists to fix: the quoted path
 * reaches cmd escaped, the loop takes the literal `\"C:\Program Files\…\"` as
 * its filename, and the answer comes back as garbage rather than as an error —
 *
 *   C:\"C:\Program Files\nodejs\node.exe"
 *
 * which `fs.existsSync` then rejects, so every path silently reported "no short
 * name" and fell back to the broken quoting. PowerShell takes the path as a
 * single-quoted literal, which survives the same trip intact.
 *
 * MEMOIZED, and that is not an optimisation detail. originCmd() is called once
 * per hook ENTRY, not once per agent — a multi-agent install writes dozens —
 * and each call resolves two paths. Uncached, `origin enable` spawned
 * PowerShell dozens of times and hook-config-drift.test.ts went from passing to
 * a 30-SECOND TIMEOUT. The inputs are process.execPath and the CLI entry, which
 * cannot change within a process, so one lookup per distinct path is all this
 * can ever need. Null results are cached too — a volume with no 8.3 names must
 * not re-pay the spawn for every entry.
 */
const shortPathCache = new Map<string, string | null>();

function windowsShortPath(p: string): string | null {
  const hit = shortPathCache.get(p);
  if (hit !== undefined) return hit;
  const resolved = resolveWindowsShortPath(p);
  shortPathCache.set(p, resolved);
  return resolved;
}

function resolveWindowsShortPath(p: string): string | null {
  try {
    const out = execFileSync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      // Single-quoted PowerShell literal: '' is the escape for a quote inside one.
      `(New-Object -ComObject Scripting.FileSystemObject).GetFile('${p.replace(/'/g, "''")}').ShortPath`,
      // stderr is silenced deliberately: execFileSync inherits it, and a path
      // with no short name makes FileSystemObject throw a nine-line HRESULT
      // trace straight into the middle of `origin enable`'s output. The miss is
      // expected and handled — it must not look like a failure to the user.
    ], { encoding: 'utf-8', windowsHide: true, timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out && fs.existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

export function originCmd(cmd: string): string {
  if (isWindows()) {
    // The POSIX `PATH=dir:$PATH origin …` shim is invalid under cmd/PowerShell,
    // which is what agents run their hooks-json `command`/`bash` field through
    // on native Windows. Emit an absolute-path invocation instead — valid in
    // cmd, PowerShell, and git-bash alike — so agents WITHOUT a `powershell`
    // field (Cursor/Codex/Gemini/Claude/Antigravity) still fire on Windows.
    // (These commands are agent-run; git hooks use their own #!/bin/sh shim.)
    const args = cmd.replace(/^origin\b\s*/, '');

    // Prefer `node.exe <cli-entry.js>` over npm's `origin.cmd` shim. The shim is
    // a BATCH file, so every hook fire launches cmd.exe to interpret it — and
    // under a GUI agent (Codex Desktop) that cmd.exe gets a visible console
    // window. Codex fires session-start/user-prompt-submit/stop constantly, so
    // the user saw an endless stream of cmd windows. Invoking node directly
    // removes the interpreter entirely (one process instead of two).
    const entry = cliEntryScript();
    if (entry) {
      const node = unquotedWindowsPath(process.execPath, windowsShortPath);
      const js = unquotedWindowsPath(entry, windowsShortPath);
      return `${node} ${js} ${args}`.trim();
    }

    const bin = originBinaryPath();
    if (bin === 'origin') return cmd; // unresolved → rely on PATH
    return `${unquotedWindowsPath(bin, windowsShortPath)} ${args}`.trim();
  }
  const binDir = getOriginBinPath();
  if (binDir && binDir !== '/usr/bin' && binDir !== '/bin') {
    return posixPathShim(binDir, cmd);
  }
  return cmd;
}

/**
 * Escape a string for use INSIDE a POSIX double-quoted word: `"`, `$`, a
 * backtick and a backslash are the only characters still special there.
 */
export function shDoubleQuoteEscape(s: string): string {
  return s.replace(/["$`\\]/g, (c) => `\\${c}`);
}

/**
 * The unix `PATH=<binDir>:$PATH <cmd>` launcher prefix, with binDir QUOTED.
 *
 * It used to be emitted bare, so a bin dir containing a space (`/Users/John
 * Smith/.nvm/…/bin`) split the assignment into `PATH=/Users/John` followed by a
 * "command" named `Smith/.nvm/…:$PATH` — every agent hook and git hook exited
 * 127 and nothing was captured. `$PATH` stays inside the quotes unescaped so it
 * still expands. Detection (isOriginHookCommand, hook-config-health) keys off
 * the `hooks <agent>` tail, so the old bare form is still recognised and
 * replaced on re-install.
 */
export function posixPathShim(binDir: string, cmd: string): string {
  return `PATH="${shDoubleQuoteEscape(binDir)}:$PATH" ${cmd}`;
}

// True if a hook entry's command string is one Origin installed, in ANY shell
// form: the unix `PATH=… origin hooks cursor …`, the Windows `"C:\…\origin.cmd"
// hooks cursor …`, or a bare `origin hooks cursor …`. Keys off the shell-
// agnostic `hooks <agent>` marker (NOT the literal `origin hooks`, which the
// Windows form breaks) so idempotent re-install finds prior entries on every
// platform. Pass `agent` to scope to one agent's entries; omit to match any.
// The agent list comes from the registry (hook agents + legacy ids like
// `windsurf`), so a new hook agent is recognized without editing this regex.
//
// `hooks <agent>` alone is not enough: any other tool's `<tool> hooks
// claude-code stop` matched, and enable/disable then deleted that tool's hook
// as Origin's. So the tail must follow Origin's own launcher token, checked by
// a lookbehind so the match still STARTS at `hooks` (stripLauncherPaths slices
// from there):
//   - `origin`, `origin.cmd`, `origin.exe` as a whole token — at the start, or
//     after a space, `/`, `\` or a quote (bare, PATH shim, absolute path,
//     PowerShell `& '…\origin'`). `my-origin` is not a token boundary.
//   - a `.js` script path (Windows `node.exe <entry>` and PowerShell
//     `& '<node>' '<entry>'` forms). Any script name, not just
//     `dist/index.js`: resolveCliEntry trusts whatever real .js argv[1] the
//     CLI ran from, so that is what enable may have written.
// An optional closing quote (`"`, `'`, or `\"` in raw JSON text, which the
// health check scans) may sit between the launcher and the whitespace.
const ORIGIN_LAUNCHER_BEFORE_HOOKS =
  String.raw`(?<=(?:(?:^|[\s/\\"'])origin(?:\.cmd|\.exe)?|[/\\][^\s"'/\\]+\.js)(?:\\?["'])?\s+)`;

export const ORIGIN_HOOK_COMMAND_TAIL = new RegExp(
  `${ORIGIN_LAUNCHER_BEFORE_HOOKS}hooks (${recognizedHookToolIds().join('|')})\\b`,
);

export function isOriginHookCommand(cmd: unknown, agent?: string): boolean {
  if (typeof cmd !== 'string') return false;
  if (agent) {
    const id = agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${ORIGIN_LAUNCHER_BEFORE_HOOKS}hooks ${id}(?: |$)`).test(cmd);
  }
  return ORIGIN_HOOK_COMMAND_TAIL.test(cmd);
}

// Absolute path to the origin launcher, for embedding in native-shell hooks
// (the PowerShell variant below). Mirrors the unix PATH-shim's intent: agent
// processes may not inherit the install dir on PATH, so point at it directly.
function originBinaryPath(): string {
  try {
    const resolved = findExecutable('origin');
    if (resolved) return resolved;
  } catch { /* fall through */ }
  const binDir = getOriginBinPath();
  if (binDir) return path.join(binDir, isWindows() ? 'origin.cmd' : 'origin');
  return 'origin';
}

// PowerShell form of an `origin …` invocation, for the `powershell` field that
// Windsurf/Copilot hooks.json schemas run via `powershell -Command` on native
// Windows (the sh `PATH=dir:$PATH origin …` form is invalid there). The `&`
// call operator invokes an absolute path even when it contains spaces; a bare
// `origin` (no resolvable path) still works when the npm global bin is on PATH.
function originPowershellCmd(cmd: string): string {
  const args = cmd.replace(/^origin\b\s*/, '');
  // Prefer `node.exe <cli-entry.js>` — same reason as originCmd(): npm's `origin`
  // shim is a BATCH file, so invoking it spawns cmd.exe, and under a GUI agent
  // that cmd.exe gets a VISIBLE console window. Copilot fires hooks on every
  // lifecycle event, so the user saw a stream of black cmd windows. Calling node
  // directly removes the interpreter entirely.
  const entry = cliEntryScript();
  if (entry) {
    const node = `'${process.execPath.replace(/'/g, "''")}'`;
    const js = `'${entry.replace(/'/g, "''")}'`;
    return `& ${node} ${js} ${args}`.trim();
  }
  const bin = originBinaryPath();
  if (bin === 'origin') return `origin ${args}`.trim();
  const quoted = `'${bin.replace(/'/g, "''")}'`; // PS escapes ' by doubling it
  return `& ${quoted} ${args}`.trim();
}

// ─── Agent Definitions ────────────────────────────────────────────────────

export type AgentType = 'claude-code' | 'cursor' | 'gemini' | 'devin' | 'codex' | 'aider' | 'antigravity' | 'copilot';

interface AgentConfig {
  name: string;
  configDir: string;          // directory name (.claude, .cursor, .gemini)
  configFile: string;         // settings file name
  detectDir: string;          // dir to check for auto-detection
  command: string;            // CLI binary name
  hookCommand: string;        // origin hooks <agent> <event>
  installHooks: (gitRoot: string) => void;
}

// ─── Origin's Hook Payloads (single source of truth) ──────────────────────
//
// Everything Origin writes into an agent's hook config is BUILT HERE. The
// installers below merge these payloads in; `hook-config-health.ts` re-derives
// the SAME payloads to decide whether what sits on disk is still what the
// current code would write, and rewrites it when it isn't.
//
// Why the indirection: a hook-schema fix has to land in exactly one place and
// then reach installs that already exist. #1143 fixed Origin's Antigravity
// schema in the installer only, so every machine that had already run
// `origin enable` kept the rejected hooks.json — and agy discards a whole file
// on a single schema error, silently, so those machines captured nothing and
// reported nothing. A validator written separately from the writer would just
// be a second copy waiting to drift; deriving both from one payload can't.

export const CLAUDE_SESSION_END_HOOK_TIMEOUT_SEC = 60;

export function claudeHookEvents(): Record<string, any[]> {
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code session-start') }] }],
    Stop: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code stop') }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code user-prompt-submit') }] }],
    // Claude Code cancels SessionEnd hooks after max(1.5 s, their timeout):
    // without one, a `claude -p` exit killed this hook before it read its
    // payload, and the session stayed Running. 60 s is Claude's own cap.
    SessionEnd: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code session-end'), timeout: CLAUDE_SESSION_END_HOOK_TIMEOUT_SEC }] }],
    PreToolUse: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code pre-tool-use') }] }],
    PostToolUse: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code post-tool-use') }] }],
    // A FAILED tool call fires this instead of PostToolUse. Without it a failed
    // `git commit` left its commit claim up for the rest of the turn.
    PostToolUseFailure: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code post-tool-use-failure') }] }],
    // Claude is waiting on the human: a permission prompt, or idle at the
    // input prompt. Forwarded to the dashboard / browser push and, opt-in, a
    // desktop popup (agent-notify.ts). Adding it here is also what makes an
    // existing install read as drifted, so `origin upgrade`'s hook-config
    // repair writes it in without duplicating the other entries.
    Notification: [{ hooks: [{ type: 'command', command: originCmd('origin hooks claude-code notification') }] }],
  };
}

// Cursor 2.x reverted to the standard `sessionStart` / `sessionEnd` event
// names. Cursor 1.7 briefly used `agentSessionStart` / `agentSessionEnd` but
// 2.6+ rejects those as "Unknown hook type" and FAILS THE ENTIRE CONFIG
// — no Origin hook fires, no sessions reach the dashboard. Write under the
// current names. Valid types per Cursor 2.6's parser: beforeShellExecution,
// beforeMCPExecution, afterShellExecution, afterMCPExecution, beforeReadFile,
// afterFileEdit, beforeTabFileRead, afterTabFileEdit, stop, beforeSubmitPrompt,
// afterAgentResponse, afterAgentThought, sessionStart, sessionEnd, preCompact,
// subagentStart, subagentStop, preToolUse, postToolUse, postToolUseFailure.
function cursorHookEvents(): Record<string, any[]> {
  return {
    sessionStart: [{ command: originCmd('origin hooks cursor session-start') }],
    stop: [{ command: originCmd('origin hooks cursor stop') }],
    beforeSubmitPrompt: [{ command: originCmd('origin hooks cursor user-prompt-submit') }],
    sessionEnd: [{ command: originCmd('origin hooks cursor session-end') }],
    // afterFileEdit captures Cursor's StrReplace / write tool calls as they
    // happen. Cursor's git commits don't reliably trigger the global
    // post-commit hook (sandbox / worktree isolation), so AI Blame would
    // otherwise show empty diffs for Cursor sessions. Each edit-hook fire
    // re-scans the working tree against the per-prompt shadow and updates
    // the current prompt's mapping in place.
    afterFileEdit: [{ command: originCmd('origin hooks cursor after-file-edit') }],
    // The code map's answer when the agent searches for a code name. Hint
    // only: it records nothing, so Cursor's capture stays edit-based. The
    // matcher keeps Cursor from starting `origin` for every Read/Write. Cursor
    // shows a preToolUse hook's `additional_context` to the agent; it drops
    // `agent_message` on an allowed call (checked with cursor-agent, 2026-11-25).
    preToolUse: [{ command: originCmd('origin hooks cursor code-map-hint'), matcher: 'Shell|Grep' }],
  };
}

function geminiHookEvents(): Record<string, any[]> {
  return {
    SessionStart: [{ hooks: [{ name: 'origin-session-start', type: 'command', command: originCmd('origin hooks gemini session-start') }] }],
    SessionEnd: [
      { matcher: 'exit', hooks: [{ name: 'origin-session-end', type: 'command', command: originCmd('origin hooks gemini session-end') }] },
      { matcher: 'logout', hooks: [{ name: 'origin-session-end-logout', type: 'command', command: originCmd('origin hooks gemini session-end') }] },
    ],
    BeforeAgent: [{ hooks: [{ name: 'origin-before-agent', type: 'command', command: originCmd('origin hooks gemini user-prompt-submit') }] }],
    AfterAgent: [{ hooks: [{ name: 'origin-after-agent', type: 'command', command: originCmd('origin hooks gemini stop') }] }],
    // Gemini's TOOL-level events. Without these a Gemini session has no
    // per-command evidence at all: every file it writes is attributed by the
    // turn window, i.e. by whatever happened to be dirty, which in a shared
    // checkout is also a sibling agent's work.
    //
    // The names are `BeforeTool`/`AfterTool`, NOT `PreToolUse`/`PostToolUse`.
    // Gemini's own `HookEventName` enum lists BeforeTool, AfterTool,
    // BeforeAgent, AfterAgent, SessionStart, SessionEnd, PreCompress,
    // BeforeModel, AfterModel, BeforeToolSelection; `PreToolUse` appears only
    // in the `hooks migrate` EVENT_MAPPING as a Claude-Code alias it converts
    // FROM. Writing the Claude spelling here would have registered nothing and
    // failed silently — the same shape as the Antigravity schema bug.
    BeforeTool: [{ hooks: [{ name: 'origin-before-tool', type: 'command', command: originCmd('origin hooks gemini pre-tool-use') }] }],
    AfterTool: [{ hooks: [{ name: 'origin-after-tool', type: 'command', command: originCmd('origin hooks gemini post-tool-use') }] }],
  };
}

function devinHookEvents(): Record<string, any[]> {
  const dv = (sub: string) => ({ hooks: [{ type: 'command', command: originCmd(`origin hooks devin ${sub}`) }] });
  return {
    SessionStart: [dv('session-start')],
    Stop: [dv('stop')],
    UserPromptSubmit: [dv('user-prompt-submit')],
    SessionEnd: [dv('session-end')],
    // The code map's answer when Devin searches for a code name. Devin puts a
    // PostToolUse hook's hookSpecificOutput.additionalContext in front of the
    // agent and shows it nothing a PreToolUse returns (checked with devin
    // 3000.2.17, 2026-11-25). Hint only; `exec` is its shell, `grep` its search.
    PostToolUse: [{ matcher: 'exec|grep', hooks: [{ type: 'command', command: originCmd('origin hooks devin code-map-hint') }] }],
  };
}

/**
 * Where Devin CLI reads USER-level hooks: the "hooks" key of its user config.
 * It does not read ~/.devin/hooks.v1.json (that name is project-level only),
 * which is where Origin used to install them — so no Origin hook ever fired
 * for a globally enabled Devin (checked with devin 3000.2.17, 2026-11-25).
 */
export function devinUserConfigPath(home: string): string {
  if (isWindows()) {
    const appData = home === os.homedir() && process.env.APPDATA ? process.env.APPDATA : path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'devin', 'config.json');
  }
  return path.join(home, '.config', 'devin', 'config.json');
}

/** The old global location, which Devin never read. */
function legacyDevinUserHooksPath(home: string): string {
  return path.join(home, '.devin', 'hooks.v1.json');
}

/**
 * Take Origin's entries out of a Devin hooks.v1.json, keeping the user's own.
 * Deletes the file when nothing else is left in it.
 */
export function stripOriginDevinHooks(file: string): void {
  let doc: any;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return;
  let changed = false;
  for (const key of Object.keys(doc)) {
    if (!Array.isArray(doc[key])) continue;
    const kept = doc[key].filter((h: any) => !isOriginHookCommand(h?.hooks?.[0]?.command || h?.command));
    if (kept.length === doc[key].length) continue;
    changed = true;
    if (kept.length) doc[key] = kept; else delete doc[key];
  }
  if (!changed) return;
  backupExistingHooks(file);
  if (Object.keys(doc).length === 0) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n');
}

function cascadeHookEvents(): Record<string, any[]> {
  const cs = (sub: string) => ({
    command: originCmd(`origin hooks devin ${sub}`),
    powershell: originPowershellCmd(`origin hooks devin ${sub}`),
  });
  return {
    sessionStart: [cs('session-start')],
    stop: [cs('stop')],
    beforeSubmitPrompt: [cs('user-prompt-submit')],
    sessionEnd: [cs('session-end')],
  };
}

// Codex supports: SessionStart, Stop, UserPromptSubmit (no SessionEnd/BeforeAgent/AfterAgent)
//
// Stop gets Codex's own default (600s), not 10. Codex KILLS a hook at its
// timeout, and Stop is the hook that sends the turn: shadow window, commit
// patches, final-state hunks, then the PATCH. On this repo that routinely takes
// 30-80s (Claude Code's Stop, which has no Origin-set timeout, logs `update
// sent` 76s after `begin`). Codex session f53bd03d (2026-09-13): 17 Stops
// reached `calling api.updateSession`, 2 reached `promptChanges payload`, and
// NONE logged `update sent` or `update queued for retry` — every run's last
// line fell inside 10s of `begin`. Its 22 prompts survived only as the text
// rows #1618 pre-persists; every turn's capture was lost.
//
// The timeout is part of the hook identity Codex hashes for trust, so an
// install from before this change shows as "Modified" until `origin enable`
// re-runs and rewrites both the entry and its trusted_hash.
export const CODEX_STOP_HOOK_TIMEOUT_SEC = 600;

// SessionStart and UserPromptSubmit had 10s, and Codex kills them the same way.
// SessionStart registers the session; on this machine it ran 9.4s at the median
// and over 10s in 11 of 23 starts (2026-10-28, max 20s). A killed start leaves
// Codex working with no session: its commits get no Origin-Session stamp, and
// 195f4834 (an `origin issue start` Codex run, `hook: SessionStart Failed`) was
// later credited to another session. UserPromptSubmit spikes to 27-55s on this
// repo (see the shadow capture). 120s covers both with room and still bounds a
// hang — Claude Code gives the same hooks its 60s default.
export const CODEX_PROMPT_HOOK_TIMEOUT_SEC = 120;

function codexHookEvents(): Record<string, any[]> {
  return {
    SessionStart: [{ hooks: [{ type: 'command', command: originCmd('origin hooks codex session-start'), timeout: CODEX_PROMPT_HOOK_TIMEOUT_SEC }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: originCmd('origin hooks codex user-prompt-submit'), timeout: CODEX_PROMPT_HOOK_TIMEOUT_SEC }] }],
    Stop: [{ hooks: [{ type: 'command', command: originCmd('origin hooks codex stop'), timeout: CODEX_STOP_HOOK_TIMEOUT_SEC }] }],
  };
}

// Capture runs on three agy hook events — Stop, PreToolUse, PostToolUse
// (verified against the binary; SessionStart/UserPromptSubmit/SessionEnd do
// not exist). PreInvocation, listed in agy's embedded hook docs and accepted
// by agy 1.5.9, only delivers the code map hint.
// PostToolUse drives in-session capture (it carries conversationId +
// transcriptPath); Stop finalizes; PreToolUse must return a decision so it
// never blocks the agent.
//
// The two event families take DIFFERENT shapes, and getting either wrong is
// not a partial failure — agy rejects the whole hooks.json and silently runs
// no hooks at all, so capture goes to zero with nothing in any log:
//   - PreToolUse/PostToolUse are "grouped": a `matcher` regex over the tool
//     name wrapping a `hooks` array. "*" matches every tool. A group with no
//     `matcher` is invalid.
//   - Stop is "flat": the handler objects sit directly in the array, with no
//     `matcher`/`hooks` wrapper. Wrapping it produces a handler with no
//     `command` (a required field).
function antigravityHookGroup(): Record<string, any> {
  return {
    enabled: true,
    PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: originCmd('origin hooks antigravity post-tool-use') }] }],
    Stop: [{ type: 'command', command: originCmd('origin hooks antigravity stop') }],
    PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: originCmd('origin hooks antigravity pre-tool-use') }] }],
    // Fires before each model step. Delivers the code map answer PreToolUse
    // queued for a search, as an ephemeralMessage: the one hook output a real
    // agy run (1.5.9) showed reaching the agent. Flat, like Stop.
    PreInvocation: [{ type: 'command', command: originCmd('origin hooks antigravity pre-invocation') }],
  };
}

// The Copilot CLI uses camelCase event names (sessionStart, userPromptSubmitted,
// agentStop, sessionEnd — NOT the PascalCase VS-Code variants) and runs command
// hooks from the `bash` field. We set `command` as a documented fallback, and a
// `powershell` variant so the hook also fires under native Windows PowerShell.
// (docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks)
function copilotHookDocument(): Record<string, any> {
  const cmd = (event: string) => originCmd(`origin hooks copilot ${event}`);
  const hook = (event: string) => [{
    type: 'command',
    bash: cmd(event),
    command: cmd(event),
    powershell: originPowershellCmd(`origin hooks copilot ${event}`),
  }];
  return {
    version: 1,
    hooks: {
      sessionStart: hook('session-start'),
      userPromptSubmitted: hook('user-prompt-submit'),
      agentStop: hook('stop'),
      sessionEnd: hook('session-end'),
      // The code map's answer when Copilot searches for a code name. Hint only.
      // Copilot puts a preToolUse hook's top-level `additionalContext` in front
      // of the agent (permissionDecisionReason, hookSpecificOutput and
      // systemMessage never arrive), and honours `matcher`, so other tools never
      // start `origin` (checked with copilot 1.0.98, 2026-11-25).
      preToolUse: [{ ...hook('code-map-hint')[0], matcher: 'bash|grep' }],
    },
  };
}

/**
 * One Origin-owned region of one agent config file, described well enough to
 * be both WRITTEN and CHECKED generically.
 */
export interface HookConfigSpec {
  agent: AgentType;
  /** Absolute path of the config file for a given install base. */
  filePath: (basePath: string) => string;
  /** Display path, `~`-relative for a global install. */
  label: (basePath: string) => string;
  /**
   * Key path to Origin's region inside the parsed JSON (`[]` = document root),
   * or a function of the install base when the global and repo files differ.
   */
  at: string[] | ((basePath: string) => string[]);
  /**
   * A file this agent's hooks USED to be installed in and that it no longer
   * reads. Origin entries found only there read as stale, so a repair moves
   * them; `afterRepair` then sweeps them out of the old file.
   */
  legacyFilePath?: (basePath: string) => string | null;
  /**
   * `events` — `at` holds an event→entries map Origin SHARES with the user's
   *   own hooks; only entries carrying an Origin command belong to us.
   * `owned`  — everything at `at` is Origin's, and is replaced wholesale.
   */
  mode: 'events' | 'owned';
  /** Exactly what Origin's installer writes there right now. */
  expected: () => any;
  /** Setups where Origin deliberately installs nothing (so nothing to check). */
  skip?: () => boolean;
  /**
   * Runs after a drift repair rewrote this config, for state the agent keeps
   * ELSEWHERE that must agree with the rewritten entries (Codex's trusted hashes).
   */
  afterRepair?: (basePath: string) => void;
}

const isGlobalBase = (basePath: string) => basePath === os.homedir();

// Aider is deliberately absent: its config is an append-only YAML block in
// `.aider.conf.yml`, not a hook schema, and it is neither auto-detected nor
// global-capable. There is no drift class to heal there.
export const HOOK_CONFIG_SPECS: HookConfigSpec[] = [
  {
    agent: 'claude-code',
    filePath: (b) => path.join(b, '.claude', 'settings.json'),
    label: (b) => (isGlobalBase(b) ? '~/.claude/settings.json' : '.claude/settings.json'),
    at: ['hooks'],
    mode: 'events',
    expected: claudeHookEvents,
  },
  {
    agent: 'cursor',
    filePath: (b) => path.join(b, '.cursor', 'hooks.json'),
    label: (b) => (isGlobalBase(b) ? '~/.cursor/hooks.json' : '.cursor/hooks.json'),
    at: ['hooks'],
    mode: 'events',
    expected: cursorHookEvents,
  },
  {
    agent: 'gemini',
    filePath: (b) => path.join(b, '.gemini', 'settings.json'),
    label: (b) => (isGlobalBase(b) ? '~/.gemini/settings.json' : '.gemini/settings.json'),
    at: ['hooks'],
    mode: 'events',
    expected: geminiHookEvents,
  },
  {
    // Global: the "hooks" key of Devin's user config. A repo: .devin/hooks.v1.json,
    // whose whole document is the hooks map. See devinUserConfigPath.
    agent: 'devin',
    filePath: (b) => (isGlobalBase(b) ? devinUserConfigPath(b) : path.join(b, '.devin', 'hooks.v1.json')),
    label: (b) => (isGlobalBase(b) ? (isWindows() ? '%APPDATA%\\devin\\config.json' : '~/.config/devin/config.json') : '.devin/hooks.v1.json'),
    at: (b) => (isGlobalBase(b) ? ['hooks'] : []),
    mode: 'events',
    expected: devinHookEvents,
    legacyFilePath: (b) => (isGlobalBase(b) ? legacyDevinUserHooksPath(b) : null),
    afterRepair: (b) => { if (isGlobalBase(b)) stripOriginDevinHooks(legacyDevinUserHooksPath(b)); },
  },
  {
    // Transition shim for the ex-Windsurf desktop GUI — see
    // installLegacyCascadeHooks.
    agent: 'devin',
    filePath: (b) => path.join(b, '.windsurf', 'hooks.json'),
    label: (b) => (isGlobalBase(b) ? '~/.windsurf/hooks.json' : '.windsurf/hooks.json'),
    at: ['hooks'],
    mode: 'events',
    expected: cascadeHookEvents,
  },
  {
    agent: 'codex',
    filePath: (b) => path.join(b, '.codex', 'hooks.json'),
    label: (b) => (isGlobalBase(b) ? '~/.codex/hooks.json' : '.codex/hooks.json'),
    at: ['hooks'],
    mode: 'events',
    expected: codexHookEvents,
    // Windows Codex capture is the rollout watcher; hooks are never installed
    // there (they can't run in Codex's sandbox and surface as red errors).
    skip: () => isWindows(),
    afterRepair: (b) => refreshCodexHookTrust(b),
  },
  {
    agent: 'antigravity',
    filePath: (b) => (isGlobalBase(b)
      ? path.join(b, '.gemini', 'config', 'hooks.json')
      : path.join(b, '.agents', 'hooks.json')),
    label: (b) => (isGlobalBase(b) ? '~/.gemini/config/hooks.json' : '.agents/hooks.json'),
    at: ['origin'],
    mode: 'owned',
    expected: antigravityHookGroup,
  },
  {
    agent: 'copilot',
    filePath: (b) => (isGlobalBase(b)
      ? path.join(os.homedir(), '.copilot', 'hooks', 'origin.json')
      : path.join(b, '.github', 'hooks', 'origin.json')),
    label: (b) => (isGlobalBase(b) ? '~/.copilot/hooks/origin.json' : '.github/hooks/origin.json'),
    // A dedicated file Origin owns end to end — Copilot merges every *.json in
    // the dir, so there is nothing of the user's to preserve.
    at: [],
    mode: 'owned',
    expected: copilotHookDocument,
  },
];

export function agentDisplayName(agent: AgentType): string {
  return AGENTS[agent]?.name || agent;
}

/** Re-run an agent's full installer (hooks plus everything else `enable` wires). */
/**
 * Claude Code shows plan limits only to its status line, so Origin becomes the
 * status line (the user's own still runs and shows). Global, whichever repo
 * was enabled: the status line is a per-user setting. Never fails enable.
 */
export function enableClaudeStatusLine(): void {
  try {
    if (ensureStatusLine(originCmd('origin statusline'))) {
      console.log(chalk.gray('    • Plan limits — 5-hour and weekly use, via the status line (origin statusline --uninstall to stop)'));
    }
  } catch { /* plan limits are a nicety; capture is what enable is for */ }
}

export function reinstallAgentHooks(agent: AgentType, basePath: string): void {
  AGENTS[agent].installHooks(basePath);
}

// ── Claude Code Hooks ──────────────────────────────────────────────────────

export function installClaudeHooks(gitRoot: string): void {
  const claudeDir = path.join(gitRoot, '.claude');
  const settingsPath = path.join(claudeDir, 'settings.json');

  if (!fs.existsSync(claudeDir)) {
    fs.mkdirSync(claudeDir, { recursive: true });
  }

  let settings: Record<string, any> = {};
  if (fs.existsSync(settingsPath)) {
    backupExistingHooks(settingsPath);
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')); } catch { settings = {}; }
  }

  if (!settings.hooks) settings.hooks = {};

  const hooks = claudeHookEvents();

  for (const [eventType, entries] of Object.entries(hooks)) {
    if (!settings.hooks[eventType]) settings.hooks[eventType] = [];
    settings.hooks[eventType] = filterOriginHooks(settings.hooks[eventType]);
    settings.hooks[eventType].push(...entries);
  }

  // F17: Add permission deny rules for reading/editing origin session files
  if (!settings.permissions) settings.permissions = {};
  if (!settings.permissions.deny) settings.permissions.deny = [];
  const denyRules = [
    'Read(.git/origin-session*.json)',
    'Read(.origin.json)',
    'Edit(.git/origin-session*.json)',
    'Edit(.origin.json)',
  ];
  for (const rule of denyRules) {
    if (!settings.permissions.deny.includes(rule)) {
      settings.permissions.deny.push(rule);
    }
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  const claudeLabel = gitRoot === os.homedir() ? `~/.claude/settings.json` : `.claude/settings.json`;
  console.log(chalk.green(`  ✓ Hooks installed in ${claudeLabel}`));

  // Sweep the OPPOSITE settings layer(s) so we don't end up registered at
  // multiple levels — Claude Code merges all of them and the hook would fire
  // once per registration. Symptom: every API call doubled, every state-file
  // write doubled, two heartbeats per session. The runtime hook handler also
  // self-heals (see dedupeOriginHookLayers in commands/hooks.ts), but doing
  // it here on the install path means users who actively re-ran `enable`
  // get cleaned synchronously without waiting for the next prompt to fire.
  try {
    cleanupOriginClaudeHooksOutsideOf(settingsPath);
  } catch (err: any) {
    console.log(chalk.gray(`  (couldn't sweep cross-layer hook duplicates: ${err?.message || err})`));
  }
}

/**
 * Strip Origin's claude-code hook entries from every .claude/settings.json
 * EXCEPT the canonical one we just wrote. Walks ~/.claude/, the current
 * project root, and any worktrees nested under the project. Idempotent —
 * no-ops when nothing matches.
 */
function cleanupOriginClaudeHooksOutsideOf(canonicalPath: string): void {
  const candidates = new Set<string>();
  // User-level
  candidates.add(path.join(os.homedir(), '.claude', 'settings.json'));
  // Project root + worktrees. cwd is reliable here because `enable` already
  // resolved gitRoot from cwd; if user passed --global we still want to
  // sweep the local project they're standing in.
  const cwdRoot = getGitRoot() || process.cwd();
  candidates.add(path.join(cwdRoot, '.claude', 'settings.json'));
  const worktreesDir = path.join(cwdRoot, '.claude', 'worktrees');
  try {
    for (const entry of fs.readdirSync(worktreesDir)) {
      candidates.add(path.join(worktreesDir, entry, '.claude', 'settings.json'));
    }
  } catch { /* no worktrees dir — fine */ }

  for (const p of candidates) {
    if (p === canonicalPath) continue;
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (!hasOriginClaudeHooksInSettings(parsed)) continue;
      stripOriginClaudeHooksFromParsedSettings(parsed);
      fs.writeFileSync(p, JSON.stringify(parsed, null, 2) + '\n');
      const rel = p.startsWith(os.homedir() + '/') ? '~' + p.slice(os.homedir().length) : p;
      console.log(chalk.gray(`    • Removed duplicate Origin hooks from ${rel}`));
    } catch { /* unreadable or write-blocked — skip */ }
  }
}

function hasOriginClaudeHooksInSettings(parsed: any): boolean {
  if (!parsed?.hooks) return false;
  for (const event of Object.keys(parsed.hooks)) {
    const entries = parsed.hooks[event];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry?.hooks || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) {
        if (isOriginHookCommand(h?.command, 'claude-code')) {
          return true;
        }
      }
    }
  }
  return false;
}

function stripOriginClaudeHooksFromParsedSettings(parsed: any): void {
  if (!parsed?.hooks) return;
  for (const event of Object.keys(parsed.hooks)) {
    const entries = parsed.hooks[event];
    if (!Array.isArray(entries)) continue;
    parsed.hooks[event] = entries.filter((entry: any) => {
      if (!entry?.hooks || !Array.isArray(entry.hooks)) return true;
      return !entry.hooks.some((h: any) =>
        isOriginHookCommand(h?.command, 'claude-code')
      );
    });
    if (parsed.hooks[event].length === 0) {
      delete parsed.hooks[event];
    }
  }
}

// ── Cursor Hooks ───────────────────────────────────────────────────────────

export function installCursorHooks(gitRoot: string): void {
  const cursorDir = path.join(gitRoot, '.cursor');
  const hooksPath = path.join(cursorDir, 'hooks.json');

  if (!fs.existsSync(cursorDir)) {
    fs.mkdirSync(cursorDir, { recursive: true });
  }

  let config: Record<string, any> = { version: 1, hooks: {} };
  if (fs.existsSync(hooksPath)) {
    backupExistingHooks(hooksPath);
    try { config = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { config = { version: 1, hooks: {} }; }
  }

  if (!config.hooks) config.hooks = {};

  const hooks = cursorHookEvents();

  // Strip our entries from the now-invalid event names so an upgrade from a
  // CLI that wrote `agentSessionStart` / `agentSessionEnd` doesn't leave the
  // whole config un-parseable. Cursor 2.6 rejects the entire hooks.json when
  // ANY hook type is unknown, so this cleanup is required, not optional.
  for (const legacy of ['agentSessionStart', 'agentSessionEnd']) {
    if (Array.isArray(config.hooks[legacy])) {
      config.hooks[legacy] = config.hooks[legacy].filter(
        (h: any) => !isOriginHookCommand(h.command, 'cursor')
      );
      if (config.hooks[legacy].length === 0) delete config.hooks[legacy];
    }
  }

  for (const [eventType, entries] of Object.entries(hooks)) {
    if (!config.hooks[eventType]) config.hooks[eventType] = [];
    // Use `includes` not `startsWith` — installed commands carry a PATH=
    // prefix (e.g. `PATH=/opt/homebrew/bin:$PATH origin hooks cursor stop`)
    // which broke the previous startsWith check and produced duplicates on
    // every re-run of `origin enable`.
    config.hooks[eventType] = config.hooks[eventType].filter(
      (h: any) => !isOriginHookCommand(h.command)
    );
    config.hooks[eventType].push(...entries);
  }

  fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
  const cursorLabel = gitRoot === os.homedir() ? `~/.cursor/hooks.json` : `.cursor/hooks.json`;
  console.log(chalk.green(`  ✓ Hooks installed in ${cursorLabel}`));
}

// ── Gemini CLI Hooks ───────────────────────────────────────────────────────

export function installGeminiHooks(gitRoot: string): void {
  const geminiDir = path.join(gitRoot, '.gemini');
  const settingsPath = path.join(geminiDir, 'settings.json');

  if (!fs.existsSync(geminiDir)) {
    fs.mkdirSync(geminiDir, { recursive: true });
  }

  let settings: Record<string, any> = {};
  if (fs.existsSync(settingsPath)) {
    backupExistingHooks(settingsPath);
    try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')); } catch { settings = {}; }
  }

  // Gemini requires hooksConfig.enabled = true
  settings.hooksConfig = { enabled: true };
  if (!settings.hooks) settings.hooks = {};

  const hooks = geminiHookEvents();

  for (const [eventType, entries] of Object.entries(hooks)) {
    if (!settings.hooks[eventType]) settings.hooks[eventType] = [];
    // Remove existing Origin hooks
    settings.hooks[eventType] = settings.hooks[eventType].filter((entry: any) => {
      if (entry.hooks) {
        entry.hooks = entry.hooks.filter(
          (h: any) => !isOriginHookCommand(h.command)
        );
        return entry.hooks.length > 0;
      }
      return !isOriginHookCommand(entry.command);
    });
    settings.hooks[eventType].push(...entries);
  }

  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  const geminiLabel = gitRoot === os.homedir() ? `~/.gemini/settings.json` : `.gemini/settings.json`;
  console.log(chalk.green(`  ✓ Hooks installed in ${geminiLabel}`));
}

// ── Devin Hooks ───────────────────────────────────────────────────────────
// Devin (Cognition; formerly Windsurf) exposes lifecycle hooks through the
// Devin CLI at `.devin/hooks.v1.json`, using the SAME format and event names
// as Claude Code — top-level PascalCase event keys, each an array of
// `{ hooks: [{ type: 'command', command }] }`, no wrapper. The stdin payload
// (session_id, prompt, transcript_path) matches Claude Code's, so the runtime
// handler reuses the claude-code path. See docs.devin.ai/cli/extensibility/
// hooks/lifecycle-hooks. (Devin Desktop, the ex-Windsurf GUI, has no third-
// party hooks — it uses MCP servers + rules in .devin/rules/, which Origin's
// context injection targets at hook time.)

export function installDevinHooks(gitRoot: string): void {
  // A global install goes in the "hooks" key of Devin's user config — the
  // only user-level place Devin CLI reads — and the old ~/.devin/hooks.v1.json
  // entries (never read) are swept out. A repo install stays in the repo's
  // .devin/hooks.v1.json, which Devin does read.
  const isGlobal = gitRoot === os.homedir();
  const hooksPath = isGlobal ? devinUserConfigPath(gitRoot) : path.join(gitRoot, '.devin', 'hooks.v1.json');
  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });

  let doc: Record<string, any> = {};
  if (fs.existsSync(hooksPath)) {
    backupExistingHooks(hooksPath);
    try { doc = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { doc = {}; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {};
  }
  if (isGlobal && (!doc.hooks || typeof doc.hooks !== 'object' || Array.isArray(doc.hooks))) doc.hooks = {};
  const config: Record<string, any> = isGlobal ? doc.hooks : doc;

  const hooks = devinHookEvents();

  for (const [eventType, entries] of Object.entries(hooks)) {
    if (!config[eventType]) config[eventType] = [];
    config[eventType] = config[eventType].filter(
      (h: any) => !isOriginHookCommand(h?.hooks?.[0]?.command || h?.command),
    );
    config[eventType].push(...entries);
  }

  fs.writeFileSync(hooksPath, JSON.stringify(doc, null, 2) + '\n');
  if (isGlobal) stripOriginDevinHooks(legacyDevinUserHooksPath(gitRoot));
  const devinLabel = isGlobal
    ? (isWindows() ? '%APPDATA%\\devin\\config.json' : '~/.config/devin/config.json')
    : '.devin/hooks.v1.json';
  console.log(chalk.green(`  ✓ Hooks installed in ${devinLabel}`));

  // Transition: the Devin/Windsurf DESKTOP GUI still runs Cascade, which reads
  // the legacy `.windsurf/hooks.json` (Cascade schema), NOT `.devin/hooks.v1`.
  // Install both so GUI Cascade sessions keep capturing until Cascade is fully
  // retired. Both point at the same `origin hooks devin` handler.
  installLegacyCascadeHooks(gitRoot);
}

// Legacy Windsurf Cascade hooks — the ex-Windsurf desktop GUI reads
// `.windsurf/hooks.json` with camelCase event names and prefers the
// `powershell` field on Windows. Points at `origin hooks devin` (the Cascade
// slug `hooks windsurf` command was removed in the rebrand). Kept as a
// transition shim; safe to drop once Cascade is gone everywhere.
function installLegacyCascadeHooks(gitRoot: string): void {
  const windsurfDir = path.join(gitRoot, '.windsurf');
  const hooksPath = path.join(windsurfDir, 'hooks.json');
  if (!fs.existsSync(windsurfDir)) fs.mkdirSync(windsurfDir, { recursive: true });

  let config: Record<string, any> = { version: 1, hooks: {} };
  if (fs.existsSync(hooksPath)) {
    backupExistingHooks(hooksPath);
    try { config = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { config = { version: 1, hooks: {} }; }
  }
  if (!config.hooks) config.hooks = {};

  const hooks = cascadeHookEvents();
  for (const [eventType, entries] of Object.entries(hooks)) {
    if (!config.hooks[eventType]) config.hooks[eventType] = [];
    config.hooks[eventType] = config.hooks[eventType].filter((h: any) => !isOriginHookCommand(h.command));
    config.hooks[eventType].push(...entries);
  }
  fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
  const label = gitRoot === os.homedir() ? `~/.windsurf/hooks.json` : `.windsurf/hooks.json`;
  console.log(chalk.green(`  ✓ Cascade hooks installed in ${label} (desktop transition)`));
}

// ── GitHub Copilot CLI Hooks ─────────────────────────────────────────────
// Copilot CLI supports lifecycle hooks (docs.github.com/copilot/reference/
// hooks-reference). Repo-level hooks live in .github/hooks/*.json; user-level in
// ~/.copilot/hooks/*.json. Schema: { version, hooks: { EventName: [{ type, command }] } }
// with VS-Code-compatible PascalCase event names. stdin delivers session_id,
// prompt (UserPromptSubmit) and transcript_path (Stop) — the same shape as Claude
// Code, so capture flows through the generic hook path (no bespoke parser needed).
export function installCopilotHooks(gitRoot: string): void {
  const isGlobal = gitRoot === os.homedir();
  const hooksDir = isGlobal
    ? path.join(os.homedir(), '.copilot', 'hooks')
    : path.join(gitRoot, '.github', 'hooks');
  const hooksPath = path.join(hooksDir, 'origin.json');

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  // A dedicated file we own entirely — Copilot merges every *.json in the dir,
  // so there's nothing to preserve/back up here (unlike the shared settings of
  // the other agents).
  //
  const config = copilotHookDocument();

  fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
  const label = isGlobal ? '~/.copilot/hooks/origin.json' : '.github/hooks/origin.json';
  console.log(chalk.green(`  ✓ Hooks installed in ${label}`));
}

// ── Codex CLI Hooks ──────────────────────────────────────────────────────

// Windows watcher-only cleanup: remove every Origin-written Codex hook artifact
// so Codex stops trying (and failing) to run them, while leaving the user's own
// config and the `[features] hooks` flag untouched. Strips:
//   1. Origin hook entries from any standalone .codex/hooks.json (deleting the
//      file only if it held nothing but Origin hooks).
//   2. Origin's delimited `# origin-codex-inline-hooks-*` and
//      `# origin-trusted-hooks-*` blocks from ~/.codex/config.toml, plus any
//      un-delimited `[hooks.state."<source>:…"]` trust tables a pre-marker CLI
//      left behind (keyed on either the hooks.json or config.toml source path).
// Idempotent and best-effort — a leftover only means Codex logs a benign hook
// error until the next `origin enable`.
// A `[hooks.state."<source-path>:…"]` key stores the source path, and the path
// separators land in the TOML file either SINGLE-escaped (`C:\Users`, e.g. a
// hand-written or older config) or DOUBLE-escaped (`C:\\Users`, TOML basic-string
// escaping the CLI itself emits). Build a regex fragment for the path that
// matches BOTH — regex-escape each non-backslash run, and let every path
// separator match one-or-two literal backslashes. On POSIX (no backslashes) this
// is just the escaped path. Without this, the Windows strip silently no-ops on a
// double- or single-backslash config that the other form was written for.
export function backslashTolerantPathRe(p: string): string {
  return p
    .split('\\')
    .map((seg) => seg.replace(/[.*+?^${}()|[\]]/g, '\\$&'))
    .join('(?:\\\\){1,2}');
}

function stripOriginCodexHooksWindows(hooksPath: string, configTomlPath: string): void {
  // 1. Standalone hooks.json.
  try {
    if (fs.existsSync(hooksPath)) {
      backupExistingHooks(hooksPath);
      let existing: Record<string, any> = {};
      try { existing = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { existing = {}; }
      if (existing.hooks && typeof existing.hooks === 'object') {
        for (const ev of Object.keys(existing.hooks)) {
          existing.hooks[ev] = filterOriginHooks(existing.hooks[ev] || []);
          if (existing.hooks[ev].length === 0) delete existing.hooks[ev];
        }
      }
      const stillHasHooks = existing.hooks && Object.keys(existing.hooks).length > 0;
      const stillHasOtherKeys = Object.keys(existing).some((k) => k !== 'hooks');
      if (!stillHasHooks && !stillHasOtherKeys) {
        fs.rmSync(hooksPath, { force: true });
      } else {
        fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2) + '\n');
      }
    }
  } catch { /* best-effort */ }

  // 2. config.toml inline + trust blocks. Preserve everything else (incl. the
  //    [features] hooks flag — we do NOT flip it here).
  try {
    if (!fs.existsSync(configTomlPath)) return;
    const toml = fs.readFileSync(configTomlPath, 'utf-8');
    let next = toml;
    next = next.replace(/\n# origin-trusted-hooks-begin[\s\S]*?# origin-trusted-hooks-end\n?/g, '');
    next = next.replace(/\n# origin-codex-inline-hooks-begin[\s\S]*?# origin-codex-inline-hooks-end\n?/g, '');
    // Un-delimited orphan trust tables written by older CLIs, keyed on either
    // the hooks.json or the config.toml source path.
    for (const keySource of [hooksPath, configTomlPath]) {
      const orphanHookStateRe = new RegExp(
        `\\n\\[hooks\\.state\\."${backslashTolerantPathRe(keySource)}:[^"\\n]*"\\]\\s*\\n\\s*trusted_hash\\s*=\\s*"[^"\\n]*"\\s*`,
        'g',
      );
      next = next.replace(orphanHookStateRe, '\n');
    }
    if (next !== toml) {
      fs.writeFileSync(configTomlPath, next);
      console.log(chalk.gray('    • Removed stale Origin Codex hook blocks from ~/.codex/config.toml'));
    }
  } catch { /* best-effort */ }
}

export function installCodexHooks(gitRoot: string): void {
  const codexDir = path.join(gitRoot, '.codex');
  const hooksPath = path.join(codexDir, 'hooks.json');
  const globalCodexDir = path.join(os.homedir(), '.codex');
  const configTomlPath = path.join(globalCodexDir, 'config.toml');

  // ── Windows: watcher-only, NO Codex lifecycle hooks ──────────────────────
  // Codex's Windows sandbox blocks the hooks (they can't inject context or
  // capture) yet Codex still surfaces them as red "SessionStart/UserPromptSubmit/
  // Stop hook (failed)" errors. Capture on Windows is now the hook-independent
  // rollout watcher (`origin codex-watch`, auto-started by enable), so the hooks
  // are pure noise. Register NOTHING and STRIP any Origin hook blocks a prior
  // CLI wrote — leaving the user's own config and the [features] flag untouched.
  // macOS/Linux still install hooks (they work + do context injection) below.
  if (isWindows()) {
    stripOriginCodexHooksWindows(hooksPath, configTomlPath);
    console.log(chalk.green('  ✓ Codex capture on Windows uses the rollout watcher (origin codex-watch) — hooks are not installed'));
    return;
  }

  if (!fs.existsSync(codexDir)) {
    fs.mkdirSync(codexDir, { recursive: true });
  }

  const hooks = codexHookEvents();

  // macOS/Linux only (Windows returned early above — it's watcher-only). The
  // standalone .codex/hooks.json is the sole hook source here; inline config.toml
  // hooks are never written off Windows, so there is no double-source.
  {
    let config: Record<string, any> = { hooks: {} };
    if (fs.existsSync(hooksPath)) {
      backupExistingHooks(hooksPath);
      try { config = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { config = { hooks: {} }; }
    }
    if (!config.hooks) config.hooks = {};
    for (const [eventType, entries] of Object.entries(hooks)) {
      if (!config.hooks[eventType]) config.hooks[eventType] = [];
      config.hooks[eventType] = filterOriginHooks(config.hooks[eventType]);
      config.hooks[eventType].push(...entries);
    }
    fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
    const codexLabel = gitRoot === os.homedir() ? `~/.codex/hooks.json` : `.codex/hooks.json`;
    console.log(chalk.green(`  ✓ Hooks installed in ${codexLabel}`));
  }

  // Auto-enable the hooks feature flag in ~/.codex/config.toml so the user
  // doesn't need to pass `-c features.hooks=true` every time.
  //
  // Codex renamed this flag from `codex_hooks` to `hooks` and now logs a
  // deprecation warning on every launch when the old key is present (see
  // https://developers.openai.com/codex/config-basic#feature-flags). We
  // write the new canonical key, and if a user's config still has the
  // legacy `codex_hooks = true` we rewrite it in-place during this run.
  try {
    if (!fs.existsSync(globalCodexDir)) {
      fs.mkdirSync(globalCodexDir, { recursive: true });
    }
    let toml = '';
    if (fs.existsSync(configTomlPath)) {
      toml = fs.readFileSync(configTomlPath, 'utf-8');
    }
    const hasLegacy = /^[ \t]*codex_hooks\s*=\s*true/im.test(toml);
    const hasCanonical = /^[ \t]*hooks\s*=\s*true/im.test(toml);

    // Enable the canonical feature flag (dropping a redundant legacy
    // `codex_hooks = true` rather than renaming it into a duplicate).
    let next = ensureHooksFeatureFlag(toml);

    const trust = applyCodexHookTrust(next, hooks, hooksPath, configTomlPath);
    next = trust.next;

    if (next !== toml) {
      if (!writeConfigTomlVerified(configTomlPath, toml, next)) {
        console.log(chalk.red('    ✗ Refused to write ~/.codex/config.toml — generated TOML did not parse. Left your Codex config unchanged.'));
        console.log(chalk.yellow('    ⚠ Run: codex -c features.hooks=true'));
        return;
      }
      if (hasLegacy) {
        console.log(chalk.green('  ✓ Migrated Codex hooks flag from codex_hooks → hooks in ~/.codex/config.toml'));
      } else if (!hasCanonical) {
        console.log(chalk.green('  ✓ Codex hooks feature flag enabled in ~/.codex/config.toml'));
      } else {
        console.log(chalk.green('  ✓ Codex hooks feature flag already enabled in ~/.codex/config.toml'));
      }
      if (trust.trusted) {
        console.log(chalk.green('  ✓ Auto-trusted Codex hooks (skips `/hooks` review on next launch)'));
      }
      if (trust.inline) {
        console.log(chalk.green('  ✓ Registered Codex hooks inline in ~/.codex/config.toml (single source on Windows)'));
      }
    } else {
      console.log(chalk.green('  ✓ Codex hooks feature flag already enabled in ~/.codex/config.toml'));
    }
  } catch {
    // Non-fatal — user can still enable manually
    console.log(chalk.yellow('    ⚠ Could not auto-enable Codex hooks. Run: codex -c features.hooks=true'));
  }
}

/**
 * Write `next` to config.toml, but only if it is valid TOML. Backs up the
 * current file to config.toml.bak first (preserving any earlier backup), then
 * writes, then parses the result. If the result does not parse, the exact
 * pre-write contents are restored and `false` is returned — so a generated-TOML
 * bug can never leave Codex unbootable ("Error loading config.toml"). Returns
 * `true` on a verified write. `prev` is the exact content read before editing
 * (empty string if the file did not exist).
 */
function writeConfigTomlVerified(configTomlPath: string, prev: string, next: string): boolean {
  const backupPath = configTomlPath + '.bak';
  if (prev && fs.existsSync(configTomlPath) && !fs.existsSync(backupPath)) {
    try { fs.copyFileSync(configTomlPath, backupPath); } catch { /* best-effort */ }
  }
  fs.writeFileSync(configTomlPath, next);
  try {
    parseToml(next);
    return true;
  } catch {
    // Restore the exact prior state rather than leave a broken config.
    if (prev) {
      fs.writeFileSync(configTomlPath, prev);
    } else {
      fs.rmSync(configTomlPath, { force: true });
    }
    return false;
  }
}

/**
 * Origin's Codex trust state, applied to a config.toml text. Split out of
 * installCodexHooks so a drift repair can refresh the trusted hashes without
 * the rest of `enable`: the handler's command and timeout are part of the
 * hashed identity, so rewriting hooks.json alone leaves every changed hook
 * "Modified" instead of "Trusted".
 */
export function applyCodexHookTrust(
  toml: string,
  hooks: Record<string, any[]>,
  hooksPath: string,
  configTomlPath: string,
): { next: string; trusted: boolean; inline: boolean } {
  let next = toml;
  // Pre-approve our hooks so Codex 0.130+ doesn't gate them behind the
  // interactive `/hooks` review prompt. Each entry in hooks.json gets a
  // `trusted_hash` stored under `[hooks.state."<key>"]` in config.toml.
  // The hash is sha256 over canonical-JSON of the normalized hook
  // identity (event_name + matcher + hooks[]). Match Codex's own
  // normalization so the hash compares equal to what `/hooks` would
  // compute — otherwise the entry shows up as "Modified" instead of
  // "Trusted". See codex-rs/hooks/src/engine/discovery.rs.
  const eventLabelMap: Record<string, string> = {
    SessionStart: 'session_start',
    UserPromptSubmit: 'user_prompt_submit',
    Stop: 'stop',
    PreToolUse: 'pre_tool_use',
    PostToolUse: 'post_tool_use',
    PermissionRequest: 'permission_request',
    PreCompact: 'pre_compact',
    PostCompact: 'post_compact',
  };

  // A Codex build discovers hooks from up to four sources and "loads all
  // matching hooks" from every one: ~/.codex/hooks.json, <repo>/.codex/
  // hooks.json, and inline `[hooks]` in either config.toml. Origin has always
  // shipped the standalone ~/.codex/hooks.json file. The 2026-07 Codex DESKTOP
  // self-update (app v26.721.x) stopped discovering that user-global FILE
  // (openai/codex#27133), so Origin ALSO began registering the hooks INLINE in
  // ~/.codex/config.toml — a separate discovery source read through a different
  // code path (load_toml_hooks_from_layer) that survived the file-discovery
  // regression, is provably read by the updated build (its trusted_hash state
  // is honored), and dodges the worktree project-root discovery bug too.
  //
  // FIX 2: on Windows we now ship config.toml inline as the SINGLE source and
  // no longer write the standalone hooks.json (stripped above). That removes
  // the "loading hooks from both … prefer a single representation" warning and
  // the resulting double-fire on builds that discover BOTH — while STILL
  // working on the regressed Desktop build (inline is read by every build with
  // the hooks engine, stable since v0.124.0). macOS/Linux is unchanged: no
  // inline hooks, hooks.json remains the sole source. The runtime turn_id
  // dedup in commands/hooks.ts still guards any residual double-fire (e.g. a
  // stale hooks.json a user restored by hand).
  const alsoRegisterInlineConfig = isWindows();

  // The trusted_hash is a sha256 over canonical JSON of the NORMALIZED hook
  // identity (event_name + optional matcher + normalized handler) — it is
  // independent of WHICH source the hook came from. So the same hash trusts
  // the hook under every source; only the state KEY's `key_source` prefix
  // differs (the abs path to the file that declared it: hooks.json for the
  // standalone file, config.toml for the inline copy).
  type HashEntry = { eventLabel: string; groupIndex: number; handlerIndex: number; hash: string };
  const hashEntries: HashEntry[] = [];
  // Inline-TOML rendering of the same hooks, as `[[hooks.<Event>]]` groups
  // each holding `[[hooks.<Event>.hooks]]` handler tables.
  const inlineHookLines: string[] = [];
  for (const [pascalEvent, groups] of Object.entries(hooks)) {
    const eventLabel = eventLabelMap[pascalEvent];
    if (!eventLabel) continue;
    groups.forEach((group: any, groupIndex: number) => {
      if (alsoRegisterInlineConfig) {
        inlineHookLines.push(`\n[[hooks.${pascalEvent}]]`);
        if (group.matcher !== undefined && group.matcher !== null) {
          inlineHookLines.push(`matcher = ${tomlLiteralString(String(group.matcher))}`);
        }
      }
      (group.hooks || []).forEach((handler: any, handlerIndex: number) => {
        // Mirror Codex's HookHandlerConfig::Command normalization:
        //   timeout defaults to 600, capped to at least 1; async defaults
        //   to false; command_windows + statusMessage stay absent (None)
        //   when not present in our hooks.json.
        const timeoutSec = Math.max(1, typeof handler.timeout === 'number' ? handler.timeout : 600);
        const normalizedHook: Record<string, unknown> = {
          type: 'command',
          command: handler.command,
          timeout: timeoutSec,
          async: false,
        };
        const identity: Record<string, unknown> = {
          event_name: eventLabel,
          hooks: [normalizedHook],
        };
        if (group.matcher !== undefined && group.matcher !== null) {
          identity.matcher = group.matcher;
        }
        const canonical = sortObjectKeysDeep(identity);
        const json = JSON.stringify(canonical);
        const hash = crypto.createHash('sha256').update(json).digest('hex');
        hashEntries.push({ eventLabel, groupIndex, handlerIndex, hash });
        if (alsoRegisterInlineConfig) {
          inlineHookLines.push(
            `[[hooks.${pascalEvent}.hooks]]`,
            `type = "command"`,
            // TOML literal (single-quoted) string: no escape processing, so
            // the Windows `"C:\...\node.exe" "...\index.js" …` command — full
            // of backslashes and double-quotes — survives verbatim.
            `command = ${tomlLiteralString(String(handler.command))}`,
            `timeout = ${typeof handler.timeout === 'number' ? handler.timeout : 10}`,
          );
        }
      });
    });
  }

  // Emit one [hooks.state."<key>"] entry per (source, event, group, handler).
  // Single-source policy: on Windows the ONLY source is the inline config.toml
  // copy (hooks.json is not shipped), so trust just config.toml; off Windows
  // the sole source is the standalone hooks.json.
  const trustKeySources = alsoRegisterInlineConfig ? [configTomlPath] : [hooksPath];
  const trustedHashLines: string[] = [];
  for (const keySource of trustKeySources) {
    for (const { eventLabel, groupIndex, handlerIndex, hash } of hashEntries) {
      const key = `${keySource}:${eventLabel}:${groupIndex}:${handlerIndex}`;
      // TOML quoted-key with escaped backslashes/quotes inside.
      const safeKey = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      trustedHashLines.push(
        `\n[hooks.state."${safeKey}"]`,
        `trusted_hash = "sha256:${hash}"`,
      );
    }
  }
  // Strip any prior origin-managed trust tables so re-running origin enable
  // updates the hashes/commands in place instead of duplicating them (a TOML
  // duplicate-key parse failure would brick `codex`). We remove the markers
  // and the managed `[hooks.state."<source>:…"]` tables BY KEY, wherever they
  // sit — not as a begin→end span. A span strip deletes any Codex table a
  // re-serialize parked between the markers; and only removing an exact
  // in-block entry leaves a colliding out-of-block table able to brick the
  // parse. Matching the whole source-path prefix also subsumes the old
  // "orphan table" strip (keys the pre-marker CLI left un-delimited). The path
  // separators land SINGLE- or DOUBLE-escaped in the TOML key, so match both.
  const trustKeyPrefixRes = trustKeySources.map(
    (src) => new RegExp(`^${backslashTolerantPathRe(src)}:`),
  );
  next = stripOriginTrustTables(next, (k) => trustKeyPrefixRes.some((re) => re.test(k)));
  // The inline `[[hooks.*]]` block carries no stable per-table key, so it stays
  // marker-delimited and is still removed as a span (Windows single-source
  // only; never written on macOS/Linux).
  next = next.replace(/\n# origin-codex-inline-hooks-begin[\s\S]*?# origin-codex-inline-hooks-end\n?/g, '');
  if (inlineHookLines.length > 0) {
    // The inline hooks MUST precede the [hooks.state.*] trust tables: once a
    // `[hooks.state."x"]` header opens, subsequent `[[hooks.<Event>]]` arrays
    // are still valid TOML (distinct sub-keys of `hooks`), but keeping the
    // array-of-tables definitions together and ahead of the state tables is
    // the least surprising layout and avoids any header-reopen ambiguity.
    next = next.trimEnd()
      + '\n\n# origin-codex-inline-hooks-begin'
      + '\n# Auto-generated by `origin enable`. Mirrors ~/.codex/hooks.json inline'
      + '\n# so a Codex build that stopped discovering the standalone hooks.json'
      + '\n# file still finds Origin\'s hooks here. Duplicate fires are de-duped at'
      + '\n# runtime by Origin (keyed on Codex\'s turn_id).'
      + inlineHookLines.join('\n')
      + '\n# origin-codex-inline-hooks-end\n';
  }
  if (trustedHashLines.length > 0) {
    next = next.trimEnd()
      + '\n\n# origin-trusted-hooks-begin\n# Auto-generated by `origin enable`. Trusts the hooks above so'
      + '\n# Codex 0.130+ doesn\'t block them behind `/hooks` review.'
      + trustedHashLines.join('\n')
      + '\n# origin-trusted-hooks-end\n';
  }

  // Collapse any blank-line runs our removals/re-appends left behind so a
  // re-run is byte-identical (no slow accumulation of blank lines).
  next = next.replace(/\n{3,}/g, '\n\n');

  return { next, trusted: trustedHashLines.length > 0, inline: inlineHookLines.length > 0 };
}

/**
 * Re-trust Origin's Codex hooks at `basePath` after a drift repair rewrote
 * their hooks.json entries (`origin upgrade`, `doctor --fix`, `repair-hooks`).
 * Touches only Origin's trust blocks, never the `[features]` flag, so a repair
 * cannot switch on hooks the user turned off. No config.toml means `enable`
 * never set Codex up here: nothing to trust.
 */
export function refreshCodexHookTrust(basePath: string): void {
  if (isWindows()) return;
  const configTomlPath = path.join(os.homedir(), '.codex', 'config.toml');
  if (!fs.existsSync(configTomlPath)) return;
  const toml = fs.readFileSync(configTomlPath, 'utf-8');
  const { next } = applyCodexHookTrust(toml, codexHookEvents(), path.join(basePath, '.codex', 'hooks.json'), configTomlPath);
  if (next !== toml) writeConfigTomlVerified(configTomlPath, toml, next);
}

// Render a string as a TOML literal (single-quoted) string. Literal strings do
// NO escape processing, so backslashes and double-quotes pass through verbatim —
// exactly what Windows hook commands (`"C:\…\node.exe" "…\index.js" …`) need.
// A literal string cannot contain a single quote or newline; hook commands never
// do, but we fall back to a double-quoted basic string (with escapes) if one
// somehow appears, so we never emit invalid TOML.
function tomlLiteralString(value: string): string {
  if (!value.includes("'") && !value.includes('\n')) {
    return `'${value}'`;
  }
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `"${escaped}"`;
}

// Recursively sort object keys so JSON.stringify produces canonical output.
// Matches Codex's `canonical_json` (codex-rs/config/src/fingerprint.rs).
function sortObjectKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      out[k] = sortObjectKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out as unknown as T;
  }
  return value;
}

// ── Aider Hooks ───────────────────────────────────────────────────────────

function installAiderHooks(gitRoot: string): void {
  const aiderConfPath = path.join(gitRoot, '.aider.conf.yml');

  // Check if already configured
  let existingConf = '';
  if (fs.existsSync(aiderConfPath)) {
    existingConf = fs.readFileSync(aiderConfPath, 'utf-8');
  }

  if (existingConf.includes('# origin-hooks')) {
    console.log(chalk.gray('  ✓ Aider config already includes Origin settings'));
    return;
  }

  const originBlock = [
    '',
    '# origin-hooks',
    '# Enable git commit verification so Origin post-commit hook runs',
    'git-commit-verify: true',
    '# Notify Origin when LLM responses complete',
    `notifications-command: ${originCmd('origin hooks aider stop')}`,
    '',
  ].join('\n');

  fs.appendFileSync(aiderConfPath, originBlock);
  console.log(chalk.green('  ✓ Hooks installed in .aider.conf.yml'));
  console.log(chalk.gray('    • git-commit-verify: enabled (runs Origin post-commit hook)'));
  console.log(chalk.gray('    • notifications-command: origin hooks aider stop'));
}

// ── Antigravity CLI Hooks ─────────────────────────────────────────────────

// Antigravity (Google's agentic CLI/IDE, the successor to Gemini CLI) reads
// hooks from `.agents/hooks.json` in the workspace, or `~/.gemini/config/hooks.json`
// globally. The schema is a map of NAMED hook groups, each holding an event map
// keyed by Claude-Code-style event names (SessionStart, UserPromptSubmit, Stop,
// SessionEnd, PreToolUse, PostToolUse). We register everything under an "origin"
// group so removal is a single-key delete. Each hook receives JSON on stdin and
// (for PreToolUse) returns `{ "decision": "allow" | "deny" }` on stdout — the
// lifecycle events we wire here are observe-only, so they need no decision.
export function installAntigravityHooks(gitRoot: string): void {
  const isGlobalInstall = gitRoot === os.homedir();
  // Global config lives under the shared ~/.gemini dir; local config is the
  // workspace .agents/ dir.
  const hooksPath = isGlobalInstall
    ? path.join(gitRoot, '.gemini', 'config', 'hooks.json')
    : path.join(gitRoot, '.agents', 'hooks.json');

  fs.mkdirSync(path.dirname(hooksPath), { recursive: true });

  let config: Record<string, any> = {};
  if (fs.existsSync(hooksPath)) {
    backupExistingHooks(hooksPath);
    try { config = JSON.parse(fs.readFileSync(hooksPath, 'utf-8')); } catch { config = {}; }
  }

  config.origin = antigravityHookGroup();

  fs.writeFileSync(hooksPath, JSON.stringify(config, null, 2) + '\n');
  const label = isGlobalInstall ? '~/.gemini/config/hooks.json' : '.agents/hooks.json';
  console.log(chalk.green(`  ✓ Hooks installed in ${label}`));
}

// ── Hook Backup (F8) ──────────────────────────────────────────────────────

/**
 * Backup an existing hook configuration file before Origin modifies it.
 * Creates a .origin-backup copy so the user can restore it later.
 */
export function backupExistingHooks(filePath: string): void {
  if (!fs.existsSync(filePath)) return;

  const backupPath = filePath + '.origin-backup';

  // Don't overwrite an existing backup — only create on first install
  if (fs.existsSync(backupPath)) return;

  try {
    fs.copyFileSync(filePath, backupPath);
  } catch {
    // Best effort — don't block installation
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────

// Report whether a watcher got its logon auto-start, and say plainly what a
// failure costs. This used to print only on success, so when Defender blocked
// the old `schtasks` registration `origin enable` rendered an all-green wall
// and the user had no way to know that capture would stop at the next reboot.
// A persistence mechanism that fails silently is worse than none at all.
function reportLogonRegistration(
  label: string,
  result: { registered: boolean; reason: string },
): void {
  if (result.registered) {
    console.log(chalk.green(`  ✓ ${label} registered to relaunch at logon`));
    return;
  }
  // Not a failure: platforms we deliberately don't auto-start on.
  if (result.reason === 'not-windows') return;
  console.log(chalk.yellow(`  ⚠ ${label} could NOT be registered to relaunch at logon (${result.reason})`));
  console.log(chalk.gray(`     Capture works now, but stops after a reboot until you re-run \`origin enable\`.`));
}

function filterOriginHooks(entries: any[]): any[] {
  return entries.filter((entry: any) => {
    if (!entry.hooks) return true;
    return !entry.hooks.some((h: any) =>
      isOriginHookCommand(h.command)
    );
  });
}

export const AGENTS: Record<AgentType, AgentConfig> = {
  'claude-code': {
    name: 'Claude Code',
    configDir: '.claude',
    configFile: 'settings.json',
    detectDir: '.claude',
    command: 'claude',
    hookCommand: 'origin hooks claude-code',
    installHooks: installClaudeHooks,
  },
  cursor: {
    name: 'Cursor',
    configDir: '.cursor',
    configFile: 'hooks.json',
    detectDir: '.cursor',
    command: 'cursor',
    hookCommand: 'origin hooks cursor',
    installHooks: installCursorHooks,
  },
  gemini: {
    name: 'Gemini CLI',
    configDir: '.gemini',
    configFile: 'settings.json',
    detectDir: '.gemini',
    command: 'gemini',
    hookCommand: 'origin hooks gemini',
    installHooks: installGeminiHooks,
  },
  devin: {
    name: 'Devin',
    configDir: '.devin',
    configFile: 'hooks.v1.json',
    detectDir: '.devin',
    command: 'devin',
    hookCommand: 'origin hooks devin',
    installHooks: installDevinHooks,
  },
  codex: {
    name: 'Codex CLI',
    configDir: '.codex',
    configFile: 'hooks.json',
    detectDir: '.codex',
    command: 'codex',
    hookCommand: 'origin hooks codex',
    installHooks: installCodexHooks,
  },
  aider: {
    name: 'Aider',
    configDir: '.',
    configFile: '.aider.conf.yml',
    detectDir: '',
    command: 'aider',
    hookCommand: 'origin hooks aider',
    installHooks: installAiderHooks,
  },
  antigravity: {
    name: 'Antigravity',
    configDir: '.agents',
    configFile: 'hooks.json',
    detectDir: '.agents',
    // Antigravity's terminal binary is `agy`; detection also checks `.agents/`.
    command: 'agy',
    hookCommand: 'origin hooks antigravity',
    installHooks: installAntigravityHooks,
  },
  copilot: {
    name: 'GitHub Copilot',
    // Repo hooks live in .github/hooks/; global in ~/.copilot/hooks/ (handled in
    // installCopilotHooks). No reliable repo-local marker dir, so detection is by
    // the `copilot` CLI binary being on PATH.
    configDir: '.github/hooks',
    configFile: 'origin.json',
    detectDir: '',
    command: 'copilot',
    hookCommand: 'origin hooks copilot',
    installHooks: installCopilotHooks,
  },
};

function isInNpxCache(name: string): boolean {
  try {
    const npxCache = path.join(os.homedir(), '.npm', '_npx');
    if (!fs.existsSync(npxCache)) return false;
    const dirs = fs.readdirSync(npxCache);
    for (const d of dirs) {
      const bin = path.join(npxCache, d, 'node_modules', '.bin', name);
      if (fs.existsSync(bin)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

// Officially supported agents for auto-detection: the registry's `hooks:
// 'global'` agents. Aider ('repo-only') is installed only when named.
export const SUPPORTED_AGENTS = hookToolIds('global') as AgentType[];

function detectAgents(gitRoot: string): AgentType[] {
  const detected: AgentType[] = [];
  for (const [type, agent] of Object.entries(AGENTS).filter(([t]) => SUPPORTED_AGENTS.includes(t as AgentType)) as [AgentType, AgentConfig][]) {
    // Check for config directory
    if (agent.detectDir && fs.existsSync(path.join(gitRoot, agent.detectDir))) {
      detected.push(type);
      continue;
    }
    // Check if binary exists on PATH
    if (findExecutable(agent.command)) {
      detected.push(type);
      continue;
    }
    // Check npx cache (e.g. codex installed via npx)
    if (isInNpxCache(agent.command)) {
      detected.push(type);
    }
  }
  return detected;
}

// ─── Main Command ──────────────────────────────────────────────────────────

// Agents that support global (~/) hook installation — the same registry set.
// Aider's config is per-project, so it is excluded.
export const GLOBAL_CAPABLE_AGENTS = hookToolIds('global') as AgentType[];

export async function enableCommand(opts: { agent?: string; global?: boolean; local?: boolean; link?: string; agentSlug?: string; standalone?: boolean; mcp?: boolean }): Promise<void> {
  // Standalone mode doesn't require login
  const config = loadConfig();

  // `--standalone` forces local-only mode even when logged in (formerly
  // `origin init --standalone`). Flip the stored mode BEFORE the connected
  // checks below so machine registration / key probing are skipped and hooks
  // install for a purely-local setup.
  if (opts.standalone && isConnectedMode() && config) {
    config.mode = 'standalone';
    saveConfig(config);
    console.log(chalk.green('\n✓ Switched to standalone mode'));
    console.log(chalk.gray('  API credentials kept — run `origin config set mode auto` to reconnect.'));
  }

  // Default = global. Pass --local to scope hooks to the current repo
  // only. The legacy --global flag is still accepted (and is now a no-op
  // since it matches the default) for back-compat with existing scripts.
  const isGlobal = !opts.local;
  let basePath: string;

  if (isGlobal) {
    basePath = os.homedir();
    console.log(chalk.bold('\n🌐 Enabling Origin session tracking on this machine\n'));
    console.log(chalk.gray(`  Home directory: ${basePath}`));
    console.log(chalk.gray('  Every repo on this machine — past and future — gets tracked.'));
    console.log(chalk.gray('  Opt out with: origin enable --local (current repo only)'));
  } else {
    const gitRoot = getGitRoot();
    if (!gitRoot) {
      console.log(chalk.red('Not inside a git repository. Run this from your project directory.'));
      console.log(chalk.gray('  Or drop --local to install machine-wide hooks instead.'));
      process.exit(1);
    }
    basePath = gitRoot;
    console.log(chalk.bold('\n🔗 Enabling Origin session tracking for this repo\n'));
  }

  // Validate the stored API key before touching hooks. If the key was
  // rotated/revoked (account deleted, admin reset, etc.) we want to
  // surface that here loudly — otherwise users install hooks against a
  // dead key and every later session 401's into hooks.log forever
  // with no visible feedback.
  if (isConnectedMode() && config?.apiKey && config?.apiUrl) {
    try {
      const probe = await fetch(`${config.apiUrl}/api/mcp/whoami`, {
        headers: { 'X-API-Key': config.apiKey },
      });
      if (probe.status === 401) {
        console.log(chalk.red('\n✗ Your stored Origin API key is no longer valid.'));
        console.log(chalk.gray('  The server rejected the key in ~/.origin/config.json (HTTP 401).'));
        console.log(chalk.gray('  This usually means the account was deleted or the key was rotated.'));
        console.log(chalk.white('\n  Run `origin login` to re-authenticate.\n'));
        process.exit(1);
      }
    } catch {
      // Network failure — non-fatal. Hooks will still surface the
      // problem at run time via the auth-status sentinel.
    }
  }

  // Register this machine with Origin's API on first run so it appears in
  // the dashboard. Idempotent — re-running just refreshes the heartbeat.
  // Used to be a separate `origin init` step; folding it in here means
  // `origin login && origin enable` is the entire onboarding flow.
  if (isConnectedMode()) {
    try {
      const { detectTools } = await import('../tools-detector.js');
      const { loadAgentConfig, saveAgentConfig } = await import('../config.js');
      const crypto = await import('crypto');
      const existingAgent = loadAgentConfig();
      const machineId = existingAgent?.machineId ?? crypto.randomUUID();
      const hostname = os.hostname();
      const detectedTools = detectTools();
      try {
        await api.registerMachine({ hostname, machineId, detectedTools });
      } catch { /* registration is best-effort — fall through */ }
      saveAgentConfig({ machineId, hostname, detectedTools, orgId: config?.orgId || 'local' });
    } catch { /* never block hook installation on registration hiccups */ }
  }

  // Determine which agents to enable
  let agentsToEnable: AgentType[];

  if (opts.agent) {
    const agent = opts.agent.toLowerCase() as AgentType;
    if (!AGENTS[agent]) {
      console.log(chalk.red(`Unknown agent: ${opts.agent}`));
      console.log(chalk.gray(`Supported agents: ${Object.keys(AGENTS).join(', ')}`));
      process.exit(1);
    }
    if (isGlobal && !GLOBAL_CAPABLE_AGENTS.includes(agent)) {
      console.log(chalk.yellow(`  ⚠ ${AGENTS[agent].name} doesn't support global hooks (config is per-project).`));
      console.log(chalk.gray('    Use "origin enable" inside your repo instead.'));
      process.exit(1);
    }
    agentsToEnable = [agent];
  } else {
    if (isGlobal) {
      // In global mode, detect which agent binaries are installed or config dirs exist
      agentsToEnable = GLOBAL_CAPABLE_AGENTS.filter((type) => {
        // Check CLI availability
        if (findExecutable(AGENTS[type].command)) return true;
        // Fall back to config directory detection (e.g. Cursor may not install CLI to PATH)
        const detectDir = AGENTS[type].detectDir;
        if (detectDir && fs.existsSync(path.join(os.homedir(), detectDir))) {
          return true;
        }
        return false;
      });
      if (agentsToEnable.length === 0) {
        // Default to claude-code
        agentsToEnable = ['claude-code'];
        console.log(chalk.gray('  No agent binaries detected, defaulting to Claude Code'));
      } else {
        console.log(chalk.gray(`  Detected: ${agentsToEnable.map((a) => AGENTS[a].name).join(', ')}`));
      }
    } else {
      // Auto-detect agents from repo config dirs
      agentsToEnable = detectAgents(basePath);
      if (agentsToEnable.length === 0) {
        agentsToEnable = ['claude-code'];
        console.log(chalk.gray('  No agent config detected, defaulting to Claude Code'));
      } else {
        console.log(chalk.gray(`  Detected: ${agentsToEnable.map((a) => AGENTS[a].name).join(', ')}`));
      }
    }
  }

  // Install hooks for each agent
  for (const agentType of agentsToEnable) {
    const agent = AGENTS[agentType];
    console.log(chalk.cyan(`\n  ${agent.name}:`));
    agent.installHooks(basePath);
    console.log(chalk.gray('    • Session start/end — lifecycle tracking'));
    console.log(chalk.gray('    • Prompt capture — real user prompts'));
    console.log(chalk.gray('    • Turn end — files, tokens, tool calls'));
    if (agentType === 'claude-code') enableClaudeStatusLine();
  }

  // Remember this repo so a later `origin upgrade` can reach its hook files.
  // Nothing else on the machine records where repo-local hooks were installed,
  // which is why the #1143 Antigravity schema fix could not have reached them.
  if (!isGlobal) recordEnabledRepo(basePath);

  // Register the MCP server so the agent can QUERY Origin, not just be
  // recorded by it. Best-effort by design: a failure here must never take down
  // hook installation, which is what `enable` actually exists to do.
  if (opts.mcp !== false) {
    const mcpAgents = mcpAgentsForEnable(agentsToEnable, isGlobal);
    if (mcpAgents.length > 0) {
      const { command } = mcpServerCommand();
      if (!mcpCapable(command)) {
        // An older installed binary can't serve MCP. Recording it would hand
        // the agent a server that dies on spawn, so say so and move on.
        console.log(chalk.gray('\n  MCP: skipped — installed origin has no `mcp serve` (run `origin upgrade`)'));
      } else {
        console.log(chalk.cyan('\n  MCP server:'));
        for (const agent of mcpAgents) {
          try {
            const r = installMcpForAgent(agent, basePath);
            const where = r.file.replace(os.homedir(), '~');
            if (r.status === 'failed') {
              console.log(chalk.gray(`    ⚠ ${agent} — ${r.detail}`));
            } else {
              console.log(chalk.gray(`    • ${agent} → ${where}`));
            }
          } catch (err: any) {
            console.log(chalk.gray(`    ⚠ ${agent} — ${err?.message || err}`));
          }
        }
        if (isGlobal) {
          // Claude Code ONLY. Cursor reads a global config as of the move in
          // #1058, so it is already registered above — naming it here sent
          // people to run a per-repo install that does nothing.
          console.log(chalk.gray('    (Claude Code is per-repo: run `origin mcp install` there)'));
        }
      }
    }
  }

  // Install git hooks
  if (isGlobal) {
    installGlobalGitHooks();
  } else {
    installGitPreCommitHook(basePath);
    installGitCommitMsgHook(basePath);
    installGitPrepareCommitMsgHook(basePath);
    installGitPostCommitHook(basePath);
    installGitPrePushHook(basePath);
    // Install rewrite hooks for attribution preservation through rebase/amend/cherry-pick
    try {
      const { installRewriteHooks } = await import('../history-preservation.js');
      installRewriteHooks(basePath);
      console.log(chalk.green('  ✓ Attribution preservation hooks installed (rebase/amend/cherry-pick)'));
    } catch { /* non-fatal */ }
    // Auto-fetch attribution notes on clone/pull. Git doesn't fetch
    // refs/notes/* by default — we add the refspec so `git fetch` pulls
    // them alongside branches, and do a one-shot fetch now so existing
    // notes land immediately. Matches the auto-push behaviour in the
    // pre-push hook (handlePrePush in hooks.ts:4263).
    configureNotesRefspecAndFetch(basePath);
  }

  // If --link provided, validate agent and write .origin.json
  if (opts.link && !isGlobal) {
    try {
      const agents = await api.getAgents() as any[];
      const match = agents.find((a: any) => a.slug === opts.link && a.status === 'ACTIVE');
      if (!match) {
        console.log(chalk.red(`\n  ✗ Agent "${opts.link}" not found in Origin.`));
        console.log(chalk.gray('    Create it in the dashboard first, then re-run with --link.'));
      } else {
        saveRepoConfig(basePath, { agent: opts.link });
        console.log(chalk.green(`\n  ✓ Linked repo to agent "${opts.link}" (.origin.json created)`));
      }
    } catch (err: any) {
      console.log(chalk.yellow(`\n  ⚠ Could not validate agent: ${err.message}`));
      // Still write the config — user might know what they're doing
      saveRepoConfig(basePath, { agent: opts.link });
      console.log(chalk.gray(`    Wrote .origin.json with agent "${opts.link}" anyway.`));
    }
  }

  // If --agent-slug provided, save per-tool slug override to config
  if (opts.agentSlug && config) {
    const toolSlug = agentsToEnable[0]; // Primary agent being enabled
    if (!config.agentSlugs) config.agentSlugs = {};
    config.agentSlugs[toolSlug] = opts.agentSlug;
    saveConfig(config);
    console.log(chalk.green(`\n  ✓ Agent slug override: ${toolSlug} → ${opts.agentSlug}`));
  }

  // Hook-independent Codex watcher (Windows-first rollout). Codex Desktop /
  // v0.145 keep breaking hook discovery/trust/sandbox, so on Windows we ALSO
  // run a machine-global daemon that captures Codex sessions straight from the
  // rollout JSONL — no hook required. Gated to Windows via
  // codexWatchAutoStartEnabled(); enabling macOS/Linux later is a one-line
  // change there. Idempotent: no-ops if a live watcher already owns the pid
  // file, and any spawn sets windowsHide so it never pops a console window.
  if (isConnectedMode()) {
    try {
      const { codexWatchAutoStartEnabled, ensureCodexWatchRunning, registerCodexWatchAtLogon } =
        await import('../codex-watch.js');
      if (codexWatchAutoStartEnabled()) {
        const res = ensureCodexWatchRunning();
        if (res.started) {
          console.log(chalk.green('  ✓ Codex rollout watcher started (hook-independent capture)'));
        } else if (res.reason === 'already-running') {
          console.log(chalk.gray('  ✓ Codex rollout watcher already running'));
        }
        // Survive reboots via a Startup-folder entry (Windows-only).
        reportLogonRegistration('Codex watcher', registerCodexWatchAtLogon());
      }
    } catch { /* never block enable on watcher startup */ }
  }

  // Hook-independent multi-agent transcript watcher (Windows-first, same
  // rationale as codex-watch). On Windows the GUI/desktop agents (Claude Code,
  // Cursor, Antigravity, Gemini, Copilot) frequently never fire their
  // settings.json lifecycle hooks — the client just doesn't run them — so
  // hook-based capture silently never triggers. This daemon captures those
  // sessions straight from each agent's on-disk transcript. Keyed on the agent's
  // own session id, so on macOS/Linux (where hooks DO fire) a watcher-created
  // session would merge server-side rather than double-count — but we gate
  // auto-start to Windows for now via transcriptWatchAutoStartEnabled().
  // Idempotent: no-ops if a live watcher already owns the pid file; every spawn
  // sets windowsHide so it never pops a console window.
  if (isConnectedMode()) {
    try {
      const { transcriptWatchAutoStartEnabled, ensureTranscriptWatchRunning, registerTranscriptWatchAtLogon } =
        await import('../transcript-watch.js');
      if (transcriptWatchAutoStartEnabled()) {
        const res = ensureTranscriptWatchRunning();
        if (res.started) {
          console.log(chalk.green('  ✓ Transcript watcher started (hook-independent capture for Claude/Cursor/Antigravity/Gemini/Copilot)'));
        } else if (res.reason === 'already-running') {
          console.log(chalk.gray('  ✓ Transcript watcher already running'));
        }
        reportLogonRegistration('Transcript watcher', registerTranscriptWatchAtLogon());
      }
    } catch { /* never block enable on watcher startup */ }
  }

  // Seed the agent rules files now, rather than waiting for a first session to
  // write them.
  //
  // For the hookless agents this is the difference between having a context
  // surface and not having one: Antigravity fires no SessionStart and Devin
  // Desktop fires no hooks at all, so their rules file was previously created
  // only as a side effect of some OTHER agent's session in the same repo. Enable
  // a machine for agy alone and nothing ever wrote AGENTS.md.
  //
  // Only inside a git repo (the content is repo memory + attribution, which a
  // home directory has none of) and never fatal — a failed seed costs a stale
  // first session, not a failed install. Dynamic import to keep enable's startup
  // cost off the much larger hooks module.
  try {
    const seedRoot = getGitRoot();
    if (seedRoot) {
      const { writeAgentRulesFile, buildDurableContextMessage, agentReadsContextFromHook } = await import('./hooks.js');
      const fullMsg = buildDurableContextMessage(seedRoot);
      // An agent that gets the repo-context block over its hook channel every
      // turn must not also read it out of an always-loaded rules file — the
      // same subtraction session-start makes. Seeding the full text into its OWN
      // file would put that duplicate back for every turn until its first
      // session rewrote it. Sibling files keep the full text: for the
      // file-driven agents they are the only delivery channel there is.
      const trimmedMsg = buildDurableContextMessage(seedRoot, true);
      for (const agent of agentsToEnable) {
        try {
          writeAgentRulesFile(agent, fullMsg, seedRoot, agentReadsContextFromHook(agent) ? trimmedMsg : undefined);
        } catch { /* one agent's file must not block the rest */ }
      }
    }
  } catch { /* best-effort — never block enable on a rules-file seed */ }

  console.log(chalk.bold('\n📋 Next steps:\n'));
  const agentNames = agentsToEnable.map(a => AGENTS[a].command);
  const agentList = agentNames.length > 1
    ? agentNames.slice(0, -1).join(', ') + ' or ' + agentNames[agentNames.length - 1]
    : agentNames[0];
  const connected = isConnectedMode();
  if (isGlobal) {
    console.log(chalk.white('  1. Open any repo and start coding with ') + chalk.cyan(agentList));
    console.log(chalk.white('  2. Sessions are captured automatically for ALL repos'));
    console.log(chalk.white('  3. View sessions: ') + chalk.cyan('origin sessions'));
    if (connected && config?.apiUrl) {
      console.log(chalk.white('  4. Or check the dashboard: ') + chalk.cyan(config.apiUrl));
    }
  } else {
    console.log(chalk.white('  1. Start coding with ') + chalk.cyan(agentList));
    console.log(chalk.white('  2. Work normally — Origin captures everything automatically'));
    console.log(chalk.white('  3. View sessions: ') + chalk.cyan('origin sessions'));
    if (connected && config?.apiUrl) {
      console.log(chalk.white('  4. Or check the dashboard: ') + chalk.cyan(config.apiUrl));
    }
  }

  console.log(chalk.green(`\n✓ Origin session tracking enabled${isGlobal ? ' globally' : ''}.\n`));
  if (connected) await setupGitCredentialHelper();

  // Loud, explicit heads-up when enabling WITHOUT being logged in. In this
  // state Origin runs standalone: it captures sessions to local state but
  // ensureServerSession() bails (isConnectedMode() is false), so nothing is
  // uploaded and the sessions never appear in the user's Origin account. This
  // was silent before — a second machine-user who ran `origin enable` but not
  // `origin login` saw local capture "work" yet found nothing in the dashboard.
  if (!connected) {
    console.log(chalk.yellow('  ⚠ Not logged in — running in local-only mode.'));
    console.log(chalk.yellow('    Sessions are captured on this machine but will NOT appear in your Origin account.'));
    console.log(chalk.white('    Run ') + chalk.cyan('origin login') + chalk.white(' to sync them to your account.\n'));
  }
}

// ─── Global Git Hooks (core.hooksPath) ────────────────────────────────────

function resolveOriginBin(): string {
  let originBin = 'origin';
  try {
    const binPath = findExecutable('origin');
    if (binPath) originBin = binPath;
  } catch { /* fallback to bare name */ }
  return originBin;
}

/**
 * Every form of the resolved origin binary a `#!/bin/sh` hook could execute,
 * best first.
 *
 * Git hooks are POSIX shell on ALL platforms — on Windows git runs them through
 * its bundled sh.exe — but `resolveOriginBin()` reports whatever `where` said,
 * which there is a BACKSLASH path like `C:\Users\me\AppData\Roaming\npm\origin.cmd`.
 * MSYS `test -x` never matches that form (verified: `[ -x ]` is TRUE for a
 * forward-slash path and FALSE for the identical file written with backslashes).
 * So on Windows the primary branch of every git hook always missed, leaving only
 * `command -v origin` — and when npm's global dir wasn't on the PATH git's hook
 * shell inherited, ORIGIN_BIN came out empty and the hook exited 0 having done
 * nothing at all. Silently: no notes on commit, no push on push, no fold on pull,
 * no sync on clone.
 *
 * The `.cmd` shim is deprioritised in favour of its extensionless sibling (npm
 * installs both). Running the batch shim from sh spawns cmd.exe, which is a
 * visible console window under GUI agents — the same trap originCmd() documents.
 */
export function originBinCandidates(bin: string = resolveOriginBin()): string[] {
  const out: string[] = [];
  const add = (p: string) => { if (p && !out.includes(p)) out.push(p); };
  // A bare 'origin' means resolution failed — nothing absolute to offer.
  if (!bin || bin === 'origin') return out;

  const fwd = bin.replace(/\\/g, '/');
  const drive = /^([A-Za-z]):\//.exec(fwd);
  const msys = drive ? `/${drive[1].toLowerCase()}${fwd.slice(2)}` : '';

  if (/\.cmd$/i.test(fwd)) {
    add(fwd.replace(/\.cmd$/i, ''));
    if (msys) add(msys.replace(/\.cmd$/i, ''));
  }
  add(bin);
  add(fwd);
  if (msys) add(msys);
  return out;
}

/**
 * The PATH + ORIGIN_BIN preamble shared by every global git hook.
 *
 * Was copy-pasted into all seven hook bodies, so the Windows defect above had to
 * be fixed seven times or not at all. Strictly ADDITIVE relative to the old
 * block: the embedded path and `command -v origin` keep their original
 * precedence, so nothing changes on macOS/Linux — the Windows candidates are
 * only consulted after both have missed.
 */
export function hookShimPreamble(): string {
  const candidates = originBinCandidates();
  const embedded = candidates.length
    ? candidates.map((c) => `  "${shDoubleQuoteEscape(c)}" \\\n`).join('').replace(/ \\\n$/, '')
    : '  ""';
  return `# Ensure PATH includes common npm/node locations. The AppData entries are
# spelled via $HOME (which Git Bash sets to /c/Users/<user>) rather than
# %APPDATA%, whose backslash form is unusable as an MSYS path element.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/*/bin:$HOME/.npm-global/bin:$HOME/AppData/Roaming/npm:$HOME/AppData/Local/npm:$PATH"

# Resolve an origin executable — first match wins. See originBinCandidates().
ORIGIN_BIN=""
for _origin_c in \\
${embedded}; do
  if [ -n "$_origin_c" ] && [ -x "$_origin_c" ]; then ORIGIN_BIN="$_origin_c"; break; fi
done
if [ -z "$ORIGIN_BIN" ] && command -v origin >/dev/null 2>&1; then ORIGIN_BIN="origin"; fi
if [ -z "$ORIGIN_BIN" ]; then
  for _origin_c in \\
    "$HOME/AppData/Roaming/npm/origin" \\
    "$HOME/.npm-global/bin/origin" \\
    "/opt/homebrew/bin/origin" \\
    "/usr/local/bin/origin"; do
    if [ -x "$_origin_c" ]; then ORIGIN_BIN="$_origin_c"; break; fi
  done
fi

${KEYCHAIN_GUARD}`;
}

/** Marks a hook script that carries KEYCHAIN_GUARD — the upgrade test. */
export const KEYCHAIN_GUARD_MARKER = '# origin-keychain-guard';

/**
 * NODE_USE_SYSTEM_CA=1 makes Node 22+ read the macOS Keychain the first time
 * it builds a TLS context. Inside a seatbelt sandbox (Codex --full-auto) that
 * read fails — "SecItemCopyMatching failed -50" — and Node SEGFAULTS. The PATH
 * above puts Homebrew's node first, so this hits even when the CLI was
 * installed under an older one. A crashed pre-commit aborts the commit and the
 * agent retries with --no-verify, so no policy and no secret scan runs at all.
 *
 * When the Keychain can't even be listed, run Origin on Node's bundled CA
 * store instead: the hook still does everything, it just can't trust a CA that
 * lives only in the Keychain. Exported, so hooks chained after Origin's — which
 * would crash the same way — run under it too. The probe costs one `security`
 * spawn (~7 ms) and only when the variable is set on macOS.
 */
const KEYCHAIN_GUARD = `${KEYCHAIN_GUARD_MARKER}
# NODE_USE_SYSTEM_CA=1 + no Keychain access (a sandboxed agent) segfaults Node
# 22+ on its first TLS connection. Fall back to Node's bundled CA store.
if [ "$NODE_USE_SYSTEM_CA" = "1" ] && [ "$(uname -s 2>/dev/null)" = "Darwin" ] && ! security list-keychains >/dev/null 2>&1; then
  NODE_USE_SYSTEM_CA=0; export NODE_USE_SYSTEM_CA
  ORIGIN_KEYCHAIN_SKIPPED=1
fi`;

/** Add the shared hook preamble to an Origin-marked local hook written before it existed. */
export function upgradeLocalHookPreamble(hookPath: string, originMarker: string): boolean {
  if (!fs.existsSync(hookPath)) return false;
  const existing = fs.readFileSync(hookPath, 'utf-8');
  if (existing.includes(KEYCHAIN_GUARD_MARKER)) return false;
  // Origin's marker is a whole line of its own, written once. A user's line
  // that merely contains it (`# origin-post-checkout TODO`) is not it, and
  // Origin's block comes after the user's when it was appended: take the last.
  const lines = existing.split('\n');
  let at = -1;
  lines.forEach((line, i) => { if (line.trimEnd() === originMarker) at = i; });
  if (at < 0) return false;
  lines.splice(at, 0, hookShimPreamble());
  fs.writeFileSync(hookPath, lines.join('\n'));
  fs.chmodSync(hookPath, '755');
  return true;
}

function localHookBlock(originMarker: string, body: string): string {
  return `${hookShimPreamble()}\n${originMarker}\n${body}`;
}

/**
 * Run a hook that can block the git command, then exit with its code if it
 * failed. Second line of defence behind KEYCHAIN_GUARD: a CLI killed by a
 * signal (exit > 128) while NODE_USE_SYSTEM_CA=1 is retried once without it,
 * so a sandbox the probe didn't recognise still gets its policies checked
 * instead of a crash. Only for hooks that don't read stdin — a retry would
 * find it already drained.
 */
function runBlockingHook(hook: string, what: string): string {
  return `if [ -n "$ORIGIN_BIN" ]; then
  if [ -n "$ORIGIN_KEYCHAIN_SKIPPED" ]; then
    echo "Origin: macOS Keychain unreachable (sandboxed?) — running ${what} on Node's bundled CA store instead of NODE_USE_SYSTEM_CA" >&2
  fi
  ${hook}
  RESULT=$?
  if [ $RESULT -gt 128 ] && [ "$NODE_USE_SYSTEM_CA" = "1" ]; then
    echo "Origin: hook crashed (exit $RESULT) with NODE_USE_SYSTEM_CA=1 — retrying on Node's bundled CA store" >&2
    NODE_USE_SYSTEM_CA=0; export NODE_USE_SYSTEM_CA
    ${hook}
    RESULT=$?
  fi
  if [ $RESULT -ne 0 ]; then
    exit $RESULT
  fi
fi`;
}

/** Marks a hook script whose chain honours the repo's chained hooks dir — the upgrade test. */
export const REPO_CHAIN_MARKER = '# origin-repo-chain';

/**
 * The tail every global git hook shares: run the user's own hooks after
 * Origin's. Two dirs, in order:
 *   - the global hooks dir `core.hooksPath` named before `origin enable
 *     --global` took it over, saved beside these hooks (global-hooks-path.ts).
 *     Without it a user's `~/.githooks` silently stopped running.
 *   - the repo's own hooks: the dir its own `core.hooksPath` named before
 *     `origin doctor --fix` moved it to `origin.chainedHooksPath` (that is the
 *     dir git ran instead of `$(git-dir)/hooks`, so it replaces it here too),
 *     else `$(git-dir)/hooks`.
 * When both are the same dir the hook runs once.
 *
 * `gate`: the hook can block the git command (pre-commit, commit-msg, pre-push,
 * prepare-commit-msg), so a failing previous hook exits with its code.
 * `feed` wraps an invocation that needs the hook's stdin re-supplied.
 */
function chainUserHooks(hook: string, opts: { gate?: boolean; feed?: (cmd: string) => string } = {}): string {
  const feed = opts.feed ?? ((cmd: string) => cmd);
  return `# Chain to the user's previous global hooks dir and the repo's own hooks
PREV_HOOK=""
PREV_HOOKS_DIR="\$(cat "\$(dirname "\$0")/${PREVIOUS_HOOKS_PATH_FILE}" 2>/dev/null)"
case "$PREV_HOOKS_DIR" in "~"|"~/"*) PREV_HOOKS_DIR="$HOME\$(printf '%s' "$PREV_HOOKS_DIR" | cut -c2-)" ;; esac
LOCAL_HOOK="\$(git rev-parse --git-dir 2>/dev/null)/hooks/${hook}"
${REPO_CHAIN_MARKER}
CHAINED_HOOKS_DIR="\$(git config --get ${CHAINED_HOOKS_PATH_SETTING} 2>/dev/null)"
if [ -n "$CHAINED_HOOKS_DIR" ]; then
  case "$CHAINED_HOOKS_DIR" in "~"|"~/"*) CHAINED_HOOKS_DIR="$HOME\$(printf '%s' "$CHAINED_HOOKS_DIR" | cut -c2-)" ;; esac
  case "$CHAINED_HOOKS_DIR" in /*|[A-Za-z]:*) ;; *) CHAINED_HOOKS_DIR="\$(git rev-parse --show-toplevel 2>/dev/null)/$CHAINED_HOOKS_DIR" ;; esac
  LOCAL_HOOK="$CHAINED_HOOKS_DIR/${hook}"
fi
if [ -n "$PREV_HOOKS_DIR" ] && [ -f "$PREV_HOOKS_DIR/${hook}" ] && [ -x "$PREV_HOOKS_DIR/${hook}" ]; then
  _origin_prev_real="\$(cd "$PREV_HOOKS_DIR" 2>/dev/null && pwd -P)"
  if [ "$_origin_prev_real" != "\$(cd "\$(dirname "\$0")" 2>/dev/null && pwd -P)" ]; then
    PREV_HOOK="$PREV_HOOKS_DIR/${hook}"
    if [ "$_origin_prev_real" = "\$(cd "\$(dirname "$LOCAL_HOOK")" 2>/dev/null && pwd -P)" ]; then LOCAL_HOOK=""; fi
  fi
fi
if [ -n "$PREV_HOOK" ]; then
  ${feed('"$PREV_HOOK" "$@"')}${opts.gate ? ' || exit $?' : ''}
fi
if [ -n "$LOCAL_HOOK" ] && [ -f "$LOCAL_HOOK" ] && [ -x "$LOCAL_HOOK" ]; then
  ${feed('"$LOCAL_HOOK" "$@"')}
fi`;
}

/** pre-push gets the refs on stdin; with two hooks chained both need them. */
const CAPTURE_PRE_PUSH_STDIN = 'if [ -t 0 ]; then ORIGIN_HOOK_STDIN=""; else ORIGIN_HOOK_STDIN="$(cat)"; fi';
const withPrePushStdin = (cmd: string) =>
  `{ if [ -n "$ORIGIN_HOOK_STDIN" ]; then printf '%s\\n' "$ORIGIN_HOOK_STDIN"; fi; } | ${cmd}`;

// Write the global pre-commit hook into an Origin-managed hooks dir.
// Shared by installGlobalGitHooks (origin enable) and the lazy heal in
// ensurePolicyHookInstalled — global hooks dirs written by CLI versions
// that predate the pre-commit hook carry only post-commit/pre-push/…,
// and with core.hooksPath set, git ignores .git/hooks entirely, so a
// missing global pre-commit silently disables ALL policy enforcement.
// Write the global pre-push hook. This is the gate that enforces the org's
// push-block policy (Agents → Push control → "Block pushes from disabled
// agents"). `origin hooks git-pre-push` exits non-zero to abort a blocked push.
//
// CRITICAL: the hook must propagate that exit code. It used to run
// `"$ORIGIN_BIN" hooks git-pre-push` and then fall through to the local-hook
// chain, so the SCRIPT's exit status was that trailing `if` — which returns 0
// when no local hook exists. On the default (global) install no local pre-push
// exists, so a blocked push printed "push blocked" and then git pushed anyway:
// the entire push-block feature was inert. The pre-commit hook always did this
// right (capture $?, re-exit); pre-push just wasn't given the same treatment.
export function writeGlobalPrePushHook(globalHooksDir: string): void {
  const prePushPath = path.join(globalHooksDir, 'pre-push');
  const prePushContent = `#!/bin/sh
# origin-global-pre-push
# Installed by: origin enable --global

${hookShimPreamble()}

if [ -n "$ORIGIN_BIN" ]; then
  "$ORIGIN_BIN" hooks git-pre-push
  RESULT=$?
  if [ $RESULT -ne 0 ]; then
    exit $RESULT
  fi
fi

${CAPTURE_PRE_PUSH_STDIN}
${chainUserHooks('pre-push', { gate: true, feed: withPrePushStdin })}
`;
  fs.writeFileSync(prePushPath, prePushContent);
  fs.chmodSync(prePushPath, '755');
}

export function writeGlobalPreCommitHook(globalHooksDir: string): void {
  const preCommitPath = path.join(globalHooksDir, 'pre-commit');
  const preCommitContent = `#!/bin/sh
# origin-global-pre-commit
# Installed by: origin enable --global
# Scans staged changes for secrets — blocks commit if found

${hookShimPreamble()}

${runBlockingHook('"$ORIGIN_BIN" hooks git-pre-commit', 'secret scan and policies')}

${chainUserHooks('pre-commit', { gate: true })}
`;
  fs.writeFileSync(preCommitPath, preCommitContent);
  fs.chmodSync(preCommitPath, '755');
}

// Write the global commit-msg hook — enforces COMMIT_MESSAGE policies. It has
// to be commit-msg: git runs pre-commit before it writes the new message, so
// COMMIT_EDITMSG there still holds the PREVIOUS commit's. Same exit-code
// propagation as pre-commit.
export function writeGlobalCommitMsgHook(globalHooksDir: string): void {
  const commitMsgPath = path.join(globalHooksDir, 'commit-msg');
  const commitMsgContent = `#!/bin/sh
# origin-global-commit-msg
# Installed by: origin enable --global
# Checks the commit message against COMMIT_MESSAGE policies — blocks commit on a violation
#
# git passes: $1 = path to the message file

${hookShimPreamble()}

${runBlockingHook('"$ORIGIN_BIN" hooks git-commit-msg "$1"', 'commit-message policies')}

${chainUserHooks('commit-msg', { gate: true })}
`;
  fs.writeFileSync(commitMsgPath, commitMsgContent);
  fs.chmodSync(commitMsgPath, '755');
}

// Write the global post-checkout hook. Git runs post-checkout after `git clone`,
// which is the only moment we can rescue attribution for a fresh clone: clone
// fetches refs/heads/* and refs/tags/* and nothing else, so refs/notes/origin
// never comes down on its own. With core.hooksPath pointing at this dir the hook
// fires in EVERY repo on the machine — including ones the user never ran
// `origin enable` in — so a clone lands with its notes already present.
//
// Two things this must not do, because it runs on every checkout on the machine:
//   - Fire on ordinary checkouts. Git passes flag=1 for branch switches too, NOT
//     just clones; the clone signature is a null-ref previous HEAD. Keying on the
//     flag alone would run a network fetch on every `git checkout`.
//   - Slow git down or break it. The clone test is a shell string compare (no
//     node startup on the common path), the real work is backgrounded so the
//     clone never blocks on the network, and the hook always exits 0.
export function writeGlobalPostCheckoutHook(globalHooksDir: string): void {
  const postCheckoutPath = path.join(globalHooksDir, 'post-checkout');
  const postCheckoutContent = `#!/bin/sh
# origin-global-post-checkout
# Installed by: origin enable --global
# Fetches AI attribution notes after a fresh clone (git does not clone them).

# args: $1 = previous HEAD, $2 = new HEAD, $3 = 1 for branch checkout / 0 for file
# File checkouts (flag=0) are the common, noisy case and neither job applies —
# bail before touching node. Everything else routes to the CLI, which tells a
# clone (null-ref previous HEAD) from an ordinary switch. Mirrors the repo-local
# hook history-preservation installs.
if [ "$3" != "1" ]; then exit 0; fi

${hookShimPreamble()}

# Detached: a slow network must never hold up someone's clone, and an agent
# that kills what git left running must not take the fetch with it.
if [ -n "$ORIGIN_BIN" ]; then
  ${indentFragment(detachedLaunch('"$ORIGIN_BIN" hooks git-post-checkout "$1" "$2" "$3"'), '  ')}
fi

${chainUserHooks('post-checkout')}

exit 0
`;
  fs.writeFileSync(postCheckoutPath, postCheckoutContent);
  fs.chmodSync(postCheckoutPath, '755');
}

// Write the global post-commit hook. Fires the CLI capture in the background,
// then chains to any local repo post-commit hook.
export function writeGlobalPostCommitHook(globalHooksDir: string): void {
  const postCommitPath = path.join(globalHooksDir, 'post-commit');
  const postCommitContent = `#!/bin/sh
# origin-global-post-commit
# Installed by: origin enable --global

${hookShimPreamble()}

if [ -n "$ORIGIN_BIN" ]; then
  # Resolve the commit NOW, before backgrounding: the agent can move HEAD
  # (\`git checkout -B\`, a reset) before a backgrounded \`rev-parse HEAD\` runs.
  _origin_commit_sha="\$(git rev-parse HEAD 2>/dev/null)"
  # Redirect stdout/stderr to /dev/null so the detached child doesn't
  # inherit git's stdout fd. Otherwise it holds the write-end of a
  # \`git commit | tee\` pipe open and tee stalls until origin exits.
  ${indentFragment(detachedLaunch('ORIGIN_COMMIT_SHA="$_origin_commit_sha" "$ORIGIN_BIN" hooks git-post-commit'), '  ')}
fi

${chainUserHooks('post-commit')}
`;
  fs.writeFileSync(postCommitPath, postCommitContent);
  fs.chmodSync(postCommitPath, '755');
}

// Write the global post-rewrite hook (rebase/amend). Preserves attribution
// notes in the background, then chains to any local repo post-rewrite hook.
export function writeGlobalPostRewriteHook(globalHooksDir: string): void {
  const postRewritePath = path.join(globalHooksDir, 'post-rewrite');
  const postRewriteContent = `#!/bin/sh
# origin-global-post-rewrite
# Installed by: origin enable --global
# Preserves AI attribution notes through rebase/amend

${hookShimPreamble()}

# git hands the rewritten "old new" pairs on STDIN, and a command backgrounded
# with & reads /dev/null instead. Read them here, in the foreground, and pipe
# them to everything that needs them — see post-rewrite-hook-stdin.ts.
${CAPTURE_REWRITES}

if [ -n "$ORIGIN_BIN" ]; then
  # Detached, with git's pairs handed over in a file — see detachedWithRewrites.
  ${indentFragment(detachedWithRewrites('"$ORIGIN_BIN" hooks git-post-rewrite "$@"'), '  ')}
fi

${chainUserHooks('post-rewrite', { feed: withRewritesOnStdin })}
`;
  fs.writeFileSync(postRewritePath, postRewriteContent);
  fs.chmodSync(postRewritePath, '755');
}

// Write the global post-merge hook. Git runs this after every `git pull` that
// results in a merge (including fast-forwards), which is the moment a teammate's
// Origin metadata actually arrives.
//
// The pull itself already fetched the notes — ORIGIN_NOTES_GLOB_REFSPEC is a
// configured fetchspec, so `git pull` brings refs/notes/origin* down into the
// staging namespace natively. What's missing is the FOLD: staged notes are
// invisible to `origin blame`, `origin context memory` and the SessionStart
// context block until they're merged onto the live refs. Before this hook that
// only happened on a fresh clone (post-checkout) or at SessionStart behind a 6h
// throttle, so a mid-session `git pull` left the agent reading stale memory.
//
// Deliberately does NO network I/O — `origin hooks git-post-merge` only folds
// local refs. A pull is an interactive, latency-sensitive command and must not
// wait on Origin; the work is backgrounded anyway and the hook always exits 0.
export function writeGlobalPostMergeHook(globalHooksDir: string): void {
  const postMergePath = path.join(globalHooksDir, 'post-merge');
  const postMergeContent = `#!/bin/sh
# origin-global-post-merge
# Installed by: origin enable --global
# Folds notes that the pull just fetched onto the live refs.

${hookShimPreamble()}

# Detached with stdout/stderr closed: the child must not inherit git's
# stdout fd, or a \`git pull | tee\` stalls until origin exits (same trap the
# post-commit hook documents).
if [ -n "$ORIGIN_BIN" ]; then
  ${indentFragment(detachedLaunch('"$ORIGIN_BIN" hooks git-post-merge'), '  ')}
fi

${chainUserHooks('post-merge')}

exit 0
`;
  fs.writeFileSync(postMergePath, postMergeContent);
  fs.chmodSync(postMergePath, '755');
}

// Write the global prepare-commit-msg hook. Synchronous: git reads the message
// file after it returns, and the CLI also records a cherry-pick's source here
// while CHERRY_PICK_HEAD still exists (cherry-pick-source.ts).
export function writeGlobalPrepareCommitMsgHook(globalHooksDir: string): void {
  const prepareCommitMsgPath = path.join(globalHooksDir, 'prepare-commit-msg');
  const prepareCommitMsgContent = `#!/bin/sh
# origin-global-prepare-commit-msg
# Installed by: origin enable --global
#
# git passes: $1 = path to COMMIT_EDITMSG, $2 = source, $3 = sha

${hookShimPreamble()}

# Synchronous — git waits for this to finish before reading the message.
# Trailer-insertion errors are swallowed internally; never block the commit.
if [ -n "$ORIGIN_BIN" ]; then
  "$ORIGIN_BIN" hooks git-prepare-commit-msg "$1" "$2" "$3" || true
fi

${chainUserHooks('prepare-commit-msg', { gate: true })}
`;
  fs.writeFileSync(prepareCommitMsgPath, prepareCommitMsgContent);
  fs.chmodSync(prepareCommitMsgPath, '755');
}

const GLOBAL_HOOK_WRITERS: Record<string, (dir: string) => void> = {
  'pre-commit': writeGlobalPreCommitHook,
  'commit-msg': writeGlobalCommitMsgHook,
  'pre-push': writeGlobalPrePushHook,
  'post-checkout': writeGlobalPostCheckoutHook,
  'post-commit': writeGlobalPostCommitHook,
  'post-rewrite': writeGlobalPostRewriteHook,
  'post-merge': writeGlobalPostMergeHook,
  'prepare-commit-msg': writeGlobalPrepareCommitMsgHook,
};

/** Every hook name Origin writes a full hook for. Others get a chain-only one. */
export const ORIGIN_GLOBAL_HOOKS = Object.keys(GLOBAL_HOOK_WRITERS);

/**
 * A global hook for a name Origin has no work for (pre-rebase, pre-merge-commit,
 * …): it only runs the user's hooks. Written when a repo's own hooks dir is
 * chained (local-hooks-path.ts), because with `core.hooksPath` on Origin's dir
 * git looks for every hook there and nowhere else. Gated and fed stdin, so it
 * passes on whatever the chained hook would have done on its own.
 */
export function writeGlobalChainOnlyHook(globalHooksDir: string, hook: string): void {
  const p = path.join(globalHooksDir, hook);
  fs.writeFileSync(p, `#!/bin/sh
# origin-global-chain-${hook}
# Installed by: origin doctor --fix — runs only your own ${hook} hooks

${CAPTURE_PRE_PUSH_STDIN}
${chainUserHooks(hook, { gate: true, feed: withPrePushStdin })}
`);
  fs.chmodSync(p, '755');
}

/**
 * Rewrite each Origin-written global hook that predates KEYCHAIN_GUARD, the
 * repo chain (REPO_CHAIN_MARKER) or, for a hook that starts the CLI, the
 * detached launch (DETACH_MARKER). Only files carrying their own
 * `# origin-global-<hook>` header are touched — a user's script in the same dir
 * is left alone. Returns the hooks rewritten.
 */
/** Global hooks that start the CLI detached (hook-detach.ts). */
const DETACHED_HOOKS = new Set(['post-commit', 'post-checkout', 'post-merge', 'post-rewrite']);

export function upgradeOutdatedGlobalHooks(globalHooksDir: string): string[] {
  const upgraded: string[] = [];
  for (const [hook, write] of Object.entries(GLOBAL_HOOK_WRITERS)) {
    try {
      const content = fs.readFileSync(path.join(globalHooksDir, hook), 'utf-8');
      if (content.includes(`# origin-global-${hook}\n`)) {
        if (!isOutdatedGlobalHook(hook, content)) continue;
        write(globalHooksDir);
        upgraded.push(hook);
        continue;
      }
      for (const name of movedGlobalHooks(globalHooksDir, hook, content)) {
        if (!isOutdatedGlobalHook(hook, fs.readFileSync(path.join(globalHooksDir, name), 'utf-8'))) continue;
        rewriteMovedGlobalHook(path.join(globalHooksDir, name), hook, write);
        upgraded.push(name);
      }
    } catch { /* missing or unreadable — the install paths above own that */ }
  }
  return upgraded;
}

function isOutdatedGlobalHook(hook: string, content: string): boolean {
  return !content.includes(KEYCHAIN_GUARD_MARKER) || !content.includes(REPO_CHAIN_MARKER)
    || (DETACHED_HOOKS.has(hook) && (!content.includes(DETACH_MARKER) || hasUnsyncedDetach(content)));
}

/**
 * Origin's script after another tool took its place: Entire renames post-commit
 * to post-commit.pre-entire and runs that from its own post-commit, so only the
 * renamed file still starts the capture. A sibling counts only when the hook in
 * place names it and it carries Origin's header, which leaves backups alone.
 */
function movedGlobalHooks(globalHooksDir: string, hook: string, hookInPlace: string): string[] {
  return fs.readdirSync(globalHooksDir).filter((name) => {
    if (!name.startsWith(`${hook}.`) || !hookInPlace.includes(name)) return false;
    return fs.readFileSync(path.join(globalHooksDir, name), 'utf-8').includes(`# origin-global-${hook}\n`);
  });
}

/** The writers only know a hook's own name, so the new script is written aside first. */
function rewriteMovedGlobalHook(target: string, hook: string, write: (dir: string) => void): void {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hook-'));
  try {
    write(scratch);
    fs.writeFileSync(target, fs.readFileSync(path.join(scratch, hook)));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function installGlobalGitHooks(): void {
  const globalHooksDir = path.join(os.homedir(), '.origin', 'git-hooks');

  // Create global hooks directory
  if (!fs.existsSync(globalHooksDir)) {
    fs.mkdirSync(globalHooksDir, { recursive: true });
  }

  // Resolve full path to origin binary

  // Pre-commit hook — secret scanning + policy enforcement (blocks commits)
  writeGlobalPreCommitHook(globalHooksDir);

  // Commit-msg hook — COMMIT_MESSAGE policy enforcement (blocks commits)
  writeGlobalCommitMsgHook(globalHooksDir);

  // Post-checkout hook — pulls attribution notes down after a fresh clone.
  writeGlobalPostCheckoutHook(globalHooksDir);

  // Post-commit hook — fires capture in the background, chains local hooks.
  writeGlobalPostCommitHook(globalHooksDir);

  // Post-merge hook — folds notes the pull just fetched onto the live refs.
  writeGlobalPostMergeHook(globalHooksDir);

  // Pre-push hook that also chains to local repo hooks
  writeGlobalPrePushHook(globalHooksDir);

  // Post-rewrite hook for attribution preservation through rebase/amend
  writeGlobalPostRewriteHook(globalHooksDir);

  // Prepare-commit-msg hook — writes Origin-Session trailer into COMMIT_EDITMSG.
  // Must run SYNCHRONOUSLY (not backgrounded) because git waits for the hook
  // to finish before reading the message file.
  writeGlobalPrepareCommitMsgHook(globalHooksDir);

  // Set git config to use our global hooks directory — after saving a hooks
  // dir the user already had there, which the hooks above chain to and
  // `origin disable --global` puts back.
  try {
    const previous = rememberPreviousHooksPath(globalHooksDir);
    run('git', ['config', '--global', 'core.hooksPath', globalHooksDir]);
    console.log(chalk.green('\n  ✓ Global git hooks installed'));
    console.log(chalk.gray(`    Hooks directory: ${globalHooksDir}`));
    console.log(chalk.gray('    Local repo hooks are chained automatically'));
    if (previous) console.log(chalk.gray(`    Your previous hooks dir (${previous}) is chained too, and restored on disable`));
    console.log(chalk.gray('    Attribution preserved through rebase/amend/cherry-pick'));
  } catch (err: any) {
    console.log(chalk.yellow(`\n  ⚠ Could not set global git hooks: ${err.message}`));
  }
}

// ─── Auto-install at session start ────────────────────────────────────
//
// Idempotent, quiet check that the repo has Origin's pre-commit hook
// installed — the gate that actually enforces CONTENT_FILTER policies
// and the built-in secret scanner. Called from handleSessionStart so
// any repo an AI session touches gets enforcement, not just the one
// where the user ran `origin enable`.
//
// User-reported problem (PR #156): a CONTENT_FILTER policy was
// configured in the dashboard, scoped to Codex/Claude/Gemini/Cursor.
// User ran Codex in a repo where `origin enable` had never been run.
// Codex's agent-level hooks (SessionStart/UserPromptSubmit/Stop) fire
// because they live in `~/.codex/hooks.json` (global), but the
// per-repo `.git/hooks/pre-commit` — which is what blocks the commit
// — was never installed. Commit sailed through.
//
// This ensures the repo gets the hook the first time ANY agent
// session starts in it, agent-agnostic. Skips silently when:
//   - Not a git repo (gitRoot lookup failed at the caller)
//   - `core.hooksPath` is set to an Origin-managed dir (global hooks
//     already cover this repo)
//   - The marker line is already present in `.git/hooks/pre-commit`
//
// We don't touch `core.hooksPath` if the user has set it to something
// else (a custom team-wide hooks dir, husky, lefthook, …) — clobbering
// that would be invasive and unexpected. In that case the user has to
// run `origin enable` explicitly so we can write into THEIR hooks dir.
export function ensurePolicyHookInstalled(gitRoot: string): { installed: boolean; reason: string } {
  try {
    // 1. If global core.hooksPath is set to Origin's managed dir, the
    //    global pre-commit fires here too. Nothing to do.
    try {
      const globalHooksPath = execSync('git config --global --get core.hooksPath', { windowsHide: true,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'ignore'],
      }).trim();
      // Compare with separators normalised. path.join('.origin','git-hooks')
      // yields `.origin\git-hooks` on Windows, so the check only matched a
      // BACKSLASH value — which is what Origin's own `git config` write happens
      // to produce there today. Any forward-slash spelling (set by hand, from
      // git-bash, or carried over from a macOS machine's config) fell through to
      // "custom-hooks-path-set", and Origin then declined to install the policy
      // hook at all: no secret scan, silently, on the platform where hooks
      // already do the least. Matching both spellings costs nothing.
      const normalisedHooksPath = (globalHooksPath || '').replace(/\\/g, '/');
      if (normalisedHooksPath.includes('.origin/git-hooks')) {
        // The managed dir only covers this repo if it actually contains
        // a pre-commit hook. Dirs written by CLI versions that predate
        // the global pre-commit (≤ May 2026) carry only post-commit/
        // pre-push/prepare-commit-msg — and with core.hooksPath set,
        // git ignores .git/hooks entirely, so a missing global
        // pre-commit means NO policy enforcement on any repo on the
        // machine. Heal the dir in place instead of skipping.
        const resolvedDir = globalHooksPath.startsWith('~')
          ? path.join(os.homedir(), globalHooksPath.slice(1))
          : globalHooksPath;
        // Same story for post-checkout: dirs written before it existed have no
        // post-checkout, so a fresh clone on this machine would silently land
        // without its attribution notes. Heal it in place — checked separately
        // from pre-commit because a dir can be missing either one.
        // And post-commit scripts from before the committed sha was passed in.
        upgradePostCommitHookScript(path.join(resolvedDir, 'post-commit'), 'global');
        const globalPostCheckout = path.join(resolvedDir, 'post-checkout');
        if (fs.existsSync(resolvedDir) && !fs.existsSync(globalPostCheckout)) {
          writeGlobalPostCheckoutHook(resolvedDir);
        }
        // And post-merge: without it a `git pull` fetches the teammate's notes
        // into staging and nothing ever folds them, so `origin context memory`
        // keeps reporting whatever this machine knew before the pull.
        const globalPostMerge = path.join(resolvedDir, 'post-merge');
        if (fs.existsSync(resolvedDir) && !fs.existsSync(globalPostMerge)) {
          writeGlobalPostMergeHook(resolvedDir);
        }
        // And commit-msg: dirs from before it existed enforce no
        // COMMIT_MESSAGE policy at all once pre-commit stopped checking.
        const globalCommitMsg = path.join(resolvedDir, 'commit-msg');
        if (fs.existsSync(resolvedDir) && !fs.existsSync(globalCommitMsg)) {
          writeGlobalCommitMsgHook(resolvedDir);
        }
        // And every hook written before the Keychain guard (under a sandboxed
        // agent its node segfaults and the agent commits with --no-verify) or
        // before the repo chain (a repo's own hooks dir would stop running).
        upgradeOutdatedGlobalHooks(resolvedDir);
        const globalPreCommit = path.join(resolvedDir, 'pre-commit');
        if (fs.existsSync(resolvedDir) && !fs.existsSync(globalPreCommit)) {
          writeGlobalPreCommitHook(resolvedDir);
          return { installed: true, reason: 'healed-global-pre-commit' };
        }
        return { installed: false, reason: 'global-origin-hooks-active' };
      }
      if (globalHooksPath) {
        // User has their own custom hooksPath. Don't clobber it.
        return { installed: false, reason: 'custom-hooks-path-set' };
      }
    } catch { /* no global setting — fall through */ }

    // 2. Repo-local check.
    const hooksDir = path.join(gitRoot, '.git', 'hooks');
    upgradePostCommitHookScript(path.join(hooksDir, 'post-commit'), 'local');
    // COMMIT_MESSAGE policies live in commit-msg; quietly, whatever pre-commit's state.
    try { ensureLocalCommitMsgHook(hooksDir); } catch { /* non-fatal */ }
    const hookPath = path.join(hooksDir, 'pre-commit');
    const ORIGIN_MARKER = '# origin-pre-commit';

    if (fs.existsSync(hookPath)) {
      try {
        const existing = fs.readFileSync(hookPath, 'utf-8');
        if (existing.includes(ORIGIN_MARKER)) {
          upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER);
          return { installed: false, reason: 'already-installed' };
        }
      } catch { /* unreadable — fall through and try to install */ }
    }

    // 3. Install silently. Mirror `installGitPreCommitHook` semantics
    //    but without the console.log so we don't spam users' hook
    //    output on every session start.
    if (!fs.existsSync(hooksDir)) {
      fs.mkdirSync(hooksDir, { recursive: true });
    }
    const hookScript = originCmd('origin hooks git-pre-commit');
    if (fs.existsSync(hookPath)) {
      backupExistingHooks(hookPath);
      // After the shebang, not appended: a user hook ending in `exit 0` never
      // reached an appended line. `|| exit $?` keeps a failed scan blocking.
      const block = localHookBlock(ORIGIN_MARKER, `${hookScript} || exit $?\n`);
      fs.writeFileSync(hookPath, insertHookBlockAfterShebang(fs.readFileSync(hookPath, 'utf-8'), block));
    } else {
      const content = `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)}`;
      fs.writeFileSync(hookPath, content);
    }
    fs.chmodSync(hookPath, '755');
    return { installed: true, reason: 'fresh-install' };
  } catch (err: any) {
    // Non-fatal — if we can't install, the session continues. Worst
    // case the user has unenforced policies in this repo until they
    // run `origin enable` manually; better than crashing the session.
    return { installed: false, reason: `error:${err?.message || 'unknown'}` };
  }
}

// ─── Git Pre-Commit Hook (Secret Scan) ────────────────────────────────

export function installGitPreCommitHook(gitRoot: string): void {
  const hooksDir = path.join(gitRoot, '.git', 'hooks');
  const hookPath = path.join(hooksDir, 'pre-commit');

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const ORIGIN_MARKER = '# origin-pre-commit';
  const hookScript = originCmd(`origin hooks git-pre-commit`);

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(ORIGIN_MARKER)) {
      upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER);
      console.log(chalk.gray('  ✓ Git pre-commit hook already installed'));
      return;
    }
    backupExistingHooks(hookPath);
    // Pre-commit must run synchronously (not &) — exit code blocks commit.
    // Inserted after the shebang (a user hook ending in `exit 0` never reaches
    // an appended line), so `|| exit $?` carries a failed scan out.
    const block = localHookBlock(ORIGIN_MARKER, `${hookScript} || exit $?\n`);
    fs.writeFileSync(hookPath, insertHookBlockAfterShebang(existing, block));
  } else {
    const content = `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)}`;
    fs.writeFileSync(hookPath, content);
  }

  fs.chmodSync(hookPath, '755');
  console.log(chalk.green('  ✓ Git pre-commit hook installed (secret scanning)'));
}

// ─── Git Commit-Msg Hook (COMMIT_MESSAGE policies) ────────────────────────
//
// git hands commit-msg the NEW message as $1 — pre-commit runs before it is
// written. Synchronous: a non-zero exit blocks the commit.

/** Install (or leave) Origin's lines in `<hooksDir>/commit-msg`. False when already current. */
function ensureLocalCommitMsgHook(hooksDir: string): 'installed' | 'upgraded' | false {
  const hookPath = path.join(hooksDir, 'commit-msg');
  const ORIGIN_MARKER = '# origin-commit-msg';
  const hookScript = originCmd(`origin hooks git-commit-msg "$1"`);

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }
  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(ORIGIN_MARKER)) {
      return upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER) ? 'upgraded' : false;
    }
    backupExistingHooks(hookPath);
    // After the shebang (a user hook ending in `exit 0` never reaches an
    // appended line); `|| exit $?` keeps a violation blocking.
    fs.writeFileSync(hookPath, insertHookBlockAfterShebang(existing,
      localHookBlock(ORIGIN_MARKER, `${hookScript} || exit $?\n`)));
  } else {
    fs.writeFileSync(hookPath, `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)}`);
  }
  fs.chmodSync(hookPath, '755');
  return 'installed';
}

export function installGitCommitMsgHook(gitRoot: string): void {
  // An upgrade only adds the shared preamble — still "already installed",
  // like the other hooks.
  if (ensureLocalCommitMsgHook(path.join(gitRoot, '.git', 'hooks')) === 'installed') {
    console.log(chalk.green('  ✓ Git commit-msg hook installed (commit message policies)'));
  } else {
    console.log(chalk.gray('  ✓ Git commit-msg hook already installed'));
  }
}

// ─── Git Post-Commit Hook ─────────────────────────────────────────────────

// ─── Git Prepare-Commit-Msg Hook ─────────────────────────────────────────
//
// Fires before the commit is created. Writes Origin-Session trailers into
// COMMIT_EDITMSG so the trailer is part of the commit from the start,
// avoiding the old post-commit --amend --no-verify dance.

export function installGitPrepareCommitMsgHook(gitRoot: string): void {
  const hooksDir = path.join(gitRoot, '.git', 'hooks');
  const hookPath = path.join(hooksDir, 'prepare-commit-msg');

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const ORIGIN_MARKER = '# origin-prepare-commit-msg';
  // Pass git's hook args through: $1 = msgFile, $2 = source, $3 = sha
  const hookScript = originCmd(`origin hooks git-prepare-commit-msg "$1" "$2" "$3"`);

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(ORIGIN_MARKER)) {
      upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER);
      console.log(chalk.gray('  ✓ Git prepare-commit-msg hook already installed'));
      return;
    }
    // After the shebang: a user hook ending in `exit 0` never reaches an appended line.
    fs.writeFileSync(hookPath, insertHookBlockAfterShebang(existing,
      localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)));
  } else {
    const content = `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)}`;
    fs.writeFileSync(hookPath, content);
  }

  fs.chmodSync(hookPath, '755');
  console.log(chalk.green('  ✓ Git prepare-commit-msg hook installed (session trailer)'));
}

export { DETACH_MARKER, detachedLaunch } from '../hook-detach.js';

/** The local post-commit hook's Origin lines: resolve the sha synchronously, then detach. */
export function localPostCommitLines(hookScript: string): string {
  return `_origin_commit_sha="$(git rev-parse HEAD 2>/dev/null)"\n${detachedLaunch(`ORIGIN_COMMIT_SHA="$_origin_commit_sha" ${hookScript}`)}\n`;
}

/**
 * Rewrite a post-commit hook installed by an older CLI, whose capture read HEAD
 * after backgrounding and so could record the wrong commit (session 874ff028).
 * Global scripts are Origin's own file and are rewritten whole; a local hook
 * may hold the user's own lines, so only Origin's line after its marker is
 * replaced. Returns true when a file was rewritten.
 */
export function upgradePostCommitHookScript(hookPath: string, kind: 'global' | 'local'): boolean {
  try {
    if (!fs.existsSync(hookPath)) return false;
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (hasUnsyncedDetach(existing)) {
      fs.writeFileSync(hookPath, syncDetach(existing));
      return true;
    }
    if (existing.includes(DETACH_MARKER)) return false;
    if (kind === 'global') {
      if (!existing.includes('# origin-global-post-commit')) return false;
      writeGlobalPostCommitHook(path.dirname(hookPath));
      return true;
    }
    const ORIGIN_MARKER = '# origin-post-commit';
    const at = existing.indexOf(ORIGIN_MARKER);
    if (at < 0) return false;
    const lineStart = existing.indexOf('\n', at);
    if (lineStart < 0) return false;
    // Origin's lines after the marker: the launch alone (before the sha was
    // passed in), or the sha line and the backgrounded launch.
    const lines = existing.slice(lineStart + 1).split('\n');
    let taken = 0;
    if (/^_origin_commit_sha=/.test(lines[taken] ?? '')) taken++;
    if (!/hooks git-post-commit/.test(lines[taken] ?? '')) return false;
    taken++;
    const rest = lines.slice(taken).join('\n');
    const hookScript = originCmd(`origin hooks git-post-commit`);
    const updated = existing.slice(0, lineStart + 1) + localPostCommitLines(hookScript) + rest;
    fs.writeFileSync(hookPath, updated);
    fs.chmodSync(hookPath, '755');
    return true;
  } catch { return false; }
}

export function installGitPostCommitHook(gitRoot: string): void {
  const hooksDir = path.join(gitRoot, '.git', 'hooks');
  const hookPath = path.join(hooksDir, 'post-commit');

  // Ensure hooks directory exists
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const ORIGIN_MARKER = '# origin-post-commit';
  const hookScript = originCmd(`origin hooks git-post-commit`);

  // Check if hook file already exists
  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(ORIGIN_MARKER)) {
      const preambleUpgraded = upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER);
      if (upgradePostCommitHookScript(hookPath, 'local') || preambleUpgraded) {
        console.log(chalk.green('  ✓ Git post-commit hook upgraded (passes the committed sha)'));
      } else {
        console.log(chalk.gray('  ✓ Git post-commit hook already installed'));
      }
      return;
    }
    // Insert after the shebang, not appended: a user hook ending in `exit 0`
    // (or `exec …`) never reached an appended line, so its commits went
    // uncaptured. Redirect the backgrounded child so it doesn't inherit git's
    // stdout fd and stall a `git commit | tee` pipe (same fix as the global
    // post-commit hook).
    const block = localHookBlock(ORIGIN_MARKER, localPostCommitLines(hookScript));
    fs.writeFileSync(hookPath, insertHookBlockAfterShebang(existing, block));
  } else {
    // Create new hook file
    const content = `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, localPostCommitLines(hookScript))}`;
    fs.writeFileSync(hookPath, content);
  }

  // Make executable
  fs.chmodSync(hookPath, '755');
  console.log(chalk.green('  ✓ Git post-commit hook installed'));
}

// ─── Git Pre-Push Hook (F14) ──────────────────────────────────────────────

export function installGitPrePushHook(gitRoot: string): void {
  const hooksDir = path.join(gitRoot, '.git', 'hooks');
  const hookPath = path.join(hooksDir, 'pre-push');

  // Ensure hooks directory exists
  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const ORIGIN_MARKER = '# origin-pre-push';
  const hookScript = originCmd(`origin hooks git-pre-push`);

  // Check if hook file already exists
  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf-8');
    if (existing.includes(ORIGIN_MARKER)) {
      upgradeLocalHookPreamble(hookPath, ORIGIN_MARKER);
      console.log(chalk.gray('  ✓ Git pre-push hook already installed'));
      return;
    }
    // Backup, then insert after the shebang: a user hook ending in `exit 0`
    // never reaches an appended line. `|| exit $?` keeps a push block blocking.
    backupExistingHooks(hookPath);
    const block = localHookBlock(ORIGIN_MARKER, `${hookScript} || exit $?\n`);
    fs.writeFileSync(hookPath, insertHookBlockAfterShebang(existing, block));
  } else {
    // Create new hook file
    const content = `#!/bin/sh\n${localHookBlock(ORIGIN_MARKER, `${hookScript}\n`)}`;
    fs.writeFileSync(hookPath, content);
  }

  // Make executable
  fs.chmodSync(hookPath, '755');
  console.log(chalk.green('  ✓ Git pre-push hook installed'));
}

// ─── Auto-fetch attribution refs ─────────────────────────────────────────
// Git doesn't fetch refs/notes/* on clone or `git fetch`, so attribution has to
// be wired up explicitly.
//
// This used to install `+refs/notes/origin:refs/notes/origin` itself — a forced
// refspec mapping the remote's notes straight onto the local ref. That silently
// destroyed attribution: every ordinary `git pull` force-updated refs/notes/origin
// from the remote, wiping any note written locally but not yet pushed (offline, a
// failed push). Reproduced: write a local note, pull, note gone.
//
// syncNotesFromRemote does the safe equivalent — stages into
// refs/notes/origin-remote, then `git notes merge -s ours` so this machine stays
// authoritative for commits it annotated itself — installs the persistent
// refspec, fetches once so existing attribution lands now, and strips the legacy
// clobbering refspec if an older release left one behind.
export function configureNotesRefspecAndFetch(repoPath: string): void {
  try {
    const remotesRaw = runDetailed('git', ['remote'], { cwd: repoPath, timeoutMs: 3000 });
    const remote = (remotesRaw.stdout || '').trim().split('\n')[0].trim();
    if (!remote) return; // no remote — nothing to fetch from

    syncNotesFromRemote(repoPath);
    console.log(chalk.green(`  ✓ Configured ${remote} to fetch attribution notes (refs/notes/origin)`));
  } catch {
    // Non-fatal — user can still push/pull manually with explicit refspecs.
  }
}
