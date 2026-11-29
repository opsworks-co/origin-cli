/**
 * OR-108 (D5): old note history must not carry prompts back into a
 * RhodeCode-governed repository.
 *
 *   - `origin notes scrub` rewrites refs/notes/origin as ONE parentless commit
 *     with every note filtered to the governed allow-list, keeps the old tip on
 *     a local-only backup ref, and refuses a remote that is not governed;
 *   - the push check refuses a notes history holding prompts or edits, and
 *     remembers a clean tip so the next check reads only what is new;
 *   - notes fetched from a governed remote that was scrubbed (an unrelated,
 *     parentless history) are folded by adding our clean notes on top of the
 *     REMOTE tip — never a merge that brings the old history back.
 *
 * No network: the governed remote's URL is only ever read, never contacted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.mock('../api.js', () => ({ api: { importGitNote: vi.fn(() => Promise.resolve({ ok: true })) } }));

const gov = await import('../rhodecode-governance.js');
const { runNotesScrub, runScrubNotes, notesScrubCommand, BACKUP_REF_PREFIX } = await import('../commands/scrub-notes.js');
const { governedNoteBodyIsClean, governedNoteViolations, governedScrubNoteBody } = await import('../note-scrub.js');
const { governedNotesPushCheck, foldUnrelatedGovernedNotes } = await import('../governed-notes.js');
const { publishAttributionNotes } = await import('../git-notes.js');

const GOVERNED_URL = 'ssh://rhodecode@rc.example.com:3022/team/app';
const FORBIDDEN = /promptSummary|fullPrompt|editsJson|"text"|sealed|markers|filesRead/;

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
function commit(name: string): string {
  fs.writeFileSync(path.join(repo, name), `${name}\n`);
  git('add', '.');
  git('commit', '-q', '-m', `add ${name}`);
  return git('rev-parse', 'HEAD');
}
const RECORD = (sha: string) => ({ schema_version: '1.0', revision: { vcs: 'git', id: sha } });
function oldNote(sha: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    origin: {
      version: 1, sessionId: 'sess-old', agent: 'claude-code', promptCount: 2, promptSummary: 'secret summary',
      prompts: [{ index: 0, text: 'secret prompt', files: ['a.txt'], editsJson: '{"promptText":"","edits":[]}' }],
      filesRead: ['plan.md'], markers: { intent: ['x'] },
    },
    attribution_record: RECORD(sha),
    ...extra,
  }, null, 2);
}
const addNote = (sha: string, body: string) => git('notes', '--ref=origin', 'add', '-f', '-m', body, sha);

/** Every note blob reachable from `rev`, as text. */
function historyBlobs(rev: string): string[] {
  const objs = git('rev-list', '--objects', rev).split('\n').map((l) => l.split(' ')[0]).filter(Boolean);
  return objs.filter((o) => git('cat-file', '-t', o) === 'blob').map((o) => git('cat-file', '-p', o));
}

beforeEach(() => {
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-notes-scrub-')));
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'origin', GOVERNED_URL);
  fs.rmSync(path.join(os.homedir(), '.origin', gov.GOVERNANCE_CACHE_FILE), { force: true });
  gov.recordGovernanceAnswer(['rc.example.com']);
});
let server: string | null = null;
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  if (server) fs.rmSync(server, { recursive: true, force: true });
  server = null;
  fs.rmSync(path.join(os.homedir(), '.origin', gov.GOVERNANCE_CACHE_FILE), { force: true });
});

describe('origin notes scrub', () => {
  it('rewrites the history into one orphan commit with no forbidden keys, keeps records, backs up the old tip locally', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    const b = commit('b.txt');
    addNote(b, oldNote(b));
    addNote(b, oldNote(b, { note: 'second version' })); // an earlier version lives in history
    const oldTip = git('rev-parse', 'refs/notes/origin');
    expect(historyBlobs(oldTip).some((t) => FORBIDDEN.test(t))).toBe(true);

    const dry = runNotesScrub({ dryRun: true }, { cwd: repo });
    expect(dry.exitCode).toBe(0);
    expect(git('rev-parse', 'refs/notes/origin')).toBe(oldTip);

    const { report, exitCode } = runNotesScrub({}, { cwd: repo });
    expect(exitCode).toBe(0);
    const tip = git('rev-parse', 'refs/notes/origin');
    expect(tip).toBe(report!.newTip);
    expect(git('rev-list', '--parents', '-n', '1', tip).split(' ')).toHaveLength(1); // parentless
    const blobs = historyBlobs(tip);
    expect(blobs).toHaveLength(2);
    for (const text of blobs) {
      expect(text).not.toMatch(FORBIDDEN);
      const n = JSON.parse(text);
      expect(n.origin).toMatchObject({ sessionId: 'sess-old', promptCount: 2, promptTextWithheld: true, rhodecodeGoverned: true });
      expect(n.attribution_record.revision.vcs).toBe('git');
    }
    // An unknown top-level key is not on the allow-list: dropped (R5).
    expect(JSON.parse(git('notes', '--ref=origin', 'show', b))).not.toHaveProperty('note');
    // Backup: outside refs/notes/, pointing at the old tip.
    expect(report!.backupRef!.startsWith(BACKUP_REF_PREFIX)).toBe(true);
    expect(git('rev-parse', report!.backupRef!)).toBe(oldTip);
    expect(git('for-each-ref', '--format=%(refname)', 'refs/notes/')).toBe('refs/notes/origin');
    // The scrubbed tip is remembered as clean: the push check needs no walk.
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
  });

  it('refuses a remote that is not governed and changes nothing', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    git('remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    const before = git('rev-parse', 'refs/notes/origin');
    const r = runNotesScrub({}, { cwd: repo });
    expect(r.exitCode).toBe(1);
    expect(r.message).toMatch(/no remote of this repository is a RhodeCode-governed remote/);
    const named = runNotesScrub({ remote: 'origin' }, { cwd: repo });
    expect([named.exitCode, named.message]).toEqual([1, expect.stringMatching(/"origin" is not a RhodeCode-governed remote/)]);
    expect(git('rev-parse', 'refs/notes/origin')).toBe(before);
  });
});

/**
 * A local bare repo stands in for the RhodeCode server: `origin` points at it
 * (no network), and `.origin.json` `"rhodecodeGoverned": true` makes the repo
 * governed, since a local path has no host to match.
 */
function governedServerWithOldNotes(): { a: string; b: string } {
  server = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-notes-server-')));
  execFileSync('git', ['init', '-q', '--bare', server], { stdio: 'pipe' });
  git('remote', 'set-url', 'origin', server);
  fs.writeFileSync(path.join(repo, '.origin.json'), JSON.stringify({ rhodecodeGoverned: true }));
  const a = commit('a.txt');
  addNote(a, oldNote(a));
  const b = commit('b.txt');
  addNote(b, oldNote(b));
  git('push', '-q', '--no-verify', 'origin', 'main', 'refs/notes/origin:refs/notes/origin');
  return { a, b };
}
const serverGit = (...args: string[]) => execFileSync('git', args, { cwd: server!, encoding: 'utf-8', stdio: 'pipe' }).trim();
function serverHistoryBlobs(): string[] {
  const objs = serverGit('rev-list', '--objects', 'refs/notes/origin').split('\n').map((l) => l.split(' ')[0]).filter(Boolean);
  return objs.filter((o) => serverGit('cat-file', '-t', o) === 'blob').map((o) => serverGit('cat-file', '-p', o));
}

describe('R1: a push to a governed remote always uses the governed allow-list', () => {
  it('origin scrub-notes --push (no governed flag) leaves only allow-listed keys in the whole server history', () => {
    governedServerWithOldNotes();
    const { report, exitCode } = runScrubNotes({ push: true }, { cwd: repo });
    expect([exitCode, report.governed]).toEqual([0, true]);
    const blobs = serverHistoryBlobs();
    expect(blobs.length).toBeGreaterThan(0);
    for (const text of blobs) {
      expect(text).not.toMatch(FORBIDDEN);
      expect(text).not.toMatch(/"files"|"author/);
      expect(governedNoteBodyIsClean(text)).toBe(true);
    }
    expect(serverGit('rev-parse', 'refs/notes/origin')).toBe(git('rev-parse', 'refs/notes/origin'));
    // Only refs/notes/origin was replaced: the backup never left this clone.
    expect(serverGit('for-each-ref', '--format=%(refname)', 'refs/origin-scrub/')).toBe('');
  });

  it('origin notes scrub --push replaces the server ref the same way and marks the tip clean', () => {
    governedServerWithOldNotes();
    const { report, exitCode } = runNotesScrub({ push: true }, { cwd: repo });
    expect([exitCode, report!.mode, report!.governed]).toEqual([0, 'push', true]);
    for (const text of serverHistoryBlobs()) expect(governedNoteBodyIsClean(text)).toBe(true);
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
  });

  it('a local governed rewrite points at origin notes scrub --push, not scrub-notes --push', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    const { report, exitCode } = runScrubNotes({}, { cwd: repo });
    expect([exitCode, report.governed]).toEqual([0, true]);
    expect(report.outcome).toMatch(/run origin notes scrub --push from a fresh clone/);
    expect(report.outcome).not.toMatch(/scrub-notes --push/);
  });

  it('the backup line says git push --mirror would carry it and how to delete it', async () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await notesScrubCommand({}, { cwd: repo });
      const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
      expect(lines).toMatch(/git push --mirror would/);
      expect(lines).toMatch(/git update-ref -d refs\/origin-scrub\/backup-/);
    } finally {
      log.mockRestore();
    }
  });
});

describe('push check before refs/notes/origin goes to a governed remote', () => {
  it('a history with prompts is refused and never pushed; publishAttributionNotes fails before any push', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    const check = governedNotesPushCheck(repo, 'origin');
    expect(check.status).toBe('dirty');
    const result = publishAttributionNotes(repo, 'origin', { budgetMs: 5_000, maxAttempts: 1 });
    expect(result.status).toBe('failed');
    expect((result as any).reason).toMatch(/origin notes scrub/);
    expect((result as any).attempts).toBe(0);
  });

  it('only new objects are read after a clean tip; a new dirty note is caught incrementally', () => {
    const a = commit('a.txt');
    addNote(a, JSON.stringify({ origin: { version: 1, sessionId: 's', promptTextWithheld: true, rhodecodeGoverned: true }, attribution_record: RECORD(a) }));
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
    const b = commit('b.txt');
    addNote(b, oldNote(b));
    expect(governedNotesPushCheck(repo, 'origin')).toMatchObject({ status: 'dirty', dirty: 1 });
  });

  it('R3: a dirty tip is remembered — the same tip is not walked again; a scrub clears it', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    const calls: string[][] = [];
    const runner = (args: string[], o: { input?: string | Buffer; timeoutMs?: number; env?: Record<string, string> } = {}) => {
      calls.push(args);
      try {
        const out = execFileSync('git', args, { cwd: repo, input: o.input, env: o.env ? { ...process.env, ...o.env } : undefined, stdio: 'pipe', encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
        return { stdout: out, stderr: '', status: 0 };
      } catch (e: any) {
        return { stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? ''), status: typeof e.status === 'number' ? e.status : 1 };
      }
    };
    expect(governedNotesPushCheck(repo, 'origin', runner as any)).toMatchObject({ status: 'dirty', dirty: 1 });
    expect(calls.some((c) => c[0] === 'rev-list')).toBe(true);
    calls.length = 0;
    expect(governedNotesPushCheck(repo, 'origin', runner as any)).toMatchObject({ status: 'dirty', dirty: 1 });
    expect(calls.some((c) => c[0] === 'rev-list' || c[0] === 'cat-file')).toBe(false);
    expect(runNotesScrub({}, { cwd: repo }).exitCode).toBe(0);
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
  });

  it('R3: out of budget the answer is unreadable (notes stay home) and nothing is remembered', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    let t = 1_000;
    // Not enough left to start the walk.
    expect(governedNotesPushCheck(repo, 'origin', undefined, { deadline: 1_100, now: () => t })).toMatchObject({ status: 'unreadable' });
    // The clock runs out during the walk.
    const late = governedNotesPushCheck(repo, 'origin', undefined, { deadline: 10_000, now: () => (t += 3_000) });
    expect(late).toMatchObject({ status: 'unreadable', reason: expect.stringMatching(/out of time/) });
    // No verdict was cached: a check with time walks and finds the prompts.
    expect(governedNotesPushCheck(repo, 'origin')).toMatchObject({ status: 'dirty', dirty: 1 });
  });

  it('R5: an unknown top-level key makes a note dirty; origin_rewrite and attribution_record are allowed', () => {
    const a = commit('a.txt');
    const clean = { origin: { version: 1, sessionId: 's', promptTextWithheld: true, rhodecodeGoverned: true }, attribution_record: RECORD(a), origin_rewrite: { from: a } };
    addNote(a, JSON.stringify(clean));
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
    const b = commit('b.txt');
    addNote(b, JSON.stringify({ attribution_record: RECORD(b), future_payload: { prompt: 'secret' } }));
    expect(governedNotesPushCheck(repo, 'origin')).toMatchObject({ status: 'dirty', dirty: 1 });
    expect(runNotesScrub({}, { cwd: repo }).exitCode).toBe(0);
    expect(JSON.parse(git('notes', '--ref=origin', 'show', b))).toEqual({ attribution_record: RECORD(b) });
    expect(JSON.parse(git('notes', '--ref=origin', 'show', a))).toEqual(clean);
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('clean');
  });

  it('R5: violations name top-level keys bare and legacy keys under origin.', () => {
    expect(governedNoteViolations({ origin: { sessionId: 's', prompts: [] }, extra: 1, attribution_record: {} })).toEqual(['extra', 'origin.prompts']);
    expect(governedNoteViolations({ attribution_record: {}, origin_rewrite: {} })).toEqual([]);
    const r = governedScrubNoteBody(JSON.stringify({ origin: { sessionId: 's', filesRead: ['x'] }, extra: 1 }));
    expect(r.status).toBe('rewritten');
    expect(r.scrubbed).toEqual({ origin: { sessionId: 's', promptTextWithheld: true, rhodecodeGoverned: true } });
  });

  it('an ungoverned remote is not checked', () => {
    git('remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    expect(governedNotesPushCheck(repo, 'origin').status).toBe('not-governed');
  });
});

describe('fold onto a scrubbed (orphan) remote history', () => {
  it('builds on the remote tip, adds only our missing notes filtered, and drops our old history', () => {
    const a = commit('a.txt');
    const b = commit('b.txt');
    addNote(a, oldNote(a));
    addNote(b, oldNote(b));
    const localOld = git('rev-parse', 'refs/notes/origin');

    // The server's refs/notes/origin after a scrub: parentless, clean note for `a` only.
    const clean = JSON.stringify({ origin: { version: 1, sessionId: 'sess-old', promptTextWithheld: true, rhodecodeGoverned: true }, attribution_record: RECORD(a) });
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: clean, encoding: 'utf-8' }).trim();
    const tree = execFileSync('git', ['mktree'], { cwd: repo, input: `100644 blob ${blob}\t${a}\n`, encoding: 'utf-8' }).trim();
    const remoteTip = git('commit-tree', tree, '-m', 'scrubbed');
    git('update-ref', 'refs/notes/origin-remote', remoteTip);

    expect(foldUnrelatedGovernedNotes(repo, 'origin', 'refs/notes/origin-remote')).toBe('folded');
    const tip = git('rev-parse', 'refs/notes/origin');
    expect(git('rev-list', '--parents', '-n', '1', tip).split(' ').slice(1)).toEqual([remoteTip]);
    // Our old (prompt-bearing) history is not reachable from the new tip.
    const reachable = (() => { try { git('merge-base', '--is-ancestor', localOld, tip); return true; } catch { return false; } })();
    expect(reachable).toBe(false);
    for (const text of historyBlobs(tip)) expect(text).not.toMatch(FORBIDDEN);
    expect(JSON.parse(git('notes', '--ref=origin', 'show', a))).toEqual(JSON.parse(clean)); // the remote's note wins
    expect(JSON.parse(git('notes', '--ref=origin', 'show', b)).origin.rhodecodeGoverned).toBe(true);
  });

  it('a related history is left to the ordinary merge', () => {
    const a = commit('a.txt');
    addNote(a, oldNote(a));
    git('update-ref', 'refs/notes/origin-remote', git('rev-parse', 'refs/notes/origin'));
    const b = commit('b.txt');
    addNote(b, oldNote(b));
    expect(foldUnrelatedGovernedNotes(repo, 'origin', 'refs/notes/origin-remote')).toBe('related');
  });
});
