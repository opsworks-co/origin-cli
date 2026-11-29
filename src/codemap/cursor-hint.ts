/**
 * Cursor's code map answer, for its `preToolUse` hook (`origin hooks cursor
 * code-map-hint`, matcher `Shell|Grep`).
 *
 * Why its own path, not handlePreToolUse: Cursor's capture runs through
 * afterFileEdit/stop, and Origin's pre-tool-use handler records tool calls,
 * probes the tree and touches session state. This hook only answers "where is
 * X defined / who calls X". It needs no Origin session, runs no git and makes
 * no network call.
 *
 * What Cursor delivers (checked with cursor-agent, 2026-11-25): a preToolUse
 * hook's `additional_context` reaches the agent; `agent_message` with
 * `permission: "allow"` does not; printing nothing lets the tool run
 * unchanged. Cursor sends `cwd: ""`, so the checkout comes from
 * `workspace_roots[0]`.
 *
 * Limits mirror the Claude path: once per name and at most
 * CURSOR_HINTS_PER_CONVERSATION names, kept per Cursor conversation in the
 * worktree's map dir (`hints/<conversation>.json`), since there is no session
 * state to keep them in.
 */
import fs from 'fs';
import path from 'path';
import { codemapDirsNoGit } from './cache.js';
import { newNameHints } from './hint.js';

export const CURSOR_HINTS_PER_CONVERSATION = 5;
/** Conversation files older than this are removed when a new one is written. */
export const CURSOR_HINT_FILE_TTL_MS = 24 * 60 * 60_000;

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A file-name-safe key for the conversation; '' when there is none. */
function conversationKey(input: Record<string, unknown>): string {
  const raw = asString(input.conversation_id) || asString(input.session_id);
  return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
}

function readAnswered(file: string): Set<string> {
  try {
    const names = JSON.parse(fs.readFileSync(file, 'utf-8'))?.names;
    return new Set(Array.isArray(names) ? names.filter((n: unknown) => typeof n === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeAnswered(dir: string, file: string, answered: Set<string>, nowMs: number): void {
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ names: [...answered], at: nowMs }));
  fs.renameSync(tmp, file);
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try {
      if (p !== file && nowMs - fs.statSync(p).mtimeMs > CURSOR_HINT_FILE_TTL_MS) fs.rmSync(p, { force: true });
    } catch { /* raced another hook */ }
  }
}

/**
 * The text to hand Cursor as `additional_context`, or null to print nothing.
 * Never throws.
 */
export function cursorCodeMapHint(raw: unknown, nowMs: number = Date.now()): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const roots = Array.isArray(input.workspace_roots) ? input.workspace_roots : [];
  return conversationCodeMapHint(input, asString(roots[0]) || asString(input.cwd), nowMs);
}

/**
 * Devin's: its PostToolUse sends no cwd, but Devin sets DEVIN_PROJECT_DIR for
 * hook commands (and runs them in the project). `exec` is its shell tool, with
 * `tool_input.command`. Null to print nothing. Never throws.
 */
export function devinCodeMapHint(raw: unknown, projectDir: string, nowMs: number = Date.now()): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  const tool = asString(input.tool_name);
  // Devin names its shell `exec`; the hint reader knows shells as bash/shell.
  const toolName = tool === 'exec' ? 'Bash' : tool;
  return conversationCodeMapHint({ ...input, tool_name: toolName }, asString(input.cwd) || projectDir, nowMs);
}

/**
 * Copilot CLI's: its preToolUse payload is camelCase — `toolName` (`bash`,
 * `grep`), `toolArgs` (an object; parsed if it arrives as a JSON string),
 * `cwd`, `sessionId`. Null to print nothing. Never throws.
 */
export function copilotCodeMapHint(raw: unknown, nowMs: number = Date.now()): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as Record<string, unknown>;
  let args: unknown = input.toolArgs;
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  return conversationCodeMapHint(
    { session_id: asString(input.sessionId), tool_name: asString(input.toolName), tool_input: args },
    asString(input.cwd),
    nowMs,
  );
}

/**
 * The answer for one search call, limited per conversation (`conversation_id`,
 * else `session_id`) with the state kept in the checkout's map dir. Shared by
 * agents that have no Origin session state at hint time. Never throws.
 */
export function conversationCodeMapHint(input: Record<string, unknown>, cwd: string, nowMs: number = Date.now()): string | null {
  try {
    if (!cwd) return null;
    const dirs = codemapDirsNoGit(cwd);
    if (!dirs) return null;

    const key = conversationKey(input);
    const dir = path.join(dirs.local, 'hints');
    const file = key ? path.join(dir, `${key}.json`) : '';
    const answered = file ? readAnswered(file) : new Set<string>();
    const hits = newNameHints(answered, CURSOR_HINTS_PER_CONVERSATION, asString(input.tool_name), input.tool_input, cwd);
    if (!hits.length) return null;
    if (file) {
      for (const h of hits) answered.add(h.name);
      try { writeAnswered(dir, file, answered, nowMs); } catch { /* the answer still goes out */ }
    }
    return hits.map((h) => h.text).join('\n\n');
  } catch {
    return null;
  }
}
