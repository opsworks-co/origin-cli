/**
 * OR-108: prompt text stays out of RhodeCode-governed repositories.
 *
 *   D1  which remotes are governed: host parsing, the cache, the one-way
 *       latch, the .origin.json override, offline without a cache;
 *   D2  prompt_count and revision.diff_stats in the canonical record, stable
 *       across rewrites of the same note;
 *   D3  a governed note keeps the allow-listed legacy keys only — whatever
 *       was opted into (clear text, sealing);
 *   D4  origin-sessions is never pushed to a governed remote.
 *
 * The vitest setup gives every worker its own HOME, so ~/.origin here is the
 * test's own.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const importGitNote = vi.fn(() => Promise.resolve({ ok: true }));
vi.mock('../api.js', () => ({ api: { importGitNote } }));
// A sealing key is always "cached": the only thing that may keep `sealed` out
// of a note in these tests is governance.
vi.mock('../note-seal.js', async (orig) => ({
  ...(await orig<typeof import('../note-seal.js')>()),
  cachedWriteKey: () => ({ kid: 'k-test', key: Buffer.alloc(32, 7) }),
}));

const gov = await import('../rhodecode-governance.js');
const { promptTextDecision, sessionBranchPushTarget } = await import('../prompt-privacy.js');
const { writeGitNotes, GOVERNED_LEGACY_NOTE_KEYS } = await import('../git-notes.js');
const { buildAttributionRecordForCommit, preserveRecordedPromptCount, sessionPromptCount, ATTRIBUTION_RECORD_NOTE_KEY } = await import('../attribution-note.js');
const { validateFull } = await import('../attribution-record.js');
const { diffStatsFromPatch, diffStatsFromNumstat } = await import('../revision-diff-stats.js');
const { getSessionContextForCommit, isAiCommit } = await import('../attribution.js');

const SECRET = 'Refactor billing; token=sk-live-abcdef0123456789';
const cacheFile = () => path.join(os.homedir(), '.origin', gov.GOVERNANCE_CACHE_FILE);
const machineConfig = () => path.join(os.homedir(), '.origin', 'config.json');

let repo: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf-8', stdio: 'pipe' }).trim();
function commit(name: string, body = `${name}\n`): string {
  fs.writeFileSync(path.join(repo, name), body);
  git('add', '.');
  git('commit', '-q', '-m', `add ${name}`);
  return git('rev-parse', 'HEAD');
}
const setRepoConfig = (cfg: Record<string, unknown>) => fs.writeFileSync(path.join(repo, '.origin.json'), JSON.stringify(cfg));
const note = (sha: string) => JSON.parse(git('notes', '--ref=origin', 'show', sha));

function noteData(overrides: Record<string, unknown> = {}): any {
  return {
    sessionId: 'sess-or108', model: 'claude-opus-5-5', agentSlug: 'claude-code', promptCount: 4,
    promptSummary: SECRET, fullPrompt: SECRET,
    prompts: [{ index: 0, text: SECRET, files: ['a.txt'], authorEmail: 'dev@example.com', editsJson: JSON.stringify({ promptText: SECRET, edits: [{ file: 'a.txt', diff: '+x' }] }) }],
    markers: { intent: ['keep the API stable'] },
    filesRead: ['secret-plan.md'],
    subagents: [{ type: 'explore', promptIndex: 0, files: ['b.txt'] }],
    originUrl: 'https://origin.example.com/sessions/sess-or108',
    tokensUsed: 10, linesAdded: 99, linesRemoved: 1,
    attribution: { sessionId: 'sess-or108', agentId: 'claude-code', modelId: 'claude-opus-5-5', promptCount: 4 },
    ...overrides,
  };
}

beforeEach(() => {
  repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-or108-')));
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' });
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  git('config', 'commit.gpgsign', 'false');
  fs.rmSync(cacheFile(), { force: true });
  fs.rmSync(machineConfig(), { force: true });
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(cacheFile(), { force: true });
  fs.rmSync(machineConfig(), { force: true });
});

describe('D1: remote host parsing', () => {
  it.each([
    ['ssh://rhodecode@Code.RhodeCode.com:3022/org/repo', 'code.rhodecode.com'],
    ['https://user:pw@code.rhodecode.com:8443/org/repo', 'code.rhodecode.com'],
    ['https://CODE.example.com./repo', 'code.example.com'],
    ['git@code.rhodecode.com:org/repo.git', 'code.rhodecode.com'],
    ['code.rhodecode.com:org/repo', 'code.rhodecode.com'],
    ['ssh://git@[2001:db8::1]:3022/repo', '2001:db8::1'],
    ['/srv/git/repo.git', null],
    ['../other.git', null],
    ['file:///srv/git/repo.git', null],
    ['C:\\repos\\snap.git', null],
    ['C:/repos/snap.git', null],
    ['', null],
  ])('%s → %s', (url, host) => {
    expect(gov.remoteHost(url)).toBe(host);
  });

  it('server entries compare by host name: case, port and IPv6 brackets do not matter', () => {
    expect(gov.normalizeHost('Code.RhodeCode.com:443')).toBe('code.rhodecode.com');
    expect(gov.normalizeHost('[2001:db8::1]:8443')).toBe('2001:db8::1');
    expect(gov.normalizeHost('2001:db8::1')).toBe('2001:db8::1');
  });
});

describe('D1: cache, latch, override, offline', () => {
  it('a listed host governs its ssh and https remotes; another host does not', () => {
    gov.recordGovernanceAnswer(['code.rhodecode.com:443']);
    expect(gov.isGovernedRemote(repo, 'ssh://rhodecode@code.rhodecode.com:3022/r')).toBe(true);
    expect(gov.isGovernedRemote(repo, 'https://code.rhodecode.com/r')).toBe(true);
    expect(gov.isGovernedRemote(repo, 'git@github.com:o/r.git')).toBe(false);
  });

  it("the repo's origin is read when no URL is given", () => {
    gov.recordGovernanceAnswer(['rc.example.com']);
    expect(gov.isGovernedRemote(repo)).toBe(false); // no origin yet
    git('remote', 'add', 'origin', 'ssh://git@rc.example.com:3022/team/app');
    expect(gov.isGovernedRemote(repo)).toBe(true);
  });

  it('R2: any configured remote decides — GitHub as origin, RhodeCode as a second remote is governed', () => {
    gov.recordGovernanceAnswer(['rc.example.com']);
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    expect(gov.isGovernedRemote(repo)).toBe(false);
    git('remote', 'add', 'rhodecode', 'ssh://git@rc.example.com:3022/team/app');
    expect(gov.isGovernedRemote(repo)).toBe(true);
    expect(gov.governanceOf(repo)).toEqual({ source: 'host', host: 'rc.example.com' });
    // A push to one destination is still judged by that destination alone.
    expect(gov.isGovernedRemote(repo, 'git@github.com:o/r.git')).toBe(false);
    // The notes written for the mirror carry no prompts either.
    setRepoConfig({ notesIncludePrompts: true });
    const sha = commit('a.txt');
    writeGitNotes(repo, [sha], noteData());
    const raw = git('notes', '--ref=origin', 'show', sha);
    expect(raw).not.toContain('sk-live');
    expect(raw).not.toContain('editsJson');
    expect(note(sha).origin.rhodecodeGoverned).toBe(true);
  });

  it('R2: a push URL that points at a governed host counts too', () => {
    gov.recordGovernanceAnswer(['rc.example.com']);
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    git('config', 'remote.origin.pushurl', 'https://rc.example.com/team/app');
    expect(gov.isGovernedRemote(repo)).toBe(true);
  });

  it('the latch holds: a host the server stops listing stays governed', () => {
    gov.recordGovernanceAnswer(['rc.example.com']);
    gov.recordGovernanceAnswer([]);
    expect(gov.readGovernanceCache()?.hosts).toEqual([]);
    expect(gov.readGovernanceCache()?.latched).toEqual(['rc.example.com']);
    expect(gov.isGovernedRemote(repo, 'https://rc.example.com/r')).toBe(true);
  });

  it('a failed refresh keeps the cache and the latch; a stale cache is refreshed', async () => {
    gov.recordGovernanceAnswer(['rc.example.com'], new Date(Date.now() - 2 * gov.GOVERNANCE_TTL_MS));
    const failing = vi.fn(async () => { throw new Error('offline'); });
    expect(await gov.refreshRhodeCodeGovernance({ fetchHosts: failing })).toBe(false);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(gov.isGovernedRemote(repo, 'https://rc.example.com/r')).toBe(true);
    const ok = vi.fn(async () => ({ hosts: ['other.example.com'] }));
    expect(await gov.refreshRhodeCodeGovernance({ fetchHosts: ok })).toBe(true);
    // Fresh now: no second call within the TTL.
    expect(await gov.refreshRhodeCodeGovernance({ fetchHosts: ok })).toBe(false);
    expect(ok).toHaveBeenCalledTimes(1);
    expect(gov.isGovernedRemote(repo, 'https://rc.example.com/r')).toBe(true);
    expect(gov.isGovernedRemote(repo, 'https://other.example.com/r')).toBe(true);
  });

  it('a malformed answer is not stored as "nothing is governed"', async () => {
    gov.recordGovernanceAnswer(['rc.example.com'], new Date(0));
    expect(await gov.refreshRhodeCodeGovernance({ fetchHosts: async () => ({ error: 'x' }) })).toBe(false);
    expect(gov.readGovernanceCache()?.hosts).toEqual(['rc.example.com']);
  });

  it('offline with no cache and no override: not governed, ordinary defaults', () => {
    git('remote', 'add', 'origin', 'ssh://git@rc.example.com:3022/team/app');
    expect(fs.existsSync(cacheFile())).toBe(false);
    expect(gov.isGovernedRemote(repo)).toBe(false);
    expect(promptTextDecision(repo)).toEqual({ include: false, source: 'default' });
  });

  it('.origin.json "rhodecodeGoverned": true turns it on without the network; false is no opt-out', () => {
    setRepoConfig({ rhodecodeGoverned: true });
    expect(gov.isGovernedRemote(repo)).toBe(true);
    gov.recordGovernanceAnswer(['rc.example.com']);
    git('remote', 'add', 'origin', 'https://rc.example.com/r');
    setRepoConfig({ rhodecodeGoverned: false });
    expect(gov.isGovernedRemote(repo)).toBe(true);
  });
});

describe('D3: governance wins over every opt-in', () => {
  beforeEach(() => {
    gov.recordGovernanceAnswer(['rc.example.com']);
    git('remote', 'add', 'origin', 'ssh://git@rc.example.com:3022/team/app');
  });

  it('promptTextDecision says rhodecode-governed over the repo and the machine opt-in', () => {
    setRepoConfig({ notesIncludePrompts: true });
    fs.mkdirSync(path.dirname(machineConfig()), { recursive: true });
    fs.writeFileSync(machineConfig(), JSON.stringify({ notesIncludePrompts: true }));
    expect(promptTextDecision(repo)).toEqual({ include: false, source: 'rhodecode-governed' });
    expect(gov.governanceStatusLine(repo, { notesIncludePrompts: true })).toMatch(
      /RhodeCode-governed \(RhodeCode host rc\.example\.com\).*ignored: \.origin\.json notesIncludePrompts, ~\/\.origin\/config\.json notesIncludePrompts/,
    );
  });

  it('governed + notesIncludePrompts: true → only allow-listed keys; no text, editsJson, files or prompts', () => {
    setRepoConfig({ notesIncludePrompts: true });
    const sha = commit('a.txt');
    writeGitNotes(repo, [sha], noteData());
    const raw = git('notes', '--ref=origin', 'show', sha);
    expect(raw).not.toContain('sk-live');
    expect(raw).not.toContain('editsJson');
    expect(raw).not.toContain('secret-plan.md');
    const n = JSON.parse(raw);
    for (const key of Object.keys(n.origin)) {
      expect([...GOVERNED_LEGACY_NOTE_KEYS, 'promptTextWithheld', 'rhodecodeGoverned']).toContain(key);
    }
    expect(n.origin).toMatchObject({ sessionId: 'sess-or108', agent: 'claude-code', promptCount: 4, promptTextWithheld: true, rhodecodeGoverned: true });
    // The canonical record is untouched by the filter and readers still find the session.
    expect(validateFull(n[ATTRIBUTION_RECORD_NOTE_KEY]).ok).toBe(true);
    expect(getSessionContextForCommit(repo, sha)?.sessionId).toBe('sess-or108');
    expect(isAiCommit(repo, sha)).toBe(true);
  });

  it('governed + sealing requested (key cached) → no `sealed`; the same repo ungoverned would seal', () => {
    setRepoConfig({ notesEncryptPrompts: true });
    const sha = commit('a.txt');
    writeGitNotes(repo, [sha], noteData());
    expect(note(sha).origin).not.toHaveProperty('sealed');
    expect(note(sha).origin).not.toHaveProperty('prompts');

    // Control: drop governance (fresh HOME cache, no override) → sealed is written.
    fs.rmSync(cacheFile(), { force: true });
    git('remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    const other = commit('b.txt');
    writeGitNotes(repo, [other], noteData());
    expect(note(other).origin).toHaveProperty('sealed');
  });
});

describe('not governed: the note is as before, plus the new record fields', () => {
  it('legacy keeps prompts/editsJson (metadata-only), record gains prompt_count and diff_stats', () => {
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    commit('base.txt', 'one\ntwo\nthree\n');
    const sha = commit('base.txt', 'one\nTWO\nthree\nfour\n');
    writeGitNotes(repo, [sha], noteData());
    const n = note(sha);
    expect(n.origin).not.toHaveProperty('rhodecodeGoverned');
    expect(Array.isArray(n.origin.prompts)).toBe(true);
    expect(n.origin.prompts[0].editsJson).toBeDefined();
    expect(n.origin.filesRead).toEqual(['secret-plan.md']);
    const record = n[ATTRIBUTION_RECORD_NOTE_KEY];
    expect(record.revision.diff_stats).toEqual({ lines_added: 2, lines_removed: 1 });
    expect(record.contributions[0].session.prompt_count).toBe(4);
    expect(validateFull(record).ok).toBe(true);
  });
});

describe('D2: prompt_count and diff_stats are the commit\'s, and stable', () => {
  const SHA = 'a'.repeat(40);
  const opts = { recordedAt: new Date('2026-11-26T10:00:00Z'), producerVersion: '0.0.0-test' };

  it('an attested iteration gives index + 1 whatever the session count says (S6 holds)', () => {
    const { record } = buildAttributionRecordForCommit(SHA, {
      sessionId: 'sess-1', agentId: 'codex', iterationIndexBySha: { [SHA]: 2 }, promptCount: 9,
    }, opts);
    expect(record!.contributions[0].session.prompt_count).toBe(3);
    expect(validateFull(record).ok).toBe(true);
  });

  it('hg/svn have no iteration: the session count is used; a zero or broken count is left out', () => {
    const hg = buildAttributionRecordForCommit('b'.repeat(40), { sessionId: 'sess-1', agentId: 'codex', promptCount: 5 }, { ...opts, vcs: 'hg' });
    expect(hg.record!.contributions[0].session.prompt_count).toBe(5);
    const svn = buildAttributionRecordForCommit('42', {
      sessionId: 'sess-1', agentId: 'codex', promptCount: 2, diffStatsBySha: { 42: { added: 3, removed: 0 } },
    }, { ...opts, vcs: 'svn' });
    expect(svn.record!.revision).toEqual({ vcs: 'svn', id: '42', diff_stats: { lines_added: 3, lines_removed: 0 } });
    expect(validateFull(svn.record).ok).toBe(true);
    for (const promptCount of [0, -1, 1.5, NaN]) {
      const r = buildAttributionRecordForCommit(SHA, { sessionId: 'sess-1', agentId: 'codex', promptCount }, opts);
      expect(r.record!.contributions[0].session).not.toHaveProperty('prompt_count');
    }
    expect(sessionPromptCount({ prompts: ['a', 'b'], promptIndexBase: 3 })).toBe(5);
    expect(sessionPromptCount({ prompts: 'x' as any })).toBeUndefined();
  });

  it('a rewrite of the same note keeps the first prompt_count (no fingerprint churn)', () => {
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    const sha = commit('a.txt', 'x\ny\n');
    writeGitNotes(repo, [sha], noteData({ attribution: { sessionId: 'sess-or108', agentId: 'claude-code', promptCount: 2 } }));
    const first = note(sha)[ATTRIBUTION_RECORD_NOTE_KEY];
    writeGitNotes(repo, [sha], noteData({ attribution: { sessionId: 'sess-or108', agentId: 'claude-code', promptCount: 7 } }));
    const second = note(sha)[ATTRIBUTION_RECORD_NOTE_KEY];
    expect(first.contributions[0].session.prompt_count).toBe(2);
    expect(second.contributions[0].session.prompt_count).toBe(2);
    expect(second.revision.diff_stats).toEqual(first.revision.diff_stats);
    expect(second.revision.diff_stats).toEqual({ lines_added: 2, lines_removed: 0 });
  });

  it('preserveRecordedPromptCount leaves another session and an invalid stored record alone', () => {
    const build = (sessionId: string, promptCount: number) => JSON.stringify({
      origin: {}, [ATTRIBUTION_RECORD_NOTE_KEY]: buildAttributionRecordForCommit(SHA, { sessionId, agentId: 'codex', promptCount }, opts).record,
    });
    expect(JSON.parse(preserveRecordedPromptCount(build('sess-1', 2), build('sess-1', 6), SHA))[ATTRIBUTION_RECORD_NOTE_KEY].contributions[0].session.prompt_count).toBe(2);
    expect(preserveRecordedPromptCount(build('sess-2', 2), build('sess-1', 6), SHA)).toBe(build('sess-1', 6));
    expect(preserveRecordedPromptCount('{"attribution_record":{"bad":true}}', build('sess-1', 6), SHA)).toBe(build('sess-1', 6));
  });

  it('root commits and binary files: counted against the empty tree, binaries skipped', () => {
    const sha = commit('a.txt', '1\n2\n3\n');
    fs.writeFileSync(path.join(repo, 'b.bin'), Buffer.from([0, 1, 2, 0, 255]));
    git('add', '.');
    git('commit', '-q', '-m', 'bin');
    const bin = git('rev-parse', 'HEAD');
    writeGitNotes(repo, [sha, bin], noteData());
    expect(note(sha)[ATTRIBUTION_RECORD_NOTE_KEY].revision.diff_stats).toEqual({ lines_added: 3, lines_removed: 0 });
    expect(note(bin)[ATTRIBUTION_RECORD_NOTE_KEY].revision.diff_stats).toEqual({ lines_added: 0, lines_removed: 0 });
  });

  it('patch and numstat counters', () => {
    const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-old\n+new\n+more\ndiff --git a/y b/y\nnew file mode 100644\n--- /dev/null\n+++ b/y\n@@ -0,0 +1 @@\n+y\n';
    expect(diffStatsFromPatch(patch)).toEqual({ added: 3, removed: 1 });
    expect(diffStatsFromNumstat('2\t1\tx\n-\t-\tb.bin\n')).toEqual({ added: 2, removed: 1 });
    expect(diffStatsFromNumstat('garbage')).toBeNull();
  });
});

describe('D4: origin-sessions never goes to a governed remote', () => {
  it('governed origin → null for every trigger and pushStrategy always; ungoverned keeps the old rules', () => {
    git('remote', 'add', 'origin', 'ssh://git@rc.example.com:3022/team/app');
    setRepoConfig({ notesIncludePrompts: true });
    expect(sessionBranchPushTarget(repo, { pushStrategy: 'always' }, 'publish-moment')).toEqual({ kind: 'origin' });
    gov.recordGovernanceAnswer(['rc.example.com']);
    for (const trigger of ['publish-moment', 'pre-push'] as const) {
      expect(sessionBranchPushTarget(repo, { pushStrategy: 'always' }, trigger)).toBeNull();
      expect(sessionBranchPushTarget(repo, {}, trigger)).toBeNull();
    }
  });

  it('snapshotRepo on a governed host (URL or remote name) → null; elsewhere → the snapshot', () => {
    git('remote', 'add', 'origin', 'git@github.com:o/r.git');
    git('remote', 'add', 'snap', 'https://rc.example.com/team/snapshots');
    gov.recordGovernanceAnswer(['rc.example.com']);
    expect(sessionBranchPushTarget(repo, { snapshotRepo: 'ssh://git@rc.example.com:3022/team/snap' }, 'pre-push')).toBeNull();
    expect(sessionBranchPushTarget(repo, { snapshotRepo: 'snap' }, 'pre-push')).toBeNull();
    expect(sessionBranchPushTarget(repo, { snapshotRepo: 'git@github.com:o/snap.git' }, 'pre-push')).toEqual({ kind: 'snapshot', remote: 'git@github.com:o/snap.git' });
  });

  it('pushSessionBranchTo refuses a governed destination on its own (defense in depth)', async () => {
    const { pushSessionBranchTo } = await import('../local-entrypoint.js');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-or108-bare-'));
    try {
      execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' });
      commit('a.txt');
      git('branch', 'origin-sessions');
      git('remote', 'add', 'origin', bare);
      // Ungoverned local bare: the push goes.
      expect(pushSessionBranchTo(repo, { kind: 'origin' })).toBe(true);
      setRepoConfig({ rhodecodeGoverned: true });
      git('commit', '-q', '--allow-empty', '-m', 'more');
      git('branch', '-f', 'origin-sessions');
      expect(pushSessionBranchTo(repo, { kind: 'origin' })).toBe(false);
      expect(pushSessionBranchTo(repo, { kind: 'snapshot', remote: bare })).toBe(false);
      expect(execFileSync('git', ['rev-parse', 'refs/heads/origin-sessions'], { cwd: bare, encoding: 'utf-8' }).trim())
        .not.toBe(git('rev-parse', 'HEAD'));
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});
