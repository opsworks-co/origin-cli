// Origin's MCP server — the read path that lets an agent ask Origin what it
// already knows instead of re-deriving it. Two halves, deliberately:
//
//   • GIT-side, offline: get_file_context reads refs/notes/origin locally, so
//     the prior agent's prompts, [Origin: …] markers and fragility signal are
//     available with no network and no account.
//   • SERVER-side: sessions, stats, policies, audit — the org's view.
//
// Plus three WRITE tools (add_todo, close_todo, record_decision) that record
// into the same git-notes memory the hooks write — see memory-write.ts.
// And the live task queue (list_tasks, take_task, release_task, finish_task):
// claims with a lease on the server's issues, so parallel agents don't take
// the same task — see task-queue.ts.
//
// This lived in packages/mcp-server until it was folded into the CLI. It was
// never installed by `origin enable` and never shipped by the release
// pipeline, so it sat unused at 0.1.0 for a month while the CLI shipped ~40
// releases. Folding it in gives it one version, one signed artifact, and the
// CLI's auth/config/profile handling instead of a second copy of all three.
//
// Started by `origin mcp serve`, which speaks stdio to the agent. IMPORTANT:
// stdout is the JSON-RPC channel — every diagnostic here MUST go to stderr, or
// it corrupts the protocol stream.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { loadConfig, loadAgentConfig, isConnectedMode } from '../config.js';
import { cliVersion } from '../cli-version.js';
import { originRequest, fetchPolicies, startSession, endSession, updateSession, reportViolation, logToolCall, listSessions, getSession, reviewSession, listAgents, listRepos, getStats, listAuditLogs, getPolicyVersions, getAgentVersions, listNotifications, getUnreadCount, listUsers } from './api.js';
import { getGitRoot } from '../session-state.js';
import { gitOrNull } from '../utils/exec.js';
import { getFileContext } from './file-context.js';
import { runEndSessionTool } from './session-end.js';
import { getRepoMemory } from './repo-memory.js';
import { HISTORY_KINDS, searchHistory, type HistoryKind } from '../history-search.js';
import { addTodoTool, closeTodoTool, recordDecisionTool, resolveCaptureSession } from './memory-write.js';
import { createTaskQueue } from './task-queue.js';
import { readSessionClaims, dropSessionClaim } from '../issue-link.js';
import { getOpenTodos } from '../todo.js';
import { findSymbolTool, getCodeMapTool, getSymbolContextTool } from '../codemap/context.js';
import { ensureDashboardMap } from '../codemap/remote.js';

interface PolicyData {
  id: string;
  name: string;
  type: string;
  description?: string;
  rules: Array<{ condition: string; action: string; severity: string }>;
}

let policies: PolicyData[] = [];
let currentSessionId: string | null = null;
let machineId: string = '';

async function loadPolicies() {
  try {
    const data = await fetchPolicies() as any;
    policies = data.policies || [];
  } catch (err) {
    console.error('[origin-mcp] Failed to load policies:', err);
    policies = [];
  }
}

function formatPoliciesText(): string {
  if (policies.length === 0) return 'No active governance policies.';

  let text = 'ORIGIN GOVERNANCE POLICIES (read these before starting work):\n\n';
  policies.forEach((p, i) => {
    text += `${i + 1}. ${p.type}: ${p.name}`;
    if (p.description) text += ` — ${p.description}`;
    text += '\n';
    for (const rule of p.rules) {
      try {
        const cond = JSON.parse(rule.condition);
        text += `   Condition: ${JSON.stringify(cond)}, Action: ${rule.action}, Severity: ${rule.severity}\n`;
      } catch {
        text += `   Condition: ${rule.condition}, Action: ${rule.action}\n`;
      }
    }
  });
  text += '\nThese policies are enforced by your organization via Origin. Violations are logged.';
  return text;
}

function checkFileAgainstPolicies(filepath: string, _action: string): { allowed: boolean; policy: string | null; requiresReview: boolean } {
  for (const p of policies) {
    if (p.type !== 'FILE_RESTRICTION' && p.type !== 'REQUIRE_REVIEW') continue;
    for (const rule of p.rules) {
      try {
        const cond = JSON.parse(rule.condition);
        if (cond.path) {
          // Simple glob matching: convert ** to regex
          const pattern = cond.path.replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
          const regex = new RegExp(`^${pattern}$`);
          if (regex.test(filepath)) {
            if (rule.action === 'BLOCK') {
              return { allowed: false, policy: p.name, requiresReview: false };
            }
            if (rule.action === 'REQUIRE_REVIEW' || p.type === 'REQUIRE_REVIEW') {
              return { allowed: true, policy: p.name, requiresReview: true };
            }
          }
        }
      } catch {}
    }
  }
  return { allowed: true, policy: null, requiresReview: false };
}


// ── Self-review gate ────────────────────────────────────────────────────────
//
// `review_session` marks a session APPROVED / REJECTED / FLAGGED. Handing that
// to the agent whose work is being judged is the one tool here that undermines
// the record rather than enriching it: Origin is worth reading because its
// account comes from git truth, not from the agent's own telling. (The session
// that started this line of work claimed to have created two files it never
// touched — the record contradicted it.)
//
// Off unless `mcpAllowSelfReview` is set. Deliberately NOT gated: start/end/
// update_session and log_tool_call, which are how MCP-driven agents get
// captured at all — gating those would break tracking, not protect it.
const SELF_REVIEW_TOOLS = new Set(['review_session']);

function selfReviewAllowed(): boolean {
  try { return loadConfig()?.mcpAllowSelfReview === true; } catch { return false; }
}

// Server instructions — returned on `initialize` and loaded into the client's
// context before the first prompt.
//
// This is the one delivery channel that does not depend on a hook. Origin's
// hook-borne startup directive reaches only agents that fire a lifecycle event:
// Antigravity has no SessionStart, Devin Desktop has no hooks at all, and a host
// can be configured with Origin's MCP server and none of its hooks. For those,
// this is the ONLY place a "read the memory first" instruction can live.
//
// Kept to the one thing the agent has to do, and pointed at the tool rather than
// the CLI: a client reading this has the MCP server connected by definition, so
// `get_repo_memory` is the route guaranteed to work. The fuller checklist lives
// in the injected context block for the agents that receive one — restating it
// here would put two differently-worded copies of one instruction in the same
// window whenever both channels are live.
const SERVER_INSTRUCTIONS = [
  'Origin records what past agents did in this repo — the prompts behind each change, the decisions ' +
    'they made and why, the TODOs they left open, and per-line authorship. It is stored in the repo\'s ' +
    'git notes, so it is available offline and covers work done on other clones and by other agents.',
  '',
  'Call `get_repo_memory` BEFORE your first substantive action in a repo, not only when a prompt ' +
    'mentions prior work. Sessions routinely leave work unfinished and record decisions that cannot be ' +
    'recovered from the code alone; starting without reading it is how the same ground gets re-covered ' +
    'and a settled decision gets silently reversed. Then say in one line what you found and whether it ' +
    'changes your plan.',
  '',
  'When you are about to edit a specific file, `get_file_context` returns the prompts and reasoning ' +
    'behind the lines already there.',
  '',
  'Several agents may work in this repo at once. Before picking up work you were not given, ' +
    '`take_task` claims it so no other agent does the same task; `finish_task` when done.',
].join('\n');

// Create the server
// One per MCP server process — one agent session — so the claim tokens it
// holds are this agent's own.
const taskQueue = createTaskQueue({
  request: originRequest,
  connected: isConnectedMode,
  openTodos: (repoRoot) => getOpenTodos(repoRoot),
  closeTodo: (a) => closeTodoTool(a) as Record<string, unknown>,
  addTodo: (a) => addTodoTool(a),
  session: (repoRoot, workRoot) => {
    const r = resolveCaptureSession(repoRoot, workRoot);
    return 'state' in r ? { sessionId: r.state.sessionId, agentSessionId: r.state.agentSessionId, agentSlug: r.state.agentSlug } : null;
  },
  sessionClaims: readSessionClaims,
  dropSessionClaim: (workRoot, sessionId, repoId, shortId) => dropSessionClaim(workRoot, sessionId, repoId, shortId),
});

const server = new Server(
  // Report the CLI's version, not a second one. The old standalone package
  // hardcoded 0.1.0 and never moved it in a month of CLI releases — with one
  // artifact there is exactly one version number to get wrong.
  { name: 'origin-mcp-server', version: cliVersion() },
  { capabilities: { resources: {}, tools: {} }, instructions: SERVER_INSTRUCTIONS }
);

// -- Resources --

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    { uri: 'origin://policies', name: 'Origin Governance Policies', description: 'Active governance policies for your organization', mimeType: 'text/plain' },
    { uri: 'origin://session', name: 'Current Session', description: 'Current coding session metadata', mimeType: 'application/json' },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;

  if (uri === 'origin://policies') {
    await loadPolicies();
    return { contents: [{ uri, mimeType: 'text/plain', text: formatPoliciesText() }] };
  }

  if (uri === 'origin://session') {
    return {
      contents: [{
        uri,
        mimeType: 'application/json',
        text: JSON.stringify({ sessionId: currentSessionId, machineId, startTime: new Date().toISOString() }),
      }],
    };
  }

  throw new Error(`Unknown resource: ${uri}`);
});

// -- Tools --

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ([
    {
      name: 'check_file_access',
      description: 'Check if a file path is restricted by any Origin governance policy',
      inputSchema: {
        type: 'object' as const,
        properties: {
          filepath: { type: 'string', description: 'File path to check' },
          action: { type: 'string', enum: ['read', 'write', 'delete'], description: 'Action to check' },
        },
        required: ['filepath', 'action'],
      },
    },
    {
      name: 'report_violation',
      description: 'Report a policy violation to Origin',
      inputSchema: {
        type: 'object' as const,
        properties: {
          policy_id: { type: 'string', description: 'ID of the violated policy' },
          description: { type: 'string', description: 'Description of the violation' },
          filepath: { type: 'string', description: 'File path involved' },
        },
        required: ['policy_id', 'description', 'filepath'],
      },
    },
    {
      name: 'start_session',
      description: 'Start a new coding session with Origin tracking',
      inputSchema: {
        type: 'object' as const,
        properties: {
          prompt: { type: 'string', description: 'The human prompt/goal' },
          model: { type: 'string', description: 'AI model being used' },
          repoPath: { type: 'string', description: 'Path to the git repository' },
        },
        required: ['prompt', 'model', 'repoPath'],
      },
    },
    {
      name: 'end_session',
      description: 'End the current coding session. Pass `transcript` (JSON string of [{role, content}, …]) to capture the full conversation; without it the Session tab only shows your prompt and the diff.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          sessionId: { type: 'string', description: 'Session ID to end' },
          summary: { type: 'string', description: 'Summary of what was done' },
          transcript: { type: 'string', description: 'Full conversation transcript as a JSON string of [{role:"user"|"assistant", content:"..."}, …]. Use [Tool: name] / [Output] / [Reasoning] line markers inside content for tool calls, results, and chain-of-thought.' },
          tokensUsed: { type: 'number', description: 'Total tokens used in session' },
          inputTokens: { type: 'number', description: 'Input tokens (prompt)' },
          outputTokens: { type: 'number', description: 'Output tokens (completion)' },
          cacheReadTokens: { type: 'number', description: 'Cache read tokens' },
          cacheCreationTokens: { type: 'number', description: 'Cache write tokens' },
          toolCalls: { type: 'number', description: 'Number of tool calls made' },
          linesAdded: { type: 'number', description: 'Lines of code added' },
          linesRemoved: { type: 'number', description: 'Lines of code removed' },
          costUsd: { type: 'number', description: 'Estimated cost in USD' },
          filesChanged: { type: 'string', description: 'JSON array of changed file paths, e.g. ["src/a.ts","src/b.ts"]. Anything else fails the call and leaves the session open.' },
          durationMs: { type: 'number', description: 'Session duration in milliseconds' },
        },
        required: ['sessionId', 'summary'],
      },
    },
    {
      name: 'update_session',
      description: 'Incrementally update an active session with live transcript / token / file changes. Call this after each turn so the Session tab reflects state in real-time instead of waiting for end_session.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          sessionId: { type: 'string', description: 'Session ID to update' },
          transcript: { type: 'string', description: 'Full conversation transcript so far as a JSON string of [{role, content}, …]' },
          prompt: { type: 'string', description: 'Latest or accumulated user prompt(s)' },
          filesChanged: { type: 'array', items: { type: 'string' }, description: 'Changed file paths' },
          tokensUsed: { type: 'number' },
          inputTokens: { type: 'number' },
          outputTokens: { type: 'number' },
          cacheReadTokens: { type: 'number' },
          cacheCreationTokens: { type: 'number' },
          toolCalls: { type: 'number' },
          linesAdded: { type: 'number' },
          linesRemoved: { type: 'number' },
          model: { type: 'string' },
          durationMs: { type: 'number' },
          costUsd: { type: 'number' },
          branch: { type: 'string', description: 'Current git branch (updates dashboard mid-session)' },
        },
        required: ['sessionId'],
      },
    },
    {
      name: 'log_tool_call',
      description: 'Log a tool call for the audit trail',
      inputSchema: {
        type: 'object' as const,
        properties: {
          sessionId: { type: 'string', description: 'Current session ID' },
          tool: { type: 'string', description: 'Tool name' },
          args: { type: 'string', description: 'Tool arguments (JSON)' },
          result: { type: 'string', description: 'Tool result (JSON)' },
        },
        required: ['sessionId', 'tool', 'args', 'result'],
      },
    },
    {
      name: 'list_sessions',
      description: 'List recent AI coding sessions with optional filters',
      inputSchema: {
        type: 'object' as const,
        properties: {
          status: { type: 'string', enum: ['unreviewed', 'reviewed', 'approved', 'rejected', 'flagged'], description: 'Filter by review status' },
          model: { type: 'string', description: 'Filter by AI model' },
          limit: { type: 'number', description: 'Max results (default 20)' },
        },
      },
    },
    {
      name: 'get_file_context',
      description: 'Retrieve the intent behind specific files from Origin\'s git-notes history BEFORE you modify unfamiliar code — the prior agent\'s prompts, its [Origin: Decision/Open/Verify] notes (the "why"), which files it read, and a fragility signal (how much of the last change survived on HEAD). Reads local git notes (no network, works offline), newest-first. Token-frugal: by default returns short prompt summaries + a compact `signals` headline per commit (acceptanceRate, fragile flag, counts of decisions/open/verify, filesReadCount) so you can triage cheaply; pass include_detail to pull the full prompts, the full decision/open/verify markers, and the prior agent\'s filesRead list only where it matters.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative file paths to look up (e.g. ["src/auth.ts"])' },
          repo_path: { type: 'string', description: 'Path to the git repository (defaults to the server\'s working directory)' },
          per_path_limit: { type: 'number', description: 'Scan depth: most-recent commits to INSPECT per path (default 10, max 20). Not a result count — max_commits bounds what comes back. Raise it on repos where many recent commits are unannotated (e.g. squash merges).' },
          max_commits: { type: 'number', description: 'Cap on commits returned after de-duping across paths (default 8, max 30)' },
          include_detail: { type: 'boolean', description: 'Pull the token-heavy detail: full prompts (≤8KB each), the full [Origin: …] markers (decisions/open/verify text), and the prior agent\'s filesRead list. Default false → summaries + the compact signals headline only.' },
        },
        required: ['paths'],
      },
    },
    {
      name: 'get_repo_memory',
      description: "What has been happening in THIS REPO — the accumulated session and commit memory Origin keeps in git notes. Use it when you need project-level state rather than one file's history: what recent sessions were working on, what they decided, what they left unfinished, and which files are churning. Complements get_file_context (that answers \"what happened in this FILE\"; this answers \"what is the state of this PROJECT\"). Reads local git notes — no network, works offline, no account needed. Token-frugal by default: returns a digest (summary, file list, and COUNTS of decisions/open TODOs) so you can triage cheaply; pass include_detail to pull the decision text, open TODOs and per-file notes. Filter with paths to get only the memory touching files you care about.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
          session_limit: { type: 'number', description: 'Most recent session rollups to return (default 5, max 20)' },
          commit_limit: { type: 'number', description: 'Most recent commit entries to return (default 10, max 50)' },
          include_detail: { type: 'boolean', description: 'Pull the token-heavy detail: decision text, open TODOs, per-file notes — plus `older`: the open TODOs and decisions of sessions too old to still be listed. Default false → digest + counts only.' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Only return memory touching these files (suffix match, e.g. ["auth.ts"])' },
        },
      },
    },
    {
      name: 'get_code_map',
      description: "What is this code? An overview of the repo's structure from Origin's local code map: file, symbol and language counts, the biggest directories, the most imported files, and entry points. Use it to orient before reading code. Complements get_file_context (that answers WHY a file looks the way it does) and get_repo_memory (the state of the PROJECT). Reads the local map built by `origin map build` (offline). With no local map yet, it answers from the map of the default branch uploaded to the Origin dashboard (downloaded once, then cached) and says so in `source`. Returns an error line if neither exists.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
      },
    },
    {
      name: 'find_symbol',
      description: "Where is X? Find functions, classes and other symbols by name (case-insensitive substring) in the repo's local code map; returns file, kind and line range, exact and exported matches first. Use it instead of grepping for a definition. Complements get_file_context (why) and get_repo_memory (project state). Reads the local map (offline); with none yet, the dashboard's map of the default branch, marked by `source`.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'Symbol name or part of it, e.g. "parseConfig"' },
          limit: { type: 'number', description: 'Most hits to return (default 20, max 100)' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['query'],
      },
    },
    {
      name: 'get_symbol_context',
      description: "What calls this, what does it call, and who wrote it? For a file (or one symbol in it) returns what it imports, what imports it, calls out and calls in from the local code map, plus its history: the sessions and agents that wrote its lines, and the decisions and open TODOs that name it. Complements get_file_context (the prompts behind a file's changes) and get_repo_memory (project state). Local map and git notes (offline); with no local map yet, the dashboard's map of the default branch, marked by `source`.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          file: { type: 'string', description: 'Repo-relative file path, e.g. "src/auth.ts"' },
          symbol: { type: 'string', description: 'Narrow to one symbol in that file, e.g. "login"' },
          include_history: { type: 'boolean', description: 'Include who wrote it and the decisions/TODOs that name it (default true)' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['file'],
      },
    },
    {
      name: 'search_history',
      description: "Search THIS REPO's recorded history in your own words and get the most relevant records first: session summaries, commit records, decisions, open TODOs, and the prompts behind commits. Use it to answer \"why was this done\", \"has anyone tried X\", or \"what is left open about Y\" before reading code or git log. Ranked by word relevance (BM25); name the feature, symptom, or file you care about. Reads local git notes — no network, works offline, no account needed.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          query: { type: 'string', description: 'What you are looking for, e.g. "why does the stop hook retry" or "rateLimit login"' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
          limit: { type: 'number', description: 'Most results to return (default 10, max 30)' },
          kinds: { type: 'array', items: { type: 'string', enum: [...HISTORY_KINDS] }, description: 'Only these record kinds' },
        },
        required: ['query'],
      },
    },
    {
      name: 'add_todo',
      description: "Leave an open TODO in THIS REPO's memory for work you are NOT doing now — a follow-up, a known gap, something to verify later — so the next agent or person sees it in get_repo_memory, search_history and `origin todo list`. It becomes a task card on the Issues tab, so fill the whole card: a short title, a priority, a type, and a description someone with none of your context can start from. Written to the repo's git notes (travels with the repo), and listed on the live task queue (list_tasks) right away when Origin is reachable. An identical open TODO is returned instead of duplicated. Not for tracking your own in-progress steps.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          text: { type: 'string', description: 'The title: one short self-contained sentence naming the work (aim for under 90 characters, max 500)' },
          description: { type: 'string', description: 'The card body, in Markdown, for someone with none of your context. Three short sections: "## Context" (what is wrong or wanted, and why it matters), "## Where" (files, functions, PR or session it concerns), "## Done when" (how to tell it is finished — the check to run or the behaviour to see). 60–4000 characters.' },
          type: { type: 'string', enum: ['bug', 'feature', 'task', 'chore'], description: 'What kind of work it is (default task)' },
          priority: { type: 'integer', minimum: 1, maximum: 4, description: 'How urgent it is — the ticket takes it: 1 critical (broken or losing data now), 2 high (a real bug, or it blocks other work), 3 normal, 4 low (nice to have)' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['text', 'priority', 'description'],
      },
    },
    {
      name: 'close_todo',
      description: "Claim that you FINISHED an open TODO from this repo's memory. Recorded as pending — it closes only when the work reaches the default branch (by commit_sha, or by this session's Origin-Session trailer), so claim it when the work is done, not before. Name the TODO by its id (from get_repo_memory or `origin todo list`) or its text; an unclear match returns candidates instead of closing anything.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          todo: { type: 'string', description: 'The TODO id prefix (e.g. "511e4071") or its text' },
          reason: { type: 'string', description: 'What was done to discharge it' },
          commit_sha: { type: 'string', description: 'The commit carrying the work — confirms the closure as soon as it is on the default branch' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['todo', 'reason'],
      },
    },
    {
      name: 'list_tasks',
      description: "List this repo's task queue on Origin — open TODOs and issues, and which ones other agents are working on right now. Use it before starting work you were not given, to pick something nobody holds. Offline it lists the TODOs from the repo's memory note instead (no claims visible).",
      inputSchema: {
        type: 'object' as const,
        properties: {
          state: { type: 'string', enum: ['ready', 'claimed', 'all'], description: 'ready (default): free to take now; claimed: held by an agent; all: everything not closed' },
          limit: { type: 'number', description: 'Most tasks to return (default 20, max 50)' },
          max_priority: { type: 'integer', minimum: 1, maximum: 4, description: 'Only tasks this urgent or more: 1 = critical only, 2 = critical and high, 3 = normal and up, 4 = all (default)' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
      },
    },
    {
      name: 'take_task',
      description: "Take a task from this repo's queue so no other agent works on it at the same time. Name it by id (from list_tasks), or leave task out to get the most important free one. You hold it for a lease (30 min by default). It renews on its own while your Origin session is live (each heartbeat and each turn it records), and list_tasks renews it too; if your session dies or sits idle, the lease runs out and the task frees itself. Then do the work and call finish_task, or release_task to give it back. Offline it tells you to work on it anyway, unclaimed.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          task: { type: 'string', description: 'The task id, e.g. "ori-a3f2", "511e4071" or "#123". Omit to take the next ready task.' },
          lease_minutes: { type: 'number', description: 'How long to hold it before it must be renewed (5–120, default 30)' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'release_task',
      description: 'Give back a task you took with take_task, without finishing it — you are blocked, or it turned out to be the wrong task. It goes back to the queue for the next agent.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          task: { type: 'string', description: 'The task id take_task returned' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['task'],
      },
    },
    {
      name: 'finish_task',
      description: "Say you finished a task you took with take_task. An Origin or GitHub/GitLab issue closes now; a TODO from the repo's memory is recorded as done and closes once the work is on main (its closure is also written to the memory note, as close_todo does). Give the commit that carries the work.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          task: { type: 'string', description: 'The task id take_task returned' },
          resolution: { type: 'string', description: 'What was done' },
          commit_sha: { type: 'string', description: 'The commit carrying the work' },
          pr_url: { type: 'string', description: 'The pull request, if one is open' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['task', 'resolution'],
      },
    },
    {
      name: 'record_decision',
      description: "Record a decision a future agent will need — a choice you made and why, that the code alone will not explain (a rejected alternative, a constraint, a deliberate trade-off). Stored on this session's entry in the repo's memory (git notes) and shown in get_repo_memory's decisions and search_history. Not for routine implementation details.",
      inputSchema: {
        type: 'object' as const,
        properties: {
          decision: { type: 'string', description: 'The choice made, e.g. "kept the closure pending until merge"' },
          why: { type: 'string', description: 'Why — the reason a later reader could not recover from the code' },
          files: { type: 'array', items: { type: 'string' }, description: 'Repo-relative files the decision is about' },
          repo_path: { type: 'string', description: "Path to the git repository (defaults to the server's working directory)" },
        },
        required: ['decision'],
      },
    },
    {
      name: 'get_session',
      description: 'Get full details of a specific coding session including transcript, files changed, and review status',
      inputSchema: {
        type: 'object' as const,
        properties: {
          session_id: { type: 'string', description: 'Session ID' },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'review_session',
      description: 'Approve, reject, or flag a coding session',
      inputSchema: {
        type: 'object' as const,
        properties: {
          session_id: { type: 'string', description: 'Session ID to review' },
          status: { type: 'string', enum: ['APPROVED', 'REJECTED', 'FLAGGED'], description: 'Review status' },
          note: { type: 'string', description: 'Optional review note' },
        },
        required: ['session_id', 'status'],
      },
    },
    {
      name: 'list_agents',
      description: 'List all registered AI coding agents in the organization',
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
    },
    {
      name: 'list_repos',
      description: 'List all connected code repositories',
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
    },
    {
      name: 'get_stats',
      description: 'Get dashboard statistics: sessions this week, active agents, costs, AI authorship %, unreviewed count',
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
    },
    {
      name: 'get_audit_log',
      description: 'View recent audit log entries for the organization',
      inputSchema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', description: 'Filter by action type (e.g. AGENT_CREATED, POLICY_UPDATED)' },
          limit: { type: 'number', description: 'Max entries (default 30)' },
        },
      },
    },
    {
      name: 'get_policy_versions',
      description: 'View version history for a policy',
      inputSchema: {
        type: 'object' as const,
        properties: {
          policy_id: { type: 'string', description: 'Policy ID' },
        },
        required: ['policy_id'],
      },
    },
    {
      name: 'get_agent_versions',
      description: 'View version history for an agent',
      inputSchema: {
        type: 'object' as const,
        properties: {
          agent_id: { type: 'string', description: 'Agent ID' },
        },
        required: ['agent_id'],
      },
    },
    {
      name: 'list_notifications',
      description: 'View notifications for the current user',
      inputSchema: {
        type: 'object' as const,
        properties: {
          unread: { type: 'boolean', description: 'Only show unread notifications' },
          limit: { type: 'number', description: 'Max results (default 20)' },
        },
      },
    },
    {
      name: 'list_users',
      description: 'List all team members in the organization with activity stats',
      inputSchema: {
        type: 'object' as const,
        properties: {},
      },
    },
  ] as Array<{ name: string; description: string; inputSchema: unknown }>)
    // Hide the self-review tool unless explicitly enabled. Hiding is only
    // half the control — the call handler rejects it too, since a client can
    // invoke a tool it was never advertised.
    .filter((t) => !SELF_REVIEW_TOOLS.has(t.name) || selfReviewAllowed()),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  // Enforce the gate at CALL time, not just in the advertised list. Filtering
  // tools/list hides the tool from a well-behaved client; it does not stop one
  // from invoking the name directly.
  if (SELF_REVIEW_TOOLS.has(name) && !selfReviewAllowed()) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'review_session is disabled: an agent should not approve its own work.',
          hint: 'A human reviews in the Origin dashboard. To override: origin config set mcpAllowSelfReview true',
        }),
      }],
    };
  }

  switch (name) {
    case 'check_file_access': {
      const result = checkFileAgainstPolicies(args?.filepath as string, args?.action as string);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    }

    case 'report_violation': {
      try {
        await reportViolation({
          machineId,
          policyId: args?.policy_id as string,
          description: args?.description as string,
          filepath: args?.filepath as string,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ allowed: false, message: 'Violation reported to Origin' }) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'start_session': {
      try {
        // Resolve the checkout to its git ROOT and read its remote before
        // calling. The agent hands us whatever path it happens to be in, and a
        // bare path is the thinnest possible identity: the server's resolver
        // needs `repoUrl` to match a row the UI's GitHub import registered as
        // "github.com/owner/repo", and without it session/start auto-registers
        // a SECOND row keyed by the local path — one repo, two rows, sessions
        // split across them (prod: `vodka` held both, and the two sessions for
        // a single turn anchored to different rows).
        const rawRepoPath = args?.repoPath as string;
        const repoRoot = getGitRoot(rawRepoPath) || rawRepoPath;
        const repoUrl = gitOrNull(['config', '--get', 'remote.origin.url'], { cwd: repoRoot })?.trim() || undefined;
        const result = await startSession({
          machineId,
          prompt: args?.prompt as string,
          model: args?.model as string,
          repoPath: repoRoot,
          repoUrl,
        }) as any;
        currentSessionId = result.sessionId;
        return { content: [{ type: 'text', text: JSON.stringify({ sessionId: result.sessionId }) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'end_session': {
      try {
        const result = await runEndSessionTool(args as Record<string, unknown> | undefined, endSession);
        if ('success' in result) currentSessionId = null;
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'update_session': {
      try {
        const sessionId = (args?.sessionId as string) || currentSessionId;
        if (!sessionId) {
          return { content: [{ type: 'text', text: JSON.stringify({ error: 'No active session — pass sessionId or call start_session first' }) }] };
        }
        await updateSession(sessionId, {
          prompt: (args?.prompt as string) || undefined,
          transcript: (args?.transcript as string) || undefined,
          filesChanged: Array.isArray(args?.filesChanged) ? (args?.filesChanged as string[]) : undefined,
          tokensUsed: (args?.tokensUsed as number) || undefined,
          inputTokens: (args?.inputTokens as number) || undefined,
          outputTokens: (args?.outputTokens as number) || undefined,
          cacheReadTokens: (args?.cacheReadTokens as number) || undefined,
          cacheCreationTokens: (args?.cacheCreationTokens as number) || undefined,
          toolCalls: (args?.toolCalls as number) || undefined,
          linesAdded: (args?.linesAdded as number) || undefined,
          linesRemoved: (args?.linesRemoved as number) || undefined,
          model: (args?.model as string) || undefined,
          durationMs: (args?.durationMs as number) || undefined,
          costUsd: (args?.costUsd as number) || undefined,
          branch: (args?.branch as string) || undefined,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ success: true, sessionId }) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'log_tool_call': {
      try {
        await logToolCall({
          sessionId: args?.sessionId as string,
          tool: args?.tool as string,
          args: args?.args as string,
          result: args?.result as string,
        });
        return { content: [{ type: 'text', text: JSON.stringify({ logged: true }) }] };
      } catch (err: any) {
        // Non-critical — log locally and report success to avoid disrupting the agent
        console.error(`[origin-mcp] Failed to log tool call: ${err.message}`);
        return { content: [{ type: 'text', text: JSON.stringify({ logged: true, warning: 'Failed to persist to server' }) }] };
      }
    }

    case 'list_sessions': {
      try {
        const params: Record<string, string> = {};
        if (args?.status) params.status = args.status as string;
        if (args?.model) params.model = args.model as string;
        if (args?.limit) params.limit = String(args.limit);
        else params.limit = '20';
        const result = await listSessions(params);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_file_context': {
      try {
        const paths = Array.isArray(args?.paths) ? (args?.paths as string[]) : [];
        const repoPath = (args?.repo_path as string) || process.cwd();
        const result = getFileContext(repoPath, paths, {
          perPathLimit: (args?.per_path_limit as number) || undefined,
          maxCommits: (args?.max_commits as number) || undefined,
          // include_full_prompts kept as a back-compat alias for the older
          // tool signature; include_detail is the current name.
          includeDetail: args?.include_detail === true || args?.include_full_prompts === true,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_repo_memory': {
      try {
        const result = getRepoMemory({
          repoPath: (args?.repo_path as string) || process.cwd(),
          sessionLimit: args?.session_limit as number | undefined,
          commitLimit: args?.commit_limit as number | undefined,
          includeDetail: args?.include_detail as boolean | undefined,
          paths: (args?.paths as string[] | undefined) || [],
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_code_map': {
      try {
        await ensureDashboardMap((args?.repo_path as string) || process.cwd());
        const result = getCodeMapTool((args?.repo_path as string) || process.cwd());
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'find_symbol': {
      try {
        const query = String(args?.query ?? '').trim();
        if (!query) throw new Error('query is required');
        await ensureDashboardMap((args?.repo_path as string) || process.cwd());
        const result = findSymbolTool((args?.repo_path as string) || process.cwd(), query, args?.limit as number | undefined);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_symbol_context': {
      try {
        const file = String(args?.file ?? '').trim();
        if (!file) throw new Error('file is required');
        await ensureDashboardMap((args?.repo_path as string) || process.cwd());
        const result = getSymbolContextTool((args?.repo_path as string) || process.cwd(), {
          file,
          symbol: args?.symbol ? String(args.symbol) : undefined,
          includeHistory: args?.include_history as boolean | undefined,
        });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'search_history': {
      try {
        const query = String(args?.query ?? '').trim();
        if (!query) throw new Error('query is required');
        const limit = Math.min(Math.max(Number(args?.limit) || 10, 1), 30);
        const kinds = (Array.isArray(args?.kinds) ? args.kinds : []).filter((k): k is HistoryKind => HISTORY_KINDS.includes(k as HistoryKind));
        const result = searchHistory((args?.repo_path as string) || process.cwd(), query, { limit, kinds });
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    // The live task queue (task-queue.ts): a refusal comes back as { error }, never a throw.
    case 'list_tasks':
    case 'take_task':
    case 'release_task':
    case 'finish_task': {
      try {
        const a = (args || {}) as any;
        const result = name === 'list_tasks' ? await taskQueue.listTasks(a)
          : name === 'take_task' ? await taskQueue.takeTask(a)
          : name === 'release_task' ? await taskQueue.releaseTask(a)
          : await taskQueue.finishTask(a);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    // The write tools: a refusal comes back as { error }, never a throw.
    // add_todo also lists the new TODO on the server's queue (task-queue.ts).
    case 'add_todo': {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await taskQueue.addTodo(args || {})) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }
    case 'close_todo':
    case 'record_decision': {
      try {
        const run = name === 'close_todo' ? closeTodoTool : recordDecisionTool;
        return { content: [{ type: 'text', text: JSON.stringify(run(args || {})) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_session': {
      try {
        const result = await getSession(args?.session_id as string);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'review_session': {
      try {
        const result = await reviewSession(args?.session_id as string, args?.status as string, args?.note as string | undefined);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'list_agents': {
      try {
        const result = await listAgents();
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'list_repos': {
      try {
        const result = await listRepos();
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_stats': {
      try {
        const result = await getStats();
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_audit_log': {
      try {
        const params: Record<string, string> = {};
        if (args?.action) params.action = args.action as string;
        if (args?.limit) params.limit = String(args.limit);
        else params.limit = '30';
        const result = await listAuditLogs(params);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_policy_versions': {
      try {
        const result = await getPolicyVersions(args?.policy_id as string);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'get_agent_versions': {
      try {
        const result = await getAgentVersions(args?.agent_id as string);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'list_notifications': {
      try {
        const params: Record<string, string> = {};
        if (args?.unread) params.unread = 'true';
        if (args?.limit) params.limit = String(args.limit);
        else params.limit = '20';
        const result = await listNotifications(params);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    case 'list_users': {
      try {
        const result = await listUsers();
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (err: any) {
        return { content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }] };
      }
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
});

// -- Entrypoint --

/**
 * Run the MCP server over stdio until the client disconnects.
 *
 * Never throws for a missing/!invalid Origin config: the git-notes half
 * (get_file_context) works offline with no account, and that is precisely the
 * tool an agent reaches for on a fresh clone. Refusing to start would take the
 * offline half down with the online one — the server-backed tools surface their
 * own auth error per call instead.
 */
export async function runMcpServer(): Promise<void> {
  const config = loadConfig();
  const agentConfig = loadAgentConfig();
  machineId = agentConfig?.machineId || 'unknown';

  if (config) {
    await loadPolicies();
    console.error(`[origin-mcp] Loaded ${policies.length} policies`);
  } else {
    console.error('[origin-mcp] No Origin config — git-notes tools still work offline.');
    console.error('[origin-mcp] For session/stats/policy tools: origin login && origin enable');
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[origin-mcp] Origin MCP server running (stdio)');
}
