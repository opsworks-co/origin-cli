import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';

const payload = vi.hoisted(() => ({ current: null as any }));
vi.mock('../memory.js', async (orig) => {
  const actual = (await orig()) as typeof import('../memory.js');
  return { ...actual, readMemoryPayload: (p: string) => payload.current ?? actual.readMemoryPayload(p) };
});

const gitCalls = vi.hoisted(() => [] as string[][]);
vi.mock('../utils/exec.js', async (orig) => {
  const actual = (await orig()) as typeof import('../utils/exec.js');
  return { ...actual, gitDetailed: (args: string[], o?: any) => { gitCalls.push(args); return actual.gitDetailed(args, o); } };
});

import { nodeHistory, clearHistoryCaches } from '../codemap/history.js';
import { codemapDirs } from '../codemap/cache.js';

let repo: string;
let aiSha: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' }).trim();
}
function commitAll(msg: string): string {
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', msg);
  return git('rev-parse', 'HEAD');
}

beforeEach(() => {
  payload.current = null;
  gitCalls.length = 0;
  clearHistoryCaches();
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-codemap-history-')));
  git('init', '-q');
  // Commit 1: three human lines. Commit 2 (with a note): two AI lines.
  fs.writeFileSync(path.join(repo, 'a.ts'), 'one\ntwo\nthree\n');
  commitAll('human');
  fs.appendFileSync(path.join(repo, 'a.ts'), 'four\nfive\n');
  aiSha = commitAll('ai');
  const note = JSON.stringify({ origin: { sessionId: 'sess-1', agent: 'claude-code', promptSummary: 'add four and five' } });
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'notes', '--ref=origin', 'add', '-m', note, aiSha);
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(codemapDirs(repo).shared, { recursive: true, force: true });
});

describe('nodeHistory', () => {
  it('lists the session with its line count and counts the rest as human', () => {
    const h = nodeHistory(repo, 'a.ts');
    expect(h.humanLines).toBe(3);
    expect(h.writers).toEqual([
      { sessionId: 'sess-1', agent: 'claude-code', prompt: 'add four and five', commitSha: aiSha, lines: 2 },
    ]);
    // second call is served from the blame cache and agrees
    expect(nodeHistory(repo, 'a.ts')).toEqual(h);
    expect(fs.readdirSync(path.join(codemapDirs(repo).shared, 'blame'))).toHaveLength(1);
  });

  it('filters to a range: a human-only range has no writers', () => {
    const h = nodeHistory(repo, 'a.ts', { startLine: 1, endLine: 3 });
    expect(h.writers).toEqual([]);
    expect(h.humanLines).toBe(3);
    const ai = nodeHistory(repo, 'a.ts', { startLine: 4, endLine: 99 });
    expect(ai.writers[0].lines).toBe(2);
    expect(ai.humanLines).toBe(0);
  });

  it('a file not in HEAD gives empty writers but still the memory', () => {
    payload.current = { version: 1, sessions: [], commits: [], archivedDecisions: [{ key: 'k', text: 'ghost.ts was dropped on purpose', sessionId: 's', at: 'x' }] };
    const h = nodeHistory(repo, 'ghost.ts');
    expect(h).toMatchObject({ writers: [], humanLines: 0, decisions: ['ghost.ts was dropped on purpose'] });
  });

  it('returns decisions and open TODOs naming the symbol as a whole word', () => {
    payload.current = {
      version: 1,
      commits: [],
      sessions: [{
        sessionId: 's1', agentSlug: 'x', model: 'm', startedAt: '2026-01-01', endedAt: '2026-01-02', branch: null,
        summary: '', filesChanged: [], promptCount: 1, linesAdded: 0, linesRemoved: 0,
        openTodos: ['make run retry on failure', 'tune the runner pool'],
        decisions: ['kept run synchronous — simpler', 'runner uses a pool'],
      }],
    };
    const h = nodeHistory(repo, 'a.ts', undefined, 'run');
    expect(h.decisions).toEqual(['kept run synchronous — simpler']);
    expect(h.openTodos.map((t) => t.text)).toEqual(['make run retry on failure']);
    expect(h.openTodos[0].id).toMatch(/^[0-9a-f]{8}$/);
  });

  it('a null entry in manualTodos does not drop the other TODOs', () => {
    payload.current = {
      version: 1,
      commits: [],
      sessions: [{
        sessionId: 's1', agentSlug: 'x', model: 'm', startedAt: '2026-01-01', endedAt: '2026-01-02', branch: null,
        summary: '', filesChanged: [], promptCount: 1, linesAdded: 0, linesRemoved: 0,
        openTodos: ['refactor a for speed'], decisions: [],
      }],
      manualTodos: [null, { id: 'ori-1234', text: 'document a.ts exports' }, undefined],
    };
    const h = nodeHistory(repo, 'a.ts');
    expect(h.openTodos.map((t) => t.text).sort()).toEqual(['document a.ts exports', 'refactor a for speed']);
  });

  it('matches the file basename with or without extension, and skips closed TODOs', () => {
    payload.current = {
      version: 1,
      commits: [],
      closedTodos: [{ key: 'fix a.ts typo', id: 'x', state: 'closed', reason: 'r', sessionId: 's', at: 'x' }],
      sessions: [{
        sessionId: 's1', agentSlug: 'x', model: 'm', startedAt: '2026-01-01', endedAt: '2026-01-02', branch: null,
        summary: '', filesChanged: [], promptCount: 1, linesAdded: 0, linesRemoved: 0,
        openTodos: ['fix a.ts typo', 'refactor a for speed'], decisions: ['a.ts stays flat'],
      }],
    };
    const h = nodeHistory(repo, 'a.ts');
    expect(h.decisions).toEqual(['a.ts stays flat']);
    expect(h.openTodos.map((t) => t.text)).toEqual(['refactor a for speed']);
  });

  it('never throws on a path that is not a repo', () => {
    expect(nodeHistory(os.tmpdir() + '/definitely-not-a-repo-xyz', 'a.ts')).toEqual({ writers: [], humanLines: 0, decisions: [], openTodos: [] });
  });

  describe('notes', () => {
    function noteOn(sha: string, note: object): void {
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'notes', '--ref=origin', 'add', '-f', '-m', JSON.stringify(note), sha);
      clearHistoryCaches();
    }

    it('gives no prompt for sealed, withheld, or prompts[]-only notes', () => {
      for (const note of [
        { sessionId: 's', sealed: { alg: 'A256GCM' }, promptSummary: 'x' },
        { sessionId: 's', promptTextWithheld: true, promptSummary: 'x' },
        { sessionId: 's', fullPrompt: 'full', prompts: [{ index: 0, text: 'turn' }] },
      ]) {
        noteOn(aiSha, note);
        const h = nodeHistory(repo, 'a.ts', { startLine: 4, endLine: 5 });
        expect(h.writers).toHaveLength(1);
        expect(h.writers[0].prompt).toBeNull();
      }
    });

    it('counts a note without a usable session id as human, and takes the first of sessionIds', () => {
      noteOn(aiSha, { agent: 'x' });
      expect(nodeHistory(repo, 'a.ts')).toMatchObject({ writers: [], humanLines: 5 });
      noteOn(aiSha, { sessionId: 'unknown', sessionIds: ['unknown', 'sess-9'] });
      expect(nodeHistory(repo, 'a.ts').writers[0].sessionId).toBe('sess-9');
    });

    it('reads notes once for repeated calls', () => {
      nodeHistory(repo, 'a.ts');
      const n = () => gitCalls.filter((a) => (a[0] === 'notes' && a[1] === '--ref=origin') || a[0] === 'cat-file').length;
      const first = n();
      expect(first).toBeGreaterThan(0);
      expect(first).toBeLessThanOrEqual(2);
      nodeHistory(repo, 'a.ts');
      nodeHistory(repo, 'a.ts', { startLine: 4, endLine: 5 });
      expect(n()).toBe(first);
    });
  });
});
