import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { extractTodosFromPrompts } from './handoff.js';
import {
  readAllSessionMemory, readArchivedMemory, readManualTodos, readTodoClosures, recordManualTodos, recordTodoClosures,
  sortByDateAsc, todoClosureKey, todoDisplayId, type TodoClosure,
} from './memory.js';
import { samePath } from './paths.js';
import { parseOriginMarkers } from './origin-markers.js';

// ─── Types ─────────────────────────────────────────────────────────────────

export interface TodoItem {
  id: string;               // Short unique ID (first 8 chars of hash)
  text: string;             // The TODO text
  sessionId: string;        // Originating session
  repoPath: string;         // Repo where it was created
  branch: string | null;
  createdAt: string;        // ISO timestamp
  status: 'open' | 'done';
  doneAt?: string;
  // `memory`: read from the repo's memory notes rather than the local store.
  source: 'prompt' | 'transcript' | 'manual' | 'memory';
  /**
   * A session has said this is done, but its work has not reached the default
   * branch yet. Still OPEN — an unmerged fix is a claim, not an outcome — and
   * shown as such so the list says why it is about to disappear.
   */
  pending?: { reason: string; sessionId?: string; at: string };
}

export interface TodoStore {
  version: 1;
  items: TodoItem[];
}

const TODO_FILE = 'origin-todos.json';

// ─── Paths ─────────────────────────────────────────────────────────────────

function getTodoPath(): string {
  return path.join(os.homedir(), '.origin', TODO_FILE);
}

// ─── Load / Save ───────────────────────────────────────────────────────────

export function loadTodos(): TodoStore {
  const p = getTodoPath();
  try {
    if (!fs.existsSync(p)) return { version: 1, items: [] };
    const raw = fs.readFileSync(p, 'utf-8');
    const data = JSON.parse(raw);
    if (data.version === 1 && Array.isArray(data.items)) return data;
    return { version: 1, items: [] };
  } catch {
    return { version: 1, items: [] };
  }
}

function saveTodos(store: TodoStore): void {
  const dir = path.dirname(getTodoPath());
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getTodoPath(), JSON.stringify(store, null, 2), 'utf-8');
}

// ─── Operations ────────────────────────────────────────────────────────────

// Keyed on text + session so the SAME leftover reaches the same id whichever
// way it arrives — mined into the local store at session end, or read back out
// of the repo's memory notes — and a `done` recorded against one hides the other.
//
// The implementation lives in memory.ts (todoDisplayId) because the injected
// context prints these ids and cannot import todo.ts without a cycle. It kept
// its hashing exactly, so ids recorded by older builds still resolve.
//
// Was `require('crypto')`. This package is ESM (`"type": "module"`), where
// `require` is not defined, so every call threw and the store was never
// written: `origin todo list` said "No open TODOs" on a machine whose repos had
// recorded dozens, and the failure hid inside session end's best-effort catch.
const generateId = todoDisplayId;

/**
 * The open TODOs recorded in this repo's memory notes (`refs/notes/origin-memory`).
 *
 * Session end writes each session's leftovers — mined from its prompts plus
 * its `[Origin: Open]` markers — into the repo's memory rollup, and that rollup
 * is what the injected context, `origin context memory`, the get_repo_memory
 * tool and the Memory tab all read. `origin todo list` read only the local
 * store, which the same extractor fed through a call that never succeeded (see
 * generateId), so the command reported nothing against a record everything
 * else could see. The notes are the durable copy — they travel with the repo
 * and survive a reinstall — so they are the source here; the local store adds
 * what a person typed and remembers which of these were closed.
 *
 * Newest session first: the most recent leftover is the one to pick up. The
 * same sentence carried by several sessions (a long-running item every session
 * re-records) appears once, under the session that recorded it last.
 */
export function readMemoryTodos(repoPath: string): TodoItem[] {
  let entries: ReturnType<typeof readAllSessionMemory>;
  try {
    entries = readAllSessionMemory(repoPath);
  } catch {
    return [];
  }
  const items: TodoItem[] = [];
  const closures = new Map<string, TodoClosure>();
  for (const c of readTodoClosures(repoPath)) if (c?.key) closures.set(c.key, c);
  const seen = new Set<string>();
  const newestFirst = sortByDateAsc(entries, (e) => e.endedAt || e.startedAt).reverse();
  for (const entry of newestFirst) {
    for (const raw of entry.openTodos || []) {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const closure = closures.get(todoClosureKey(text));
      // A CONFIRMED closure removes it. A pending one only annotates: the
      // closing session's work is still on a branch, and a branch is not an
      // outcome — see the `state` note on TodoClosure.
      if (closure?.state === 'closed') continue;
      items.push({
        id: generateId(text, entry.sessionId),
        text,
        sessionId: entry.sessionId,
        repoPath,
        branch: entry.branch ?? null,
        createdAt: entry.endedAt || entry.startedAt || new Date().toISOString(),
        status: 'open',
        source: 'memory',
        ...(closure ? { pending: { reason: closure.reason, sessionId: closure.sessionId, at: closure.at } } : {}),
      });
    }
  }
  // …then the ones carried over from sessions that left the note's window.
  // Under the id they were listed with while their session was still there, so
  // an id someone copied from an earlier list still resolves.
  for (const a of readArchivedMemory(repoPath).todos) {
    const text = typeof a?.text === 'string' ? a.text.trim() : '';
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const closure = closures.get(todoClosureKey(text));
    if (closure?.state === 'closed') continue;
    items.push({
      id: generateId(text, a.sessionId),
      text,
      sessionId: a.sessionId,
      repoPath,
      branch: a.branch ?? null,
      createdAt: a.at || new Date().toISOString(),
      status: 'open',
      source: 'memory',
      ...(closure ? { pending: { reason: closure.reason, sessionId: closure.sessionId, at: closure.at } } : {}),
    });
  }
  // …and the ones a person typed. These have no session to be written under, so
  // they sit in the note as their own records — see ManualTodo.
  for (const m of readManualTodos(repoPath)) {
    const text = typeof m?.text === 'string' ? m.text.trim() : '';
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const closure = closures.get(todoClosureKey(text));
    if (closure?.state === 'closed') continue;
    items.push({
      id: m.id || generateId(text, m.sessionId || 'manual'),
      text,
      sessionId: m.sessionId || 'manual',
      repoPath,
      branch: m.branch ?? null,
      createdAt: m.at || new Date().toISOString(),
      status: 'open',
      source: 'manual',
      ...(closure ? { pending: { reason: closure.reason, sessionId: closure.sessionId, at: closure.at } } : {}),
    });
  }
  return items;
}

/**
 * Did this session itself say it closed `item` with `[Origin: Closes]`?
 *
 * The marker was meant for an EARLIER session's leftover, but a session closes
 * its own too: it writes an Open, finishes the work two turns later and says
 * so. The entry then listed both — the item as open and the claim that it was
 * done. Matched by text, or by the id `origin todo` shows for it
 * (todoDisplayId of the text and this session).
 */
export function closedBySameSession(item: string, sessionId: string, closes: readonly string[] | undefined): boolean {
  if (!closes || closes.length === 0) return false;
  const key = todoClosureKey(item);
  const id = todoDisplayId(item, sessionId).toLowerCase();
  return closes.some((c) => {
    const ck = todoClosureKey(c);
    return ck === key || new RegExp(`(^|[^0-9a-f])${id}([^0-9a-f]|$)`).test(ck);
  });
}

// ─── In the agent's context ────────────────────────────────────────────────
//
// `[Origin: Closes] <id>` is how a TODO closes, and the framework tells agents
// to name "the open TODOs listed above". Nothing listed them: the ids were in
// the deterministic memory digest only, which the LLM brief replaces whenever
// one exists, and that digest read live sessions only, not the archive where
// most TODOs sit. So agents finished work and never closed it — this session
// opened b694b1b4 ("Phase 3 …"), built it in #2755, and the orchestrator later
// spent a run finding it done (2026-10-29). These two blocks put the ids where
// the agent reads.

/** At most this many open TODOs go into an agent's context. */
export const CONTEXT_TODOS = 8;

const oneLine = (text: string, max: number) => {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
};

/**
 * The repo's open TODOs, newest first, with the ids an agent closes them by —
 * the list `origin todo list` prints, so a Closes marker naming one resolves.
 * One a session already claimed (pending its merge) is left out.
 */
export function buildOpenTodosContext(repoPath: string): string | null {
  const open = readMemoryTodos(repoPath).filter((t) => !t.pending);
  if (open.length === 0) return null;
  return [
    'Open TODOs in this repo, newest first. When your work finishes one, or you find it already done, say so with `[Origin: Closes] <id> — <what did it>`:',
    ...open.slice(0, CONTEXT_TODOS).map((t) => `  - ${t.id}  ${oneLine(t.text, 160)}`),
    ...(open.length > CONTEXT_TODOS ? [`  …and ${open.length - CONTEXT_TODOS} more (\`origin todo list\`)`] : []),
  ].join('\n');
}

/**
 * The TODOs this session opened with `[Origin: Open]` and has not closed,
 * under the ids they will be listed by (todoDisplayId of the text and this
 * session). Session end drops one the session closed by that id — see
 * closedBySameSession — so naming it is enough when the work gets done later
 * in the same session.
 */
export function buildSessionTodosContext(sessionId: string, responses: readonly string[] | undefined): string | null {
  const markers = parseOriginMarkers((responses || []).join('\n'));
  const open = [...new Set((markers?.open || []).map((t) => t.trim()).filter(Boolean))]
    .filter((t) => !closedBySameSession(t, sessionId, markers?.closes));
  if (open.length === 0) return null;
  return [
    'TODOs you opened in this session. If you finish one here, close it with `[Origin: Closes] <id>`:',
    ...open.slice(0, CONTEXT_TODOS).map((t) => `  - ${todoDisplayId(t, sessionId)}  ${oneLine(t, 160)}`),
  ].join('\n');
}

export function addTodosFromSession(
  sessionId: string,
  prompts: string[],
  repoPath: string,
  branch: string | null,
): number {
  const todos = extractTodosFromPrompts(prompts);
  if (todos.length === 0) return 0;

  const store = loadTodos();
  const existingTexts = new Set(store.items.map(i => i.text.toLowerCase()));
  let added = 0;

  for (const text of todos) {
    if (existingTexts.has(text.toLowerCase())) continue;
    store.items.push({
      id: generateId(text, sessionId),
      text,
      sessionId,
      repoPath,
      branch,
      createdAt: new Date().toISOString(),
      status: 'open',
      source: 'prompt',
    });
    added++;
  }

  if (added > 0) saveTodos(store);
  return added;
}

export function addManualTodo(text: string, repoPath?: string, card?: { description?: string; type?: string }): TodoItem {
  const store = loadTodos();
  const sessionId = 'manual';
  const item: TodoItem = {
    id: generateId(text, Date.now().toString()),
    text,
    sessionId,
    repoPath: repoPath || process.cwd(),
    branch: null,
    createdAt: new Date().toISOString(),
    status: 'open',
    source: 'manual',
  };
  store.items.push(item);
  saveTodos(store);
  // …and into the repo's memory note, which is what makes it travel. The local
  // store stays the fast path and keeps working where the note cannot be
  // written (a read-only checkout, a directory that is not a repo).
  try {
    recordManualTodos(item.repoPath, [{
      key: todoClosureKey(text),
      id: item.id,
      text,
      at: item.createdAt,
      sessionId,
      branch: null,
      ...(card?.description ? { description: card.description } : {}),
      ...(card?.type ? { type: card.type } : {}),
    }]);
  } catch { /* best-effort — never fail an add on a note write */ }
  return item;
}

/**
 * Record a memory-sourced TODO's closure in the repo's memory note.
 *
 * `closed`, not `pending`: a person typing `origin todo done` IS the evidence.
 * There is no branch to wait for, which is the only thing `pending` exists to
 * wait for.
 */
function closeInMemoryNotes(repoPath: string, item: TodoItem, at: string, reason: string): void {
  recordTodoClosures(repoPath, [{
    key: todoClosureKey(item.text),
    id: item.id,
    text: item.text,
    reason,
    at,
    state: 'closed',
    confirmedAt: at,
    ...(item.sessionId ? { sessionId: item.sessionId } : {}),
  }]);
}

// The repository a checkout belongs to: worktrees of one repo share it.
// Memoised per process — a TODO store names a handful of distinct paths.
const commonDirCache = new Map<string, string | null>();
function gitCommonDir(repoPath: string): string | null {
  if (commonDirCache.has(repoPath)) return commonDirCache.get(repoPath)!;
  let out: string | null = null;
  try {
    if (fs.existsSync(repoPath)) {
      const raw = execFileSync('git', ['rev-parse', '--git-common-dir'], {
        cwd: repoPath, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000,
      }).trim();
      out = raw ? fs.realpathSync(path.resolve(repoPath, raw)) : null;
    }
  } catch { out = null; }
  commonDirCache.set(repoPath, out);
  return out;
}

/**
 * Lift closures recorded before they travelled into the repo's memory note.
 *
 * Until this existed, closing a memory TODO wrote a tombstone to
 * `~/.origin/origin-todos.json` — outside any repo, so the TODO travelled with
 * the notes and its closure did not: every other clone, every other machine and
 * CI read all of them as still open. Idempotent, and `recordTodoClosures`
 * writes nothing when there is nothing new, so the common path costs one note
 * read.
 */
function liftLocalClosuresIntoNotes(repoPath: string): void {
  try {
    const store = loadTodos();
    const done = store.items.filter((i) => i.status === 'done' && (i.source === 'memory' || i.source === 'manual'));
    if (done.length === 0) return;
    // Any checkout of THIS repository, not just this path. The note lives in
    // the shared git dir, but a closure recorded from the main checkout used to
    // be lifted only by a read FROM the main checkout — and agents read from
    // worktrees. 407 closures on one laptop never reached the note, so every
    // other machine, and the dashboard's Issues, kept the work open.
    //
    // Narrowed to TODOs the note still holds open: lifting a closure for one
    // that left the note long ago would only spend its byte budget.
    const openInNote = new Set(readMemoryTodos(repoPath).map((t) => todoClosureKey(t.text)));
    const here = gitCommonDir(repoPath);
    const local = done.filter((i) =>
      samePath(i.repoPath, repoPath)
      || (openInNote.has(todoClosureKey(i.text)) && !!here && gitCommonDir(i.repoPath) === here));
    if (local.length === 0) return;
    recordTodoClosures(repoPath, local.map((i) => ({
      key: todoClosureKey(i.text),
      id: i.id,
      text: i.text,
      reason: 'closed by hand',
      at: i.doneAt || i.createdAt,
      state: 'closed' as const,
      confirmedAt: i.doneAt || i.createdAt,
      ...(i.sessionId ? { sessionId: i.sessionId } : {}),
    })));
  } catch { /* best-effort — never block a read on a note write */ }
}

/**
 * Close a TODO.
 *
 * One recorded in the repo's memory notes cannot be edited there — the notes
 * are a history, not a checklist — so its closure is written as a separate
 * fact IN THAT SAME NOTE, which is what makes it travel with the repo. The
 * local store keeps its own copy so a closure still works where the note
 * cannot be written (a read-only checkout, a repo with no root commit).
 */
export function markTodoDone(idPrefix: string, repoPath?: string): TodoItem | null {
  const store = loadTodos();
  const now = new Date().toISOString();
  const item = store.items.find(i => i.id.startsWith(idPrefix) && i.status === 'open');
  if (item) {
    item.status = 'done';
    item.doneAt = now;
    saveTodos(store);
    // A prompt-mined TODO lives only in the local store; there is nothing in
    // the note for a closure to refer to. A manual one IS in the note now, so
    // its closure has to travel the same way a memory TODO's does.
    if (repoPath && (item.source === 'memory' || item.source === 'manual')) {
      closeInMemoryNotes(repoPath, item, now, 'closed by hand');
    }
    return item;
  }
  // Anything the NOTE carries, not just a session-mined leftover: a typed TODO
  // read back on another machine has no local record to find, which is the
  // whole point of it travelling.
  const fromMemory = repoPath
    ? getOpenTodos(repoPath).find(i => (i.source === 'memory' || i.source === 'manual') && i.id.startsWith(idPrefix))
    : undefined;
  if (!fromMemory) return null;
  const closed: TodoItem = { ...fromMemory, status: 'done', doneAt: now };
  store.items.push(closed);
  saveTodos(store);
  if (repoPath) closeInMemoryNotes(repoPath, closed, now, 'closed by hand');
  return closed;
}

export function getTodoById(idPrefix: string, repoPath?: string): TodoItem | null {
  const store = loadTodos();
  const local = store.items.find(i => i.id.startsWith(idPrefix));
  if (local) return local;
  if (!repoPath) return null;
  return readMemoryTodos(repoPath).find(i => i.id.startsWith(idPrefix)) || null;
}

export function getOpenTodos(repoPath?: string): TodoItem[] {
  if (repoPath) liftLocalClosuresIntoNotes(repoPath);
  const store = loadTodos();
  const local = repoPath ? store.items.filter(i => samePath(i.repoPath, repoPath)) : store.items;
  if (!repoPath) return local.filter(i => i.status === 'open');
  // A typed TODO also sits in this machine's store, which a closure confirmed
  // in the note (`[Origin: Closes]`, MCP close_todo) never touches — so the
  // machine that typed it kept listing it after every other clone dropped it.
  // Same for a pending claim: the note's copy carries the annotation, and the
  // local copy is the one listed.
  const closures = new Map(readTodoClosures(repoPath).filter(c => c?.key).map(c => [c.key, c] as const));
  const open = local
    .filter(i => i.status === 'open' && closures.get(todoClosureKey(i.text))?.state !== 'closed')
    .map((i) => {
      const c = closures.get(todoClosureKey(i.text));
      return c && !i.pending ? { ...i, pending: { reason: c.reason, sessionId: c.sessionId, at: c.at } } : i;
    });

  // Any record in the store — open, done, from whichever checkout of this repo
  // it was written in — supersedes the memory copy of the same TODO. The id is
  // text + session, so a memory TODO closed from a worktree stays closed when
  // the list is read from the main checkout.
  const recorded = new Set(store.items.map(i => i.id));
  const recordedTexts = new Set(local.map(i => i.text.toLowerCase()));
  const fromMemory = readMemoryTodos(repoPath).filter(
    i => !recorded.has(i.id) && !recordedTexts.has(i.text.toLowerCase()),
  );
  return [...open, ...fromMemory];
}

export function getAllTodos(repoPath?: string): TodoItem[] {
  const store = loadTodos();
  let items = store.items;
  if (repoPath) {
    items = items.filter(i => samePath(i.repoPath, repoPath));
  }
  return items;
}

/**
 * Drop a TODO from the local store. A memory-sourced one has nothing to drop
 * there — the notes keep it — so it is closed instead, which is the only way
 * to make it stop appearing.
 *
 * A typed TODO is in BOTH places: `addManualTodo` writes it to the store and to
 * the note. Dropping only the store copy left the note's copy to come back on
 * the next read, after the command had said "Removed". So when the note still
 * holds it open, it is closed there as well.
 */
export function removeTodo(idPrefix: string, repoPath?: string): { item: TodoItem; mode: 'removed' | 'closed' } | null {
  const store = loadTodos();
  const idx = store.items.findIndex(i => i.id.startsWith(idPrefix));
  if (idx >= 0) {
    const item = store.items[idx];
    const key = todoClosureKey(item.text);
    const inNote = !!repoPath && item.status === 'open'
      && readMemoryTodos(repoPath).some(t => todoClosureKey(t.text) === key);
    if (inNote) {
      // Keep the store copy, marked done: it is what stops the note's copy
      // being listed where the closure cannot be written.
      const now = new Date().toISOString();
      item.status = 'done';
      item.doneAt = now;
      saveTodos(store);
      closeInMemoryNotes(repoPath!, item, now, 'removed by hand');
      return { item, mode: 'closed' };
    }
    store.items.splice(idx, 1);
    saveTodos(store);
    return { item, mode: 'removed' };
  }
  const closed = markTodoDone(idPrefix, repoPath);
  return closed ? { item: closed, mode: 'closed' } : null;
}
