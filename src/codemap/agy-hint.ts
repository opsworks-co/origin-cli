/**
 * agy's (Antigravity) code map answer: where a searched name is defined and
 * who calls it.
 *
 * agy needs two hooks for it. A PreToolUse reply is acted on for its
 * `decision`, and nothing else in it reaches the agent: a real agy run (1.5.9,
 * 2026-11-25) never saw `reason` on an allowed call. So:
 *   - PreToolUse (`hooks antigravity pre-tool-use`) QUEUES the answer for a
 *     search it is about to allow (queueAgyCodeMapHint), and its stdout stays
 *     the bare decision.
 *   - PreInvocation (`hooks antigravity pre-invocation`), which agy fires
 *     before the model's next step, DELIVERS it as an `ephemeralMessage`
 *     (agyPreInvocationOutput). That message reached the agent in the same run.
 *
 * agy parses both outputs as one JSON object, and a stray byte fails every
 * tool call in the session, so nothing here writes to stdout or throws.
 *
 * State is one small file per conversation next to agy's rules cache
 * (`~/.origin/agy-rules/<conversation>.codemap-hints.json`), kept apart from
 * the cache because the post-tool handler rewrites the cache whole from an
 * older read. It is aged out with the cache (pruneAgyRulesCaches).
 * Limits mirror the other agents: once per name, AGY_HINTS_PER_CONVERSATION
 * names per conversation.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { newNameHints } from './hint.js';

export const AGY_HINTS_PER_CONVERSATION = 5;

interface HintFile { answered: string[]; pending: string[] }

const asString = (v: unknown): string => (typeof v === 'string' ? v : '');

function hintFile(conversationId: string): string {
  const key = conversationId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  return key ? path.join(os.homedir(), '.origin', 'agy-rules', `${key}.codemap-hints.json`) : '';
}

function readHints(file: string): HintFile {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return { answered: strings(raw?.answered), pending: strings(raw?.pending) };
  } catch {
    return { answered: [], pending: [] };
  }
}

function writeHints(file: string, data: HintFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

/**
 * An agy tool call as the search the hint reader understands, or null when it
 * is not one. A shell call is `run_command` with `args.CommandLine`; a grep
 * tool (agy's IDE has `grep_search`) carries its pattern in `args.Query`.
 */
export function agyToolAsSearch(toolCall: unknown): { toolName: string; toolInput: unknown } | null {
  if (!toolCall || typeof toolCall !== 'object') return null;
  const call = toolCall as { name?: unknown; args?: Record<string, unknown> };
  const name = asString(call.name).toLowerCase();
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  if (name === 'run_command') {
    const command = asString(args.CommandLine) || asString(args.commandLine) || asString(args.command);
    return command ? { toolName: 'Bash', toolInput: { command } } : null;
  }
  if (name.includes('grep')) {
    const pattern = asString(args.Query) || asString(args.query) || asString(args.Pattern) || asString(args.pattern);
    return pattern ? { toolName: name, toolInput: { pattern } } : null;
  }
  return null;
}

/**
 * Queue the answers for the names this tool call searches for. Returns how
 * many were queued. Never throws, never writes stdout.
 */
export function queueAgyCodeMapHint(conversationId: string, toolCall: unknown, cwd: string): number {
  try {
    const file = hintFile(conversationId);
    const search = agyToolAsSearch(toolCall);
    if (!file || !search || !cwd) return 0;
    const state = readHints(file);
    const hits = newNameHints(new Set(state.answered), AGY_HINTS_PER_CONVERSATION, search.toolName, search.toolInput, cwd);
    if (!hits.length) return 0;
    writeHints(file, {
      answered: [...state.answered, ...hits.map((h) => h.name)],
      pending: [...state.pending, ...hits.map((h) => h.text)],
    });
    return hits.length;
  } catch {
    return 0;
  }
}

/** Take the queued answers for this conversation, leaving none behind. */
export function drainAgyCodeMapHints(conversationId: string): string | null {
  try {
    const file = hintFile(conversationId);
    if (!file) return null;
    const state = readHints(file);
    if (!state.pending.length) return null;
    writeHints(file, { answered: state.answered, pending: [] });
    return state.pending.join('\n\n');
  } catch {
    return null;
  }
}

/**
 * The whole stdout of agy's PreInvocation hook: the queued answers as one
 * ephemeralMessage step, or `{}` (proceed unchanged). Always one JSON object.
 */
export function agyPreInvocationOutput(input: unknown): string {
  try {
    const cid = input && typeof input === 'object' ? asString((input as Record<string, unknown>).conversationId) : '';
    const text = cid ? drainAgyCodeMapHints(cid) : null;
    return text ? JSON.stringify({ injectSteps: [{ ephemeralMessage: text }] }) : '{}';
  } catch {
    return '{}';
  }
}
