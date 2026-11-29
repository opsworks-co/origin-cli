import fs from 'fs';
import os from 'os';
import path from 'path';
import { debugLog } from './debug-log.js';
import { isOriginAutoManagedPath, shouldIgnoreFile } from './ignore-patterns.js';
import { isShellTool, shellCommandText, commandWritesFiles } from './shell-write-capture.js';
import { isInsideRepo, toRepoRelativePath , abbreviateHome, MAX_OUT_OF_REPO_FILES } from './paths.js';
import { partsField, replyTextPart, replyToolPart, type DisplayPart } from './display-parts.js';
import { eventTime, eventTokens, inputPreview, appendTurnEvents, mergeTurnEventsByTime, spanMs, type DisplayEvent } from './display-events.js';

// ─── Types ─────────────────────────────────────────────────────────────────

interface ContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'image';
  text?: string;
  name?: string;
  id?: string;
  input?: Record<string, any>;
  // Anthropic inline image block: {type:'image', source:{media_type, data}}.
  // Typed here because a pasted screenshot is a real part of the prompt —
  // see countPromptImages.
  source?: { type?: string; media_type?: string; data?: string };
}

interface MessageUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  // Per-TTL breakdown of cache_creation_input_tokens. Anthropic bills the
  // 1-hour tier at 2x input against the 5-minute tier's 1.25x, and Claude Code
  // writes 1-hour cache exclusively — so without this the write side of every
  // Claude Code session is priced at the wrong rate.
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
}

interface TranscriptLine {
  type: 'user' | 'assistant';
  uuid?: string;
  timestamp?: string;
  // Claude Code marks every turn INSIDE a Task sub-agent with isSidechain=true
  // (and chains them via parentUuid). Without reading this, a sub-agent's
  // synthetic dispatch prompt leaks in as a user prompt and its tokens are
  // folded into the parent under the parent's model. We split them out.
  isSidechain?: boolean;
  // Claude Code's flag for content IT injected into the user role: a Skill's
  // body, a slash-command expansion, `Continue from where you left off.` on
  // resume, a cross-session message, a `<local-command-caveat>`. None of it
  // was typed by the user. Unlike the `<system-reminder>` / `<task-notification>`
  // envelopes cleanPrompt strips, these carry NO tag — a skill body is plain
  // markdown — so this field is the only signal there is.
  isMeta?: boolean;
  /**
   * Claude Code's context compaction writes its summary into the USER role
   * ("This session is being continued from a previous conversation that ran
   * out of context. …") flagged with this, NOT isMeta, and fires no
   * UserPromptSubmit for it. It is not a prompt: the turn that was running
   * continues under its own prompt after the compaction.
   */
  isCompactSummary?: boolean;
  parentUuid?: string | null;
  message: {
    id?: string;
    role?: string;
    content: string | ContentBlock[];
    usage?: MessageUsage;
    model?: string;
  };
}

/** One model's share of a session's token usage. Field meanings as on ParsedTranscript. */
export interface ModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheCreation1hTokens: number;
}

export interface ParsedTranscript {
  prompts: string[];
  filesChanged: string[];
  tokensUsed: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  // Of `cacheCreationTokens`, the portion written to the 1-hour cache tier —
  // a SUBSET, not an addition. 0 when the transcript predates the per-TTL
  // usage fields or the provider has only one tier.
  cacheCreation1hTokens: number;
  // Set by a backfill whose token counts are an estimate rather than the
  // agent's own usage report (Codex's SQLite-total fallback). The parser never
  // sets it; Stop reads it when deciding the `tokensEstimated` wire flag.
  tokensEstimated?: boolean;
  // How many real prompts `since` dropped — i.e. the NATIVE transcript index of
  // `prompts[0]`. 0 without a cutoff. The CLI adds this to a session-relative
  // turn number to get the index extractPromptFileMappings numbers rows by, so
  // an adopted session's turns append after the rows it never saw instead of
  // overwriting them.
  promptIndexBase: number;
  /**
   * Positions in `prompts` of the messages the user sent WHILE a turn was
   * running and the turn absorbed (see `midTurnPromptAsUserEntry`). No Stop
   * falls between such a prompt and the turn before it, so Stop needs to be
   * told that the turn it is closing is this one.
   */
  midTurnPrompts?: number[];
  /**
   * When each of `midTurnPrompts` was absorbed (epoch ms from the attachment's
   * timestamp; null when the entry carried none), in the same order. A prompt
   * whose submit hook never finished has no other record of where its turn
   * began — Stop splits the running turn here (TODO e840ccd5).
   */
  midTurnPromptAt?: Array<number | null>;
  /**
   * When each prompt was sent (epoch ms from its entry's timestamp), by
   * position in `prompts`; a hole where the entry carried none. A prompt
   * whose submit hook never ran has no other record of where its turn began,
   * whether it was absorbed mid-turn or sent between turns (session 1476cd52
   * row 1: the hook found no `origin` bin mid-upgrade).
   */
  promptAt?: Array<number | undefined>;
  toolCalls: number;
  // Of `tokensUsed`, the portion incurred INSIDE Task sub-agents (isSidechain
  // turns). The session is still billed for it (it's a subset of the total),
  // but breaking it out lets the UI show "N tokens (M in sub-agents)" and
  // avoids pretending all tokens ran on the parent model.
  subagentTokens: number;
  // The same totals, split by the model that produced them. A session is not
  // one model: the user switches mid-conversation, and Task sub-agents run on
  // whatever the agent definition names (often a cheaper tier). Pricing the
  // whole session at the FIRST model it used moved single sessions by ±$16 in
  // either direction on real data. Buckets sum exactly to the token fields
  // above; absent when the transcript carries no per-message usage (Gemini,
  // Cursor, anything estimated), and then the session is priced at one model
  // as before. See estimateSessionCost.
  modelUsage?: ModelUsage[];
  // `modelUsage` again, divided among the prompts: each usage record belongs
  // to the prompt the conversation was answering when it was produced, and a
  // sub-agent's records to the prompt whose turn spawned it (by the Task
  // call's id, else by time). `promptIndex` is the NATIVE index, the same
  // number a PromptChange row carries. Present exactly when `modelUsage` is,
  // and the buckets across all prompts add up to it; usage from before the
  // first prompt is the first prompt's.
  turnUsage?: Array<{ promptIndex: number; modelUsage: ModelUsage[] }>;
  // True when `turnUsage` is an ESTIMATE rather than read from per-reply
  // records: an estimated session total (Cursor) or a measured one the agent
  // gives only for the whole session (Copilot's input and cache), divided by
  // `usageWeights`. Rides to the rows as `usageEstimated`.
  turnUsageEstimated?: boolean;
  // How much each prompt's model calls handled, by position in `prompts`:
  // new text sent (`input`), text generated (`output`), and conversation
  // re-sent from earlier requests (`cache`), in characters. The basis for
  // dividing a total the transcript has no per-reply record of.
  usageWeights?: UsageWeights;
  // Files edited INSIDE a sub-agent (isSidechain) turn, with the turn's
  // timestamp — lets the CLI attribute each file to the Task spawn whose
  // execution window contains it (see buildSubagentSummary). Best-effort:
  // exact for sequential sub-agents, ambiguous only for truly parallel ones.
  subagentEdits: Array<{ file: string; ts: number; toolUseId?: string }>;
  // Per-tool-name counts (Read, Edit, Bash, Grep, …) — the structured
  // breakdown the server stores so "Tool calls" doesn't depend on
  // re-parsing the display transcript text later.
  toolBreakdown: Array<{ name: string; count: number }>;
  // Files the agent READ (inspected) — distinct from filesChanged.
  filesRead: string[];
  summary: string;
  model: string;
  transcript: string;
}

// Tools that modify files — we extract file paths from these
const FILE_MODIFICATION_TOOLS = new Set([
  // Claude Code
  'Write',
  'Edit',
  'NotebookEdit',
  'mcp__acp__Write',
  'mcp__acp__Edit',
  // Gemini CLI
  'write_file',
  'replace',
  'WriteFile',
  // Codex CLI
  'write',
  'edit',
  'create',
  'apply_diff',
  'insert',
  'patch',
  // Cursor — Write (with a `contents` key) + StrReplace / search_replace
  // (old_string/new_string, like Edit).
  'StrReplace',
  'str_replace',
  'search_replace',
]);

// Read-style tools — we capture the inspected file path from these so the
// "Files read, not changed" view has structured data instead of relying on
// transcript-text markers.
const READ_TOOLS = new Set([
  'Read', 'NotebookRead', 'mcp__acp__Read',
  'read_file', 'ReadFile', 'view', 'cat',
]);

// Pull a file path out of a tool input regardless of which key the agent used.
function toolInputPath(input: any): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const fp = input.file_path || input.notebook_path || input.path || input.filepath;
  return typeof fp === 'string' ? fp : undefined;
}

// Build the structured tool fields from accumulated counts + read paths.
function buildToolFields(
  counts: Map<string, number>,
  readSet: Set<string>,
): { toolBreakdown: Array<{ name: string; count: number }>; filesRead: string[] } {
  return {
    toolBreakdown: Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
    // Reading a context file is reading Origin's injected block as much as
    // anything else in it; it is not a file of the task.
    filesRead: Array.from(readSet).filter((f) => !shouldIgnoreFile(f) && !isOriginAutoManagedPath(f)),
  };
}

/**
 * Copilot's own envelope blocks, removed from a prompt so what we store is what
 * the user typed.
 *
 * Copilot Desktop (the Tauri app) wraps the FIRST prompt of every chat in a
 * workspace preamble — `<copilot_tauri_workspace>` / `<copilot_working_context>`
 * / `<copilot_artifacts>` / `<branch_rename_request>` — with the user's actual
 * sentence buried in the middle, and appends `<system_notification>` reminders
 * to later ones. The CLI adds `<current_datetime>` on the transcript side.
 *
 * Leaving the preamble in is not merely cosmetic. It is stored as prompt #0, and
 * the transcript records the clean text, so the two never match again: from the
 * next Stop onward reconcilePromptHistory() can find no overlap and falls back
 * to concatenating both lists, re-appending the whole history every turn. Two
 * real prompts rendered as five rows (prod copilot sessions 8b25cb05 / 2f31a7fe,
 * 2026-08-25), in the give-away order [A, blob, B, A, B].
 *
 * Matches `<copilot_*>` by prefix so a block Copilot adds later is stripped too;
 * every other name is listed explicitly, because a blanket "strip any XML-ish
 * block" would eat a user pasting real markup.
 */
export function stripCopilotEnvelopes(text: string): string {
  if (!text) return '';
  return text
    .replace(/<(copilot_[a-z0-9_]+)>[\s\S]*?<\/\1>/gi, '')
    .replace(/<current_datetime>[\s\S]*?<\/current_datetime>/gi, '')
    .replace(/<system_notification>[\s\S]*?<\/system_notification>/gi, '')
    .replace(/<branch_rename_request>[\s\S]*?<\/branch_rename_request>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─── GitHub Copilot events.jsonl → Claude-Code JSONL ─────────────────────────
// The Copilot CLI records its transcript as `events.jsonl` under
// `~/.copilot/session-state/<id>/` — one event per line with a dotted `type`
// (`session.start`, `user.message`, `assistant.message`, `tool.execution_*`,
// `session.shutdown`, …). Rewrite the events we care about into the Claude-Code
// JSONL shape so the existing parser and display formatter handle Copilot with
// no special-casing downstream. Returns null when `raw` isn't Copilot events.
export function convertCopilotEventsToClaude(raw: string): string | null {
  const trimmed = raw.trim();
  // Copilot's dotted event names are unique to it — cheap, specific detector.
  if (!/"type"\s*:\s*"(session\.start|assistant\.message|user\.message)"/.test(trimmed)) {
    return null;
  }

  type Block = { type: string; text?: string; id?: string; name?: string; input?: unknown };
  type Usage = {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  const out: Array<Record<string, unknown>> = [];
  // Track the last assistant turn + the authoritative session token totals so we
  // can attach input/cache once (they only exist in aggregate on shutdown, while
  // per-message `outputTokens` already sum to the session output total).
  let lastAssistant: Record<string, any> | null = null;
  let shutdownTotals: Usage | null = null;
  // Copilot CLI ≥1.0.9x records each model call's usage as its own
  // `session.usage_record` event and no longer puts `outputTokens` on
  // `assistant.message` — so output read as 0, and before the shutdown event
  // (every Stop) input did too. Summed here: inputTokens includes the cached
  // part, which the Claude shape keeps separate.
  let recordTotals: Usage | null = null;
  const recordsByModel = new Map<string, Usage>();
  const lastAssistantByModel = new Map<string, Record<string, any>>();
  let messageOutput = 0;
  // `/fork` (Copilot ≥1.0.88) starts the new session's events.jsonl with its
  // own `session.start`, then a COPY of the parent's history up to the fork,
  // then `session.info {infoType:"fork"}` and `session.resume`. The copy kept
  // the parent's timestamps, so it is everything dated before this session
  // started. Read as the fork's own, the parent's prompt became the fork's
  // prompt 1 and the fork's real prompt was mapped one row past the end
  // (Copilot 1.0.98, 2026-10-15). A plain `--resume` appends to the same file
  // under the original start time, so nothing of its own predates it.
  let sessionStartMs = NaN;

  for (const line of trimmed.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let ev: any;
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    const d = ev?.data || {};
    const ts = ev?.timestamp;

    if (ev?.type === 'session.start') {
      if (Number.isNaN(sessionStartMs)) {
        const at = [Date.parse(d.startTime ?? ''), Date.parse(ts ?? '')].filter(Number.isFinite);
        if (at.length) sessionStartMs = Math.min(...at);
      }
      continue;
    }
    if (Number.isFinite(sessionStartMs) && typeof ts === 'string' && Date.parse(ts) < sessionStartMs) continue;

    if (ev?.type === 'user.message') {
      // A `task` sub-agent's dispatch prompt, written into the parent's log
      // with the sub-agent's id as a top-level `agentId` (Copilot ≥1.0.81).
      // Nobody typed it: it became prompt 2 of a one-prompt session and took
      // the turn's files with it (Copilot 1.0.96, 2026-10-15). The parent's own
      // user.message has no `agentId` — every one carries `parentAgentTaskId`,
      // so that field says nothing. The sub-agent's replies stay: their tool
      // calls are work done for the parent's prompt.
      if (typeof ev.agentId === 'string' && ev.agentId) continue;
      // `content` is the clean user text; `transformedContent` is the same
      // wrapped in Copilot's own envelope blocks.
      let content = typeof d.content === 'string' ? d.content : '';
      if (!content && typeof d.transformedContent === 'string') {
        content = stripCopilotEnvelopes(d.transformedContent);
      }
      if (content) {
        out.push({ type: 'user', message: { role: 'user', content }, timestamp: ts });
      }
    } else if (ev?.type === 'assistant.message') {
      const blocks: Block[] = [];
      if (typeof d.content === 'string' && d.content.trim()) {
        blocks.push({ type: 'text', text: d.content });
      }
      for (const tr of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
        blocks.push({
          type: 'tool_use',
          id: tr?.toolCallId,
          name: tr?.name,
          input: tr?.arguments ?? {},
        });
      }
      if (!blocks.length) continue;
      const usage: Usage = {};
      if (typeof d.outputTokens === 'number') { usage.output_tokens = d.outputTokens; messageOutput += d.outputTokens; }
      const entry: Record<string, any> = {
        type: 'assistant',
        message: { id: d.messageId, role: 'assistant', model: d.model, content: blocks, usage },
        timestamp: ts,
      };
      out.push(entry);
      lastAssistant = entry;
      if (typeof d.model === 'string' && d.model) lastAssistantByModel.set(d.model, entry);
    } else if (ev?.type === 'session.usage_record') {
      const u = d.usage;
      if (u && typeof u === 'object') {
        const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
        const cacheRead = num(u.cacheReadTokens);
        const cacheWrite = num(u.cacheWriteTokens);
        const t: Usage = recordTotals ?? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        t.input_tokens! += Math.max(0, num(u.inputTokens) - cacheRead - cacheWrite);
        t.output_tokens! += num(u.outputTokens);
        t.cache_read_input_tokens! += cacheRead;
        t.cache_creation_input_tokens! += cacheWrite;
        recordTotals = t;
        // The same, per model: a session that switches models (or runs a
        // `task` sub-agent on another) is priced at each call's own model.
        const model = typeof u.model === 'string' ? u.model : '';
        const m = recordsByModel.get(model) ?? { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        m.input_tokens! += Math.max(0, num(u.inputTokens) - cacheRead - cacheWrite);
        m.cache_read_input_tokens! += cacheRead;
        m.cache_creation_input_tokens! += cacheWrite;
        recordsByModel.set(model, m);
      }
    } else if (ev?.type === 'session.shutdown') {
      // Prefer the aggregate tokenDetails; the last shutdown wins (resume writes
      // one per lifecycle) and reflects the final session totals.
      const td = d.tokenDetails;
      if (td && typeof td === 'object') {
        shutdownTotals = {
          input_tokens: td.input?.tokenCount ?? 0,
          cache_read_input_tokens: td.cache_read?.tokenCount ?? 0,
          cache_creation_input_tokens: td.cache_write?.tokenCount ?? 0,
        };
      }
    }
  }

  // Input and cache are attached to one message per model so the parser
  // (which sums per-message usage) counts them exactly once, at that model's
  // rate. Output stays per-message. The usage records win over a shutdown
  // summary: after a resume the last shutdown is the PREVIOUS lifecycle's and
  // misses every call made since.
  if (lastAssistant && recordTotals) {
    const targets = new Set<Record<string, any>>();
    for (const [model, t] of recordsByModel) {
      const target = lastAssistantByModel.get(model) ?? lastAssistant;
      const usage = target.message.usage;
      if (!targets.has(target)) {
        Object.assign(usage, { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
        targets.add(target);
      }
      usage.input_tokens += t.input_tokens ?? 0;
      usage.cache_read_input_tokens += t.cache_read_input_tokens ?? 0;
      usage.cache_creation_input_tokens += t.cache_creation_input_tokens ?? 0;
    }
  } else if (lastAssistant && shutdownTotals) {
    Object.assign(lastAssistant.message.usage, {
      input_tokens: shutdownTotals.input_tokens ?? 0,
      cache_read_input_tokens: shutdownTotals.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: shutdownTotals.cache_creation_input_tokens ?? 0,
    });
  }
  // Output from the usage records only when no message carried its own, so
  // an older CLI that writes both is not counted twice.
  if (lastAssistant && recordTotals && messageOutput === 0 && (recordTotals.output_tokens ?? 0) > 0) {
    lastAssistant.message.usage.output_tokens = recordTotals.output_tokens;
  }

  return out.length ? out.map((e) => JSON.stringify(e)).join('\n') : null;
}

/**
 * Read GitHub Copilot's real per-session model from its events.jsonl.
 * Copilot's hook stdin never carries `model` (session.start only says
 * `selectedModel: "auto"`), so without this the session falls back to the bare
 * "claude" brand. The first `assistant.message` carries the resolved model
 * (e.g. "claude-haiku-4.5") on `data.model`.
 */
export function readCopilotModel(transcriptPath: string): string | null {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
    const raw = fs.readFileSync(transcriptPath, 'utf-8');
    if (!/"type"\s*:\s*"assistant\.message"/.test(raw)) return null;
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t || !t.includes('assistant.message')) continue;
      let ev: any;
      try {
        ev = JSON.parse(t);
      } catch {
        continue;
      }
      const m = ev?.type === 'assistant.message' ? ev?.data?.model : undefined;
      if (typeof m === 'string' && m.trim()) return m.trim();
    }
  } catch {
    // best-effort — fall back to the caller's default
  }
  return null;
}

/**
 * How close the transcript's first entry has to sit to `since` for Origin to
 * count as having been there from the agent session's first turn.
 *
 * Adoption — the case `since` exists for — is measured in minutes or hours: a
 * resumed Claude Code transcript replays its parent's history, an `origin
 * enable` mid-session joins a conversation already under way. A gap of a few
 * seconds is not adoption, it is start-up latency.
 */
const SESSION_JOIN_GRACE_MS = 60_000;

/** Epoch-ms of the first entry in a JSONL transcript that carries a timestamp. */
function firstEntryTimestampMs(raw: string): number {
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let entry: any;
    try {
      entry = JSON.parse(t);
    } catch {
      continue;
    }
    const ts = entry?.timestamp;
    if (typeof ts !== 'string') continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

/**
 * The cutoff `since` should ACTUALLY use, given what the transcript looks like.
 *
 * Callers pass `since: state.startedAt` — the moment Origin's session row was
 * created — and every user entry older than it is treated as a turn that ran
 * before Origin joined (it still consumes a native prompt index, see
 * `promptIndexBase`). That rule assumes Origin's row predates the agent's first
 * prompt, which holds only for agents whose session-start hook lands first.
 *
 * It does not hold for Copilot. Its session row is auto-created by the FIRST
 * user-prompt-submit, so `startedAt` is a second or two AFTER the prompt that
 * created it — and that prompt, the session's own turn one, was counted as
 * pre-session. `promptIndexBase` became 1, every turn was written one row past
 * itself, and the gap-filler manufactured a placeholder for the index the shift
 * vacated: prod session fb2d9b62 stored THREE promptChange rows for two
 * prompts, the last two carrying the same text (one holding the work, one
 * empty). That is the duplicate-row shape on the session page.
 *
 * So: when the transcript itself begins within `SESSION_JOIN_GRACE_MS` of
 * `since`, Origin was present from the session's start and NOTHING in the file
 * predates it — drop the cutoff. A genuinely adopted transcript starts far
 * earlier and keeps it.
 */
function effectiveSinceMs(raw: string, since?: Date | string | null): number {
  const sinceMs = since
    ? (typeof since === 'string' ? new Date(since) : since).getTime()
    : 0;
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return 0;
  const firstMs = firstEntryTimestampMs(raw);
  if (firstMs <= 0) return sinceMs;
  return sinceMs - firstMs <= SESSION_JOIN_GRACE_MS ? 0 : sinceMs;
}

/** A message's model, or '' when it names none worth pricing by. */
/**
 * One Gemini reply's usage, in the parser's terms: `input` fresh (not cached),
 * `output` with thinking folded in (billed at the output rate), `cached` read
 * from cache. Null when the reply carries none.
 *
 * Gemini's prompt count INCLUDES the cached part, in both shapes it writes: the
 * CLI's `tokens.{input,cached}` and the SDK's `usageMetadata`. Over 1,453 real
 * replies (118 local logs, 2026-09-29) `tokens.total` was input + output +
 * thoughts + tool every time and never added `cached`, and `cached` never
 * exceeded `input`. The `tokens` shape used to be read as if the two were
 * separate, charging the cached 71% of input at the full rate on top of the
 * cache rate.
 */
function geminiReplyUsage(msg: any): { input: number; output: number; cached: number } | null {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  if (msg?.tokens && typeof msg.tokens === 'object') {
    const t = msg.tokens;
    const cached = num(t.cached);
    return { input: Math.max(0, num(t.input) - cached), output: num(t.output) + num(t.thoughts), cached };
  }
  if (msg?.usageMetadata && typeof msg.usageMetadata === 'object') {
    const u = msg.usageMetadata;
    const cached = num(u.cachedContentTokenCount);
    return { input: Math.max(0, num(u.promptTokenCount) - cached), output: num(u.candidatesTokenCount) + num(u.thoughtsTokenCount), cached };
  }
  return null;
}

function addUsage(map: Map<string, ModelUsage>, model: string, u: Omit<ModelUsage, 'model'>): void {
  let bucket = map.get(model);
  if (!bucket) {
    bucket = { model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0 };
    map.set(model, bucket);
  }
  bucket.inputTokens += u.inputTokens;
  bucket.outputTokens += u.outputTokens;
  bucket.cacheReadTokens += u.cacheReadTokens;
  bucket.cacheCreationTokens += u.cacheCreationTokens;
  bucket.cacheCreation1hTokens += u.cacheCreation1hTokens;
}

export interface UsageWeights { input: number[]; output: number[]; cache: number[] }

/**
 * `total` divided in proportion to `weights`, in whole tokens that add up to
 * `total` exactly (largest remainder). All-zero weights share equally.
 */
export function splitByWeights(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const w = weights.map((x) => (Number.isFinite(x) && x > 0 ? x : 0));
  const sum = w.reduce((a, b) => a + b, 0);
  const shares = sum > 0 ? w.map((x) => (total * x) / sum) : w.map(() => total / n);
  const out = shares.map(Math.floor);
  let left = total - out.reduce((a, b) => a + b, 0);
  const order = shares.map((x, k) => [x - Math.floor(x), k] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; left > 0; k = (k + 1) % n, left--) out[order[k][1]]++;
  return out;
}

/**
 * An estimated session total divided among its prompts: input by the new text
 * each prompt's calls sent, output by what they generated, cache by the
 * conversation they re-sent. A component whose own weights are all zero falls
 * back to the three added together. One bucket per prompt, on `model` ('' = the
 * session's model). Sums exactly to `totals`.
 */
export function estimateTurnUsage(
  totals: Omit<ModelUsage, 'model'>,
  model: string,
  weights: UsageWeights,
  promptIndexBase = 0,
): Array<{ promptIndex: number; modelUsage: ModelUsage[] }> | undefined {
  const n = Math.max(weights.input.length, weights.output.length, weights.cache.length);
  if (n === 0) return undefined;
  const at = (a: number[], k: number) => a[k] || 0;
  const all = Array.from({ length: n }, (_, k) => at(weights.input, k) + at(weights.output, k) + at(weights.cache, k));
  const pick = (a: number[]) => {
    const v = Array.from({ length: n }, (_, k) => at(a, k));
    return v.some((x) => x > 0) ? v : all;
  };
  const input = splitByWeights(totals.inputTokens, pick(weights.input));
  const output = splitByWeights(totals.outputTokens, pick(weights.output));
  const cacheRead = splitByWeights(totals.cacheReadTokens, pick(weights.cache));
  const cacheWrite = splitByWeights(totals.cacheCreationTokens, pick(weights.cache));
  const cacheWrite1h = splitByWeights(totals.cacheCreation1hTokens, cacheWrite.some((x) => x > 0) ? cacheWrite : pick(weights.cache));
  return Array.from({ length: n }, (_, k) => ({
    promptIndex: promptIndexBase + k,
    modelUsage: [{ model, inputTokens: input[k], outputTokens: output[k], cacheReadTokens: cacheRead[k], cacheCreationTokens: cacheWrite[k], cacheCreation1hTokens: Math.min(cacheWrite1h[k], cacheWrite[k]) }],
  }));
}

/**
 * Give a transcript whose session counts are an ESTIMATE (Cursor: text length,
 * no usage recorded) a matching per-prompt split: one bucket on the session's
 * model, divided by `usageWeights`, flagged as estimated.
 */
export function applyEstimatedSplit(parsed: ParsedTranscript): void {
  const totals = {
    inputTokens: parsed.inputTokens || 0, outputTokens: parsed.outputTokens || 0,
    cacheReadTokens: parsed.cacheReadTokens || 0, cacheCreationTokens: parsed.cacheCreationTokens || 0,
    cacheCreation1hTokens: parsed.cacheCreation1hTokens || 0,
  };
  if (totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheCreationTokens === 0) return;
  if (!parsed.usageWeights || parsed.prompts.length === 0) return;
  const turns = estimateTurnUsage(totals, '', parsed.usageWeights, parsed.promptIndexBase);
  if (!turns) return;
  parsed.modelUsage = [{ model: '', ...totals }];
  parsed.turnUsage = turns;
  parsed.turnUsageEstimated = true;
}

function realModelName(model: unknown): string {
  if (typeof model !== 'string') return '';
  const m = model.trim();
  // Claude Code stamps `<synthetic>` on messages it fabricates locally (an
  // interrupted turn, an API error notice). They carry no usage and no price.
  return !m || m.startsWith('<') ? '' : m;
}

/**
 * Hard bounds on the sub-agent sweep — this runs inside the Stop hook.
 *
 * Both are far above anything measured (45 files and 13 MB in the largest of
 * 29 real sessions) and both LOG when they bite, because a cap that drops usage
 * silently is the defect this sweep exists to fix. The file cap keeps the
 * OLDEST files by modification time: names are random, so keeping the first N
 * by name let a newly spawned agent push out one already counted, and a
 * session's tokens could go DOWN between two parses. A finished agent's file
 * stops changing, so oldest-first is stable once the cap is reached.
 */
const MAX_SUBAGENT_FILES = 2000;
const MAX_SUBAGENT_FILE_BYTES = 256 * 1024 * 1024;

interface SubagentFile {
  entries: TranscriptLine[];
  toolUseId?: string;
}

interface CachedSubagentFile {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  toolUseId?: string;
  file: SubagentFile;
}

let cachedSubagentsDir = '';
const subagentFileCache = new Map<string, CachedSubagentFile>();

/** Read and parse the bounded set of Claude Code sub-agent logs shared by usage and display parsing. */
function readSubagentFiles(transcriptPath: string): SubagentFile[] {
  if (!transcriptPath.endsWith('.jsonl')) return [];
  const dir = path.join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents');
  if (dir !== cachedSubagentsDir) { // path-compare-ok — cache key built from the same transcript path; a miss only clears the cache
    subagentFileCache.clear();
    cachedSubagentsDir = dir;
  }
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith('agent-') && n.endsWith('.jsonl')).sort();
  } catch {
    subagentFileCache.clear();
    return [];
  }
  if (names.length > MAX_SUBAGENT_FILES) {
    const mtime = (n: string): number => { try { return fs.statSync(path.join(dir, n)).mtimeMs; } catch { return Infinity; } };
    const byAge = names.map((n) => ({ n, t: mtime(n) })).sort((a, b) => a.t - b.t || (a.n < b.n ? -1 : 1));
    debugLog('transcript', 'sub-agent file cap reached — usage and steps of the newest files are not counted', {
      dir, files: names.length, cap: MAX_SUBAGENT_FILES,
    });
    names = byAge.slice(0, MAX_SUBAGENT_FILES).map((x) => x.n);
  }
  const files: SubagentFile[] = [];
  for (const name of names) {
    const filePath = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      continue;
    }
    if (stat.size > MAX_SUBAGENT_FILE_BYTES) {
      debugLog('transcript', 'sub-agent file over the size cap — its usage and steps are not counted', { file: filePath, size: stat.size, cap: MAX_SUBAGENT_FILE_BYTES });
      continue;
    }
    let toolUseId: string | undefined;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name.replace(/\.jsonl$/, '.meta.json')), 'utf-8'));
      if (typeof meta?.toolUseId === 'string' && meta.toolUseId) toolUseId = meta.toolUseId;
    } catch { /* older builds write no meta */ }
    const cached = subagentFileCache.get(name);
    if (
      cached &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.size === stat.size &&
      cached.toolUseId === toolUseId
    ) {
      files.push(cached.file);
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
      continue;
    }
    const entries: TranscriptLine[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
    const parsed: SubagentFile = { entries, ...(toolUseId ? { toolUseId } : {}) };
    subagentFileCache.set(name, { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size, toolUseId, file: parsed });
    files.push(parsed);
  }
  return files;
}

/**
 * The prompt (position) a moment belongs to: the last one sent at or before
 * it. Before the first prompt, or with no times recorded, the first prompt.
 */
function promptAtTime(promptAt: Array<number | undefined> | undefined, ts: number): number {
  let at = 0;
  if (!promptAt || !Number.isFinite(ts) || ts <= 0) return at;
  for (let i = 0; i < promptAt.length; i++) {
    const t = promptAt[i];
    if (typeof t === 'number' && t <= ts) at = i;
  }
  return at;
}

/**
 * Usage records from a Claude Code session's sub-agent transcripts.
 *
 * `<dir>/<session>.jsonl` → `<dir>/<session>/subagents/agent-*.jsonl`. Each
 * record keeps its message id so the caller can dedupe against the parent
 * transcript. Best-effort by construction: an unreadable directory or file
 * contributes nothing, exactly as if the sub-agent had never been spawned —
 * which is what every session reported before this existed.
 */
function readSubagentRecords(
  transcriptPath: string,
  sinceMs: number,
): { usage: Array<{ id: string; model: string; usage: MessageUsage; ts: number; toolUseId?: string }>; edits: Array<{ file: string; ts: number; toolUseId?: string }> } {
  const out: Array<{ id: string; model: string; usage: MessageUsage; ts: number; toolUseId?: string }> = [];
  const edits: Array<{ file: string; ts: number; toolUseId?: string }> = [];
  const result = { usage: out, edits };
  for (const { entries, toolUseId } of readSubagentFiles(transcriptPath)) {
    for (const entry of entries as any[]) {
      const t = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
      if (sinceMs > 0 && Number.isFinite(t) && t < sinceMs) continue;
      // Files this sub-agent edited, for buildSubagentSummary. They used to
      // come from `isSidechain` entries in the PARENT transcript, which current
      // Claude Code no longer writes, so every spawn reported no files
      // (dc58e5a9). Only files inside the sub-agent's own cwd, made relative to
      // it: a Task run with worktree isolation edits
      // `.claude/worktrees/agent-<id>/…`, where the repo-relative path is the
      // one that means something, and what lands outside is scratchpad files.
      const content = entry?.message?.content;
      const cwd = typeof entry?.cwd === 'string' ? entry.cwd : '';
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type !== 'tool_use' || !FILE_MODIFICATION_TOOLS.has(block.name || '')) continue;
          const fp = toolInputPath(block.input);
          if (!fp) continue;
          let file = fp;
          if (cwd && path.isAbsolute(fp)) {
            if (!fp.startsWith(cwd + path.sep)) continue;
            // Forward slashes, as git writes repo-relative paths, on every
            // platform: `path.sep` is `\` on Windows.
            file = fp.slice(cwd.length + 1).split(path.sep).join('/');
          }
          edits.push({ file, ts: Number.isFinite(t) ? t : 0, ...(toolUseId ? { toolUseId } : {}) });
        }
      }
      const usage = entry?.message?.usage;
      if (!usage || typeof usage !== 'object') continue;
      const id = entry.message?.id || entry.uuid;
      if (typeof id !== 'string' || !id) continue;
      out.push({ id, model: realModelName(entry.message?.model), usage, ts: Number.isFinite(t) ? t : 0, ...(toolUseId ? { toolUseId } : {}) });
    }
  }
  return result;
}

// ─── Parser ────────────────────────────────────────────────────────────────

/**
 * The prompts this session has received AS OF NOW — the state's list, or the
 * transcript's when the transcript is further along.
 *
 * `state.prompts` is only as current as the last hook that managed to write it,
 * and user-prompt-submit is the writer. On a large repo that hook routinely
 * exceeds the agent's timeout during its git work and is killed before it gets
 * there: prod session 376378e3 logged 5 `prompt saved` events across 24
 * prompts. While a turn is in flight and its submit never landed, the list is
 * short by exactly one — the turn now running, which is also the turn about to
 * commit. Every commit-time reader then answers with the PREVIOUS turn:
 * `resolvePromptForCommit` returns `prompts.length - 1`, and the
 * `Origin-Session: … | N prompts` trailer carries the same short count, so the
 * server's trailer-ordinal rung faithfully anchors the commit one turn early.
 * Observed three times in one session (93fb6335, c9f08424, 17776dd6), each
 * trailer exactly one below its true turn.
 *
 * The agent writes the transcript itself, so the in-flight prompt is always
 * there. Measured mid-turn on 376378e3: state 27, transcript 28, and the extra
 * one was the prompt being answered.
 *
 * LONGER ONLY, never shorter. A transcript can legitimately lag or roll, and
 * `state.prompts` is the durable record — shrinking it here would renumber
 * turns that already have rows. Scoped with `since: startedAt` so a RESUMED
 * conversation (whose transcript replays the parent's history) counts only its
 * own, matching how every other caller reads it.
 *
 * ~35-55ms on a 7.8MB transcript, so it is cheap enough for a hook path.
 */
export function livePrompts(
  state: { prompts?: string[] | null; transcriptPath?: string | null; startedAt?: string | null },
): string[] {
  const stored = (state?.prompts || []).filter((p): p is string => typeof p === 'string');
  if (!state?.transcriptPath) return stored;
  try {
    const parsed = parseTranscript(state.transcriptPath, { since: state.startedAt || null });
    const live = parsed.prompts.filter((p): p is string => typeof p === 'string');
    return live.length > stored.length ? live : stored;
  } catch {
    // A transcript that is missing, unreadable or mid-write decides nothing.
    return stored;
  }
}

/**
 * Copilot's per-prompt usage. Output is measured on every reply and stays where
 * it was produced. Input and cache exist only as the session's shutdown total,
 * which the converter hangs on the last reply: that part is divided by how much
 * conversation each prompt's calls sent (new text + re-sent context), onto the
 * prompt's own model. An estimate; sums exactly to the session.
 */
function copilotEstimatedTurns(
  byPrompt: Map<number, Map<string, ModelUsage>>,
  result: ParsedTranscript,
  weights: UsageWeights,
): Array<{ promptIndex: number; modelUsage: ModelUsage[] }> {
  const n = result.prompts.length;
  const sent = Array.from({ length: n }, (_, k) => (weights.input[k] || 0) + (weights.cache[k] || 0));
  const input = splitByWeights(result.inputTokens, sent);
  const cacheRead = splitByWeights(result.cacheReadTokens, sent);
  const cacheWrite = splitByWeights(result.cacheCreationTokens, sent);
  const cacheWrite1h = splitByWeights(result.cacheCreation1hTokens, cacheWrite.some((x) => x > 0) ? cacheWrite : sent);
  const out: Array<{ promptIndex: number; modelUsage: ModelUsage[] }> = [];
  for (let k = 0; k < n; k++) {
    const own = [...(byPrompt.get(k)?.values() || [])].map((m) => ({ ...m, inputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0 }));
    const main = [...own].sort((a, b) => b.outputTokens - a.outputTokens)[0];
    const bucket = main || { model: '', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, cacheCreation1hTokens: 0 };
    if (!main) own.push(bucket);
    bucket.inputTokens = input[k]; bucket.cacheReadTokens = cacheRead[k];
    bucket.cacheCreationTokens = cacheWrite[k]; bucket.cacheCreation1hTokens = Math.min(cacheWrite1h[k], cacheWrite[k]);
    const kept = own.filter((m) => m.inputTokens + m.outputTokens + m.cacheReadTokens + m.cacheCreationTokens > 0);
    if (kept.length > 0) out.push({ promptIndex: result.promptIndexBase + k, modelUsage: kept });
  }
  return out;
}

export function parseTranscript(
  transcriptPath: string,
  opts: {
    since?: Date | string | null;
    // The repo root(s) this session owns. Supplied, `filesChanged` is scoped to
    // them the same way per-prompt mappings are (see scopeCapturedPath): files
    // written outside the repo are dropped, in-repo absolutes become
    // repo-relative. Omitted, paths travel verbatim.
    repoRoots?: string[];
  } = {},
): ParsedTranscript {
  // Resumed Claude Code sessions write the full conversation history into the
  // new transcript file, so summing every line double-counts the parent
  // session's tokens (we saw cache reads ~200M show up identically on a
  // chained child, inflating cost by ~2×). When `since` is provided, drop
  // entries whose `timestamp` predates it so each session reports only the
  // tokens it actually produced. Resolved once `raw` is in hand — see
  // effectiveSinceMs for why the cutoff can't be taken at face value.
  let sinceMs = 0;
  const result: ParsedTranscript = {
    prompts: [],
    filesChanged: [],
    tokensUsed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation1hTokens: 0,
    promptIndexBase: 0,
    toolCalls: 0,
    subagentTokens: 0,
    subagentEdits: [],
    toolBreakdown: [],
    filesRead: [],
    summary: '',
    model: '',
    transcript: '',
  };

  if (!fs.existsSync(transcriptPath)) {
    return result;
  }

  let raw = fs.readFileSync(transcriptPath, 'utf-8');
  // GitHub Copilot writes events.jsonl; rewrite to Claude-Code JSONL up front so
  // the rest of the parser is agent-agnostic.
  const copilotConverted = convertCopilotEventsToClaude(raw);
  if (copilotConverted != null) raw = copilotConverted;
  result.transcript = raw;
  sinceMs = effectiveSinceMs(raw, opts.since);

  // Detect format: Gemini uses a single JSON object { "messages": [...] }, Claude/Cursor use JSONL.
  // JSONL also starts with '{' so we can't just check the first char.
  // Instead, try parsing as a single JSON object — if it has a messages/history array, it's Gemini.
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
    return parseGeminiTranscript(raw, result, opts.repoRoots);
  }
  if (trimmed.startsWith('{')) {
    try {
      const singleObj = JSON.parse(trimmed);
      if (singleObj.messages || singleObj.history) {
        return parseGeminiTranscript(raw, result, opts.repoRoots);
      }
    } catch {
      // Not a single JSON object — fall through to JSONL parsing
    }
  }

  const lines = raw.split('\n').filter((line) => line.trim());

  // Track seen message IDs to deduplicate token usage (streaming can produce duplicates)
  const seenMessageIds = new Map<string, MessageUsage>();
  // Separate dedupe map for Gemini-shape JSONL entries. Gemini CLI
  // writes assistant turns twice with the same `id` and identical
  // `tokens` (stream-finalize double-flush). Without this, tokens
  // & cost double-count.
  const seenGeminiIds = new Set<string>();
  const filesSet = new Set<string>();
  const toolCounts = new Map<string, number>();
  const readFilesSet = new Set<string>();
  // Message ids of assistant turns that ran inside a Task sub-agent, so we can
  // total their tokens separately after the dedup pass.
  const sidechainMsgIds = new Set<string>();
  // The model that produced each deduped usage record — see `modelUsage`.
  const modelByMsgId = new Map<string, string>();
  // The prompt (position in result.prompts) each usage record answered, and
  // the prompt whose turn made each tool call — a sub-agent's usage follows
  // the Task call that spawned it. See `turnUsage`.
  const promptByMsgId = new Map<string, number>();
  const promptByToolUseId = new Map<string, number>();
  let lastKeptPrompt: string | undefined;
  let cursorTranscript = false;
  // usageWeights: each model call is billed for the text added since the last
  // one (input), what it generates (output) and everything before (cache).
  const weights: UsageWeights = { input: [], output: [], cache: [] };
  let pendingChars = 0;
  let contextChars = 0;
  const entryChars = (e: any): number => {
    const c = e?.message?.content ?? e?.content;
    if (typeof c === 'string') return c.length;
    if (c == null) return 0;
    try { return JSON.stringify(c).length; } catch { return 0; }
  };
  const billCall = (outputChars: number) => {
    const at = Math.max(0, result.prompts.length - 1);
    weights.input[at] = (weights.input[at] || 0) + pendingChars;
    weights.cache[at] = (weights.cache[at] || 0) + contextChars;
    weights.output[at] = (weights.output[at] || 0) + outputChars;
    contextChars += pendingChars + outputChars;
    pendingChars = 0;
  };

  for (const line of lines) {
    let entry: TranscriptLine;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // skip malformed lines
    }
    entry = midTurnPromptAsUserEntry(entry);

    if (sinceMs > 0 && entry.timestamp) {
      const t = Date.parse(entry.timestamp);
      if (Number.isFinite(t) && t < sinceMs) {
        // Dropped from this session's totals, but still counted: it occupies a
        // native prompt index that the mapping rows keep using.
        if ((entry.type || (entry as any).role || entry.message?.role) === 'user') {
          if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
          const kept = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
          if (kept) {
            result.promptIndexBase++;
            lastKeptPrompt = kept;
          }
        }
        continue;
      }
    }

    // Cursor's JSONL puts the role at the top level (`{"role":"user", ...}`);
    // Claude Code uses `{"type":"user", "message":{...}}` and an older shape
    // nests it as `message.role`. Check all three so one parser handles all.
    const type = entry.type || (entry as any).role || entry.message?.role;

    // A sub-agent's turns (Task sidechain) are the agent's internal work, not
    // the user's — its "user" entries are synthetic dispatch prompts and its
    // assistant tokens ran on the sub-agent's model. Skip sidechain user
    // prompts entirely; sidechain assistant tokens are tracked separately below.
    if (entry.isSidechain && type === 'user') {
      continue;
    }

    if (type === 'user') {
      // promptTextForEntry also covers the TOP-level `entry.content` shape
      // (Gemini JSONL) that extractUserPrompt doesn't read — without that
      // fallback every Gemini prompt was dropped from the dashboard — and is
      // the single predicate the image extractor numbers against.
      if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
      const prompt = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
      if (prompt) {
        if ((entry as any).absorbedMidTurn === true) {
          (result.midTurnPrompts ||= []).push(result.prompts.length);
          const at = Date.parse(String((entry as any).timestamp || ''));
          (result.midTurnPromptAt ||= []).push(Number.isFinite(at) ? at : null);
        }
        const sentAt = Date.parse(String((entry as any).timestamp || ''));
        if (Number.isFinite(sentAt)) (result.promptAt ||= [])[result.prompts.length] = sentAt;
        result.prompts.push(prompt);
        lastKeptPrompt = prompt;
      }
      pendingChars += entryChars(entry);
    }

    // Gemini JSONL — `type: "gemini"` (CLI format) or `type: "model"`
    // (Google AI API shape). Tokens + content live at the TOP level,
    // not nested under `message`, so the Anthropic branch above
    // doesn't see them. Cast through string for the comparison
    // because TranscriptLine.type is narrowed to 'user' | 'assistant'.
    const typeAny = type as string;
    if (typeAny === 'gemini' || typeAny === 'model') {
      const e = entry as any;
      billCall(entryChars(e));
      const id: string = e.id || '';
      // Usage goes through the same id-keyed records as Claude's, so it is
      // split by model and by prompt too. Gemini CLI writes some replies twice
      // with the same id and identical tokens (stream-finalize double-flush):
      // the first copy counts.
      const reply = geminiReplyUsage(e);
      const key = `gemini:${id || `__noid__${seenGeminiIds.size}`}`;
      if (reply && !seenGeminiIds.has(key)) {
        seenGeminiIds.add(key);
        seenMessageIds.set(key, { input_tokens: reply.input, output_tokens: reply.output, cache_read_input_tokens: reply.cached });
        modelByMsgId.set(key, realModelName(e.model));
        promptByMsgId.set(key, Math.max(0, result.prompts.length - 1));
      }
      // Model name (first one wins, mirroring the Anthropic path)
      if (e.model && !result.model) result.model = e.model;
      // Surface the last assistant text as the session summary so
      // /sessions/:id headers don't render an empty subtitle.
      const c = e.content;
      if (typeof c === 'string' && c) {
        result.summary = c;
      } else if (Array.isArray(c)) {
        for (const part of c) {
          if (part?.text) result.summary = part.text;
          if (part?.functionCall) {
            result.toolCalls++;
            const name = part.functionCall.name || '';
            if (name) toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
            const fp = toolInputPath(part.functionCall.args);
            if (fp && FILE_MODIFICATION_TOOLS.has(name)) filesSet.add(fp);
            if (fp && READ_TOOLS.has(name)) readFilesSet.add(fp);
          }
        }
      }
    }

    if (type === 'assistant') {
      const isSub = !!entry.isSidechain;
      if (!isSub) billCall(entryChars(entry));
      // Extract model name — never let a sub-agent's model become the session's.
      if (entry.message?.model && !result.model && !isSub) {
        result.model = entry.message.model;
      }

      // Process content blocks
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          // Count tool calls
          if (block.type === 'tool_use') {
            if (!isSub && typeof (block as any).id === 'string') promptByToolUseId.set((block as any).id, Math.max(0, result.prompts.length - 1));
            result.toolCalls++;
            const name = block.name || '';
            if (name) toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
            const fp = toolInputPath(block.input);
            // Extract file paths from file modification tools
            if (fp && FILE_MODIFICATION_TOOLS.has(name)) {
              filesSet.add(fp);
              // Record sidechain (sub-agent) edits with the turn's timestamp so
              // the CLI can attribute each file to its Task spawn by time window.
              if (isSub) {
                result.subagentEdits.push({ file: fp, ts: entry.timestamp ? Date.parse(entry.timestamp) || 0 : 0 });
              }
            }
            if (fp && READ_TOOLS.has(name)) readFilesSet.add(fp);
          }

          // Track last assistant text as summary — but the session summary is
          // the PARENT agent's last word, not a sub-agent's internal narration.
          if (block.type === 'text' && block.text && !isSub) {
            result.summary = block.text;
          }
        }
      } else if (typeof content === 'string' && content && !isSub) {
        result.summary = content;
      }

      // Track token usage (deduplicate by message ID — keep highest output_tokens).
      // Sidechain tokens are still summed into the session total (the session
      // incurred them), but we remember which ids are sub-agent so we can
      // report their portion separately.
      const usage = entry.message?.usage;
      if (usage) {
        const msgId = entry.message?.id || entry.uuid || '';
        const existing = seenMessageIds.get(msgId);
        if (!existing || (usage.output_tokens ?? 0) > (existing.output_tokens ?? 0)) {
          seenMessageIds.set(msgId, usage);
          modelByMsgId.set(msgId, realModelName(entry.message?.model));
        }
        // First sighting: a streamed message's later copies are the same turn.
        if (!promptByMsgId.has(msgId)) promptByMsgId.set(msgId, Math.max(0, result.prompts.length - 1));
        if (isSub && msgId) sidechainMsgIds.add(msgId);
      }
    }
  }

  // Task sub-agents. Claude Code no longer writes their turns into the parent
  // transcript: each runs in `<transcript dir>/<session id>/subagents/agent-*.jsonl`
  // and the parent file holds no `isSidechain` entry at all (0 across 163 local
  // transcripts). Nothing read those files, so a session's sub-agent usage was
  // not mispriced but MISSING — 7.3% of real cost across the 29 local sessions
  // that spawned any, and more than the parent conversation in several.
  //
  // They go through the same id-keyed map as the parent's records, so a build
  // that still inlines sidechain turns cannot be counted twice, and through the
  // same `since` cutoff.
  if (copilotConverted == null) {
    // Ids the parent transcript holds as its OWN turns. A forked agent's file
    // may replay them; they stay the parent's, counted once and not reported
    // as sub-agent tokens.
    const parentOwnIds = new Set([...seenMessageIds.keys()].filter((id) => !sidechainMsgIds.has(id)));
    const subagents = readSubagentRecords(transcriptPath, sinceMs);
    // Not added to filesChanged: a sub-agent's edits land in its own worktree
    // or a scratchpad, and are the session's work only once merged back — which
    // the parent's own capture sees.
    result.subagentEdits.push(...subagents.edits);
    for (const usageRecord of subagents.usage) {
      if (parentOwnIds.has(usageRecord.id)) continue;
      const existing = seenMessageIds.get(usageRecord.id);
      if (!existing || (usageRecord.usage.output_tokens ?? 0) > (existing.output_tokens ?? 0)) {
        seenMessageIds.set(usageRecord.id, usageRecord.usage);
        modelByMsgId.set(usageRecord.id, usageRecord.model);
      }
      if (!promptByMsgId.has(usageRecord.id)) {
        const spawned = usageRecord.toolUseId !== undefined ? promptByToolUseId.get(usageRecord.toolUseId) : undefined;
        promptByMsgId.set(usageRecord.id, spawned ?? promptAtTime(result.promptAt, usageRecord.ts));
      }
      sidechainMsgIds.add(usageRecord.id);
    }
  }

  // Sum deduplicated token usage (track cache tokens separately for accurate cost)
  const byModel = new Map<string, ModelUsage>();
  const byPrompt = new Map<number, Map<string, ModelUsage>>();
  for (const [msgId, usage] of seenMessageIds.entries()) {
    const input = usage.input_tokens ?? 0;
    const output = usage.output_tokens ?? 0;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheCreation = usage.cache_creation_input_tokens ?? 0;
    const cacheCreation1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    result.inputTokens += input;
    result.cacheReadTokens += cacheRead;
    result.cacheCreationTokens += cacheCreation;
    result.cacheCreation1hTokens += cacheCreation1h;
    result.outputTokens += output;
    if (sidechainMsgIds.has(msgId)) {
      result.subagentTokens += input + output;
    }
    if (input + output + cacheRead + cacheCreation === 0) continue;
    // A record with no usable model name (absent, or Claude Code's
    // `<synthetic>` placeholder) is the session's own: '' here, and
    // estimateSessionCost prices it at the session model.
    const model = modelByMsgId.get(msgId) || '';
    const u = { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: cacheCreation, cacheCreation1hTokens: cacheCreation1h };
    addUsage(byModel, model, u);
    const at = promptByMsgId.get(msgId) ?? 0;
    let turn = byPrompt.get(at);
    if (!turn) byPrompt.set(at, (turn = new Map()));
    addUsage(turn, model, u);
  }
  if (byModel.size > 0) {
    result.modelUsage = [...byModel.values()];
    // A session with no prompt kept (every one before `since`) has no row to
    // hold its usage; the split stays session-level only. Nor does Copilot's:
    // its log gives output per reply but input and cache only as a session
    // total at shutdown (18 of 18 local logs), which the converter hangs on
    // the LAST reply — split by prompt, the last turn would carry the whole
    // session's input.
    if (result.prompts.length > 0 && copilotConverted == null) {
      result.turnUsage = [...byPrompt.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([pos, m]) => ({ promptIndex: result.promptIndexBase + pos, modelUsage: [...m.values()] }));
    } else if (result.prompts.length > 0) {
      result.turnUsage = copilotEstimatedTurns(byPrompt, result, weights);
      result.turnUsageEstimated = true;
    }
  }
  if (result.prompts.length > 0) {
    const n = result.prompts.length;
    const pad = (a: number[]) => Array.from({ length: n }, (_, k) => a[k] || 0);
    result.usageWeights = { input: pad(weights.input), output: pad(weights.output), cache: pad(weights.cache) };
  }
  // `tokensUsed` is the "real" fresh-tokens total. Cache reads/creations are
  // tracked on their own fields so they can be reported without inflating the
  // headline number (cache reads are volumetrically huge but charged at 10%).
  result.tokensUsed = result.inputTokens + result.outputTokens;

  // Deduplicated file list, scoped to the repo, then filtered through ignore
  // patterns. Scoping FIRST because the ignore patterns are written
  // repo-relative — and because an agent's own memory notes under ~/.claude and
  // a scratch file in /tmp are not this repo's changed files at all. Same rule
  // the per-prompt mappings got; this is the SESSION-level list, which is what
  // renders as "N files changed" in the header.
  result.filesChanged = Array.from(filesSet)
    .map((f) => scopeCapturedPath(opts.repoRoots, f))
    .filter((f): f is string => !!f && !shouldIgnoreFile(f));
  Object.assign(result, buildToolFields(toolCounts, readFilesSet));

  // Truncate summary to 500 chars
  if (result.summary.length > 500) {
    result.summary = result.summary.slice(0, 500) + '...';
  }

  return result;
}

/**
 * parseTranscript for a session's own hooks: prompts since this launch,
 * token totals since the server row began.
 *
 * A resumed row (the heartbeat ended it while idle; the conversation came back
 * a day later) gets a fresh local state whose `startedAt` is the resume. The
 * prompt counter must stay on that window — `prompts` holds only this launch's
 * turns and `promptIndexBase` counts the ones before it. But the session-level
 * token columns are absolute and the server overwrites them, so totals parsed
 * since the resume replaced the whole row's: prod 4f161e29 stored 4,350 output
 * tokens of 93,221. When the server told us the row began earlier
 * (`sessionStartedAt`), the session totals come from a second parse since then.
 * Per-turn usage, prompts and files keep the narrow window.
 */
export function parseSessionTranscript(
  transcriptPath: string,
  state: { startedAt?: string | null; sessionStartedAt?: string | null },
  repoRoots?: string[],
): ParsedTranscript {
  const parsed = parseTranscript(transcriptPath, { since: state.startedAt, repoRoots });
  const rowMs = Date.parse(state.sessionStartedAt || '');
  const launchMs = Date.parse(state.startedAt || '');
  if (!(rowMs < launchMs) || parsed.tokensEstimated) return parsed;
  const whole = parseTranscript(transcriptPath, { since: state.sessionStartedAt, repoRoots });
  // An estimate, or a parse that somehow saw less, is no better than what we have.
  if (whole.tokensEstimated || whole.tokensUsed + whole.cacheReadTokens + whole.cacheCreationTokens
    < parsed.tokensUsed + parsed.cacheReadTokens + parsed.cacheCreationTokens) return parsed;
  parsed.tokensUsed = whole.tokensUsed;
  parsed.inputTokens = whole.inputTokens;
  parsed.outputTokens = whole.outputTokens;
  parsed.cacheReadTokens = whole.cacheReadTokens;
  parsed.cacheCreationTokens = whole.cacheCreationTokens;
  parsed.cacheCreation1hTokens = whole.cacheCreation1hTokens;
  parsed.subagentTokens = whole.subagentTokens;
  parsed.modelUsage = whole.modelUsage;
  return parsed;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Did the AGENT put this user-role entry here, rather than the user?
 *
 * Claude Code flags its own injections with `isMeta`: a Skill's body, a
 * slash-command expansion, `Continue from where you left off.` on resume, a
 * cross-session message, a `<local-command-caveat>`. None of it was typed.
 *
 * Dropped BEFORE the text is looked at, because there is nothing in the text
 * to recognise — a skill body is ordinary markdown, so `cleanPrompt`, which
 * strips envelopes by tag, cannot see it. #1136 fixed the tagged half of this
 * and predicted the rest: "the injected-message vocabulary grows over time".
 * It grew. This is the structural answer, and it needs no vocabulary.
 *
 * Measured over 40 local transcripts, every `isMeta` user message was an
 * injection (a 690KB skill body among them, stored as prompt text), and each
 * FOLLOWED the real prompt that triggered it — so dropping them removes
 * phantom turns without orphaning a real one.
 *
 * EXPORTED because the per-prompt EDIT pipeline must apply the identical test.
 * It counts prompts independently, and when the two disagree every prompt
 * after the first is looked up at the wrong index — the 6-prompts-vs-18-
 * captures failure. `cleanPrompt` is the other half of the same shared rule;
 * a caller needs BOTH, since `<task-notification>` arrives with isMeta false.
 */
export function isAgentInjectedEntry(entry: { isMeta?: boolean; isCompactSummary?: boolean } | null | undefined): boolean {
  // A compaction summary is the harness's, not the user's — Claude Code flags
  // it `isCompactSummary` instead of `isMeta`. Session c085f0af, 2026-09-26:
  // the summary became turn 15, with no submit hook and so no turn window;
  // its row was built from the transcript's tool inputs alone (+225 lines,
  // two files — one a draft the turn had already deleted, the other already
  // on turn 14's row), and the real prompt that followed sat one index late.
  return entry?.isMeta === true || entry?.isCompactSummary === true;
}

// ─── Image references inside a prompt ───────────────────────────────────────
//
// A screenshot IS the prompt more often than not — dragged in with no caption
// at all. Three shapes carry one:
//
//   Claude Code  {type:'image', source:{media_type, data}}  (inline base64)
//   Cursor       <image_files>1. /abs/path.png</image_files> (paths on disk)
//   Codex        <image name=[Image #1] path="…">            (tag in the text)
//
// Every one of them used to make the prompt read as EMPTY: extractUserPrompt
// looked for text blocks, found none, returned null, and the turn was never
// opened. No PromptChange row, nothing in the dashboard, nothing in git notes —
// and the image extractor below, which DID count these turns, then numbered
// every later prompt one higher than the rest of the pipeline, so screenshots
// landed on the wrong turn or 404'd against a row that didn't exist.
//
// The fix is one placeholder per image reference, spliced into the prompt text.
// It restores the turn, and the upload rewrites it to `[image:<id>]` once the
// bytes have an id (see spliceAttachmentId in the API). A placeholder that
// stays bare is not a failure — it is the record that an image was part of the
// prompt and its bytes were not stored (capture off, over the cap, file gone).
export const IMAGE_PLACEHOLDER = '[image]';

// Shared with extractClaudeCursorImages ON PURPOSE: the count here and the
// images emitted there have to walk the same references in the same order, or
// the placeholder a given `imageIndex` resolves to is not the image it came
// from. Two copies of these patterns is exactly the class of bug above.
const IMAGE_FILES_MARKER_RE = /<image_files>[\s\S]*?<\/image_files>/g;
// POSIX absolute paths, and Windows drive paths — the leading-slash-only
// version matched nothing under `C:\Users\…`, so on Windows a Cursor session's
// screenshots were never read off disk at all.
const IMAGE_FILE_PATH_RE = /(?:[A-Za-z]:[\\/]|\/)[^\s<>"]+\.(?:png|jpe?g|gif|webp|bmp|svg)/gi;
const IMAGE_TAG_RE = /<image\b[^>]*>/gi;

/** How many images this user entry carries, across all three shapes. */
function countPromptImages(entry: any): number {
  const content = entry?.message?.content ?? entry?.content;
  const texts: string[] = [];
  let count = 0;

  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block) continue;
      if (block.type === 'image') count++;
      else if (typeof block.text === 'string') texts.push(block.text);
    }
  }

  for (const text of texts) {
    if (!text) continue;
    for (const marker of text.match(IMAGE_FILES_MARKER_RE) || []) {
      count += (marker.match(IMAGE_FILE_PATH_RE) || []).length;
    }
    // Codex's `<image …>` tags. `</image>` can't match `<image\b`, so a paired
    // tag counts once.
    count += (text.match(IMAGE_TAG_RE) || []).length;
  }

  return count;
}

/** Append one placeholder per image. Null text + images → the placeholders ARE
 *  the prompt, which is what makes a captionless screenshot a turn. */
function withImagePlaceholders(text: string | null, imageCount: number): string | null {
  if (imageCount <= 0) return text;
  const marks = Array(imageCount).fill(IMAGE_PLACEHOLDER).join(' ');
  return text ? `${text}\n${marks}` : marks;
}

/**
 * Codex's user-turn gate: the text a rollout message contributes as a prompt,
 * or null when it isn't one.
 *
 * Lives here rather than in agents/codex.ts because extractCodexImages has to
 * number prompts exactly the way the rollout parsers do. It didn't: the parsers
 * drop Codex's replayed AGENTS.md echo, the image extractor counted it, and
 * since Codex replays that echo as the FIRST user event in every rollout of a
 * repo carrying an AGENTS.md, every screenshot in every Codex session was
 * uploaded one turn late.
 */
/**
 * Gemini's user-turn text, or null when the message isn't a prompt.
 *
 * The three Gemini readers used to count prompts three different ways —
 * parseGeminiTranscript pushed one row PER TEXT PART, extractGeminiPromptMappings
 * counted every user message, extractGeminiImages counted only those with text
 * or an inline image. Any message with two text parts, and any textless one,
 * pushed them out of step. One function, one count.
 */
export function geminiUserPromptText(msg: any): string | null {
  const parts: any[] = Array.isArray(msg?.parts)
    ? msg.parts
    : Array.isArray(msg?.content)
      ? msg.content
      : [];
  const images = parts.filter((p: any) => p && (p.inlineData || p.inline_data)).length;
  const texts = parts
    .filter((p: any) => typeof p?.text === 'string' && p.text)
    .map((p: any) => p.text)
    .join('\n');
  const raw = texts || (typeof msg?.content === 'string' ? msg.content : '');
  return withImagePlaceholders(raw ? cleanPrompt(raw) : null, images);
}

/**
 * Codex multi-agent envelopes. `<multi_agent_mode>` / `<multi_agent_role>` are
 * the mode instructions Codex sends ahead of a turn (developer role today, and
 * replayed into every sub-agent's forked history); `<subagent_notification>`
 * is how a sub-agent's status reaches the parent chat as a message. None is
 * something the user typed. Unclosed-tolerant for a 1000-char clip.
 */
const CODEX_MULTI_AGENT_ENVELOPE = /<(multi_agent_mode|multi_agent_role|subagent_notification)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/**
 * Content the Codex harness adds to a turn as its own user-role message, e.g.
 * `<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>`
 * (`content_item_kinds: ["additional_content.codex_apps_open_page"]`, provenance
 * "harness"). Captured as a session's first prompt, it became that session's
 * memory intent (rc-demo session 16be27f4). The whole `external_codex_*`
 * family, unclosed-tolerant for a 1000-char clip.
 */
const CODEX_HARNESS_CONTENT = /<(external_codex_[a-z0-9_]+)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

export function codexUserPromptText(text: string): string | null {
  if (!text) return null;
  if (text.includes('<!-- origin-managed -->') || /^#\s+AGENTS\.md instructions for /m.test(text)) {
    return null;
  }
  const cleaned = text
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/g, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/g, '')
    // Codex (0.145) injects the plugins it suggests as a user-role message
    // ahead of the first prompt; it was captured as the session's prompt 1.
    .replace(/<recommended_plugins>[\s\S]*?<\/recommended_plugins>/g, '')
    .replace(CODEX_MULTI_AGENT_ENVELOPE, '')
    .replace(CODEX_HARNESS_CONTENT, '')
    .trim();
  return cleaned || null;
}

function extractUserPrompt(entry: TranscriptLine): string | null {
  if (isAgentInjectedEntry(entry)) return null;

  const content = entry.message?.content;
  const images = countPromptImages(entry);

  if (typeof content === 'string') {
    return withImagePlaceholders(cleanPrompt(content), images);
  }

  if (Array.isArray(content)) {
    // Find text blocks in content array
    const texts = content
      .filter((b) => b.type === 'text' && b.text)
      .map((b) => b.text!)
      .join('\n');

    return withImagePlaceholders(texts ? cleanPrompt(texts) : null, images);
  }

  return null;
}

/**
 * A message the user sends WHILE a turn is running, as a user entry.
 *
 * Claude Code does not write such a message as a `user` entry. It queues it and,
 * when the running turn absorbs it, records an ATTACHMENT:
 *
 *   {"type":"queue-operation","operation":"enqueue","content":"look into the 274a6cd2 session…"}
 *   {"type":"attachment","attachment":{"type":"queued_command","prompt":"look into the 274a6cd2 session…",
 *                                      "commandMode":"prompt","origin":{"kind":"human"}}}
 *   {"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn"}
 *
 * UserPromptSubmit fires for it, so the hook's prompt list gains a turn; every
 * reader here looked only at `user` entries and did not. From that prompt on the
 * two numbered the conversation one apart: session ad95e766 stored row N with
 * prompt N+1's text from row 10 onward, sent one edit under rows 19 AND 20, and
 * the dashboard showed work a turn early.
 *
 * The same attachment carries task notifications (`commandMode:
 * "task-notification"`) and other sessions' messages (`origin.kind: "peer"`) —
 * 16 of the 17 in that transcript. Neither is something the user typed; the
 * hook drops them too (cleanPrompt), so they stay what they were.
 */
export function midTurnPromptAsUserEntry<T>(entry: T): T {
  const e = entry as any;
  if (!e || e.type !== 'attachment') return entry;
  const a = e.attachment;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt') return entry;
  if (a.origin && typeof a.origin.kind === 'string' && a.origin.kind !== 'human') return entry;
  const prompt = a.prompt;
  const hasText = typeof prompt === 'string' ? prompt.trim().length > 0 : Array.isArray(prompt) && prompt.length > 0;
  if (!hasText) return entry;
  return { ...e, type: 'user', absorbedMidTurn: true, message: { role: 'user', content: prompt } } as T;
}

/**
 * The prompt text for a user entry, INCLUDING the top-level-`content` shape
 * (Gemini JSONL) that extractUserPrompt doesn't read.
 *
 * Exported because prompt NUMBERING has to come from one place. parseTranscript
 * builds the rows the server stores; extractClaudeCursorImages numbers the
 * images that attach to them. When those two counted prompts independently they
 * drifted apart on the first captionless screenshot — so they now share this.
 */
export function promptTextForEntry(entry: any): string | null {
  const direct = extractUserPrompt(entry as TranscriptLine);
  if (direct) return direct;

  // Deliberately NOT re-gated on isAgentInjectedEntry: the fallback has always
  // run whenever the direct read came back empty, and tightening it here would
  // silently drop prompts from a shape this function is only reached for.
  const top = entry?.content;
  const images = countPromptImages(entry);
  if (Array.isArray(top)) {
    const texts = top
      .filter((b: any) => b && typeof b.text === 'string' && b.text)
      .map((b: any) => b.text)
      .join('\n');
    return withImagePlaceholders(texts ? cleanPrompt(texts) : null, images);
  }
  if (typeof top === 'string') {
    return withImagePlaceholders(cleanPrompt(top), images);
  }
  return null;
}

/**
 * Raw user-role text, before cleanPrompt. Used only to recognise Cursor's
 * transcript shape so a Claude "try again" still counts as two turns.
 */
function rawUserEntryText(entry: any): string {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => (typeof b === 'string' ? b : (b && typeof b.text === 'string' ? b.text : '')))
      .join('\n');
  }
  return '';
}

export function isCursorTranscriptUserEntry(entry: any): boolean {
  return /<(?:timestamp|user_query|image_files|available_subagent_types|dynamic_tool_catalog|hooks_context|system_reminder)\b/i.test(rawUserEntryText(entry));
}

/**
 * The prompt that occupies a turn, or null if this user entry is not one:
 * an injection cleanPrompt already dropped, or Cursor re-appending the last
 * message after a conversation summary so the model can continue.
 *
 * Session 761adbe8: catalog dump became turn 10; the same illustrated
 * sentence as turn 9 was replayed as turn 11. The hook already skips a
 * Cursor payload that matches the last stored prompt; the transcript
 * parser did not, so Stop's reconcile appended both extras.
 *
 * Session 593241fe: after compact, Cursor injected `<hooks_context>` as a
 * user-role message and then re-appended the previous sentence WITHOUT
 * `<user_query>` tags. The catalog-shaped skip missed both. `cursorTranscript`
 * is true once this file has seen a Cursor envelope, so the untagged replay
 * still collapses. Claude "try again" twice is unchanged — those transcripts
 * never set the flag.
 */
export function transcriptPromptIfNew(
  entry: any,
  lastKept: string | undefined | null,
  cursorTranscript = false,
): string | null {
  const prompt = promptTextForEntry(entry);
  if (!prompt) return null;
  if (lastKept && prompt === lastKept && (isCursorTranscriptUserEntry(entry) || cursorTranscript)) {
    return null;
  }
  return prompt;
}

/**
 * Strip the envelopes an agent injects into the user role and decide whether
 * anything the USER actually typed remains. Null means "not a prompt".
 *
 * Exported because the per-prompt EDIT pipeline needs the identical rule: it
 * counts prompts independently, and when the two disagree every prompt after
 * the first is looked up at the wrong index.
 */
export function cleanPrompt(text: string): string | null {
  // Drop entirely if this is our own AGENTS.md / CLAUDE.md echoing back from
  // the agent (Codex reads AGENTS.md natively and bundles it into the first
  // user turn — looked like a real prompt in the dashboard).
  if (text.includes('<!-- origin-managed -->') || /^#\s+AGENTS\.md instructions for /m.test(text)) {
    return null;
  }
  // Strip IDE-injected context tags (like Entire does)
  let cleaned = text
    .replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/g, '')
    .replace(/<ide_selected_text>[\s\S]*?<\/ide_selected_text>/g, '')
    .replace(/<ide_context>[\s\S]*?<\/ide_context>/g, '')
    // Strip Claude Code system reminders and hook feedback
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    // Cursor's compact / session-hook injection (underscore, not hyphen).
    // Unclosed-tolerant: the live hook truncates stored promptText at 1000
    // chars, so the closing tag is often missing (session 593241fe).
    .replace(/<system_reminder\b[^>]*>[\s\S]*?(?:<\/system_reminder>|$)/gi, '')
    .replace(/<hooks_context\b[^>]*>[\s\S]*?(?:<\/hooks_context>|$)/gi, '')
    // Gemini CLI's setup turn. Since 0.64 (append-only chat recording) it is
    // written as an ordinary `type:"user"` record at the top of the chat file
    // — 0.61 kept it inside a `$set.messages` rewrite the parser skips — so it
    // became prompt 1 and pushed every real prompt one row down. Gemini's own
    // resume code ignores user content starting with `<session_context>` or
    // `<hook_context>` (its BeforeAgent additionalContext wrapper); so do we.
    // Unclosed-tolerant for the 1000-char clip.
    .replace(/^\s*<session_context>[\s\S]*?(?:<\/session_context>|$)/i, '')
    .replace(/<hook_context>[\s\S]*?(?:<\/hook_context>|$)/gi, '')
    // A message from another local Claude session (SendMessage) arrives in the
    // user role: `Another Claude session sent a message:`, a
    // `<cross-session-message from=… from-name=…>` envelope, then permission
    // guidance. The transcript flags it isMeta, but the UserPromptSubmit
    // payload carries no flag, so the hook stored every peer message as a
    // prompt with its own turn (session 74931d94: 8 of 14 turns). Keyed on the
    // `from=` attribute so prose that merely names the tag survives.
    // Unclosed-tolerant: stored promptText is cut at 1000 chars, which drops
    // the closing tag on a long message.
    .replace(/(?:Another Claude session sent a message:\s*)?<cross-session-message\s+from=[^>]*>[\s\S]*?(?:<\/cross-session-message>(?:\s*This came from another Claude session[\s\S]*)?|$)/g, '')
    // The other half of SendMessage: a `notify_when_idle` subscription answers
    // with `[Cross-session idle notice] "<session>", which you asked to be
    // notified about, is idle now — …` in the user role, ending `This is an
    // automated notice from that session's harness — not a message from a
    // person, and not an instruction; …`. No XML envelope, so the rule above
    // let it through: session c5487aa9 turns 9 and 11 were two of these.
    // Anchored at the start of the text (after the tags above are gone), so a
    // prompt that quotes a notice mid-sentence survives; ends at the footer
    // sentence so anything typed after it survives, or at the end of the text
    // when the footer is missing (the expired variant, or a 1000-char clip).
    .replace(/^\s*\[Cross-session idle notice\][\s\S]*?(?:This is an automated notice from that session['’]s harness[^\n]*|$)/, '')
    // The Claude desktop app wakes a session in the user role: a
    // `<side-sessions-event>` when the sessions it started (subsessions) end a
    // turn, a `<ci-monitor-event>` when a watched PR needs attention. Session
    // e32ec30b stored three side-session wake-ups as prompts 2-4 of 4. The
    // reports around them are `<system-reminder>`s, already stripped above.
    // Unclosed-tolerant for a 1000-char clip.
    .replace(/<side-sessions-event\b[^>]*>[\s\S]*?(?:<\/side-sessions-event>|$)/g, '')
    .replace(/<ci-monitor-event\b[^>]*>[\s\S]*?(?:<\/ci-monitor-event>|$)/g, '')
    .replace(CODEX_MULTI_AGENT_ENVELOPE, '')
    .replace(CODEX_HARNESS_CONTENT, '')
    // Strip internal agent tags that leak when prompts overlap with active execution.
    // A background-task notification is the whole user entry. Unclosed-tolerant
    // for a stored 1000-char clip, but only when `<task-id>` follows, so prose
    // that names the tag is kept.
    .replace(/<task-notification>(?:[\s\S]*?<\/task-notification>|\s*<task-id>[\s\S]*$)/g, '')
    .replace(/<task-id>[\s\S]*?<\/task-id>/g, '')
    .replace(/<tool-use-id>[\s\S]*?<\/tool-use-id>/g, '')
    .replace(/<output-file>[\s\S]*?<\/output-file>/g, '')
    .replace(/<command-name>[\s\S]*?<\/command-name>/g, '')
    // The rest of a slash command's transcript footprint. `/model` leaves
    // THREE user entries: the caveat (isMeta, dropped structurally), the
    // command itself — `<command-name>` plus `<command-message>` and
    // `<command-args>` — and its `<local-command-stdout>`. Only the first
    // tag was stripped, so the other two survived as prompts, numbered
    // turns the hooks never saw, and every later hook-side turn was mapped
    // onto the wrong row. Prod vodka a219d616: rows 2 and 3 were
    // "<command-message>model" and "Set model to …"; the work of the fifth
    // real prompt landed on row 4 and row 7 doubled it.
    .replace(/<command-message>[\s\S]*?<\/command-message>/g, '')
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g, '')
    .replace(/<local-command-[^>]*>[\s\S]*?<\/local-command-[^>]*>/g, '')
    // Codex wraps AGENTS.md context in <INSTRUCTIONS>...</INSTRUCTIONS> on
    // its first user turn. Strip the envelope so real text that follows
    // (if any) still makes it through.
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/g, '')
    // Cursor wraps every user prompt in <user_query>...</user_query> in its
    // agent-transcripts JSONL. Without stripping the envelope the dashboard
    // shows literal "<user_query> make little change and commit </user_query>"
    // instead of the user's actual text.
    .replace(/<user_query>([\s\S]*?)<\/user_query>/g, '$1')
    // The Claude desktop app wraps pasted text in
    // `<pasted_content id="…">…</pasted_content>`; the dashboard showed the
    // raw opening tag at the top of the prompt. The text inside is the user's,
    // so only the tags go, each on its own (a 1000-char clip drops the closer).
    .replace(/<\/?pasted_content\b[^>]*>/gi, '')
    // Cursor prepends a <timestamp>...</timestamp> tag with the local time
    // to every user prompt in its agent-transcripts JSONL. Drop it — the
    // dashboard already shows the prompt's createdAt next to the turn
    // header, surfacing it again inside the prompt body is noise.
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/g, '')
    // Cursor re-injects its tool catalog as a user-role message after a
    // conversation summary (session 761adbe8: the card read as
    // "<available_subagent_types> Available subagent_types…" and the same
    // user sentence appeared again as the next turn). Strip the blocks so a
    // dump that is ONLY the catalog is not a prompt, and a dump that also
    // wraps a <user_query> still keeps the typed words.
    .replace(/<available_subagent_types>[\s\S]*?<\/available_subagent_types>/gi, '')
    .replace(/<available_subagent_models>[\s\S]*?<\/available_subagent_models>/gi, '')
    .replace(/<dynamic_tool_namespaces>[\s\S]*?<\/dynamic_tool_namespaces>/gi, '')
    .replace(/<dynamic_tools>[\s\S]*?<\/dynamic_tools>/gi, '')
    // Newer Cursor wraps the namespace list in `<dynamic_tool_catalog>` with a
    // prose preamble ("These dynamic tool namespaces were available…"), so
    // stripping the inner tags left that preamble as a prompt (Cursor baton
    // 31b35b6d: a 10 KB catalog + <hooks_context> became turn 9).
    // Unclosed-tolerant: the hook stores promptText clipped at 1000 chars,
    // well inside a catalog that runs to 10 KB.
    .replace(/<dynamic_tool_catalog\b[^>]*>[\s\S]*?(?:<\/dynamic_tool_catalog>|$)/gi, '')
    // Codex's session-init envelope (kept here too as belt-and-suspenders).
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/<user_instructions>[\s\S]*?<\/user_instructions>/g, '')
    // Codex attaches images/files by wrapping the real prompt:
    //   "# Files mentioned by the user: … ## My request: <text + <image …>>"
    // Older clients used "My request for Codex" instead. Keep accepting both
    // forms: otherwise the current desktop envelope becomes a fake-looking
    // prompt in the timeline instead of showing the user's actual request.
    // Keep only the request that follows the marker, then drop the <image …>
    // tags (the image itself is captured separately as a PromptAttachment).
    // Without this the dashboard showed the whole "Files mentioned by the user
    // … <image name=[Image #1] path="…">" envelope instead of the user's text.
    .replace(/^#\s*Files mentioned by the user:[\s\S]*?##\s*My request(?:\s+for\s+Codex)?:\s*/im, '')
    .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, '')
    .replace(/<image\b[^>]*\/?>/gi, '')
    // Cursor's on-disk image envelope. Stripped for the same reason as the
    // Codex tags above: countPromptImages has already turned it into one
    // `[image]` placeholder per path, so leaving the raw marker in would put
    // the same screenshot in the prompt twice — once as a wall of absolute
    // paths, once as the thing the reader can actually look at.
    .replace(/<image_files>[\s\S]*?<\/image_files>/gi, '')
    // Cursor prefixes a literal `[Image]` line above `<image_files>`. After
    // the envelope is gone that token is leftover noise on every illustrated
    // prompt (session 562314d8). A whole-line header only — a user who types
    // `[Image] look at this` as the start of a sentence keeps it.
    .replace(/^\[Image\](?:\s*\n+|$)/i, '')
    .trim();

  if (!cleaned) return null;

  // Claude Code's compaction summary, for a producer that carries no
  // `isCompactSummary` flag (see isAgentInjectedEntry). Anchored at the start:
  // the harness writes this exact opening, a user quoting it mid-sentence keeps
  // their prompt.
  if (/^This session is being continued from a previous conversation that ran out of context\./.test(cleaned)) {
    return null;
  }

  // Origin's own session-hook digest, after the <hooks_context> wrapper is
  // gone (or was never closed before the 1000-char clip).
  if (/^Origin: Session tracking active/m.test(cleaned) && /Repository AI context:/i.test(cleaned)) {
    return null;
  }

  // Skip prompts that are purely hook feedback or system messages
  // Claude Code records an interrupt as a user entry. Nobody typed it, no
  // hook fired for it, and it is not a turn.
  if (/^\[Request interrupted by user( for tool use)?\]$/.test(cleaned)) return null;

  if (isSystemMessage(cleaned)) return null;

  // Truncate very long prompts
  if (cleaned.length > 1000) {
    cleaned = cleaned.slice(0, 1000) + '...';
  }

  return cleaned;
}

/**
 * Cursor injects Task / subagent completion follow-ups as a user_query.
 * They fire a real UserPromptSubmit and land in agent-transcripts JSONL, so
 * both the hook path and parseTranscript would record them as turns
 * (session 562314d8 items 10 and 14). Anchored at the start after envelope
 * unwrap — a prompt that merely MENTIONS the instruction is kept.
 */
const CURSOR_INTERNAL_PROMPT_ANCHORS = [
  /^Briefly inform the user about the task result and perform any follow-up actions/i,
  /^Perform any necessary follow-up actions in response to the subagent completion above/i,
  // Conversation-summary / compact restates the tool catalog as a user
  // message. parseTranscript counted it as a turn, which shifted every
  // later `[image]` onto the wrong PromptChange (prod c7cc460f).
  /^Available subagent_types and a quick description/i,
];

export function isKnownCursorInternalPrompt(prompt: unknown): boolean {
  if (typeof prompt !== 'string') return false;
  const original = prompt;
  const text = prompt
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, ' ')
    .replace(/<user_query>([\s\S]*?)<\/user_query>/gi, '$1')
    .replace(/<hooks_context\b[^>]*>[\s\S]*?(?:<\/hooks_context>|$)/gi, ' ')
    .replace(/<system_reminder\b[^>]*>[\s\S]*?(?:<\/system_reminder>|$)/gi, ' ')
    .replace(/<dynamic_tool_catalog\b[^>]*>[\s\S]*?(?:<\/dynamic_tool_catalog>|$)/gi, ' ')
    .replace(/\[image\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    // Envelope-only payload. A captionless screenshot also cleans to empty
    // after `[image]` is stripped — those are real turns, so only the
    // injection envelopes count as internal.
    return /<(?:available_subagent_types|dynamic_tool_catalog|hooks_context)\b/i.test(original);
  }
  if (/^<available_subagent_types>/i.test(text)) return true;
  if (/^<hooks_context\b/i.test(text)) return true;
  return CURSOR_INTERNAL_PROMPT_ANCHORS.some((re) => re.test(text));
}

/** Detect prompts that are actually system/hook messages, not real user input */
function isSystemMessage(text: string): boolean {
  const systemPatterns = [
    /^Stop hook feedback:/,
    /^Stop:Callback hook blocking error/,
    /^PostToolUse:.*hook/i,
    /^PreToolUse:.*hook/i,
    /^\[Image: original \d+x\d+/,
  ];
  const trimmed = text.trim();
  return systemPatterns.some(p => p.test(trimmed)) || isKnownCursorInternalPrompt(trimmed);
}

// ─── Gemini Transcript Parser ──────────────────────────────────────────────

// Gemini CLI transcript format:
// { sessionId, messages: [{ id, timestamp, type: "user"|"gemini", content, tokens?, model?, thoughts? }] }
// - User messages: type: "user", content: [{ text: "..." }]
// - Gemini messages: type: "gemini", content: "string", tokens: { input, output, cached, thoughts, tool, total }, model: "gemini-..."

interface GeminiMessage {
  id?: string;       // present on every entry — used to dedupe re-writes
  type?: string;     // "user" | "gemini" (actual Gemini CLI format)
  role?: string;     // "user" | "model" (Google AI API format — fallback)
  content?: string | Array<{ text?: string; functionCall?: { name: string; args?: Record<string, any> }; functionResponse?: any }>;
  parts?: Array<{ text?: string; functionCall?: { name: string; args?: Record<string, any> }; functionResponse?: any }>;
  tokens?: { input?: number; output?: number; cached?: number; thoughts?: number; tool?: number; total?: number };
  model?: string;
}

function parseGeminiTranscript(raw: string, result: ParsedTranscript, repoRoots?: string[]): ParsedTranscript {
  try {
    const data = JSON.parse(raw);
    const messages: GeminiMessage[] = data.messages || data.history || [];
    const filesSet = new Set<string>();
    const toolCounts = new Map<string, number>();
    const readFilesSet = new Set<string>();
    // Gemini CLI writes some assistant turns twice with the same `id`
    // and identical `tokens` (looks like a stream-finalize double-flush
    // on its end). Without dedupe we summed both rows and reported
    // ~1.5–2× the real tokens / cost depending on how many turns the
    // session had streaming-then-finalize doubles. Same convention as
    // the Claude path (transcript.ts:123 `seenMessageIds`).
    const seenIds = new Set<string>();
    const byModel = new Map<string, ModelUsage>();
    const byPrompt = new Map<number, Map<string, ModelUsage>>();

    for (const msg of messages) {
      const msgType = msg.type || msg.role || '';
      const contentParts = msg.content || msg.parts;

      // User messages. ONE row per message — a message whose parts split the
      // user's text in two is still one thing they typed, and pushing a row per
      // part put this list out of step with every other Gemini reader.
      if (msgType === 'user') {
        const cleaned = geminiUserPromptText(msg);
        if (cleaned) result.prompts.push(cleaned);
      }

      // Model/Gemini messages
      if (msgType === 'gemini' || msgType === 'model') {
        // Content can be a string (Gemini CLI) or array of parts (Google AI API)
        if (typeof contentParts === 'string') {
          result.summary = contentParts;
        } else if (Array.isArray(contentParts)) {
          for (const part of contentParts) {
            if (part.text) {
              result.summary = part.text;
            }
            if (part.functionCall) {
              result.toolCalls++;
              const name = part.functionCall.name || '';
              if (name) toolCounts.set(name, (toolCounts.get(name) || 0) + 1);
              const fp = toolInputPath(part.functionCall.args);
              if (fp && FILE_MODIFICATION_TOOLS.has(name)) filesSet.add(fp);
              if (fp && READ_TOOLS.has(name)) readFilesSet.add(fp);
            }
          }
        }

        // Extract model name from individual messages
        if (msg.model && !result.model) {
          result.model = msg.model;
        }

        // Duplicate writes of one `id` count once. Split by model and by
        // prompt as the JSONL path does.
        const reply = geminiReplyUsage(msg);
        if (reply && (!msg.id || !seenIds.has(msg.id))) {
          if (msg.id) seenIds.add(msg.id);
          result.inputTokens += reply.input;
          result.cacheReadTokens += reply.cached;
          result.outputTokens += reply.output;
          if (reply.input + reply.output + reply.cached > 0) {
            const u = { inputTokens: reply.input, outputTokens: reply.output, cacheReadTokens: reply.cached, cacheCreationTokens: 0, cacheCreation1hTokens: 0 };
            const model = realModelName(msg.model);
            addUsage(byModel, model, u);
            const at = Math.max(0, result.prompts.length - 1);
            let turn = byPrompt.get(at);
            if (!turn) byPrompt.set(at, (turn = new Map()));
            addUsage(turn, model, u);
          }
        }
      }
    }

    if (byModel.size > 0) {
      result.modelUsage = [...byModel.values()];
      if (result.prompts.length > 0) {
        result.turnUsage = [...byPrompt.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([pos, m]) => ({ promptIndex: result.promptIndexBase + pos, modelUsage: [...m.values()] }));
      }
    }

    // Fresh tokens only. Cache reads are 90% cheaper and volumetrically
    // huge — rolling them into `tokensUsed` inflated dashboard totals
    // 10x+ (same bug we fixed for Claude transcripts at line 184).
    result.tokensUsed = result.inputTokens + result.outputTokens;
    result.filesChanged = Array.from(filesSet)
      .map((f) => scopeCapturedPath(repoRoots, f))
      .filter((f): f is string => !!f && !shouldIgnoreFile(f));
    Object.assign(result, buildToolFields(toolCounts, readFilesSet));
    if (!result.model) result.model = data.model || 'gemini';

    if (result.summary.length > 500) {
      result.summary = result.summary.slice(0, 500) + '...';
    }
  } catch {
    // Failed to parse as Gemini JSON — return empty result
  }

  return result;
}

// ─── Prompt → File Change Mappings ────────────────────────────────────────

// Did this tool call run `git commit`? Reads the common shell-command fields
// across agents. Matches the real invocation only — `git commit …` as a word,
// so `git commit-graph`, a message merely MENTIONING commit, or `git log` after
// a commit don't count. Deliberately conservative: a false positive mis-pairs a
// commit with the wrong turn, which is worse than falling back to file overlap.
export function ranGitCommit(input: Record<string, any>): boolean {
  const cmd = input?.command ?? input?.cmd ?? input?.script ?? input?.shellCommand;
  const text = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.join(' ') : '';
  if (!text) return false;
  return /\bgit\s+(?:-[^\s]+\s+|--[^\s]+(?:=\S+)?\s+)*commit\b/.test(text);
}

/**
 * Commit SHAs a turn REPORTED, read from its text.
 *
 * Cursor's transcript records tool CALLS but never tool OUTPUT, so the usual
 * `[branch 74d04c6]` git banner is nowhere in the file. The only place the sha
 * survives is the agent's own summary — "committed it (`74d04c6`)". That is
 * also the only signal there is when the watcher joined the session after the
 * commit landed, which is the normal case for Cursor: the transcript file is
 * written at turn end, so a turn that creates a file and commits it is already
 * finished by the time the session first appears. On session 1a80ae77 the
 * commit was 20 seconds older than the watcher's first sight of the session,
 * making it the session's own BASELINE — invisible to the commit walk forever.
 *
 * Prose is a WEAK source and this is deliberately narrow. An 8-hex token is
 * indistinguishable from a session ID, and agents quote those constantly: over
 * this repo's own Claude transcript an unrestricted version of this function
 * claimed 35 shas, 31 of them session IDs or history the turn had merely read
 * about. So:
 *   - git's own banner form `[main 74d04c6]` is always accepted — it is output,
 *     not prose, and cannot be a coincidence
 *   - otherwise the sha must sit in the same sentence as a commit word, and be
 *     backtick-quoted or carry both a letter and a digit (which rules out prose
 *     numbers like "1000000 iterations" and hex-only English like "defaced")
 * Callers gate further still: only turns that really ran `git commit` keep
 * these, only Cursor consults prose at all, and the watcher drops any sha the
 * repo cannot resolve or that predates the session. An unresolvable or merely
 * quoted token must produce no pairing rather than a guessed one.
 */
export function reportedCommitShas(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const m of text.matchAll(/\[[^\]\s]+\s+([0-9a-f]{7,40})\]/g)) out.push(m[1]);
  for (const sentence of text.split(/(?<=[.!?\n])/)) {
    if (!/\bcommit(?:ted|s|ing)?\b/i.test(sentence)) continue;
    for (const m of sentence.matchAll(/`([0-9a-f]{7,40})`/g)) out.push(m[1]);
    for (const m of sentence.matchAll(/(?<![0-9a-zA-Z`])([0-9a-f]{7,40})(?![0-9a-zA-Z`])/g)) {
      if (/[a-f]/.test(m[1]) && /[0-9]/.test(m[1])) out.push(m[1]);
    }
  }
  return [...new Set(out)];
}

export interface PromptFileMapping {
  promptIndex: number;
  promptText: string;       // Truncated to 1000 chars
  filesChanged: string[];   // Files modified after this prompt
  /**
   * Absolute paths this turn wrote that landed OUTSIDE the repo — Origin's own
   * memory notes under ~/.claude, a scratch file in /tmp, a sibling project.
   * Home is collapsed to `~`.
   *
   * scopeCapturedPath drops those from `filesChanged`, correctly: they are not
   * this repo's diff. But a turn whose writes ALL landed outside then renders
   * as "0 files changed", which is indistinguishable from a capture that
   * broke. Recording what was dropped is what lets the turn say why it is
   * empty. Absent when the turn wrote nothing outside the repo.
   */
  outOfRepoFiles?: string[];
  diff: string;             // Unified diff of committed edits from this prompt
  uncommittedDiff?: string; // Unified diff of uncommitted changes from this prompt
  commitSha?: string | null;
  treeSha?: string | null;
  // True when Stop decided this prompt was chat-only (no commits + no
  // transcript-level edits). Prevents downstream retroactive capture from
  // overwriting an intentionally-empty mapping with pre-existing dirty work.
  chatOnly?: boolean;
  // The raw edit records behind `diff`, in the shape buildDiffFromEdits consumes.
  // Surfaced because the rendered diff string alone is lossy: the transcript
  // watcher needs the actual old/new CONTENT to build PromptChange.editsJson,
  // which the dashboard treats as the authoritative per-prompt record and from
  // which it derives line counts. A content-less editsJson makes every turn
  // report +0 even when the diff was correct.
  edits?: Array<{ file: string; toolName: string; input: Record<string, any> }>;
  // This turn provably ran `git commit` in a terminal tool call. Drives
  // commit→turn pairing for agents whose transcripts record no edit for
  // terminal-only work (Cursor), where file-overlap matching can't help.
  ranCommit?: boolean;
  // Short SHAs this turn reported in its own text, and only when `ranCommit`
  // (see reportedCommitShas). Lets a turn state which commit it made instead of
  // the watcher inferring it from a walk that may not contain the commit at all.
  commitShas?: string[];
  // The raw `git commit …` command text this turn ran. Kept verbatim because
  // the commit MESSAGE is in there, and a turn that never printed its sha can
  // still be tied to a commit by matching that message against the repo — see
  // matchCommitByCommand. Verbatim rather than parsed: agents quote the message
  // three different ways (double quotes, a PowerShell here-string, `$(@'…'@)`),
  // and a matcher that searches the whole string is indifferent to all of them.
  commitCommands?: string[];
  // This turn ran a shell command that could have written files (a heredoc,
  // `sed -i`, an interpreter…). The watcher turns this into real edits from the
  // turn's git window — without it a shell-writing turn ships `edits: []`,
  // which is indistinguishable from a chat-only turn. Same signal the hook path
  // records live at PostToolUse; agents with no hooks only have the transcript.
  wroteViaShell?: boolean;
  // The write-shaped shell commands themselves, verbatim. A command names the
  // paths it writes, which is the only per-turn evidence left when the watcher
  // first sees a turn after the next one began: both turns' baselines are then
  // the same snapshot and the turn's own window is empty.
  shellWriteCommands?: string[];
}

/**
 * A path a transcript reports the agent writing, expressed the way the rest of
 * capture keys on it — or `null` when the file is not this repo's work at all.
 *
 * Agents write plenty of files that are nobody's diff: their own memory notes
 * under `~/.claude/projects/**`, scratch files in /tmp, a sibling checkout.
 * The live (PostToolUse) ledger has dropped those since `isInsideRepo` landed,
 * but the TRANSCRIPT pass never did — it took `tool_input.file_path` verbatim.
 * Prod 97c78829's turn 1 ended up with exactly one "changed file":
 * `/Users/…/.claude/projects/…/memory/multi-account-discover-import.md`, a
 * note Origin's own memory step wrote, rendered as a file of the repo — while
 * the five source files the turn actually committed were nowhere.
 *
 * The same pass also left IN-repo paths absolute, so they matched nothing in a
 * git diff and rendered as `/Users/…/worktrees/…/apps/api/src/x.test.ts`.
 * Relativising is the other half of the same fix.
 *
 * With no roots supplied the path travels unchanged — every existing caller
 * that has no repo context behaves exactly as before.
 */

/**
 * Record an absolute write that landed outside every known repo root.
 *
 * scopeCapturedPath returning null means one of two things: the path was
 * RELATIVE (already repo-scoped, nothing to say) or it was absolute and
 * outside. Only the second is evidence. Home is collapsed to `~` so the
 * account name never reaches a plaintext column, matching the agy path.
 */
function noteOutOfRepoWrite(sink: Set<string>, rawPath: string): void {
  if (!rawPath || !path.isAbsolute(rawPath)) return;
  if (sink.size >= MAX_OUT_OF_REPO_FILES) return;
  sink.add(abbreviateHome(rawPath));
}

export function scopeCapturedPath(roots: string[] | undefined, file: string): string | null {
  if (!roots || roots.length === 0) return file;
  // The MOST SPECIFIC containing root, not the first. A linked worktree lives
  // at `<main>/.claude/worktrees/<name>`, so the main checkout contains every
  // file of every nested worktree, and whichever root the caller listed first
  // decided the file's name. sessionRepoRoots puts discovered trees ahead of
  // the session's own, on the assumption that a discovered tree is a nested
  // worktree — but a worktree session that runs one command in the main
  // checkout discovers MAIN. Session 90eca883 did at turn 15, and from turn 16
  // every Write in its own worktree was spelled
  // `.claude/worktrees/xenodochial-…/packages/cli/src/git-moved-files.ts`
  // against its transcript, while the ledger named `packages/cli/src/…`. The
  // row then carried both, and dropVanishedWatchedAdds threw the prefixed
  // sections away as written by no tool (TODO 7b6837f2). Deepest root wins,
  // whatever order the roots come in; for a file inside only one root nothing
  // changes.
  let best: string | null = null;
  for (const root of roots) {
    if (!root || !isInsideRepo(root, file)) continue;
    if (best === null || normalizeRootForDepth(root).length > normalizeRootForDepth(best).length) best = root;
  }
  return best === null ? null : toRepoRelativePath(best, file);
}

/** A root's normalised spelling, so depth compares paths and not separators. */
function normalizeRootForDepth(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Extract prompt-to-file-change mappings from a transcript.
 *
 * Partitions file-modifying tool calls by the preceding user prompt:
 * each user message starts a new "turn", and all file modifications
 * until the next user message are attributed to that prompt.
 *
 * `since` must be passed the SAME value handed to parseTranscript, and for the
 * same reason. A promptIndex is a position in a list, so the two functions only
 * agree if they enumerate the same prompts. parseTranscript has always scoped
 * to the session (`since: state.startedAt`); this one used to enumerate the
 * whole file from 0, which is invisible until Origin adopts a transcript that
 * already has history — installing mid-conversation, or `--resume` copying a
 * prior conversation forward. Then the mappings run in whole-file space while
 * `prompts` runs in session space, and every turn's diff is written to the row
 * that many positions earlier: prod ff3ac057 owned 33 prompts, shipped 44
 * mappings whose first 12 were the PREVIOUS day's conversation, and rendered
 * "no code changes captured" on the turns it had actually watched.
 */
export function extractPromptFileMappings(
  transcriptPath: string,
  // Off by default: reading shas out of prose is only sound for transcripts
  // that record no tool OUTPUT (Cursor). See commitShasFromTranscript.
  opts: {
    readReportedShas?: boolean;
    since?: Date | string | null;
    // The repo root(s) this session owns. Supplied, every captured path is
    // scoped to them (see scopeCapturedPath): out-of-repo files are dropped and
    // in-repo absolutes become repo-relative. Omitted, paths travel verbatim.
    repoRoots?: string[];
  } = {},
): PromptFileMapping[] {
  if (!fs.existsSync(transcriptPath)) {
    return [];
  }

  let raw = fs.readFileSync(transcriptPath, 'utf-8');
  // GitHub Copilot events.jsonl → Claude-Code JSONL first, so per-prompt file
  // mappings (which drive per-turn diff attribution) see the `create`/`edit`
  // tool_use blocks under the right prompt. Without this the raw `user.message`
  // / `assistant.message` types match neither branch below and every Copilot
  // session returned zero mappings — so the git diff fell onto the wrong turn.
  const copilotConverted = convertCopilotEventsToClaude(raw);
  if (copilotConverted != null) raw = copilotConverted;
  const trimmed = raw.trim();

  // Detect format: Gemini uses a single JSON object { "messages": [...] }, Claude/Cursor use JSONL.
  // JSONL also starts with '{' so we can't just check the first char.
  if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
    return extractGeminiPromptMappings(raw, opts.repoRoots);
  }
  if (trimmed.startsWith('{')) {
    try {
      const singleObj = JSON.parse(trimmed);
      if (singleObj.messages || singleObj.history) {
        return extractGeminiPromptMappings(raw, opts.repoRoots);
      }
    } catch {
      // Not a single JSON object — fall through to JSONL parsing
    }
  }

  // Claude/Cursor JSONL format
  const lines = raw.split('\n').filter((line) => line.trim());
  const mappings: PromptFileMapping[] = [];

  // Cursor closes every agent turn with `{"type":"turn_ended"}`; no other agent
  // writes that entry. Its presence switches on the queued-prompt bucketing
  // below (see the `pending` comment). Only lines that could possibly BE one get
  // parsed, so a huge Claude transcript isn't JSON.parsed twice.
  const hasTurnMarkers = lines.some((line) => {
    if (!line.includes('"turn_ended"')) return false;
    try {
      return (JSON.parse(line) as any)?.type === 'turn_ended';
    } catch {
      return false;
    }
  });

  let currentPromptIndex = -1;
  let currentPromptText = '';
  let lastKeptPrompt: string | undefined;
  let cursorTranscript = false;
  let currentFiles = new Set<string>();
  // Absolute writes this turn made OUTSIDE the repo — see PromptFileMapping.
  let currentOutOfRepo = new Set<string>();
  let currentEdits: Array<{ file: string; toolName: string; input: Record<string, any> }> = [];
  let currentRanCommit = false;
  let currentCommitShas: string[] = [];
  let currentCommitCommands: string[] = [];
  let currentWroteViaShell = false;
  let currentShellWriteCommands: string[] = [];

  // Prompts waiting for their turn to start, and whether the accumulator above
  // belongs to a turn that has actually begun. Only used when `hasTurnMarkers`.
  //
  // Cursor writes a user prompt the INSTANT the user hits enter — even while
  // the agent is still working on the previous one — so two user entries can
  // sit back-to-back BEFORE either turn's tool calls. Attributing work to "the
  // most recent user entry" then gave the first of the pair an empty turn and
  // dumped its edits (and its `git commit`) into the next bucket. Queueing
  // instead hands each turn's work to the prompt that actually issued it.
  const pending: string[] = [];
  let turnOpen = false;

  // `since` drops the ROWS that belong to turns before the session, but never
  // renumbers the ones that survive: promptIndex stays the turn's NATIVE
  // position in the transcript.
  //
  // Renumbering from 0 was the obvious move and it is wrong twice over. A
  // resumed session keeps its server row set, so restarting at 0 writes the new
  // turns onto rows another session already filled — measured on prod 3bfa24e6,
  // whose three fresh turns would have landed on rows holding "Why AI blame…"
  // (+49) and "now fix the capture side…" (7 files, +239), replacing both. And
  // the server reads the smallest incoming index to stamp
  // `partialCapture`/`firstCapturedPromptIndex` (the "the first N prompts ran
  // before it joined" banner), which a 0 silently disables.
  const sinceMs = effectiveSinceMs(raw, opts.since);
  const isBeforeSession = (entry: TranscriptLine): boolean => {
    if (sinceMs <= 0 || !entry.timestamp) return false;
    const t = Date.parse(entry.timestamp);
    return Number.isFinite(t) && t < sinceMs;
  };
  // Whether the turn currently accumulating began before the cutoff. Adoption
  // almost always lands MID-TURN, so the first entries past `since` are the
  // previous turn's trailing tool_results — that turn keeps its native number
  // and is simply not emitted.
  let currentTurnBeforeSession = false;

  const flushTurn = () => {
    if (currentTurnBeforeSession) return;
    mappings.push({
      promptIndex: currentPromptIndex,
      promptText: currentPromptText,
      filesChanged: Array.from(currentFiles),
      ...(currentOutOfRepo.size > 0 ? { outOfRepoFiles: Array.from(currentOutOfRepo) } : {}),
      diff: buildDiffFromEdits(currentEdits),
      edits: currentEdits.slice(),
      ranCommit: currentRanCommit,
      // Gated on ranCommit: a turn that merely QUOTES a sha (reading history,
      // explaining a revert) hasn't committed anything, and pairing it to one
      // would invent attribution. The sha is reported after the commit runs, so
      // the flag is always already set by the time we get here.
      commitShas: currentRanCommit && currentCommitShas.length > 0
        ? [...new Set(currentCommitShas)]
        : undefined,
      commitCommands: currentCommitCommands.length > 0 ? currentCommitCommands.slice() : undefined,
      wroteViaShell: currentWroteViaShell || undefined,
      shellWriteCommands: currentShellWriteCommands.length > 0 ? currentShellWriteCommands.slice() : undefined,
    });
  };

  const startTurn = (prompt: string, beforeSession = false) => {
    currentPromptIndex++;
    currentTurnBeforeSession = beforeSession;
    currentPromptText = prompt.slice(0, 1000);
    currentFiles = new Set<string>();
    currentOutOfRepo = new Set<string>();
    currentEdits = [];
    currentRanCommit = false;
    currentCommitShas = [];
    currentCommitCommands = [];
    currentWroteViaShell = false;
    currentShellWriteCommands = [];
  };

  for (const line of lines) {
    let entry: TranscriptLine;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    entry = midTurnPromptAsUserEntry(entry);

    // Cursor's JSONL puts the role at the top level (`{"role":"user", ...}`);
    // Claude Code uses `{"type":"user", "message":{...}}` and an older shape
    // nests it as `message.role`. Check all three so one parser handles all.
    const type = entry.type || (entry as any).role || entry.message?.role;

    // Cursor's agent-turn boundary. Closes the open turn; if a turn ended
    // without ever emitting an assistant entry (aborted/errored run), consume
    // its prompt into an empty mapping so the NEXT turn's work doesn't get
    // attributed to it.
    if ((type as string) === 'turn_ended' && hasTurnMarkers) {
      if (turnOpen) {
        flushTurn();
        turnOpen = false;
      } else if (pending.length > 0) {
        startTurn(pending.shift()!);
        flushTurn();
      }
      continue;
    }

    if (type === 'user') {
      // In Claude Code JSONL, "user" entries can be:
      //  1. Actual human prompts (string content or text blocks)
      //  2. Tool results (content is [{type:"tool_result",...}]) — NOT real prompts
      // Only start a new turn when we find real human text.
      if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
      const prompt = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
      if (prompt) {
        lastKeptPrompt = prompt;
        if (hasTurnMarkers) {
          // Queue it. A prompt arriving while a turn is still open also ends
          // that turn — Cursor doesn't always write a turn_ended before the
          // next prompt.
          if (turnOpen) {
            flushTurn();
            turnOpen = false;
          }
          pending.push(prompt);
        } else {
          // Save previous mapping if it has files
          if (currentPromptIndex >= 0) {
            flushTurn();
          }

          // Start new turn. The turn inherits the scope of the entry that
          // opened it, so a pre-session turn still consumes its native index
          // (keeping later turns correctly numbered) but emits no row.
          startTurn(prompt, isBeforeSession(entry));
        }
      }
      // If no prompt text (tool_result entry), continue accumulating files in current turn
    }

    if (type === 'assistant') {
      // First assistant entry after a boundary opens the turn for the oldest
      // prompt still waiting. No prompt waiting (transcript starts mid-turn)
      // → same empty-text synthesis as the legacy path below.
      if (hasTurnMarkers && !turnOpen) {
        startTurn(pending.shift() ?? '');
        turnOpen = true;
      }
      // If assistant work appears before we've seen any user prompt (e.g.
      // transcript starts mid-session with a tool_result), synthesise
      // prompt-index 0 so file edits don't get discarded under a phantom
      // -1 bucket. The session/start prompt list still drives the UI
      // turn labels; this just makes sure files attach SOMEWHERE.
      if (currentPromptIndex < 0) {
        currentPromptIndex = 0;
        currentPromptText = currentPromptText || '';
        // Only reachable when the file itself opens mid-turn, so there is no
        // user entry to inherit scope from. Under a cutoff that work belongs to
        // whatever ran before the session — emit nothing for it.
        currentTurnBeforeSession = sinceMs > 0;
      }
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use' && block.name && FILE_MODIFICATION_TOOLS.has(block.name) && block.input) {
            const rawPath = block.input.file_path || block.input.notebook_path || block.input.path;
            const filePath = (rawPath && typeof rawPath === 'string')
              ? scopeCapturedPath(opts.repoRoots, rawPath)
              : null;
            if (filePath) {
              currentFiles.add(filePath);
              currentEdits.push({ file: filePath, toolName: block.name, input: block.input });
            } else if (typeof rawPath === 'string') {
              // Dropped as out-of-repo. Keep it as the REASON this turn may
              // otherwise render "0 files changed".
              noteOutOfRepoWrite(currentOutOfRepo, rawPath);
            }
          }
          // Did this turn run `git commit`? Terminal work leaves no edit record,
          // so without this a turn that edited via the shell and committed looks
          // completely empty — and commit→turn pairing falls back to file
          // overlap, which can never match a turn with no recorded files.
          // Did this turn write files through the SHELL? Terminal writes leave
          // no edit record either, so the turn looks chat-only to every read
          // surface. Recorded here so the watcher can recover the content from
          // git (the hook path gets the same signal live at PostToolUse).
          if (block.type === 'tool_use' && block.input && isShellTool(String(block.name || ''))) {
            const command = shellCommandText(block.input);
            if (commandWritesFiles(command)) {
              currentWroteViaShell = true;
              currentShellWriteCommands.push(command);
            }
          }
          if (block.type === 'tool_use' && block.input && ranGitCommit(block.input)) {
            currentRanCommit = true;
            const cmd = block.input.command ?? block.input.cmd ?? block.input.script ?? block.input.shellCommand;
            const text = typeof cmd === 'string' ? cmd : Array.isArray(cmd) ? cmd.join(' ') : '';
            if (text) currentCommitCommands.push(text);
          }
          // The sha the turn reported for that commit. Collected unconditionally
          // and filtered at flush — Cursor's summary text arrives in a LATER
          // assistant entry than the commit call, so gating here would be
          // ordering-dependent; gating at flush is not.
          if (opts.readReportedShas && block.type === 'text' && typeof block.text === 'string') {
            currentCommitShas.push(...reportedCommitShas(block.text));
          }
        }
      } else if (opts.readReportedShas && typeof content === 'string') {
        currentCommitShas.push(...reportedCommitShas(content));
      }
    }
  }

  // Push final mapping
  if (hasTurnMarkers) {
    if (turnOpen) flushTurn();
    // Prompts the agent never got to (still thinking, or the run was cut off)
    // still deserve a mapping — one per prompt keeps promptIndex aligned with
    // the session's prompt list, which is what the dashboard indexes by.
    while (pending.length > 0) {
      startTurn(pending.shift()!);
      flushTurn();
    }
  } else if (currentPromptIndex >= 0) {
    flushTurn();
  }

  // Don't filter out prompts with zero files — conversational turns are
  // valid data; the UI can show "No files modified" rather than hiding
  // the turn entirely. Previously filtering made the UI look empty for
  // tiny sessions where Claude replied without editing files.
  return mappings;
}

/**
 * Build a unified-diff-like string from Edit/Write tool call data.
 * For Edit calls: shows old_string → new_string as unified diff hunks.
 * For Write calls: shows file as created/rewritten (first 20 lines).
 * Truncates to 100KB max to keep database size reasonable.
 */
// Line-level LCS diff between two strings. Returns a sequence of ops the
// caller emits as ` `/`+`/`-` lines. Without this, buildDiffFromEdits dumped
// the WHOLE old_string as `-` lines and the WHOLE new_string as `+` lines,
// so a 2-line insertion inside a 3-line function got rendered as `-3 +5`
// (the surrounding lines re-appeared on both sides even though they didn't
// change). The dashboard then displayed the wrong line counts and rewrote
// the whole hunk in the per-prompt diff view.
//
// Bounded at 4000 lines per side — DP is O(m*n), and edit blocks past
// that size are usually file rewrites where the previous "dump both"
// representation is more useful than a multi-megabyte DP table.
export function lineLevelDiff(
  oldLines: string[],
  newLines: string[],
): Array<{ type: 'context' | 'add' | 'remove'; line: string }> {
  const MAX = 4_000;
  if (oldLines.length > MAX || newLines.length > MAX) {
    return [
      ...oldLines.map((l) => ({ type: 'remove' as const, line: l })),
      ...newLines.map((l) => ({ type: 'add' as const, line: l })),
    ];
  }
  const m = oldLines.length;
  const n = newLines.length;
  // dp[i][j] = LCS length of oldLines[i..] and newLines[j..]
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array(n + 1).fill(0),
  );
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops: Array<{ type: 'context' | 'add' | 'remove'; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'context', line: oldLines[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'remove', line: oldLines[i] });
      i++;
    } else {
      ops.push({ type: 'add', line: newLines[j] });
      j++;
    }
  }
  while (i < m) ops.push({ type: 'remove', line: oldLines[i++] });
  while (j < n) ops.push({ type: 'add', line: newLines[j++] });
  return ops;
}

// Tool names that write a whole file at once (as opposed to a region replace).
// Kept in one place because buildDiffFromEdits needs it twice: once to decide
// the file's old-side marker, once per edit.
function isWholeFileWriteTool(toolName: string): boolean {
  return toolName === 'Write' || toolName === 'mcp__acp__Write' || toolName === 'write_file'
    || toolName === 'WriteFile' || toolName === 'write' || toolName === 'create';
}

/** The edit-tool spellings buildDiffFromEdits understands, in one place. */
function isRegionEditTool(name: string): boolean {
  return name === 'Edit' || name === 'mcp__acp__Edit' || name === 'replace' || name === 'edit'
    || name === 'StrReplace' || name === 'str_replace' || name === 'search_replace';
}

/** The whole-file content a write-shaped record carried, under any agent's key. */
function wholeFileContent(input: Record<string, any>): string {
  return String(input.file_text ?? input.contents ?? input.content ?? '');
}

/**
 * Replay a file's edits into the single result the turn produced, for a file the
 * turn CREATED.
 *
 * Returns one synthetic whole-file write carrying the final content, or null
 * when the sequence cannot be replayed faithfully — a file that already
 * existed, or a region edit whose `old_string` is not in the content we have.
 * Null means "render it the old way": a wrong reconstruction would be far worse
 * than an inflated count, so anything uncertain declines.
 */
function collapseCreatedFileEdits(
  fileEdits: Array<{ toolName: string; input: Record<string, any> }>,
): Array<{ toolName: string; input: Record<string, any> }> | null {
  const first = fileEdits[0];
  if (!first || !isWholeFileWriteTool(first.toolName)) return null;
  if (fileEdits.length === 1) return null; // nothing to collapse — keep the original record

  let content = wholeFileContent(first.input);
  if (!content) return null;

  for (const edit of fileEdits.slice(1)) {
    if (isWholeFileWriteTool(edit.toolName)) {
      const next = wholeFileContent(edit.input);
      if (!next) return null;
      content = next;
      continue;
    }
    if (!isRegionEditTool(edit.toolName)) return null;
    const oldStr = String(edit.input.old_string ?? edit.input.old_str ?? '');
    const newStr = String(edit.input.new_string ?? edit.input.new_str ?? '');
    if (!oldStr && !newStr) continue;
    // An insertion with no anchor, or an anchor we cannot find, means our copy
    // of the content has already diverged from the agent's. Stop rather than
    // invent.
    if (!oldStr || !content.includes(oldStr)) return null;
    content = content.replace(oldStr, newStr);
  }

  return [{ toolName: first.toolName, input: { content } }];
}

export function buildDiffFromEdits(edits: Array<{ file: string; toolName: string; input: Record<string, any> }>): string {
  if (edits.length === 0) return '';

  const MAX_DIFF_SIZE = 100_000; // 100KB limit
  const parts: string[] = [];

  // Group edits by file to produce cleaner output
  const byFile = new Map<string, Array<{ toolName: string; input: Record<string, any> }>>();
  for (const edit of edits) {
    const existing = byFile.get(edit.file) || [];
    existing.push({ toolName: edit.toolName, input: edit.input });
    byFile.set(edit.file, existing);
  }

  for (const [filePath, rawFileEdits] of byFile) {
    // A file the turn CREATED and then kept editing is one result, not a
    // transcript of the typing. Concatenating the create with every later
    // touch-up counted the rewritten lines twice — once as created, once as
    // replaced — so a new 709-line file read `+779/-70` (session 61abc51d,
    // rectify.py) where the agent itself, and git, say `+709/-0`. The net was
    // always right; the two halves were inflated by the churn between them.
    //
    // Only when the turn created the file: then the "before" state is nothing
    // and the "after" state is the final content, both of which we know. A file
    // that already existed has a base we cannot reconstruct from the records,
    // so it keeps the existing per-edit rendering.
    const fileEdits = collapseCreatedFileEdits(rawFileEdits) ?? rawFileEdits;
    const shortPath = diffHeaderPath(filePath);
    // A whole-file write as the file's FIRST edit means the turn created it, so
    // the old side is /dev/null — git's marker for "no previous content".
    const isCreate = isWholeFileWriteTool(fileEdits[0]?.toolName || '');
    // Synthetic line cursors. We have no way to know where in the real file an
    // edit landed (the tool payload carries content, not position), so hunks are
    // numbered from the top of the file and advance monotonically — the same
    // approach the server's synthesizePromptDiff takes. The numbers are not the
    // file's true positions; they exist so the diff is well-formed and the
    // gutter reads sensibly. A create starts its old side at 0 to match git's
    // `@@ -0,0 +1,N @@` for a new file.
    let oldCursor = isCreate ? 0 : 1;
    let newCursor = 1;
    // Buffer per file so a file whose every edit turns out to be empty (or an
    // unrecognized tool) doesn't emit a header with no hunks under it.
    const fileHunks: string[] = [];

    for (const edit of fileEdits) {
      const body: string[] = [];
      if (edit.toolName === 'Edit' || edit.toolName === 'mcp__acp__Edit' || edit.toolName === 'replace' || edit.toolName === 'edit'
          || edit.toolName === 'StrReplace' || edit.toolName === 'str_replace' || edit.toolName === 'search_replace') {
        // Key spelling differs per agent: Claude/Cursor `old_string`/`new_string`,
        // Copilot (text-editor convention, same family as its `file_text`)
        // `old_str`/`new_str`.
        const oldStr = edit.input.old_string ?? edit.input.old_str ?? '';
        const newStr = edit.input.new_string ?? edit.input.new_str ?? '';
        if (!oldStr && !newStr) continue;
        // LCS-based line diff so unchanged lines surrounding the actual
        // edit emit as ` ` context, not `-`/`+`. Matches what `git diff`
        // would have produced on the file pair.
        for (const op of lineLevelDiff(oldStr.split('\n'), newStr.split('\n'))) {
          const prefix = op.type === 'add' ? '+' : op.type === 'remove' ? '-' : ' ';
          body.push(`${prefix}${op.line}`);
        }
      } else if (isWholeFileWriteTool(edit.toolName)) {
        // Whole-file write content lives under a different key per agent:
        // Claude `content`, Cursor `contents`, Copilot `file_text`.
        const content = edit.input.file_text || edit.input.contents || edit.input.content || '';
        const contentLines = content.split('\n');
        // Drop the trailing-newline artifact so a 15-row file counts as +15, not +16.
        if (contentLines.length && contentLines[contentLines.length - 1] === '') contentLines.pop();
        // Emit EVERY added line. This used to stop at 30 and append a
        // "+... (N more lines)" marker — which is itself a `+` line, so a 32-row
        // create was counted as +31 (and a 500-row one as +31). Per-prompt
        // linesAdded is derived by counting `+` lines, so the cap silently
        // corrupted every count above 30. Total output is still bounded by the
        // MAX_DIFF_SIZE guard below.
        for (const line of contentLines) body.push(`+${line}`);
      } else {
        continue;
      }
      if (body.length === 0) continue;

      // Count the hunk's two sides from the body we just built, so the header
      // always agrees with what follows it.
      let oldCount = 0;
      let newCount = 0;
      for (const b of body) {
        if (b.startsWith('+')) newCount++;
        else if (b.startsWith('-')) oldCount++;
        else { oldCount++; newCount++; }
      }
      fileHunks.push(`@@ -${oldCursor},${oldCount} +${newCursor},${newCount} @@`);
      for (const b of body) fileHunks.push(b);
      oldCursor += oldCount;
      newCursor += newCount;
    }

    if (fileHunks.length === 0) continue;
    parts.push(`diff --git a/${shortPath} b/${shortPath}`);
    // `new file mode` is what tells git this is a creation. Without it `git
    // apply` reads the `--- /dev/null` marker as a literal path, strips the
    // leading component under its default -p1, and fails with
    // "error: dev/null: No such file or directory". Caught by the git-apply
    // test — the marker alone looks right and is not enough.
    if (isCreate) parts.push('new file mode 100644');
    // ONE pair of file markers per file, not one per hunk. Repeating them
    // before every hunk (the old shape) is not a valid unified diff.
    parts.push(isCreate ? '--- /dev/null' : `--- a/${shortPath}`);
    parts.push(`+++ b/${shortPath}`);
    for (const l of fileHunks) parts.push(l);
  }

  let result = parts.join('\n');
  if (result.length > MAX_DIFF_SIZE) {
    result = result.slice(0, MAX_DIFF_SIZE) + '\n... (diff truncated)';
  }
  return result;
}

/**
 * The path to write into a diff's `diff --git a/X b/X` and `---`/`+++` lines.
 *
 * Callers hand us whatever their capture recorded. Where they scope paths to
 * the repo first (extractPromptFileMappings and extractGeminiPromptMappings both
 * run every edit through scopeCapturedPath), the path arrives already
 * repo-relative and is used verbatim — which is what git wants and what makes
 * the diff header agree with the same turn's `filesChanged`.
 *
 * This used to be `shortenFilePath`, a DISPLAY heuristic that dropped the
 * username from a `/Users/...` path and returned everything else untouched. It
 * broke two ways:
 *
 *   - an unscoped absolute path came through with its leading slash, so the
 *     header read `diff --git a//abs/path b//abs/path` — a double slash no diff
 *     parser accepts;
 *   - for a `/Users/...` path it produced `Documents/Coding/repo/src/x.ts`,
 *     which is neither absolute nor repo-relative, so the header DISAGREED with
 *     the turn's own filesChanged for every caller that had scoped those.
 *
 * So: normalize separators, then strip anything that makes the path absolute —
 * a leading slash, or a Windows drive prefix. An absolute path still cannot be
 * made truly repo-relative here (this function is never told the repo root);
 * the result is well-formed and consistent, not applicable. Scoping remains the
 * caller's job.
 */
function diffHeaderPath(filePath: string): string {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^[A-Za-z]:\//, '')
    .replace(/^\/+/, '');
}

function extractGeminiPromptMappings(raw: string, repoRoots?: string[]): PromptFileMapping[] {
  try {
    const data = JSON.parse(raw);
    const messages: GeminiMessage[] = data.messages || data.history || [];
    const mappings: PromptFileMapping[] = [];

    let currentPromptIndex = -1;
    let currentPromptText = '';
    let currentFiles = new Set<string>();
    let currentEdits: Array<{ file: string; toolName: string; input: Record<string, any> }> = [];

    for (const msg of messages) {
      // Gated on the same text the prompt list is built from, so a message that
      // contributes no row here consumes no index there either.
      const userText = msg.role === 'user' && msg.parts ? geminiUserPromptText(msg) : null;
      if (userText) {
        // Save previous mapping
        if (currentPromptIndex >= 0) {
          mappings.push({
            promptIndex: currentPromptIndex,
            promptText: currentPromptText,
            filesChanged: Array.from(currentFiles),
            diff: buildDiffFromEdits(currentEdits),
            edits: currentEdits.slice(),
          });
        }

        currentPromptIndex++;
        currentPromptText = userText.slice(0, 1000);
        currentFiles = new Set<string>();
        currentEdits = [];
      }

      if (msg.role === 'model' && msg.parts && currentPromptIndex >= 0) {
        for (const part of msg.parts) {
          if (part.functionCall) {
            const name = part.functionCall.name || '';
            if (FILE_MODIFICATION_TOOLS.has(name) && part.functionCall.args) {
              const rawFp = part.functionCall.args.file_path || part.functionCall.args.path;
              const fp = (rawFp && typeof rawFp === 'string')
                ? scopeCapturedPath(repoRoots, rawFp)
                : null;
              if (fp) {
                currentFiles.add(fp);
                currentEdits.push({ file: fp, toolName: name, input: part.functionCall.args || {} });
              }
            }
          }
        }
      }
    }

    // Push final mapping
    if (currentPromptIndex >= 0) {
      mappings.push({
        promptIndex: currentPromptIndex,
        promptText: currentPromptText,
        filesChanged: Array.from(currentFiles),
        diff: buildDiffFromEdits(currentEdits),
            edits: currentEdits.slice(),
      });
    }

    return mappings.filter((m) => m.filesChanged.length > 0);
  } catch {
    return [];
  }
}

// ─── Transcript Formatter (for dashboard display) ────────────────────────

export interface DisplayMessage {
  role: 'user' | 'assistant';
  content: string;
  // An assistant message's own words and the tools it called, kept apart from
  // `content` — where tool inputs and outputs are inlined, and a blank line
  // inside one reads the same as the agent starting a new paragraph. The
  // public share page shows these and nothing else: no tool input, no tool
  // output, no reasoning. Text is secret-redacted.
  parts?: DisplayPart[];
  // A user message (a prompt) only: when it was sent, and the structured
  // steps of the turn it started — see display-events.ts.
  ts?: number;
  events?: DisplayEvent[];
  eventsDropped?: number;
}

export type { DisplayPart } from './display-parts.js';
export type { DisplayEvent } from './display-events.js';

/**
 * Convert raw transcript (JSONL or Gemini JSON) into a JSON string of
 * [{role, content}, ...] messages suitable for the web dashboard.
 *
 * Strips tool_use/tool_result blocks, keeps only human-readable text.
 * Returns a JSON string ready to store in the database, or '' if empty.
 */
/**
 * Options for formatting a transcript for dashboard display.
 *
 * `verbose` was added by recent hook handlers (call sites in commands/hooks.ts
 * pass `{ verbose: !!state.verboseCapture }`) but the implementation was never
 * landed — calls broke the production tsc build because the function only
 * accepted a single argument. Accept the option here so the build stays green;
 * actual verbose-mode formatting (richer tool-call detail, raw payloads, etc.)
 * is a follow-up — see issue tracker.
 */
export interface FormatTranscriptOptions {
  verbose?: boolean;
}

export function formatTranscriptForDisplay(
  transcriptPath: string,
  options?: FormatTranscriptOptions,
): string {
  if (!fs.existsSync(transcriptPath)) {
    return '';
  }

  let raw = fs.readFileSync(transcriptPath, 'utf-8');
  // GitHub Copilot events.jsonl → Claude-Code JSONL. The converted lines are
  // Claude-shaped (`{"type":"user","message":{…}}`), so force the JSONL renderer
  // rather than letting the Gemini-chats detector misfire on `"type":"user"`.
  const copilotConverted = convertCopilotEventsToClaude(raw);
  const isCopilot = copilotConverted != null;
  if (isCopilot) raw = copilotConverted as string;
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const verbose = !!options?.verbose;
  let messages: DisplayMessage[] = [];

  // Detect format:
  //  - Gemini CLI's `~/.gemini/tmp/<proj>/chats/session-*.jsonl` — JSONL
  //    where each line is `{"type":"user|gemini|info|tool", "content":...}`
  //    or a `{"$set":...}` metadata update. Detected by sampling for
  //    `"type":"gemini"` or `"type":"user","content":[{"text"`.
  //  - Gemini (single JSON with messages/history) — older shape.
  //  - Claude JSONL — fallback.
  const firstLines = trimmed.split('\n', 5).join('\n');
  // `type:"gemini"` and `$set` are unique to Gemini's chats JSONL. `user`/`model`/
  // `tool` are NOT — Claude Code also writes `{"type":"user",…}` lines — so a bare
  // match on those mis-routed Claude transcripts (whose first 5 lines contain a
  // user turn) into the Gemini formatter, which returned 0 messages ⇒ an empty
  // transcript ⇒ "no response" on the dashboard. Disambiguate by the wrapper:
  // Gemini's user/model/tool lines carry top-level `content` and NO Claude
  // `message` object, so only treat user/model/tool as Gemini when no `message`
  // field appears in the sampled lines.
  const looksLikeGeminiChatsJsonl =
    /\{[^\n]*"type"\s*:\s*"gemini"/.test(firstLines) ||
    /\{[^\n]*"\$set"\s*:/.test(firstLines) ||
    (/\{[^\n]*"type"\s*:\s*"(user|model|tool)"/.test(firstLines) && !/"message"\s*:/.test(firstLines));
  if (isCopilot) {
    messages = formatJSONLMessages(raw, verbose);
  } else if (looksLikeGeminiChatsJsonl) {
    messages = formatGeminiChatsJsonl(raw, verbose);
  } else if (trimmed.startsWith('{') && !trimmed.includes('\n')) {
    messages = formatGeminiMessages(raw, verbose);
  } else if (trimmed.startsWith('{')) {
    try {
      const singleObj = JSON.parse(trimmed);
      if (singleObj.messages || singleObj.history) {
        messages = formatGeminiMessages(raw, verbose);
      } else {
        messages = formatJSONLMessages(raw, verbose, transcriptPath);
      }
    } catch {
      messages = formatJSONLMessages(raw, verbose, transcriptPath);
    }
  } else {
    messages = formatJSONLMessages(raw, verbose, transcriptPath);
  }

  if (messages.length === 0) return '';

  return JSON.stringify(messages);
}

// Cap each tool arg/output blob so a single huge Read() doesn't bloat the
// upload — verbose mode keeps the full payload.
function makeTruncator(verbose: boolean): (s: string) => string {
  const max = verbose ? Number.MAX_SAFE_INTEGER : 2000;
  return (s: string) => (s.length > max ? s.slice(0, max) + `… [+${s.length - max} chars]` : s);
}

function serializeToolInput(input: Record<string, any>): string {
  // Prefer human-readable single-field commands (Bash/Read/Edit) before
  // falling back to a JSON dump of arbitrary tool args.
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  if (input.file_path && (typeof input.old_string === 'string' || typeof input.new_string === 'string')) {
    // Edit tool — show the diff-style input
    const parts: string[] = [`file: ${input.file_path}`];
    if (typeof input.old_string === 'string') parts.push(`--- old\n${input.old_string}`);
    if (typeof input.new_string === 'string') parts.push(`+++ new\n${input.new_string}`);
    return parts.join('\n');
  }
  if (input.file_path && typeof input.content === 'string') {
    return `file: ${input.file_path}\n${input.content}`;
  }
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.notebook_path === 'string') return input.notebook_path;
  if (typeof input.pattern === 'string') return input.pattern;
  if (typeof input.url === 'string') return input.url;
  if (typeof input.query === 'string') return input.query;
  if (typeof input.prompt === 'string') return input.prompt;
  try { return JSON.stringify(input, null, 2); } catch { return ''; }
}

function serializeToolResult(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => {
        if (typeof b === 'string') return b;
        if (b?.type === 'text' && typeof b.text === 'string') return b.text;
        if (typeof b?.text === 'string') return b.text;
        if (typeof b?.content === 'string') return b.content;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  try { return JSON.stringify(content, null, 2); } catch { return ''; }
}

function formatJSONLMessages(raw: string, verbose: boolean, transcriptPath?: string): DisplayMessage[] {
  const lines = raw.split('\n').filter((line) => line.trim());
  const messages: DisplayMessage[] = [];
  const truncate = makeTruncator(verbose);
  let lastKeptPrompt: string | undefined;
  let cursorTranscript = false;
  const steps = new ClaudeTurnSteps();

  // First pass: collect tool_result blocks keyed by tool_use_id so we can
  // attach them inline with the corresponding [Tool: ...] line in the next
  // assistant message (Claude Code emits these as separate user-role entries).
  const resultByToolUseId = new Map<string, string>();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      const content = entry.message?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const text = serializeToolResult(block.content);
          if (text) resultByToolUseId.set(block.tool_use_id, text);
        }
      }
    } catch { /* ignore */ }
  }

  for (const line of lines) {
    let entry: TranscriptLine;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    entry = midTurnPromptAsUserEntry(entry);

    // Cursor's JSONL puts the role at the top level (`{"role":"user", ...}`);
    // Claude Code uses `{"type":"user", "message":{...}}` and an older shape
    // nests it as `message.role`. Check all three so one parser handles all.
    const type = entry.type || (entry as any).role || entry.message?.role;
    steps.read(entry, type);

    if (type === 'user') {
      if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
      const prompt = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
      if (prompt) {
        lastKeptPrompt = prompt;
        steps.flushInto(messages);
        const ts = eventTime(entry.timestamp);
        messages.push({ role: 'user', content: prompt, ...(ts !== undefined && { ts }) });
      }
    }

    if (type === 'assistant') {
      const content = entry.message?.content;
      let text = '';
      const shown: Array<DisplayPart | null> = [];

      if (typeof content === 'string' && content) {
        text = content;
        shown.push(replyTextPart(content));
      } else if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const block of content as any[]) {
          if (block.type === 'text' && block.text) {
            parts.push(block.text);
            shown.push(replyTextPart(block.text));
          } else if (block.type === 'thinking' && (block.thinking || block.text)) {
            // Claude extended thinking — render as a [Reasoning] block so the
            // web formatter highlights it separately from actions.
            const thoughtText = block.thinking || block.text || '';
            parts.push(`[Reasoning] ${truncate(thoughtText)}`);
          } else if (block.type === 'tool_use' && block.name) {
            const input = block.input || {};
            const argStr = serializeToolInput(input);
            // Keep the marker on its own line so the web formatter can group
            // [Tool: ...] + args + [Output] cleanly.
            parts.push(`[Tool: ${block.name}]`);
            shown.push(replyToolPart(block.name));
            if (argStr) parts.push(truncate(argStr));
            // Inline the matching tool_result if we found one.
            const resultText = block.id ? resultByToolUseId.get(block.id) : undefined;
            if (resultText) {
              parts.push(`[Output] ${truncate(resultText)}`);
            }
          }
        }
        text = parts.join('\n');
      }

      if (text.trim()) {
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') {
          last.content += '\n\n' + text;
          const more = partsField(shown).parts;
          if (more) last.parts = [...(last.parts || []), ...more];
        } else {
          messages.push({ role: 'assistant', content: text, ...partsField(shown) });
        }
      }
    }
  }

  steps.flushInto(messages);
  if (transcriptPath) appendSubagentSteps(transcriptPath, lines, messages);
  return messages;
}

/** Add separate Claude sub-agent calls to the parent prompt that spawned them. */
function appendSubagentSteps(transcriptPath: string, parentLines: string[], messages: DisplayMessage[]): void {
  const prompts = messages.filter((message) => message.role === 'user');
  if (prompts.length === 0) return;
  const subagentFiles = readSubagentFiles(transcriptPath);
  if (subagentFiles.length === 0) return;
  const promptAt = prompts.map((prompt) => prompt.ts);
  const promptByTaskId = new Map<string, DisplayMessage>();
  let promptIndex = -1;
  let lastKeptPrompt: string | undefined;
  let cursorTranscript = false;
  for (const line of parentLines) {
    let entry: TranscriptLine;
    try { entry = midTurnPromptAsUserEntry(JSON.parse(line)); } catch { continue; }
    const type = entry.type || (entry as any).role || entry.message?.role;
    if (type === 'user') {
      if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
      const prompt = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
      if (prompt) {
        lastKeptPrompt = prompt;
        promptIndex++;
      }
    }
    if (type !== 'assistant' || entry.isSidechain) continue;
    const content = entry.message?.content;
    if (!Array.isArray(content)) continue;
    const prompt = prompts[Math.min(Math.max(0, promptIndex), prompts.length - 1)];
    for (const block of content as any[]) {
      if (block?.type === 'tool_use' && typeof block.id === 'string') {
        promptByTaskId.set(block.id, prompt);
      }
    }
  }
  for (const file of subagentFiles) {
    const subSteps = new ClaudeTurnSteps(true);
    let firstAt: number | undefined;
    for (const entry of file.entries) {
      const at = eventTime(entry.timestamp);
      if (firstAt === undefined && at !== undefined) firstAt = at;
      const type = entry.type || (entry as any).role || entry.message?.role;
      subSteps.read(entry, type);
    }
    const events = subSteps.takeEvents();
    if (events.length === 0) continue;
    // Metadata is authoritative when its tool call is in the parent transcript;
    // otherwise (legacy logs without a sidecar, or a truncated/rotated parent)
    // fall back to the timestamp heuristic, matching readSubagentRecords.
    const target = (file.toolUseId ? promptByTaskId.get(file.toolUseId) : undefined)
      ?? prompts[promptAtTime(promptAt, firstAt || 0)];
    if (target) mergeTurnEventsByTime(target, events);
  }
}

/**
 * The structured steps of each turn of a Claude-shaped JSONL transcript
 * (Claude Code, and Cursor / Copilot through the same formatter, which carry
 * less). Fed every line in order; `flushInto` hands the steps gathered so far
 * to the latest prompt message when the next prompt arrives and at the end.
 *
 * - model: one per API response (`message.id`). Claude Code writes one line
 *   per content block, each repeating the response's usage, so it is counted
 *   once. It starts at the line before it (the prompt or the tool result the
 *   model was answering) and ends at its last block.
 * - thinking: a response that thought, from that same start to its thinking
 *   block.
 * - tool: from its tool_use line to its tool_result line; `is_error` marks a
 *   failure.
 * Sub-agent (sidechain) lines are not this conversation's steps.
 */
class ClaudeTurnSteps {
  private events: DisplayEvent[] = [];
  private lastBoundary: number | undefined;
  private models = new Map<string, { ev: DisplayEvent; start?: number; thought: boolean }>();
  private tools = new Map<string, DisplayEvent>();

  constructor(private readonly includeSidechain = false) {}

  read(entry: TranscriptLine, type: unknown): void {
    if (entry.isSidechain && !this.includeSidechain) return;
    const at = eventTime(entry.timestamp);
    const content: unknown = entry.message?.content;
    if (type === 'user') {
      if (Array.isArray(content)) {
        for (const block of content as any[]) {
          if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
          const ev = this.tools.get(block.tool_use_id);
          if (!ev) continue;
          const d = spanMs(ev.ts, at);
          if (d !== undefined) ev.durationMs = d;
          if (block.is_error === true) ev.error = true;
          this.tools.delete(block.tool_use_id);
        }
      }
      if (at !== undefined) this.lastBoundary = at;
      return;
    }
    if (type !== 'assistant' || !Array.isArray(content)) return;
    const msg: any = entry.message || {};
    // A synthetic reply (an API error, an interrupt notice) is no model call.
    if (msg.model === '<synthetic>') return;
    const id = typeof msg.id === 'string' ? msg.id : undefined;
    let call = id ? this.models.get(id) : undefined;
    if (!call) {
      const ev: DisplayEvent = { kind: 'model' };
      if (this.lastBoundary !== undefined) ev.ts = this.lastBoundary;
      if (typeof msg.model === 'string' && msg.model) ev.model = msg.model;
      call = { ev, start: this.lastBoundary, thought: false };
      if (id) this.models.set(id, call);
      this.events.push(ev);
    }
    const d = spanMs(call.start, at);
    if (d !== undefined) call.ev.durationMs = d;
    const u = msg.usage;
    if (u && typeof u === 'object') {
      const tokens = eventTokens({
        input: Number(u.input_tokens) || 0,
        output: Number(u.output_tokens) || 0,
        cacheRead: Number(u.cache_read_input_tokens) || 0,
        cacheWrite: Number(u.cache_creation_input_tokens) || 0,
      });
      if (tokens) call.ev.tokens = tokens;
    }
    for (const block of content as any[]) {
      if ((block?.type === 'thinking' || block?.type === 'redacted_thinking') && !call.thought) {
        call.thought = true;
        const ev: DisplayEvent = { kind: 'thinking' };
        if (call.start !== undefined) ev.ts = call.start;
        const td = spanMs(call.start, at);
        if (td !== undefined) ev.durationMs = td;
        this.events.push(ev);
      } else if (block?.type === 'tool_use' && typeof block.name === 'string' && block.name) {
        const ev: DisplayEvent = { kind: 'tool', tool: block.name };
        if (at !== undefined) ev.ts = at;
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        const raw = serializeToolInput(input);
        // A tool with no single telling field serializes as pretty JSON, whose
        // first line is a lone "{" — preview it on one line instead.
        const preview = inputPreview(raw.trimStart().startsWith('{') ? JSON.stringify(input) : raw);
        if (preview) ev.input = preview;
        if (typeof block.id === 'string') this.tools.set(block.id, ev);
        this.events.push(ev);
      }
    }
  }

  flushInto(messages: DisplayMessage[]): void {
    let target: DisplayMessage | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') { target = messages[i]; break; }
    }
    // Steps before the first prompt (a resumed transcript's tail) have no turn.
    if (target) appendTurnEvents(target, this.events);
    this.events = [];
    this.models.clear();
  }

  takeEvents(): DisplayEvent[] {
    const events = this.events;
    this.events = [];
    this.models.clear();
    return events;
  }
}

/**
 * Format Gemini CLI's per-session chats JSONL transcript (the file at
 * `~/.gemini/tmp/<project-hash>/chats/session-*.jsonl`).
 *
 * Each line is a JSON object. We care about:
 *   {"type":"user","content":[{"text":"..."}]}
 *   {"type":"gemini","content":"<reply>","thoughts":[...],"toolCalls":[...]}
 *   {"type":"tool","content":[{"functionResponse":{...}}]}
 *   {"type":"info","content":"..."}    ← system messages, skip unless verbose
 *   {"$set":{...}}                      ← metadata, skip
 *
 * The same logical assistant turn often appears twice (a "thinking only"
 * row at id X, then an updated row at the same id with content +
 * toolCalls). We dedupe by id, keeping the row with the most data.
 */
function formatGeminiChatsJsonl(raw: string, verbose: boolean): DisplayMessage[] {
  const lines = raw.split('\n').filter(l => l.trim());
  const truncate = makeTruncator(verbose);
  // Dedupe assistant rows by id, keeping the one with the richest content.
  const byId = new Map<string, any>();
  const ordered: Array<{ id?: string; row: any }> = [];

  for (const line of lines) {
    let obj: any;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.$set) continue; // metadata-only
    const type = obj.type;
    if (!type) continue;
    if (type === 'info' && !verbose) continue;
    const id = typeof obj.id === 'string' ? obj.id : undefined;
    if (id) {
      const prev = byId.get(id);
      const score = (o: any) =>
        ((o.content && o.content.length > 0) ? 1 : 0) +
        (Array.isArray(o.toolCalls) ? o.toolCalls.length * 2 : 0) +
        (Array.isArray(o.thoughts) ? 1 : 0);
      if (!prev || score(obj) > score(prev)) {
        byId.set(id, obj);
      }
      if (!prev) ordered.push({ id, row: obj });
    } else {
      ordered.push({ row: obj });
    }
  }

  const messages: DisplayMessage[] = [];
  for (const { id, row: original } of ordered) {
    const row = id ? byId.get(id) : original;
    if (!row) continue;
    const type = row.type;

    if (type === 'user') {
      const content = row.content;
      let text = '';
      if (Array.isArray(content)) {
        text = content
          .map((p: any) => (typeof p === 'string' ? p : (p?.text || '')))
          .filter(Boolean)
          .join('\n');
      } else if (typeof content === 'string') {
        text = content;
      }
      const cleaned = cleanPrompt(text);
      if (cleaned) messages.push({ role: 'user', content: cleaned });
      continue;
    }

    if (type === 'gemini' || type === 'model') {
      const parts: string[] = [];
      const shown: Array<DisplayPart | null> = [];
      // Reasoning summaries
      if (Array.isArray(row.thoughts) && row.thoughts.length > 0) {
        const thoughtText = row.thoughts
          .map((t: any) => {
            if (typeof t === 'string') return t;
            const subject = typeof t?.subject === 'string' ? t.subject : '';
            const desc = typeof t?.description === 'string' ? t.description : '';
            return subject && desc ? `${subject}: ${desc}` : (subject || desc);
          })
          .filter(Boolean)
          .join('\n');
        if (thoughtText) parts.push(`[Reasoning] ${truncate(thoughtText)}`);
      }
      // Main response text
      if (typeof row.content === 'string' && row.content.trim()) {
        parts.push(row.content);
        shown.push(replyTextPart(row.content));
      }
      // Tool calls
      if (Array.isArray(row.toolCalls)) {
        for (const tc of row.toolCalls) {
          const name = tc?.name || tc?.functionCall?.name || 'tool';
          const args = tc?.args || tc?.functionCall?.args || {};
          parts.push(`[Tool: ${name}]`);
          shown.push(replyToolPart(name));
          const argStr = serializeToolInput(args || {});
          if (argStr) parts.push(truncate(argStr));
        }
      }
      if (parts.length > 0) {
        messages.push({ role: 'assistant', content: parts.join('\n'), ...partsField(shown) });
      }
      continue;
    }

    if (type === 'tool' || type === 'function') {
      const content = row.content;
      let outText = '';
      if (typeof content === 'string') outText = content;
      else if (Array.isArray(content)) {
        const buf: string[] = [];
        for (const p of content) {
          if (p?.functionResponse) {
            const resp = p.functionResponse.response ?? p.functionResponse.output ?? p.functionResponse;
            buf.push(typeof resp === 'string' ? resp : (() => { try { return JSON.stringify(resp, null, 2); } catch { return ''; } })());
          } else if (typeof p?.text === 'string') {
            buf.push(p.text);
          }
        }
        outText = buf.join('\n');
      }
      if (outText.trim()) {
        const formatted = `[Output] ${truncate(outText)}`;
        const last = messages[messages.length - 1];
        if (last && last.role === 'assistant') last.content += '\n' + formatted;
        else messages.push({ role: 'assistant', content: formatted });
      }
      continue;
    }

    if (type === 'info' && verbose) {
      const text = typeof row.content === 'string' ? row.content : '';
      // DisplayMessage doesn't have a system role; surface as assistant.
      if (text.trim()) messages.push({ role: 'assistant', content: `[System] ${truncate(text)}` });
    }
  }

  return messages;
}

function formatGeminiMessages(raw: string, verbose: boolean): DisplayMessage[] {
  try {
    const data = JSON.parse(raw);
    const msgs: GeminiMessage[] = data.messages || data.history || [];
    const messages: DisplayMessage[] = [];
    const truncate = makeTruncator(verbose);

    for (const msg of msgs) {
      const msgType = msg.type || msg.role || '';
      const contentParts = msg.content || msg.parts;

      if (msgType === 'user') {
        if (Array.isArray(contentParts)) {
          const texts = contentParts.filter((p: any) => p.text).map((p: any) => p.text!).join('\n');
          const cleaned = cleanPrompt(texts);
          if (cleaned) {
            messages.push({ role: 'user', content: cleaned });
          }
        } else if (typeof contentParts === 'string') {
          const cleaned = cleanPrompt(contentParts);
          if (cleaned) {
            messages.push({ role: 'user', content: cleaned });
          }
        }
        continue;
      }

      // Gemini's tool responses come back as `tool` or `function` role
      // messages — surface those as [Output] blocks so they pair with the
      // preceding [Tool: ...] line.
      if (msgType === 'tool' || msgType === 'function') {
        const responseText = (() => {
          if (typeof contentParts === 'string') return contentParts;
          if (!Array.isArray(contentParts)) return '';
          const out: string[] = [];
          for (const p of contentParts as any[]) {
            if (p?.functionResponse) {
              const resp = p.functionResponse.response ?? p.functionResponse.output ?? p.functionResponse;
              if (typeof resp === 'string') out.push(resp);
              else { try { out.push(JSON.stringify(resp, null, 2)); } catch { /* ignore */ } }
            } else if (typeof p?.text === 'string') {
              out.push(p.text);
            }
          }
          return out.join('\n');
        })();
        if (responseText.trim()) {
          const last = messages[messages.length - 1];
          const formatted = `[Output] ${truncate(responseText)}`;
          if (last && last.role === 'assistant') {
            last.content += '\n' + formatted;
          } else {
            messages.push({ role: 'assistant', content: formatted });
          }
        }
        continue;
      }

      if (msgType === 'gemini' || msgType === 'model') {
        if (typeof contentParts === 'string') {
          if (contentParts.trim()) {
            messages.push({ role: 'assistant', content: contentParts, ...partsField([replyTextPart(contentParts)]) });
          }
        } else if (Array.isArray(contentParts)) {
          const parts: string[] = [];
          const shown: Array<DisplayPart | null> = [];
          for (const part of contentParts as any[]) {
            // Reasoning takes priority over text — Gemini emits two shapes:
            //   {thought: true, text: "..."}             ← Google AI spec
            //   {thought: "string", text?: "..."}        ← Gemini CLI verbose log
            //   {thought: true, thoughtSignature: "..."} ← thinking summary
            // Without this branch, thought-only parts were silently dropped
            // and {thought:true,text:...} parts were emitted as plain text.
            const thoughtText =
              typeof part.thought === 'string' ? part.thought :
              part.thought === true ? (part.text || part.thoughtSummary || '') :
              '';
            if (thoughtText) {
              parts.push(`[Reasoning] ${truncate(thoughtText)}`);
            } else if (part.text) {
              parts.push(part.text);
              shown.push(replyTextPart(part.text));
            } else if (part.functionCall) {
              const args = part.functionCall.args || {};
              const argStr = serializeToolInput(args);
              parts.push(`[Tool: ${part.functionCall.name}]`);
              shown.push(replyToolPart(part.functionCall.name));
              if (argStr) parts.push(truncate(argStr));
            } else if (part.functionResponse) {
              // Sometimes function responses are inlined in the same model
              // turn — surface them inline as [Output] too.
              const resp = part.functionResponse.response ?? part.functionResponse.output ?? part.functionResponse;
              const respStr = typeof resp === 'string' ? resp : (() => { try { return JSON.stringify(resp, null, 2); } catch { return ''; } })();
              if (respStr) parts.push(`[Output] ${truncate(respStr)}`);
            }
          }
          const text = parts.join('\n');
          if (text.trim()) {
            messages.push({ role: 'assistant', content: text, ...partsField(shown) });
          }
        }
      }
    }

    return messages;
  } catch {
    return [];
  }
}

// ─── Cost Estimation ───────────────────────────────────────────────────────

// Pricing per 1M tokens (input, output)
// Cache read = input × 0.1 (90% discount), cache creation = input × 1.25 (25% premium)
// Optional `cachedInput` overrides the provider's default cache-read
// multiplier when a model uses a non-standard discount (e.g. gpt-5.5's
// 90% cache discount vs the rest of OpenAI's 50%). Mirrors
// apps/api/src/utils/pricing.ts.
export type ModelPricing = Record<string, {
  input: number;
  output: number;
  cachedInput?: number;
}>;

const DEFAULT_MODEL_PRICING: ModelPricing = {
  // Anthropic — verified against https://www.anthropic.com/pricing on 2026-04-24.
  // Cache reads are billed at 10% of input; cache writes at 125% (handled in
  // estimateCost below). Per-1M-token rates in USD.
  // NOTE: keep this table in sync with packages/cli/src/commands/prompt-status.ts
  // until both are consolidated into a single pricing module.
  // bare "claude" brand (CLI fallback when real model unknown) → current Opus
  // default. Claude Code defaults to Opus — using Sonnet here slashed
  // recomputed costs of Opus sessions.
  //
  // Opus pricing is per-generation: Opus 4.5/4.6/4.7/4.8 are $5/$25; only
  // Opus 4.1 and older were $15/$75. The bare 'opus' key carries the
  // current-generation rate; legacy generations get explicit keys that win
  // the longest-substring match. Known gap: "claude-opus-4" (Opus 4.0,
  // retired June 2026) falls to the modern 'opus' rate — a "claude-opus-4"
  // key can't be used because it substring-matches every claude-opus-4-x ID
  // before the shorter modern keys.
  //
  // Haiku pricing is also per-generation: Haiku 4.5 is $1/$5; Haiku 3.5/4.0
  // were $0.80/$4. Unlike Opus, the bare 'haiku' key keeps the legacy rate
  // (most stored Haiku sessions predate 4.5) and the newer generation gets
  // the explicit 'haiku-4-5' key, which is longer than 'haiku' so it wins
  // the longest-substring match for "claude-haiku-4-5*" IDs. Known gap:
  // "claude-3-haiku" ($0.25/$1.25) also falls to the 'haiku' rate.
  'claude':    { input: 5,    output: 25 },  // bare brand → current Opus default
  'sonnet':    { input: 3,    output: 15 },  // Sonnet 4.x (also the unknown-model fallback)
  'sonnet-5':  { input: 2,    output: 10 },  // Sonnet 5 — longer key wins over 'sonnet'
  'sonnet-5-5': { input: 2, output: 10, cachedInput: 0.10 },  // Sonnet 5.5 — cache reads 0.05×
  'opus':      { input: 5,    output: 25 },  // Opus 4.5+
  // Opus 5.5 is CHEAPER than Opus 5: $4/$20, cache reads $0.20/M (0.05×, not
  // the 0.10 default — hence cachedInput). Without this row "claude-opus-5-5"
  // matched 'opus' and every Opus 5.5 session was priced 25% high. Longer
  // than 'opus', so it wins the longest-substring match; the "[1m]" suffix
  // Claude Code stamps changes nothing — 1M context carries no premium on
  // current models (Anthropic pricing reference, 2026-09-23).
  'opus-5-5':  { input: 4,    output: 20, cachedInput: 0.20 },
  'opus-4-1':  { input: 15,   output: 75 },  // legacy Opus 4.1
  '3-opus':    { input: 15,   output: 75 },  // legacy Claude 3 Opus
  'fable':     { input: 10,   output: 50 },  // Claude Fable 5 (cache reads 10% = $1/M)
  // Fable 5.1: same $10/$50, cache reads $0.25/M (0.025×) — see the API table.
  'fable-5-1': { input: 10,   output: 50, cachedInput: 0.25 },
  'mythos':    { input: 10,   output: 50 },  // Mythos 5 / 5.1 — Fable's rate; cache rate unconfirmed
  'mythos-5-1': { input: 10, output: 50, cachedInput: 0.25 },  // Mythos 5.1 — cache reads $0.25/M like Fable 5.1
  'fable-5-2':  { input: 8, output: 40, cachedInput: 0.20 },  // Fable 5.2 — cheaper than 5.1, see the API table
  'mythos-5-2': { input: 8, output: 40, cachedInput: 0.20 },  // Mythos 5.2 — same as Fable 5.2
  'haiku':     { input: 0.80, output: 4  },  // legacy Haiku 3.5 / 4.0
  'haiku-4-5': { input: 1.00, output: 5  },  // Haiku 4.5
  'haiku-5-5': { input: 0.10, output: 0.50, cachedInput: 0.01 },  // Haiku 5.5 (≤100k prompt; long-context tier not modelled)
  // Google — pricing per 1M tokens (≤200K context tier where two tiers exist)
  'gemini-2.5-pro': { input: 1.25, output: 10 },
  'gemini-2.5-flash': { input: 0.30, output: 2.50 },      // was 0.15/3.50 — wrong
  'gemini-2.5-flash-lite': { input: 0.10, output: 0.40 },
  'gemini-3-pro': { input: 2.00, output: 12.00, cachedInput: 0.20 },
  'gemini-3-flash': { input: 0.50, output: 3.00, cachedInput: 0.05 },
  // gemini-3.1 generation — same tier rates as 3 / 3.5. Needs explicit keys:
  // the longest-substring matcher can't reach 'gemini-3-pro' from "gemini-3.1-pro"
  // (the ".1" breaks the contiguous substring), so without these a real
  // gemini-3.1-pro session priced to $0 in `origin stats`.
  'gemini-3.1-pro': { input: 2.00, output: 12.00, cachedInput: 0.20 },
  'gemini-3.1-flash': { input: 0.15, output: 0.60 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.50, cachedInput: 0.025 },
  'gemini-3.5-pro': { input: 1.25, output: 10 },    // Antigravity flagship
  'gemini-3.5-flash': { input: 1.50, output: 9.00, cachedInput: 0.15 }, // Antigravity default
  'gemini-3.5-flash-lite': { input: 0.30, output: 2.50, cachedInput: 0.03 },
  'gemini-3.6-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  'gemini-3.7-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75, cachedInput: 0.075 },
  'gemini-4': { input: 2.00, output: 10.00, cachedInput: 0.10 },  // Gemini 4 (Argon); doubles 2026-12-01
  'gemini-2.0-flash': { input: 0.10, output: 0.40 },
  'gemini-2.0': { input: 0.10, output: 0.40 },
  // Bare brand stamped when the Gemini chat names no model. Was in
  // BARE_BRAND_KEYS with no row → Sonnet default at Anthropic cache rates.
  'gemini': { input: 2.00, output: 12.00, cachedInput: 0.20 },
  // Bare brand "antigravity" — stamped when the transcript names no model.
  // Priced as its default, Gemini 3.5 Flash, not the Sonnet fallback.
  'antigravity': { input: 1.50, output: 9.00, cachedInput: 0.15 },
  // OpenAI (for Cursor users)
  'gpt-4o': { input: 2.50, output: 10 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'o1': { input: 15, output: 60 },
  'o3': { input: 2.00, output: 8.00, cachedInput: 0.50 },
  'o3-mini': { input: 1.10, output: 4.40 },
  'o4-mini': { input: 1.10, output: 4.40 },
  'gpt-4.1': { input: 2.00, output: 8.00, cachedInput: 0.50 },
  'gpt-4.1-mini': { input: 0.40, output: 1.60, cachedInput: 0.10 },
  'gpt-4.1-nano': { input: 0.10, output: 0.40, cachedInput: 0.025 },
  // OpenAI GPT-5 / Codex. gpt-5.5 has an explicit cachedInput rate
  // because its 90% cache discount doesn't match the OpenAI family
  // default of 50% (see estimateCost). Mirrors apps/api/src/utils/pricing.ts.
  'gpt-5':       { input: 1.25, output: 10.00, cachedInput: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2.00, cachedInput: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.40, cachedInput: 0.005 },
  'gpt-5-codex': { input: 1.25, output: 10.00, cachedInput: 0.125 },
  'gpt-5-pro': { input: 15.00, output: 120.00, cachedInput: 15.00 },  // no cache discount
  'gpt-5.1': { input: 1.25, output: 10.00, cachedInput: 0.125 },
  'gpt-5.1-codex': { input: 1.25, output: 10.00, cachedInput: 0.125 },
  'gpt-5.1-codex-mini': { input: 0.25, output: 2.00, cachedInput: 0.025 },
  'gpt-5.2': { input: 1.75, output: 14.00, cachedInput: 0.175 },
  'gpt-5.2-pro': { input: 21.00, output: 168.00, cachedInput: 21.00 },  // no cache discount
  'gpt-5.3':     { input: 1.75, output: 14.00, cachedInput: 0.175 },
  'gpt-5.3-codex': { input: 1.75, output: 14.00, cachedInput: 0.175 },
  'gpt-5.4':     { input: 2.50, output: 15.00, cachedInput: 0.25 },
  'gpt-5.4-mini': { input: 0.75, output: 4.50, cachedInput: 0.075 },
  'gpt-5.4-nano': { input: 0.20, output: 1.25, cachedInput: 0.02 },
  'gpt-5.4-pro': { input: 30.00, output: 180.00, cachedInput: 30.00 },  // no cache discount
  'gpt-5.5':     { input: 5.00,  output: 30.00, cachedInput: 0.50 },
  'gpt-5.5-pro': { input: 30.00, output: 180.00, cachedInput: 30.00 }, // no cache discount
  //   gpt-5.6 (GA 2026-07-09) — 3 tiers Sol/Terra/Luna, 90%-off cached input.
  //   Plain "gpt-5.6" = Sol (flagship), per the plain-key = flagship
  //   convention; Codex stamps "gpt-5.6-sol", which matches it. The tier keys win the
  //   longest-substring match for "gpt-5.6-terra" / "gpt-5.6-luna".
  'gpt-5.6':       { input: 4.00, output: 20.00, cachedInput: 0.40 },
  'gpt-5.6-terra': { input: 2.00, output: 12.00, cachedInput: 0.20 },
  'gpt-5.6-luna':  { input: 0.20, output: 1.20, cachedInput: 0.02 },
  'gpt-6': { input: 2.00, output: 10.00, cachedInput: 0.20 },  // gpt-6 Sol; plain key = flagship
  'gpt-6-sol': { input: 2.00, output: 10.00, cachedInput: 0.20 },
  'gpt-6-luna': { input: 0.10, output: 0.50, cachedInput: 0.01 },
  'gpt-6-astra': { input: 10.00, output: 50.00, cachedInput: 1.00 },
  'gpt-6.1': { input: 2.00, output: 10.00, cachedInput: 0.10 },  // gpt-6.1 Sol — Codex's default
  'gpt-6.1-sol': { input: 2.00, output: 10.00, cachedInput: 0.10 },
  'gpt-6.1-terra': { input: 1.00, output: 5.00, cachedInput: 0.05 },
  'codex':       { input: 2.00, output: 10.00, cachedInput: 0.10 },
  // Cursor first-party — NA list prices (cursor.com/docs/models-and-pricing,
  // 2026-09). Fast is a speed tier, not a contiguous "grok-4.6-fast"
  // substring of IDs like "cursor-grok-4.6-high-fast", so
  // cursorFirstPartyPricingKey() maps those IDs onto these rows.
  //
  // Third-party models used *inside* Cursor (claude-*, gpt-*, gemini-*)
  // stay on the provider rows above. Origin's cost is API-equivalent;
  // Cursor's Teams $0.25/M token rate is a Cursor surcharge, not an API
  // price, and must not leak into Claude Code / Codex sessions.
  'grok-4.6':          { input: 2.00, output: 6.00,  cachedInput: 0.50 },
  'grok-4.6-fast':     { input: 4.00, output: 12.00, cachedInput: 1.00 },
  'grok-4.5':          { input: 2.00, output: 6.00,  cachedInput: 0.50 },
  'grok-4.5-fast':     { input: 4.00, output: 18.00, cachedInput: 1.00 },
  'grok':              { input: 2.00, output: 6.00,  cachedInput: 0.50 }, // unversioned → current 4.6
  'composer-2.5':      { input: 0.50, output: 2.50,  cachedInput: 0.20 },
  'composer-2.5-fast': { input: 3.00, output: 15.00, cachedInput: 0.50 },
  'composer-1':        { input: 1.25, output: 10.00, cachedInput: 0.125 },
  'composer':          { input: 0.50, output: 2.50,  cachedInput: 0.20 }, // current Composer 2.5
  'auto':              { input: 1.25, output: 6.00,  cachedInput: 0.25 },
  // Unknown Cursor model (hooks send "default"; DB lookup failed)
  'cursor':            { input: 1.25, output: 6.00,  cachedInput: 0.25 },
};

// ── Dynamic pricing: API-served, disk-cached, defaults as fallback ──────────
//
// session-start fetches GET /api/pricing and calls setActivePricing — but
// every hook runs as a SEPARATE process, so a module-global alone only ever
// helped the session-start process. estimateCost actually runs in the
// stop/session-end processes, which never fetched → they silently used the
// baked-in table and the "dynamic pricing" was inert where it mattered.
//
// setActivePricing therefore persists the fetched table to
// ~/.origin/pricing.json, and every process lazily loads that cache (merged
// OVER the baked-in defaults, so models added in a newer CLI build survive an
// older cached table). Stale (>7d) or corrupt caches are ignored — the
// baked-in DEFAULT_MODEL_PRICING remains the offline floor, and the CI parity
// test (CLI ↔ API tables) keeps that floor honest.
const PRICING_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function pricingCachePath(): string {
  return path.join(os.homedir(), '.origin', 'pricing.json');
}

function loadCachedPricing(): ModelPricing | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pricingCachePath(), 'utf-8'));
    if (!raw || typeof raw !== 'object' || typeof raw.fetchedAt !== 'string') return null;
    if (Date.now() - new Date(raw.fetchedAt).getTime() > PRICING_CACHE_MAX_AGE_MS) return null;
    if (!raw.pricing || typeof raw.pricing !== 'object') return null;
    return raw.pricing as ModelPricing;
  } catch {
    return null; // missing / corrupt — defaults apply
  }
}

let activePricing: ModelPricing | null = null; // resolved lazily per process

function ensurePricingLoaded(): ModelPricing {
  if (activePricing) return activePricing;
  const cached = loadCachedPricing();
  activePricing = cached ? { ...DEFAULT_MODEL_PRICING, ...cached } : DEFAULT_MODEL_PRICING;
  return activePricing;
}

export function setActivePricing(pricing: ModelPricing): void {
  activePricing = { ...DEFAULT_MODEL_PRICING, ...pricing };
  try {
    const dir = path.dirname(pricingCachePath());
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      pricingCachePath(),
      JSON.stringify({ fetchedAt: new Date().toISOString(), pricing }),
      { mode: 0o600 },
    );
  } catch {
    // Cache write is best-effort — this process still has the table in memory.
  }
}

export function getActivePricing(): ModelPricing {
  return ensurePricingLoaded();
}

export function getDefaultPricing(): ModelPricing {
  return { ...DEFAULT_MODEL_PRICING };
}

/** Test-only: ignore ~/.origin/pricing.json so parity tests see compiled rates. */
export function __resetActivePricingForTests(): void {
  activePricing = { ...DEFAULT_MODEL_PRICING };
}

// Strip date/version suffixes so "claude-sonnet-4-5-20250929" → "claude-sonnet-4-5"
// and "gpt-4o-mini-2024-07-18" → "gpt-4o-mini". Keeps lookups deterministic.
function normalizeModelKey(model: string): string {
  return (model || '')
    .toLowerCase()
    .replace(/-\d{4}-\d{2}-\d{2}$/, '')   // OpenAI: gpt-4o-mini-2024-07-18
    .replace(/-\d{8}$/, '')               // Anthropic: claude-sonnet-4-5-20250929
    // Anthropic rows use dashed versions ("haiku-4-5"), but Copilot sends
    // "claude-haiku-4.5" and Cursor "claude-4.5-haiku": both fell to the bare
    // family row (Haiku 5.5 billed ~8× its rate, Opus 4.1 ~3× under). Only
    // Claude ids — gpt and gemini keys keep their dots. The reorder is for
    // version 4+ only, so "claude-3-opus" still reaches its '3-opus' row.
    .replace(/claude[\w.-]*/, (id) => id
      .replace(/(\d)\.(\d)/g, '$1-$2')
      .replace(/^claude-([4-9](?:-\d+)?)-(opus|sonnet|haiku|fable|mythos)\b/, 'claude-$2-$1'));
}

// Bare-brand keys lose to specific family keys during substring search so
// "claude-sonnet-4-5" resolves to "sonnet" not "claude". Two-pass search.
const BARE_BRAND_KEYS = new Set(['claude', 'gemini', 'cursor', 'codex', 'composer', 'grok', 'auto']);

// Cursor first-party IDs stamp Fast as a *suffix* after the effort level
// ("cursor-grok-4.6-high-fast"), so "grok-4.6-fast" is not a substring.
// Call this before the generic matcher or Fast sessions price at the
// standard row. Returns null for third-party models — including ones
// Cursor ran — so "cursor-claude-sonnet-4-5" still hits 'sonnet'.
// KEEP IN SYNC with apps/api/src/utils/pricing.ts.
export function cursorFirstPartyPricingKey(normalized: string): string | null {
  const n = (normalized || '').toLowerCase();
  const isFast = /(^|[-_])fast([-_]|$)/.test(n);
  if (n.includes('grok-4.6') || n.includes('grok-4-6')) return isFast ? 'grok-4.6-fast' : 'grok-4.6';
  if (n.includes('grok-4.5') || n.includes('grok-4-5')) return isFast ? 'grok-4.5-fast' : 'grok-4.5';
  if (n.includes('composer-2.5') || n.includes('composer-2-5')) return isFast ? 'composer-2.5-fast' : 'composer-2.5';
  if (n.includes('composer-1')) return 'composer-1';
  if (n.includes('grok')) return isFast ? 'grok-4.6-fast' : 'grok-4.6';
  if (n === 'auto' || /(^|[-_])auto([-_]|$)/.test(n)) return 'auto';
  return null;
}

// Pick the pricing row + matched key for a model. Strategy:
//   1. Exact match (e.g. bare "claude" → Opus default)
//   2. Cursor first-party Fast/standard mapping (Grok / Composer / Auto)
//   3. Longest specific (non-bare-brand) key that is a substring
//   4. Longest bare-brand key that is a substring (e.g. "composer-2.5" → "composer")
//   5. Sonnet default
export function resolveModelPricing(
  model: string,
  pricing: ModelPricing = ensurePricingLoaded(),
): { input: number; output: number; cachedInput?: number; key: string } {
  const normalized = normalizeModelKey(model);
  if (pricing[normalized]) return { ...pricing[normalized], key: normalized };
  const firstParty = cursorFirstPartyPricingKey(normalized);
  if (firstParty && pricing[firstParty]) return { ...pricing[firstParty], key: firstParty };

  const allKeys = Object.keys(pricing).sort((a, b) => b.length - a.length);
  for (const key of allKeys) {
    if (!BARE_BRAND_KEYS.has(key) && normalized.includes(key)) return { ...pricing[key], key };
  }
  for (const key of allKeys) {
    if (BARE_BRAND_KEYS.has(key) && normalized.includes(key)) return { ...pricing[key], key };
  }
  return { ...(pricing['sonnet'] ?? DEFAULT_MODEL_PRICING['sonnet']), key: 'sonnet' };
}

// Cache discount/premium varies by provider:
//   • Anthropic   — read 0.10×, write 1.25× (5-minute) / 2.00× (1-hour)
//   • Google      — read 0.10×, no write surcharge
//   • OpenAI      — read 0.10× (gpt-5.x / 6.x), 0.25× (gpt-4.1 / o3 / o4-mini),
//                   0.50× (gpt-4o / o1 / o3-mini); gpt-5.6 / 6.x writes 1.25×
// Mirrors cacheMultipliersFor() in apps/api/src/utils/pricing.ts.
function cacheMultipliersFor(modelKey: string): { read: number; write: number; write1h: number } {
  if (modelKey.startsWith('gemini') || modelKey === 'antigravity') return { read: 0.10, write: 1.00, write1h: 1.00 };
  if (modelKey.startsWith('gpt-5.6') || modelKey.startsWith('gpt-6') || modelKey === 'codex') return { read: 0.10, write: 1.25, write1h: 1.25 };
  if (modelKey.startsWith('gpt-5')) return { read: 0.10, write: 1.00, write1h: 1.00 };
  if (modelKey.startsWith('gpt-4.1') || modelKey === 'o3' || modelKey.startsWith('o4')) return { read: 0.25, write: 1.00, write1h: 1.00 };
  if (modelKey.startsWith('gpt-') || modelKey.startsWith('o1') ||
      modelKey.startsWith('o3')) return { read: 0.50, write: 1.00, write1h: 1.00 };
  if (modelKey.startsWith('grok') || modelKey.startsWith('composer') ||
      modelKey === 'cursor' || modelKey === 'auto') return { read: 0.25, write: 1.00, write1h: 1.00 };
  return { read: 0.10, write: 1.25, write1h: 2.00 };
}

// `cacheCreation1hTokens` is the portion of `cacheCreationTokens` written to
// Anthropic's 1-hour tier — a subset, not an addition. Claude Code writes 1h
// cache exclusively, so this is the normal case, not an edge one; see the note
// on CacheMultipliers in apps/api/src/utils/pricing.ts. Callers that don't know
// the split leave it at 0 and get the previous flat-rate behaviour.
export function estimateCost(
  model: string,
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens: number = 0,
  cacheCreationTokens: number = 0,
  opts: { cacheCreation1hTokens?: number } = {},
): number {
  const { input, output, cachedInput, key } = resolveModelPricing(model);
  const m = cacheMultipliersFor(key);
  // Prefer an explicit cached-input rate when the model row declares
  // one — gpt-5.5's 90% discount doesn't match the OpenAI family
  // default of 50% the multiplier would give.
  const effectiveCacheReadRate = cachedInput ?? input * m.read;
  // Clamp: the 1h portion can never exceed the total it is drawn from, so a
  // bad caller shifts rate but never invents tokens.
  const oneHourTokens = Math.min(
    Math.max(opts.cacheCreation1hTokens ?? 0, 0),
    Math.max(cacheCreationTokens, 0),
  );
  const fiveMinTokens = Math.max(cacheCreationTokens, 0) - oneHourTokens;
  const inputCost = (inputTokens / 1_000_000) * input;
  const cacheReadCost = (cacheReadTokens / 1_000_000) * effectiveCacheReadRate;
  const cacheCreationCost =
    (fiveMinTokens / 1_000_000) * (input * m.write) +
    (oneHourTokens / 1_000_000) * (input * m.write1h);
  const outputCost = (outputTokens / 1_000_000) * output;

  return parseFloat((inputCost + cacheReadCost + cacheCreationCost + outputCost).toFixed(4));
}

/**
 * A session's cost, each model's tokens at that model's rates.
 *
 * `fallbackModel` prices a bucket that names no model, and the whole session
 * when there is no split to use. The split is used ONLY when it accounts for
 * the totals exactly: several callers replace a parsed transcript's token
 * fields after the fact (Codex's rollout backfill, the prompt-length estimate,
 * a heartbeat's own counts), and a split that no longer matches them describes
 * different tokens than the ones being priced.
 */
export function estimateSessionCost(
  usage: Pick<ParsedTranscript, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens' | 'cacheCreation1hTokens' | 'modelUsage'>,
  fallbackModel: string,
): number {
  const split = usage.modelUsage;
  if (split && split.length > 0 && modelUsageCovers(split, usage)) {
    let total = 0;
    for (const m of split) {
      total += estimateCost(m.model || fallbackModel, m.inputTokens, m.outputTokens, m.cacheReadTokens, m.cacheCreationTokens, { cacheCreation1hTokens: m.cacheCreation1hTokens });
    }
    return parseFloat(total.toFixed(4));
  }
  return estimateCost(fallbackModel, usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheCreationTokens, { cacheCreation1hTokens: usage.cacheCreation1hTokens });
}

/**
 * One prompt row's share of the session's usage, split by model, for the wire
 * (`promptChanges[].modelUsage`; the server prices it and fills the row's
 * token and cost columns). Undefined when the transcript gave no split, or
 * when the session totals were replaced after parsing and the split no longer
 * describes them — then no turn claims a share of tokens the session was not
 * priced on.
 */
export function turnModelUsage(
  parsed: Pick<ParsedTranscript, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens' | 'cacheCreation1hTokens' | 'modelUsage' | 'turnUsage'>,
  promptIndex: number,
): ModelUsage[] | undefined {
  if (!parsed.modelUsage || !parsed.turnUsage || !modelUsageCovers(parsed.modelUsage, parsed)) return undefined;
  const turn = parsed.turnUsage.find((t) => t.promptIndex === promptIndex);
  return turn && turn.modelUsage.length > 0 ? turn.modelUsage : undefined;
}

/** True when the per-model buckets add up to exactly these totals. */
export function modelUsageCovers(
  split: readonly ModelUsage[],
  totals: Pick<ParsedTranscript, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreationTokens'> & { cacheCreation1hTokens?: number },
): boolean {
  let input = 0, output = 0, cacheRead = 0, cacheCreation = 0, cacheCreation1h = 0;
  for (const m of split) {
    input += m.inputTokens; output += m.outputTokens;
    cacheRead += m.cacheReadTokens; cacheCreation += m.cacheCreationTokens;
    cacheCreation1h += m.cacheCreation1hTokens;
  }
  // The 1-hour tier too: it bills at 2x against the 5-minute tier's 1.25x, so a
  // split that agrees on the cache-write total but not on its tier would price
  // the same tokens differently from the columns it claims to describe.
  return input === (totals.inputTokens || 0) && output === (totals.outputTokens || 0)
    && cacheRead === (totals.cacheReadTokens || 0) && cacheCreation === (totals.cacheCreationTokens || 0)
    && cacheCreation1h === (totals.cacheCreation1hTokens || 0);
}

// ─── Image attachment extraction ─────────────────────────────────────────
//
// Walks a Claude/Cursor JSONL transcript and returns the inline image
// parts per prompt. Claude Code's user-message format puts image content
// in the same `content` array as text blocks, shape:
//
//   {type: 'image', source: {type: 'base64', media_type: 'image/png',
//                            data: '<base64>'}}
//
// Cursor writes the same JSONL shape, sometimes with the image inline and
// more often as an <image_files> marker pointing at a file on disk; both are
// handled below. (An earlier note here claimed Cursor sessions captured
// "through Cursor's own SQLite" needed a separate Phase 2 extractor. They
// don't: agents/cursor.ts resolves every session to its agent-transcripts
// JSONL and only consults SQLite to look up the model.)
//
// Returns `{promptIndex, mediaType, base64}` entries in order. The
// caller uploads each to the Origin API, gets back a stable id, and
// splices `[image:<id>]` into the prompt text at the right spot.

export interface ExtractedImage {
  promptIndex: number;
  /** Order of this image within its prompt (0-based). Lets the splicer
   *  put placeholders in the right spot when multiple images share one
   *  prompt. */
  imageIndex: number;
  mediaType: string;
  base64: string;
  /** Raw byte size after base64 decode — pre-checked so the caller
   *  doesn't waste a roundtrip on an over-cap image. */
  sizeBytes: number;
}

export function extractPromptImages(transcriptPath: string): ExtractedImage[] {
  if (!fs.existsSync(transcriptPath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return [];
  }
  const trimmed = raw.trim();

  // Format dispatch. Mirrors extractPromptFileMappings so the same
  // promptIndex assignments line up across both passes — file
  // attribution + image attribution must reach the same prompt index
  // for the splice step to put placeholders in the right spot.
  //
  //   Gemini  → single JSON object with `messages`/`history`
  //   Codex   → JSONL where each line wraps a `response_item` payload
  //   Cursor  → JSONL with `<image_files>` text markers (paths-on-disk)
  //   Claude  → JSONL with Anthropic-style content blocks (base64 inline)

  // Gemini detector: parses cleanly as ONE JSON object AND that object
  // has a `messages` / `history` array. We can't rely on the
  // "no newlines" shortcut — Codex rollouts are also single-line on
  // short conversations and would get misrouted otherwise.
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && (obj.messages || obj.history)) {
        return extractGeminiImages(raw);
      }
      // Parses as JSON but isn't a Gemini doc — fall through to JSONL
      // detection (the "doc" was probably a single Codex rollout
      // line).
    } catch {
      // Parse failed → multi-line JSONL; fall through.
    }
  }

  const lines = raw.split('\n').filter((line) => line.trim());

  // Sniff for Codex: first few non-empty lines wrap a response_item
  // payload. Codex rollouts are JSONL too, but the prompt content
  // lives at `payload.content[]` not `message.content[]` — the legacy
  // Claude/Cursor extractor would have walked past every user prompt.
  let looksLikeCodex = false;
  for (let i = 0; i < Math.min(8, lines.length); i++) {
    try {
      const e = JSON.parse(lines[i]);
      if (e?.payload && (e?.type === 'response_item' || e?.payload?.type === 'message')) {
        looksLikeCodex = true;
        break;
      }
    } catch { /* skip */ }
  }
  if (looksLikeCodex) return extractCodexImages(lines);

  // Default: Claude/Cursor JSONL (content blocks + Cursor's
  // <image_files> markers handled in the same pass).
  return extractClaudeCursorImages(lines);
}

// ─── Claude + Cursor JSONL extractor ────────────────────────────────────────
//
// Claude Code embeds base64 inline as Anthropic content blocks
// (`{type:'image', source:{media_type, data}}`). Cursor occasionally
// uses the same shape but more often saves the image to disk and
// injects a `<image_files>…/abs/path.png…</image_files>` text marker
// into the user prompt — same prompt, different storage. Both shapes
// are handled here so a single pass over the JSONL covers all
// Anthropic-style transcripts.

function extractClaudeCursorImages(lines: string[]): ExtractedImage[] {
  const out: ExtractedImage[] = [];
  let promptIndex = -1;
  let imageIndex = 0;
  let lastKeptPrompt: string | undefined;
  let cursorTranscript = false;

  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    entry = midTurnPromptAsUserEntry(entry);
    const type = entry.type || entry.role || entry.message?.role;
    if (type !== 'user') continue;
    // A sub-agent's dispatch prompts are not the user's, and parseTranscript
    // skips them without consuming an index — so counting them here would put
    // every later image one row too high.
    if (entry.isSidechain) continue;

    const content = entry.message?.content ?? entry.content;
    // String content can still carry a Cursor <image_files> marker.
    let textParts: string[] = [];
    let blocks: any[] = [];
    if (typeof content === 'string') {
      textParts = [content];
    } else if (Array.isArray(content)) {
      blocks = content;
      for (const b of content) {
        if (b && (b.type === 'text' || typeof b.text === 'string')) {
          textParts.push(typeof b.text === 'string' ? b.text : '');
        }
      }
    } else {
      continue;
    }

    // Number against the SAME predicate that builds the rows these images
    // attach to. This extractor used to decide for itself what counted as a
    // prompt ("text OR an image block"), which was correct in isolation and
    // wrong in company: parseTranscript's text-only gate skipped captionless
    // screenshots, so from the first one on, every image was uploaded against
    // a promptIndex one higher than the row it belonged to.
    if (isCursorTranscriptUserEntry(entry)) cursorTranscript = true;
    const prompt = transcriptPromptIfNew(entry, lastKeptPrompt, cursorTranscript);
    if (!prompt) continue;
    lastKeptPrompt = prompt;

    promptIndex++;
    imageIndex = 0;

    // (1) Anthropic-style base64 image blocks (Claude Code, sometimes
    //     Cursor) — already-decoded payloads.
    for (const block of blocks) {
      if (!block || block.type !== 'image') continue;
      // Consumed BEFORE the payload checks. `imageIndex` addresses the Nth
      // `[image]` placeholder in the prompt text, and countPromptImages emits
      // one for every reference it sees — so an image we can't read still owns
      // its slot. Skipping the increment would slide every later image one
      // placeholder to the left.
      const slot = imageIndex++;
      const source = block.source || {};
      const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png';
      const data = typeof source.data === 'string' ? source.data : '';
      if (!data) continue;
      const sizeBytes = Math.floor((data.length * 3) / 4);
      out.push({
        promptIndex,
        imageIndex: slot,
        mediaType,
        base64: data,
        sizeBytes,
      });
    }

    // (2) Cursor <image_files> markers — absolute paths to image
    //     files saved under `~/.cursor/projects/<ws>/assets/`. Read,
    //     base64-encode, and emit as if it were an inline block.
    //     Caps mirror the inline path: 5 MB per image (server cap)
    //     so we don't waste an upload on something the API will
    //     reject.
    const MAX_BYTES_PER_IMAGE = 5 * 1024 * 1024;
    for (const text of textParts) {
      if (!text) continue;
      const markers = text.match(IMAGE_FILES_MARKER_RE);
      if (!markers) continue;
      for (const marker of markers) {
        // Pull every absolute path with an image extension out of the
        // marker block. Cursor numbers them ("1. /Users/...png");
        // accept any token ending in a known extension so subtle
        // format changes (e.g. dashes, no trailing space) don't
        // silently drop captures.
        const paths = marker.match(IMAGE_FILE_PATH_RE) || [];
        for (const p of paths) {
          // Same rule as the inline blocks above: the slot is consumed by the
          // reference, not by the successful read, so a cleaned-up asset leaves
          // a bare `[image]` behind instead of shifting its neighbours.
          const slot = imageIndex++;
          try {
            const st = fs.statSync(p);
            if (!st.isFile()) continue;
            if (st.size > MAX_BYTES_PER_IMAGE) continue;
            const buf = fs.readFileSync(p);
            const ext = (p.split('.').pop() || 'png').toLowerCase();
            const mediaType =
              ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' :
              ext === 'gif' ? 'image/gif' :
              ext === 'webp' ? 'image/webp' :
              ext === 'bmp' ? 'image/bmp' :
              ext === 'svg' ? 'image/svg+xml' :
              'image/png';
            const base64 = buf.toString('base64');
            out.push({
              promptIndex,
              imageIndex: slot,
              mediaType,
              base64,
              sizeBytes: st.size,
            });
          } catch {
            // Path missing / unreadable — drop silently. Cursor sometimes
            // cleans up old assets; not worth a hard error.
          }
        }
      }
    }
  }
  return out;
}

// ─── Codex rollout extractor ────────────────────────────────────────────────
//
// Codex (~/.codex/sessions/.../rollout-*.jsonl) wraps every event as
// `{type: "response_item", payload: {type, role, content[]}}`. User
// prompts arrive as `payload.type === "message"` with `role === "user"`
// and content blocks like `{type: "input_image", image_url: "data:..."}`.
// The image_url is either a data URL string or an object with `url`.

function extractCodexImages(lines: string[]): ExtractedImage[] {
  const out: ExtractedImage[] = [];
  let promptIndex = -1;
  let imageIndex = 0;

  for (const line of lines) {
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.payload;
    if (!payload || payload.type !== 'message') continue;
    if (payload.role !== 'user' && payload.role !== 'human') continue;
    const content = payload.content;
    if (!Array.isArray(content)) continue;

    // Number against the same gate the rollout parsers use (codexUserPromptText),
    // over the same text they build — text blocks joined, one placeholder per
    // image. Deciding independently is what put every Codex screenshot on the
    // wrong turn: the parsers drop the replayed AGENTS.md echo and this didn't.
    const parsedText = content
      .map((b: any) => {
        if (!b) return '';
        if (b.type === 'input_image' || b.type === 'image') return IMAGE_PLACEHOLDER;
        return typeof b.text === 'string' ? b.text : '';
      })
      .filter(Boolean)
      .join('');
    if (!codexUserPromptText(parsedText)) continue;

    promptIndex++;
    imageIndex = 0;

    for (const block of content) {
      if (!block || (block.type !== 'input_image' && block.type !== 'image')) continue;
      // Slot consumed by the reference — see extractClaudeCursorImages.
      const slot = imageIndex++;
      // image_url can be either a string ("data:image/png;base64,…")
      // or an object `{url: "data:…"}`. Codex versions disagree.
      const url: string | undefined =
        typeof block.image_url === 'string'
          ? block.image_url
          : typeof block.image_url?.url === 'string'
            ? block.image_url.url
            : undefined;
      if (!url) continue;
      // We only support data URLs — Codex always emits them for pasted
      // images. Remote URLs would require a network fetch we don't
      // want from a stop hook.
      const m = url.match(/^data:([^;]+);base64,(.+)$/);
      if (!m) continue;
      const mediaType = m[1] || 'image/png';
      const data = m[2] || '';
      if (!data) continue;
      const sizeBytes = Math.floor((data.length * 3) / 4);
      out.push({
        promptIndex,
        imageIndex: slot,
        mediaType,
        base64: data,
        sizeBytes,
      });
    }
  }
  return out;
}

// ─── Gemini transcript extractor ────────────────────────────────────────────
//
// Gemini CLI stores a single JSON object with `messages` (or `history`)
// where each message has `parts: [{text}, {inlineData: {mimeType, data}}]`
// (the Google AI API shape). We follow the same convention as
// parseGeminiTranscript: walk user-role messages, count each as one
// prompt, then pull inline_data / inlineData blocks out.

function extractGeminiImages(raw: string): ExtractedImage[] {
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  const messages: any[] = data?.messages || data?.history || [];
  const out: ExtractedImage[] = [];
  let promptIndex = -1;
  let imageIndex = 0;

  for (const msg of messages) {
    const role = msg?.type || msg?.role;
    if (role !== 'user') continue;
    const parts: any[] = Array.isArray(msg?.parts)
      ? msg.parts
      : Array.isArray(msg?.content)
        ? msg.content
        : [];
    // Same gate as the prompt list and the mapping extractor. Gemini supports
    // image-only turns (drag a screenshot in with no caption) and they now
    // carry a `[image]` placeholder, so all three see the same turns.
    if (!geminiUserPromptText(msg)) continue;

    promptIndex++;
    imageIndex = 0;

    for (const part of parts) {
      // Google AI API: `inlineData` (camelCase) or `inline_data`
      // (snake) depending on language binding. Both ship the base64
      // straight in the JSON.
      const inline = part?.inlineData || part?.inline_data;
      if (!inline) continue;
      // Slot consumed by the reference — see extractClaudeCursorImages.
      const slot = imageIndex++;
      const mediaType = inline.mimeType || inline.mime_type || 'image/png';
      const b64 = typeof inline.data === 'string' ? inline.data : '';
      if (!b64) continue;
      const sizeBytes = Math.floor((b64.length * 3) / 4);
      out.push({
        promptIndex,
        imageIndex: slot,
        mediaType,
        base64: b64,
        sizeBytes,
      });
    }
  }
  return out;
}
