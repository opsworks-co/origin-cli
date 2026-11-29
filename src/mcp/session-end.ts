// The MCP `end_session` tool, minus the server plumbing: turn the agent's
// arguments into the POST /api/mcp/session/end body.
//
// `filesChanged` is declared to agents as a JSON STRING ('["a.py","b.py"]')
// and that external shape stays. It used to be forwarded verbatim, and the
// API — which takes an array — stored [] for it, so a session ended through
// MCP lost its whole file list without a word. It is parsed here, and a value
// that is not a JSON array of paths fails the tool call instead of ending the
// session with an empty list.
import { endSession as apiEndSession } from './api.js';

export type EndSessionBody = Parameters<typeof apiEndSession>[0];

const FILES_CHANGED_HINT = 'filesChanged must be a JSON array of file paths, e.g. ["src/a.ts","src/b.ts"]';

/** Parse the tool's `filesChanged` argument; undefined when the agent left it out. Throws on a bad value. */
export function parseEndSessionFilesChanged(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  let parsed: unknown = v;
  if (typeof v === 'string') {
    try {
      parsed = JSON.parse(v);
    } catch {
      throw new Error(`${FILES_CHANGED_HINT}; got invalid JSON`);
    }
  }
  if (!Array.isArray(parsed)) throw new Error(`${FILES_CHANGED_HINT}; got ${typeof v === 'string' ? 'JSON ' : ''}${parsed === null ? 'null' : typeof parsed}`);
  if (!parsed.every((f) => typeof f === 'string')) throw new Error(`${FILES_CHANGED_HINT}; every entry must be a string`);
  return parsed as string[];
}

/** The request body for the agent's end_session arguments. Throws on a bad `filesChanged`. */
export function buildEndSessionBody(args: Record<string, unknown> | undefined): EndSessionBody {
  const filesChanged = parseEndSessionFilesChanged(args?.filesChanged);
  return {
    sessionId: args?.sessionId as string,
    summary: args?.summary as string,
    tokensUsed: (args?.tokensUsed as number) || 0,
    toolCalls: (args?.toolCalls as number) || 0,
    linesAdded: (args?.linesAdded as number) || undefined,
    linesRemoved: (args?.linesRemoved as number) || undefined,
    costUsd: (args?.costUsd as number) || undefined,
    filesChanged,
    durationMs: (args?.durationMs as number) || undefined,
    transcript: (args?.transcript as string) || undefined,
    inputTokens: (args?.inputTokens as number) || undefined,
    outputTokens: (args?.outputTokens as number) || undefined,
    cacheReadTokens: (args?.cacheReadTokens as number) || undefined,
    cacheCreationTokens: (args?.cacheCreationTokens as number) || undefined,
  };
}

/**
 * Run end_session: build the body, then send it. A bad argument is reported
 * back to the agent and nothing is sent, so the session stays open for a
 * corrected call.
 */
export async function runEndSessionTool(
  args: Record<string, unknown> | undefined,
  endSession: (body: EndSessionBody) => Promise<unknown> = apiEndSession,
): Promise<{ success: true } | { error: string }> {
  let body: EndSessionBody;
  try {
    body = buildEndSessionBody(args);
  } catch (err: any) {
    return { error: err.message };
  }
  await endSession(body);
  return { success: true };
}
