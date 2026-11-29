import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

const CONFIG_DIR = path.join(os.homedir(), '.origin');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const AGENT_PATH = path.join(CONFIG_DIR, 'agent.json');
const PROFILES_DIR = path.join(CONFIG_DIR, 'profiles');

export interface OriginConfig {
  apiUrl: string;
  apiKey: string;
  orgId: string;
  userId: string;
  machineId?: string;
  // Feature flags
  commitLinking?: 'always' | 'prompt' | 'never';
  pushStrategy?: 'auto' | 'prompt' | 'false' | 'always';
  telemetry?: boolean;
  autoUpdate?: boolean;         // false silences the "Update available" notice and stops a runner upgrading itself (default: on)
  secretRedaction?: boolean;
  secretScan?: boolean;        // Pre-commit secret scanning (default: true)
  // Let an agent APPROVE/REJECT/FLAG its own session through the MCP server's
  // review_session tool. Off by default: Origin's record is worth reading
  // because it is derived from git truth rather than the agent's own account
  // of its work (a Codex session claimed two files it never touched; the
  // record caught it). A tool that lets the author render the verdict spends
  // exactly the independence that makes it worth reading. Capture tools
  // (start/end/update_session, log_tool_call) are NOT gated by this — they are
  // how MCP-driven agents get recorded at all.
  mcpAllowSelfReview?: boolean;
  mode?: 'standalone' | 'auto'; // Force standalone even when logged in
  snapshotRepo?: string; // External git remote URL for origin-sessions branch
  // Where session files are stored (see session-store.ts).
  //   'refs' (default) — one ref per session under refs/origin/sessions/*.
  //     Parallel agents write disjoint refs, so there's no write contention and
  //     write cost stays flat as history grows.
  //   'branch' — the legacy shared `origin-sessions` orphan branch. Set this if
  //     you need session data as a browsable branch on GitHub for a consumer
  //     that only reads that format.
  // Reads check BOTH backends, so switching either way is non-destructive.
  sessionBackend?: 'branch' | 'refs';
  autoSnapshot?: boolean;  // Auto-save snapshots before agent file edits (default: false)
  // Sign Origin's own commits (auto-snapshots, origin-sessions branch, shadow
  // snapshots). Uses git's `commit-tree -S`, which honors the user's existing
  // signing config (gpg.program / user.signingkey, or gpg.format=ssh). Off by
  // default — turning it on costs ~50ms per snapshot and requires signing to
  // already be configured correctly, so opt-in.
  signSnapshots?: boolean;
  // Anthropic API key for CLI features that call Claude directly
  // (`origin pre-review`, `origin chat`, `origin ask`). Env var
  // ANTHROPIC_API_KEY takes precedence when both are set.
  anthropicApiKey?: string;
  // Which account the reviewer runs on this machine bill. 'team' (default):
  // the workspace's API key from the Agents page, when it set one. 'machine':
  // never that key — the agent runs on this machine's own sign-in (a Claude
  // or ChatGPT subscription), so reviews stop drawing on API credits.
  reviewerKey?: 'team' | 'machine';
  agentSlugs?: Record<string, string>; // Per-tool agent slug overrides (e.g. { cursor: 'cursor-frontend' })
  // Publish prompt text through Git: prompt text, summary and markers in
  // refs/notes/origin, the automatic push of memory notes, and the automatic
  // push of the origin-sessions branch to the repository's `origin`.
  // Default OFF (metadata only). Security-sensitive opt-in: only a literal
  // `true` enables it — anyone with read access to the repository reads those
  // refs. A boolean in .origin.json wins; an unreadable or invalid
  // .origin.json means metadata only, whatever this says. `snapshotRepo` and
  // `pushStrategy` decide the origin-sessions destination separately (see
  // sessionBranchPushTarget in prompt-privacy.ts).
  notesIncludePrompts?: boolean;
  // Push the repo memory notes (refs/notes/origin-memory). Default ON; with
  // prompt text off they are written without it. `false` keeps memory on this
  // machine. A boolean in .origin.json wins (memoryPushDecision).
  notesPushMemory?: boolean;
  keyType?: 'solo' | 'team';       // solo = personal dev key, team = org-managed key
  accountType?: 'developer' | 'org'; // Account type of the key owner
  orgName?: string;                 // Organization name for display
  // Cached org push-block mode ('off' | 'on_fail_open' | 'on_fail_closed'),
  // refreshed on every successful pre-push check. Lets the pre-push hook
  // apply the org's fail policy when it can't reach the API at push time.
  pushBlockMode?: string;
  // When to write session memory: 'session-end' (default), 'commit' (also on
  // every commit — captures commit-and-go sessions that never end cleanly), or
  // 'both'. Set via `origin config set memoryUpdate <mode>`.
  memoryUpdate?: 'session-end' | 'commit' | 'both';
  // How session-memory summaries are written: 'heuristic' (default — first
  // prompt / commit message) or 'llm' (synthesize a real one-line "what this
  // session did" via the Anthropic API using the user's/org's key). LLM mode is
  // opt-in because it makes an external call per session. `origin config set
  // memorySummary llm`.
  memorySummary?: 'heuristic' | 'llm';
  // Opt-in: generate a cached, LLM-written "what this repo IS" brief (purpose,
  // architecture, entry points, gotchas) and inject it at session start
  // alongside session memory. Off by default — it sends curated repo context to
  // the Anthropic API using the user's own key. Toggle via `origin context brief
  // --enable` / `--disable`.
  repoBrief?: boolean;
  // Machine-wide list of repo/workspace paths to EXCLUDE from tracking. A repo
  // (or any path nested under an entry) on this list creates NO session for any
  // agent — the session lifecycle is dropped at session-start. This is how a
  // headless scratch workspace (e.g. a Claude Desktop cowork project at
  // ~/.openclaw/workspace) stops flooding the org while genuine local repos —
  // even remote-less ones — keep tracking. Managed via `origin ignore repo`.
  // Entries are stored as the user typed them; matching normalizes (~, abs).
  ignoredRepos?: string[];
  // Opt-in native desktop notifications from the agent hooks: when Claude Code
  // waits for permission or input (its Notification hook), and when a turn
  // leaves new commits on a non-default branch (agent-notify.ts). Local only —
  // no network. `origin config set desktopNotifications true`.
  desktopNotifications?: boolean;
  // One line in the terminal when an agent's turn leaves work behind, with the
  // link to read it by prompt (session-link-line.ts). On unless set to false:
  // `origin config set sessionLink false`.
  sessionLink?: boolean;
}

export interface AgentConfig {
  machineId: string;
  hostname: string;
  detectedTools: string[];
  orgId: string;
  lastToolDetection?: string; // ISO timestamp of last tool scan
  agentSlug?: string; // Default agent slug (selected during init)
}

// Restrict a path to the current user on Windows, where `chmod 0o600/0o700` is
// a NO-OP (Node only applies mode on POSIX). Without this the file inherits its
// parent's ACL — on machines with the OpenAI Codex sandbox that ACL grants
// `CodexSandboxUsers:(RX)`, so ~/.origin/config.json (which holds the org API
// key) was readable by other sandbox-user contexts on the same PC. That leaks
// an org credential across users. icacls fixes it; POSIX relies on chmod above.
//
// Ordering is deliberate and fail-safe: we ADD explicit full-control ACEs for
// the owner + SYSTEM + Administrators FIRST, and only strip inherited ACEs once
// that succeeds — so a bad principal lookup can never lock the user out of their
// own config (we just leave the ACL untouched). SYSTEM/Administrators are given
// by well-known SID so this also works on non-English Windows.
export function lockdownWindowsPath(targetPath: string, isDir: boolean): void {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME
    ? (process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : process.env.USERNAME)
    : os.userInfo().username;
  if (!user) return;
  // Dirs get inheritable ACEs (OI)(CI) so children inherit them; files get a
  // plain F (inheritance flags on a leaf file are inherit-only and grant no
  // direct access — that would lock the owner out of their own file).
  const perm = isDir ? '(OI)(CI)F' : 'F';
  const run = (args: string[]) => execFileSync('icacls', [targetPath, ...args], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'], timeout: 15_000,
  });
  try {
    // For a directory: first reset existing children so they INHERIT from this
    // dir (drops any explicit ACE an older leaky write left on them); then the
    // grant/inheritance steps below re-lock the dir and propagate down.
    if (isDir) {
      try { run(['/reset', '/T']); } catch { /* non-fatal — the grant below is what matters */ }
    }
    // Step 1 — add explicit full-control ACEs BEFORE touching inheritance, so a
    // failed principal lookup can never strip the owner's access (we bail here).
    run([
      '/grant:r', `${user}:${perm}`,
      '/grant:r', `*S-1-5-18:${perm}`,        // NT AUTHORITY\SYSTEM
      '/grant:r', `*S-1-5-32-544:${perm}`,    // BUILTIN\Administrators
    ]);
    // Step 2 — now safe to remove INHERITED ACEs (drops CodexSandboxUsers:RX).
    // Children of a dir pick up the restriction via the inheritable ACEs above.
    run(['/inheritance:r']);
  } catch { /* best-effort, mirrors the chmod calls — never break a config write */ }
}

export function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  } else {
    // Tighten existing dir — older releases may have created it with 0755.
    // Best-effort: ignore chmod errors on platforms where it's a no-op.
    try { fs.chmodSync(CONFIG_DIR, 0o700); } catch { /* ignore */ }
  }
  // Windows: chmod above did nothing — lock the dir (and its existing contents)
  // down via ACL so credentials aren't group-readable.
  lockdownWindowsPath(CONFIG_DIR, true);
}

/**
 * Write a file atomically with restrictive permissions (0600).
 *
 * Why not just pass `{ mode: 0o600 }` to writeFileSync? Because Node only
 * honors the mode option when *creating* a new file. If the file already
 * exists (from an older release or a buggy install) with 0644, the option
 * is silently ignored and credentials sit on disk world-readable.
 *
 * This helper writes to a sibling temp file, chmods it to 0600, then
 * renames over the target. The chmod is unconditional so existing files
 * get their permissions fixed on the next save.
 */
export function writeSecret(filePath: string, data: string): void {
  // Temp name must be unique per call — not just per-process. Two concurrent
  // Node processes could share a PID namespace (containers, forks), and even
  // within one process, parallel saveConfig/saveAgentConfig calls would
  // otherwise race on the same tmp path and corrupt each other's writes.
  // 8 random bytes (64 bits) is plenty of entropy to make collisions
  // astronomically unlikely for this local-file use case.
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    fs.renameSync(tmp, filePath);
    // Belt-and-suspenders: chmod the final path too, in case rename preserved
    // an older inode's mode on some filesystems.
    try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
    // Windows: chmod is a no-op — ACL-lock the credential file directly so a
    // pre-existing file written by an older (leaky) release is fixed on save.
    lockdownWindowsPath(filePath, false);
  } catch (err) {
    // If rename failed after successful write, clean up the orphan tmp file
    // so `~/.origin/` doesn't accumulate stale writes on repeated failures.
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

// Distinguish "file does not exist" (first run / logged out) from
// "file exists but failed to parse" (corrupted by a crash mid-write).
// The old `catch { return null }` silently degraded a corrupted config
// into a logged-out state, which is confusing — the user sees their
// sessions stop uploading without any warning. Log the parse error so
// the next command surfaces the cause.
function loadJsonFileOrNull<T>(filePath: string, label: string): T | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    if (err && err.code === 'ENOENT') return null;
    console.error(`[origin] warning: failed to read ${label} at ${filePath}:`, err?.message || err);
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err: any) {
    console.error(`[origin] warning: ${label} at ${filePath} is corrupted and could not be parsed:`, err?.message || err);
    return null;
  }
}

// In-memory cache to avoid re-reading disk on every loadConfig() call.
// Hooks can call loadConfig() dozens of times per invocation.
let _configCache: { data: OriginConfig | null; ts: number } = { data: null, ts: 0 };
const CONFIG_CACHE_TTL = 5000; // 5 seconds

export function loadConfig(): OriginConfig | null {
  const now = Date.now();
  if (_configCache.data && (now - _configCache.ts) < CONFIG_CACHE_TTL) {
    return _configCache.data;
  }
  const config = loadJsonFileOrNull<OriginConfig>(CONFIG_PATH, 'config');
  _configCache = { data: config, ts: now };
  return config;
}

export function clearConfigCache(): void {
  _configCache = { data: null, ts: 0 };
}

export function saveConfig(config: OriginConfig) {
  ensureConfigDir();
  writeSecret(CONFIG_PATH, JSON.stringify(config, null, 2));
  clearConfigCache();
}

export function loadAgentConfig(): AgentConfig | null {
  return loadJsonFileOrNull<AgentConfig>(AGENT_PATH, 'agent config');
}

export function saveAgentConfig(config: AgentConfig) {
  ensureConfigDir();
  writeSecret(AGENT_PATH, JSON.stringify(config, null, 2));
}

// ── Per-repo config (.origin.json in repo root) ─────────────────────────────

export interface RepoConfig {
  agent?: string;  // Origin agent slug to link sessions to
  ignorePatterns?: string[];
  trackTabCompletions?: boolean;
  secretScan?: boolean;  // Pre-commit secret scanning (default: true)
  notesIncludePrompts?: boolean;  // Publish prompt text through Git; only literal true opts in (default: metadata only)
  notesPushMemory?: boolean;  // Push the memory notes (default: true; written without prompt text unless notesIncludePrompts)
}

export function loadRepoConfig(repoPath: string): RepoConfig | null {
  const configPath = path.join(repoPath, '.origin.json');
  let raw: string;
  try { raw = fs.readFileSync(configPath, 'utf-8'); }
  catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    console.error(`[origin] warning: failed to read .origin.json at ${configPath}:`, err?.message || err);
    return null;
  }
  try { return JSON.parse(raw); }
  catch (err: any) {
    console.error(`[origin] warning: .origin.json at ${configPath} is corrupted:`, err?.message || err);
    return null;
  }
}

export function saveRepoConfig(repoPath: string, config: RepoConfig) {
  // Atomic write: temp file → rename, so concurrent `origin link` commands
  // or crashes mid-write never leave a half-written .origin.json.
  const target = path.join(repoPath, '.origin.json');
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n');
    fs.renameSync(tmp, target);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export function clearRepoConfig(repoPath: string) {
  const configPath = path.join(repoPath, '.origin.json');
  try { fs.unlinkSync(configPath); } catch { /* ignore */ }
}

// ── Mode detection ────────────────────────────────────────────────────────────

/**
 * Returns true if CLI is connected to the Origin platform (has API key configured).
 * When false, CLI operates in standalone/local-only mode.
 */
export function isConnectedMode(): boolean {
  const config = loadConfig();
  if (config?.mode === 'standalone') return false;
  return !!(config?.apiKey);
}

/**
 * Guard for commands that require the Origin platform.
 * Returns false (and prints message) if in standalone mode.
 */
export function requirePlatform(commandName: string): boolean {
  if (!isConnectedMode()) {
    console.log(`\n  'origin ${commandName}' requires the Origin platform.`);
    console.log('  Run: origin login\n');
    return false;
  }
  return true;
}

// ── Multi-account profiles ───────────────────────────────────────────────────

export interface Profile {
  name: string;
  apiUrl: string;
  apiKey: string;
  orgId: string;
  orgName: string;
  keyType: 'solo' | 'team';
  accountType: 'developer' | 'org';
}

function ensureProfilesDir() {
  if (!fs.existsSync(PROFILES_DIR)) {
    fs.mkdirSync(PROFILES_DIR, { recursive: true, mode: 0o700 });
  } else {
    try { fs.chmodSync(PROFILES_DIR, 0o700); } catch { /* ignore */ }
  }
}

/** Save a named profile (e.g. "dev", "team") */
export function saveProfile(name: string, profile: Profile) {
  ensureProfilesDir();
  // Profiles contain API keys — use the same atomic 0600 writer as config.
  writeSecret(path.join(PROFILES_DIR, `${name}.json`), JSON.stringify(profile, null, 2));
}

/** Load a specific profile by name */
export function loadProfile(name: string): Profile | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, `${name}.json`), 'utf-8'));
  } catch { return null; }
}

/** Delete a profile */
export function deleteProfile(name: string) {
  try { fs.unlinkSync(path.join(PROFILES_DIR, `${name}.json`)); } catch { /* ignore */ }
}

/** Read profile files from disk (no migration) */
function readProfiles(): Profile[] {
  ensureProfilesDir();
  try {
    return fs.readdirSync(PROFILES_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        try { return JSON.parse(fs.readFileSync(path.join(PROFILES_DIR, f), 'utf-8')); } catch { return null; }
      })
      .filter(Boolean) as Profile[];
  } catch { return []; }
}

/**
 * Ensure the current primary config is saved as a profile.
 * Auto-migrates configs created before multi-account was added.
 */
function ensurePrimaryProfile(): void {
  const config = loadConfig();
  if (!config?.apiKey) return;

  const existing = readProfiles();
  if (existing.some(p => p.apiKey === config.apiKey)) return;

  const isSolo = config.keyType === 'solo' || config.accountType === 'developer';
  const name = isSolo ? 'dev' : 'team';

  saveProfile(name, {
    name,
    apiUrl: config.apiUrl || 'https://getorigin.io',
    apiKey: config.apiKey,
    orgId: config.orgId || '',
    orgName: config.orgName || '',
    keyType: config.keyType || 'team',
    accountType: config.accountType || 'org',
  });
}

/** List all saved profiles (auto-migrates primary config if needed) */
export function listProfiles(): Profile[] {
  ensurePrimaryProfile();
  return readProfiles();
}

/**
 * Load all profiles EXCEPT the one matching the primary config.
 * Used as fallback targets when primary key rejects a session (e.g. repo not in scope).
 */
export function loadSecondaryProfiles(): Profile[] {
  const primary = loadConfig();
  if (!primary?.apiKey) return [];
  return listProfiles().filter(p => p.apiKey !== primary.apiKey);
}

/** Load a specific profile by key match (for routed sessions) */
export function loadProfileByName(name: string): Profile | null {
  return loadProfile(name);
}
