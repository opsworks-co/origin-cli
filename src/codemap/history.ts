/**
 * The "why" half of the code map: who wrote a file's (or a symbol's) lines,
 * and which decisions and open TODOs from the repo memory name it.
 *
 * Read-only: blame and notes are read, nothing is written to git. The blame of
 * a file is cached by its blob sha under shared codemap dir/blame/.
 */
import fs from 'fs';
import path from 'path';
import { runDetailed, gitOrNull, gitDetailed } from '../utils/exec.js';
import { readMemoryPayload, todoDisplayId, todoClosureKey, withoutResolvedTodos, type MemoryPayload } from '../memory.js';
import { codemapDirs } from './cache.js';

export interface HistoryWriter {
  sessionId: string | null;
  agent: string | null;
  prompt: string | null;
  commitSha: string;
  lines: number;
}
export interface NodeHistory {
  writers: HistoryWriter[];
  humanLines: number;
  decisions: string[];
  openTodos: { id: string; text: string }[];
}

const MAX_WRITERS = 5;
const MAX_TEXTS = 5;
const BLAME_MAX_BUFFER = 256 * 1024 * 1024;

/** blob sha → blamed commit sha per line (index 0 = line 1). */
const blameMemo = new Map<string, string[]>();

function parseBlame(out: string): string[] {
  const shas: string[] = [];
  for (const line of out.split('\n')) {
    const m = /^([0-9a-f]{40,64}) \d+ (\d+)(?: \d+)?$/.exec(line);
    if (m) shas[Number(m[2]) - 1] = m[1];
  }
  return shas;
}

function blameLines(repoPath: string, file: string): string[] | null {
  const blob = gitOrNull(['rev-parse', `HEAD:${file}`], { cwd: repoPath });
  if (!blob || !/^[0-9a-f]{40,64}$/.test(blob)) return null;
  const dir = path.join(codemapDirs(repoPath).shared, 'blame');
  const memoKey = `${dir}|${blob}`;
  const hit = blameMemo.get(memoKey);
  if (hit) return hit;
  const diskPath = path.join(dir, `${blob}.json`);
  try {
    const cached = JSON.parse(fs.readFileSync(diskPath, 'utf-8'));
    if (Array.isArray(cached) && cached.every((s) => typeof s === 'string')) {
      blameMemo.set(memoKey, cached);
      return cached;
    }
  } catch { /* no cache yet */ }
  const r = runDetailed('git', ['blame', '--line-porcelain', 'HEAD', '--', file], {
    cwd: repoPath,
    maxBuffer: BLAME_MAX_BUFFER,
  });
  if (r.status !== 0) return null;
  const shas = parseBlame(r.stdout);
  blameMemo.set(memoKey, shas);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(diskPath, JSON.stringify(shas));
  } catch { /* cache is best effort */ }
  return shas;
}

/**
 * The note's session summary, as `why` shows it for a commit-level claim:
 * only `promptSummary`, and only when the note is neither sealed nor withheld.
 * `fullPrompt` and `prompts[]` are never used: they are one turn's prompt, not
 * the session's.
 */
function notePrompt(note: any): string | null {
  if (note.sealed || note.promptTextWithheld === true) return null;
  const v = note.promptSummary;
  return typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim() : null;
}

const usableId = (v: unknown): v is string => typeof v === 'string' && v !== '' && v !== 'unknown';

/** The note's one session id: `sessionId`, else the first usable of `sessionIds`. */
function noteSessionId(note: any): string | null {
  if (usableId(note.sessionId)) return note.sessionId;
  return (Array.isArray(note.sessionIds) ? note.sessionIds : []).find(usableId) ?? null;
}

// ─── notes: one batch read, cached per process ──────────────────────────────

const NOTE_TTL_MS = 5_000;
const noteCache = new Map<string, { note: any | null; at: number }>();
const payloadCache = new Map<string, { payload: MemoryPayload | null; at: number }>();

/** Drop the notes and memory caches (tests; a long-lived process after it wrote notes). */
export function clearHistoryCaches(): void {
  noteCache.clear();
  payloadCache.clear();
  blameMemo.clear();
}

function parseNote(text: string): any | null {
  try {
    const parsed = JSON.parse(text.trim());
    const note = parsed?.origin || parsed;
    return note && typeof note === 'object' ? note : null;
  } catch {
    return null;
  }
}

/**
 * The origin notes of `shas`: from the cache, else one `git notes list` and one
 * `git cat-file --batch` over the note blobs of the commits still missing.
 */
function readNotes(repoPath: string, shas: string[]): Map<string, any | null> {
  const now = Date.now();
  const out = new Map<string, any | null>();
  const missing: string[] = [];
  for (const sha of shas) {
    const hit = noteCache.get(`${repoPath}|${sha}`);
    if (hit && now - hit.at < NOTE_TTL_MS) out.set(sha, hit.note);
    else missing.push(sha);
  }
  if (missing.length === 0) return out;
  const found = new Map<string, any | null>();
  const list = gitDetailed(['notes', '--ref=origin', 'list'], { cwd: repoPath });
  if (list.status === 0) {
    const blobOf = new Map<string, string>();
    for (const line of list.stdout.split('\n')) {
      const [blob, commit] = line.trim().split(' ');
      if (blob && commit) blobOf.set(commit, blob);
    }
    const wanted = missing.filter((sha) => blobOf.has(sha));
    if (wanted.length > 0) {
      // latin1 keeps bytes 1:1, so the sizes in the headers index the string.
      const r = gitDetailed(['cat-file', '--batch'], {
        cwd: repoPath,
        input: wanted.map((sha) => blobOf.get(sha)).join('\n') + '\n',
        encoding: 'latin1',
        maxBuffer: BLAME_MAX_BUFFER,
      });
      if (r.status === 0) {
        let pos = 0;
        for (const sha of wanted) {
          const nl = r.stdout.indexOf('\n', pos);
          if (nl < 0) break;
          const m = /^[0-9a-f]+ blob (\d+)$/.exec(r.stdout.slice(pos, nl));
          if (!m) { pos = nl + 1; continue; } // "<sha> missing"
          const size = Number(m[1]);
          const body = r.stdout.slice(nl + 1, nl + 1 + size);
          found.set(sha, parseNote(Buffer.from(body, 'latin1').toString('utf-8')));
          pos = nl + 1 + size + 1;
        }
      }
    }
  }
  for (const sha of missing) {
    const note = found.get(sha) ?? null;
    noteCache.set(`${repoPath}|${sha}`, { note, at: now });
    out.set(sha, note);
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wholeWord(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRe(name)}(?![A-Za-z0-9_$])`);
}

function matchers(file: string, symbol?: string): RegExp[] {
  if (symbol) return [wholeWord(symbol)];
  const base = file.split('/').pop() || file;
  const names = new Set([base]);
  const dot = base.lastIndexOf('.');
  if (dot > 0) names.add(base.slice(0, dot));
  return [...names].map(wholeWord);
}

/** Open TODOs of a payload (session leftovers, archived, typed), newest first, closed ones dropped. */
function openTodosOf(payload: MemoryPayload): { id: string; text: string }[] {
  const closures = payload.closedTodos || [];
  const closed = new Set(closures.filter((c) => c?.state === 'closed').map((c) => c.key));
  const out: { id: string; text: string }[] = [];
  const seen = new Set<string>();
  const add = (text: unknown, id: string) => {
    const t = typeof text === 'string' ? text.trim() : '';
    const key = todoClosureKey(t);
    if (!t || seen.has(key) || closed.has(key)) return;
    seen.add(key);
    out.push({ id, text: t });
  };
  const sessions = [...(payload.sessions || [])].sort((a, b) =>
    String(b.endedAt || b.startedAt || '').localeCompare(String(a.endedAt || a.startedAt || '')));
  for (const s of sessions) {
    for (const t of withoutResolvedTodos(s, closures).openTodos || []) add(t, todoDisplayId(t, s.sessionId));
  }
  for (const a of payload.archivedTodos || []) add(a?.text, todoDisplayId(a?.text, a?.sessionId));
  for (const m of payload.manualTodos || []) { if (m) add(m.text, m.id || todoDisplayId(m.text, m.sessionId || 'manual')); }
  return out;
}

function memoryJoin(repoPath: string, res: RegExp[]): Pick<NodeHistory, 'decisions' | 'openTodos'> {
  const hit = (t: string) => res.some((re) => re.test(t));
  const decisions: string[] = [];
  const openTodos: { id: string; text: string }[] = [];
  let payload: MemoryPayload | null = null;
  const cached = payloadCache.get(repoPath);
  if (cached && Date.now() - cached.at < NOTE_TTL_MS) payload = cached.payload;
  else {
    try { payload = readMemoryPayload(repoPath); } catch { /* no memory */ }
    payloadCache.set(repoPath, { payload, at: Date.now() });
  }
  try {
    if (!payload) throw new Error('none');
    const all = [
      ...(payload.sessions || []).flatMap((s) => s.decisions || []),
      ...(payload.archivedDecisions || []).map((d) => d?.text),
    ];
    for (const d of all) {
      if (typeof d === 'string' && hit(d) && !decisions.includes(d)) decisions.push(d);
      if (decisions.length >= MAX_TEXTS) break;
    }
  } catch { /* no memory */ }
  try {
    if (!payload) throw new Error('none');
    for (const t of openTodosOf(payload)) {
      if (hit(t.text)) openTodos.push(t);
      if (openTodos.length >= MAX_TEXTS) break;
    }
  } catch { /* no memory */ }
  return { decisions, openTodos };
}

/**
 * Who wrote `file` (or the `range` inside it), and the decisions and open TODOs
 * that name it. `symbol` narrows the text match to a symbol name. Never throws.
 */
export function nodeHistory(
  repoPath: string,
  file: string,
  range?: { startLine: number; endLine: number },
  symbol?: string,
): NodeHistory {
  const rel = file.replace(/\\/g, '/');
  const empty: NodeHistory = { writers: [], humanLines: 0, decisions: [], openTodos: [] };
  try {
    const memory = memoryJoin(repoPath, matchers(rel, symbol));
    const shas = blameLines(repoPath, rel);
    if (!shas) return { ...empty, ...memory };
    const from = Math.max(1, range?.startLine ?? 1);
    const to = Math.min(shas.length, range?.endLine ?? shas.length);
    const counts = new Map<string, number>();
    for (let i = from; i <= to; i++) {
      const sha = shas[i - 1];
      if (sha) counts.set(sha, (counts.get(sha) ?? 0) + 1);
    }
    let humanLines = 0;
    const writers: HistoryWriter[] = [];
    const notes = readNotes(repoPath, [...counts.keys()]);
    for (const [sha, lines] of counts) {
      const note = notes.get(sha);
      const sessionId = note ? noteSessionId(note) : null;
      if (!note || !sessionId) { humanLines += lines; continue; }
      writers.push({
        sessionId,
        agent: typeof note.agent === 'string' && note.agent ? note.agent : null,
        prompt: notePrompt(note),
        commitSha: sha,
        lines,
      });
    }
    writers.sort((a, b) => b.lines - a.lines);
    return { writers: writers.slice(0, MAX_WRITERS), humanLines, ...memory };
  } catch {
    return empty;
  }
}
