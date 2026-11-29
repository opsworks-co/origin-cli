// Quality gate for agent-created TODOs.
//
// Two sources feed a session's `openTodos`, which the server turns into an
// "agent TODO" issue on the Issues tab (apps/api/src/services/repo-memory.ts):
//
//   1. Prompt-mined items  (extractTodosFromPrompts)
//   2. [Origin: Open] markers the agent emits inline about its own work
//
// Both occasionally produce a task that reads as noise to anyone who was not in
// the conversation — an agent echoing a vague instruction ("fix that - it
// should give agents to choose from", a real issue, 8a364f3b), a bare
// pronoun-subject sentence, a one-liner with no concrete subject, or a question
// posed back to the user. An issue the next person opens has none of that
// context, so a deictic task is a task nobody can act on.
//
// isActionableTodo is the shared gate. It is DELIBERATELY conservative: a
// genuine TODO wrongly dropped is invisible to the next agent, while a junk one
// that slips through is merely noise a later pass can still catch. So it only
// rejects shapes that a self-contained work item never takes. It mirrors the
// spirit of isPlaceholderMarker / marker-repair's judgeMarker (which catch
// template echoes and parser fragments) — this catches the content-level junk
// those don't: items that are grammatical but refer to nothing.

export type TodoRejectReason =
  | 'too-short'          // not enough to act on
  | 'deictic-object'     // "fix that", "handle this" — object is a bare pronoun
  | 'pronoun-subject'    // "it should …", "this needs …" — subject refers to nothing
  | 'question';          // a question to the user, not a task

// Work verbs an agent reaches for, then points at nothing concrete:
// "fix that", "handle this", "sort it out", "look into those", "make it work".
const VERB = String.raw`(?:fix|do|change|update|handle|redo|address|sort|look|try|make|get|finish|complete|review|check|resolve|solve|tweak|adjust|revisit|revise|clean|refactor|improve)`;
// An optional phrasal particle between the verb and its object ("look into",
// "sort out", "clean up").
const PARTICLE = String.raw`(?:\s+(?:up|out|into|at|over|off|through|on))?`;

// "that/this/these/those" are junk only as bare demonstratives — followed by a
// particle, punctuation, or the end. Followed by a noun they are determiners of
// real work ("fix that bug in parseDate") and stay.
const DEICTIC_DEMONSTRATIVE = new RegExp(
  String.raw`^${VERB}${PARTICLE}\s+(?:all\s+)?(?:that|this|these|those)(?:\s+(?:out|up|over|off|away|again))*(?:\s*$|\s*[-–—:.,;!?])`,
  'i',
);
// "it/them" can only ever be pronouns, so a verb that takes one as its object
// points at nothing nameable ("make it work", "sort it out", "review it").
const DEICTIC_PRONOUN = new RegExp(String.raw`^${VERB}${PARTICLE}\s+(?:it|them)\b`, 'i');

// A demonstrative/pronoun subject followed straight by a modal: the sentence
// describes what some unnamed thing should do. "it should give agents to
// choose from", "this needs a rewrite". Restricted to singular/neuter deictics
// — "we need to migrate X" and "they should record replies" name real work and
// are how an agent legitimately writes an Open marker, so they stay.
const PRONOUN_SUBJECT =
  /^(?:it|this|that|these|those|them)\s+(?:should|shall|must|needs?(?:\s+to)?|has\s+to|have\s+to|will|would|can|could|ought)\b/i;

// A leading priority tag an agent may put at the head of an Open item —
// "P2 fix the retry loop", "[P1] …", "P3: …". Mirrors todoPriority in the
// server's repo-memory.ts. Stripped before judging so a tagged-but-vague item
// ("P2 fix that") is still caught — the tag must not become a shield.
const PRIORITY_TAG = /^\[?P[1-4]\]?(?:\s*[:—–-]\s*|\s+)/i;

// At least this many whitespace-separated tokens. "fix that" (2) and "try
// again" (2) carry nothing; "Fix the flaky upload test" (5) and "Remove dead
// code" (3) do. Three is the floor a terse-but-real item clears.
const MIN_WORDS = 3;

/**
 * True when a TODO is specific enough to become an issue someone else can act
 * on. The gate for both prompt-mined TODOs and [Origin: Open] markers.
 */
export function isActionableTodo(text: string | null | undefined): boolean {
  return rejectReason(text) === null;
}

/** Why a TODO was rejected, or null when it is actionable. Exposed for tests. */
export function rejectReason(text: string | null | undefined): TodoRejectReason | null {
  // Judge the task itself, not an optional "P2"/"[P1]"/"P3:" priority prefix.
  const s = (text ?? '').trim().replace(PRIORITY_TAG, '').trim();
  if (s.split(/\s+/).filter(Boolean).length < MIN_WORDS) return 'too-short';
  // A question is a thing to ask the user, not a unit of work to track.
  if (/\?\s*$/.test(s)) return 'question';
  if (DEICTIC_DEMONSTRATIVE.test(s) || DEICTIC_PRONOUN.test(s)) return 'deictic-object';
  if (PRONOUN_SUBJECT.test(s)) return 'pronoun-subject';
  return null;
}

/** Keep only the actionable TODOs, order preserved. */
export function filterActionableTodos(todos: readonly string[]): string[] {
  return todos.filter((t) => isActionableTodo(t));
}
