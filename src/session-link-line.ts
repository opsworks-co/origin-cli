// "Review it by prompt: <link>" — one line in the terminal when an agent's
// turn leaves work behind.
//
// The dashboard only pulls someone back if they already have its tab open.
// The CLI is on their machine and runs at the end of every turn, so it can
// say where the work just done can be read: the session page, where the diff
// is grouped by the prompt that wrote it.
//
// When it speaks (so it stays a signal, not a banner):
//   - the first turn of a session that changed files, once;
//   - every turn that made a commit — work that is ready to review.
// A turn that only talked says nothing.
//
// Which agents get it — only the ones whose stop hook has a documented way to
// show the USER a message that the model never receives:
//   - claude-code: Stop's `systemMessage` is shown to the user.
//   - codex: Stop "supports common output fields"; `systemMessage` is
//     "surfaced as a warning in the UI or event stream".
//   - gemini (AfterAgent): `systemMessage` is "displayed immediately to the
//     user in the terminal"; nothing is retried without `decision: "deny"`.
// And the ones that do not, checked 2026-11-18, which stay silent:
//   - cursor: `stop` accepts only `followup_message`, which is submitted to
//     the model as the next prompt — it would start a new turn.
//   - antigravity: Stop "expects an empty JSON object {}" (docs embedded in
//     the binary); any other byte risks the protocol.
//   - copilot: agentStop reads only a block decision; sessionEnd output is
//     ignored.
// A hook's stdout is a protocol, not a console: an agent is added here only
// with its contract in hand.
//
// Off with `origin config set sessionLink false`.

export interface SessionLinkInput {
  agentSlug: string | undefined;
  /** config.sessionLink; undefined means on. */
  enabled: boolean | undefined;
  /** The CLI talks to a server, so the session page exists. */
  connected: boolean;
  sessionId: string | null | undefined;
  /** A session id minted locally that the server does not know yet. */
  provisional: boolean;
  apiUrl: string | null | undefined;
  /** Files this turn changed. */
  filesChanged: number;
  headBefore: string | null | undefined;
  headAfter: string | null | undefined;
  branch: string | null | undefined;
  /** The once-per-session line was already printed for this session. */
  alreadyShown: boolean;
}

export interface SessionLinkOutput {
  /** The line as the user reads it. */
  text: string;
  /** What the hook writes to stdout. */
  payload: string;
  /** Set state.sessionLinkShown so the plain-edit line is not repeated. */
  markShown: boolean;
}

/** The dashboard address for a session, from the CLI's server URL. */
export function sessionPageUrl(apiUrl: string | null | undefined, sessionId: string): string {
  const base = (apiUrl || 'https://getorigin.io').replace(/\/+$/, '').replace(/\/api$/, '');
  return `${base}/sessions/${sessionId}`;
}

/** Agents whose stop hook shows a `systemMessage` to the user and not to the model. */
export const SESSION_LINK_AGENTS: ReadonlySet<string> = new Set(['claude-code', 'codex', 'gemini']);

export function sessionLinkLine(i: SessionLinkInput): SessionLinkOutput | null {
  if (!i.agentSlug || !SESSION_LINK_AGENTS.has(i.agentSlug)) return null;
  if (i.enabled === false || !i.connected) return null;
  if (!i.sessionId || i.provisional) return null;

  const committed = !!i.headBefore && !!i.headAfter && i.headBefore !== i.headAfter;
  const edited = i.filesChanged > 0;
  if (!committed && !(edited && !i.alreadyShown)) return null;

  const url = sessionPageUrl(i.apiUrl, i.sessionId);
  const onBranch = i.branch && i.branch !== 'HEAD' ? ` on ${i.branch}` : '';
  const what = committed
    ? `committed ${i.headAfter!.slice(0, 7)}${onBranch}`
    : `${i.filesChanged} file${i.filesChanged === 1 ? '' : 's'} changed`;
  const text = `Origin: ${what}. Review it by prompt: ${url}`;
  return { text, payload: JSON.stringify({ systemMessage: text }), markShown: true };
}
