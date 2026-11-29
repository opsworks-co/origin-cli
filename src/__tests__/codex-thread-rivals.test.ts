// The Codex daemon writes no session state file into the git dir — each thread
// lives in ~/.origin/codex-watch/<threadId>.json — so rival detection, which
// lists only `<git-common-dir>/origin-session*.json`, never saw it. Two threads
// sharing a checkout, or a hook session sharing one with a thread, each took
// the tree for their own (TODO 47378d8b).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { codexThreadPeers, detectLiveContention } from '../checkout-contention.js';
import { producerLedgerIsContended } from '../ledger-producer.js';
import { codexJournalTag, saveThreadState, type ThreadWatchState } from '../codex-watch.js';
import { listActiveSessions, type SessionState } from '../session-state.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';

let tmp = '';
let repo = '';
let realHome: string | undefined;

function thread(threadId: string, fields: Partial<ThreadWatchState> = {}): void {
  const now = Date.now();
  saveThreadState({
    threadId,
    sessionId: `sess-${threadId.slice(0, 4)}`,
    repoPath: repo,
    workRoot: repo,
    promptCount: 1,
    promptShadows: [{ promptIndex: 0, baselineSha: 'x', capturedAt: new Date(now - 30_000).toISOString(), promptStartedAt: now - 30_000 }],
    createdAt: new Date(now - 60_000).toISOString(),
    lastRolloutMtime: now - 10_000,
    status: 'RUNNING',
    ...fields,
  });
}

function hookState(tag: string, fields: Record<string, unknown> = {}): void {
  fs.writeFileSync(path.join(repo, '.git', `origin-session-${tag}.json`), JSON.stringify({
    sessionId: `hook-${tag}`, claudeSessionId: tag, sessionTag: tag, repoPath: repo, lastCwd: repo,
    status: 'RUNNING', prompts: ['p'], currentTurnStartedAt: Date.now() - 5_000, ...fields,
  }));
}

beforeEach(() => {
  realHome = process.env.HOME;
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-thread-rivals-')));
  process.env.HOME = tmp;
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
});

afterEach(() => {
  process.env.HOME = realHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Codex daemon threads as rivals', () => {
  it('two threads in one checkout see each other through the producer ledger check', () => {
    thread(A);
    expect(producerLedgerIsContended(codexJournalTag(A), repo)).toBe(false);
    thread(B);
    expect(producerLedgerIsContended(codexJournalTag(A), repo)).toBe(true);
  });

  it('a hook session sees a running thread in its tree', () => {
    thread(A);
    hookState('hooktag00000');
    const self = listActiveSessions(repo).find((s) => s.sessionTag === 'hooktag00000') as SessionState;
    const report = detectLiveContention(self, repo);
    expect(report.contested).toBe(true);
    expect(report.peers).toEqual([{ sessionId: `sess-${A.slice(0, 4)}`, agentSlug: 'codex', workTree: repo }]);
  });

  it('a hook-fired build of the same thread is that thread, not its rival', () => {
    thread(A);
    hookState(codexJournalTag(A));
    const self = listActiveSessions(repo)[0];
    expect(detectLiveContention(self, repo).contested).toBe(false);
    expect(producerLedgerIsContended(codexJournalTag(A), repo)).toBe(false);
  });

  it('a thread a hook session already stands for is listed once', () => {
    thread(A);
    hookState(codexJournalTag(A));
    const sessions = listActiveSessions(repo);
    expect(codexThreadPeers(repo, { tags: sessions.map((s) => s.sessionTag) })).toEqual([]);
  });

  it('leaves out ended, unregistered, promptless, stale and other-tree threads', () => {
    const now = Date.now();
    thread(A, { status: 'ENDED' });
    thread(B, { sessionId: null });
    thread('cccccccc-3333-4333-8333-333333333333', { promptCount: 0 });
    thread('dddddddd-4444-4444-8444-444444444444', {
      lastRolloutMtime: now - 20 * 60_000,
      promptShadows: [{ promptIndex: 0, baselineSha: 'x', capturedAt: new Date(now - 20 * 60_000).toISOString() }],
    });
    thread('eeeeeeee-5555-4555-8555-555555555555', { workRoot: path.join(tmp, 'elsewhere') });
    hookState('hooktag00000');
    const self = listActiveSessions(repo)[0];
    expect(detectLiveContention(self, repo).contested).toBe(false);
  });
});
