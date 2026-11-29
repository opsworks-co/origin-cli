// The agent page's "Allowed tools" list, enforced at the pre-tool hook.
//
// The server ships the list as an `ALLOWED_TOOLS` enforcement rule (condition:
// a JSON array of names) alongside the policy rules, so it is refreshed
// everywhere they are. An empty or missing list allows every tool.
//
// The page shows Claude Code's names (Read, Edit, Bash, Glob, Grep), but each
// agent names its tools its own way — Gemini's `run_shell_command`,
// `replace`, `read_file`. A list written in Claude's names must mean the same
// thing for every agent, so a tool is allowed when an entry matches either
// its own name or the Claude name it stands for (CANONICAL_TOOL_NAMES).
//
// An entry may be a glob (`mcp__*`) and may carry Claude's argument pattern
// (`Bash(git:*)`); only the tool part is checked — arguments are not.

/** Agent-native tool names (lower-case) → the Claude Code name they stand for. */
const CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  // Shell
  bash: 'Bash', shell: 'Bash', run_shell_command: 'Bash', run_terminal_command: 'Bash',
  run_terminal_cmd: 'Bash', runcommands: 'Bash', execute_command: 'Bash', terminal: 'Bash',
  run_in_terminal: 'Bash', exec_command: 'Bash', run_command: 'Bash', powershell: 'Bash',
  // Edit
  replace: 'Edit', edit_file: 'Edit', str_replace: 'Edit', str_replace_editor: 'Edit',
  apply_patch: 'Edit', edit: 'Edit',
  // Write
  write_file: 'Write', create_file: 'Write', create: 'Write', write: 'Write',
  // Read
  read_file: 'Read', read_many_files: 'Read', view: 'Read', read: 'Read',
  // Search
  glob: 'Glob', file_search: 'Glob',
  grep: 'Grep', search_file_content: 'Grep', grep_search: 'Grep',
  list_directory: 'LS', ls: 'LS',
  // Web
  web_fetch: 'WebFetch', webfetch: 'WebFetch', google_web_search: 'WebSearch', web_search: 'WebSearch', websearch: 'WebSearch',
};

export interface AllowedToolsRule {
  type: string;
  condition: string;
  policyName?: string;
}

/** The allowed-tool entries from the session's rules, or null when every tool is allowed. */
export function allowedToolsFromRules(rules: AllowedToolsRule[] | undefined): string[] | null {
  for (const rule of rules || []) {
    if (!rule || rule.type !== 'ALLOWED_TOOLS') continue;
    try {
      const parsed = JSON.parse(rule.condition);
      if (!Array.isArray(parsed)) continue;
      const entries = parsed.filter((t): t is string => typeof t === 'string').map((t) => t.trim()).filter(Boolean);
      if (entries.length > 0) return entries;
    } catch { /* an unreadable rule never blocks */ }
  }
  return null;
}

/** The Claude Code name a tool stands for, or the name itself when it has none. */
export function canonicalToolName(toolName: string): string {
  return CANONICAL_TOOL_NAMES[toolName.toLowerCase()] || toolName;
}

function entryMatches(entry: string, name: string): boolean {
  // `Bash(git:*)` → `Bash`: the argument pattern is Claude's own syntax.
  const tool = entry.replace(/\(.*\)\s*$/, '').trim();
  if (!tool) return false;
  const re = new RegExp('^' + tool.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(name);
}

/** True when `toolName` may run under `allowed` (null = no list = every tool). */
export function isToolAllowed(allowed: string[] | null, toolName: string | undefined): boolean {
  if (!allowed || allowed.length === 0) return true;
  // A hook payload with no tool name gives nothing to judge — never block on it.
  if (!toolName) return true;
  const canonical = canonicalToolName(toolName);
  return allowed.some((entry) => entryMatches(entry, toolName) || entryMatches(entry, canonical));
}

/** What the agent is told when a tool is refused. */
export function allowedToolsBlockMessage(toolName: string, allowed: string[], policyName?: string): string {
  return `[Origin Policy] ${policyName || 'Allowed tools'}: "${toolName}" is not an allowed tool for this agent. ` +
    `Allowed: ${allowed.join(', ')}. An admin can change the list on the agent's page in Origin.`;
}
