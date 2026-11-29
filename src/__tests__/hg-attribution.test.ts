// OR-51: Mercurial capture, publish and export (hg-attribution.ts).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  rangeToRevset, exportHgAttributionRecords, listHgRangeRevisions, runHgCommitHook, pickHgSession,
  withHgHook, withoutHgHook, hgHookLine, installHgHook, removeHgHook, findHgRoot, hgEnv, hgChangesetFiles, type HgHookDeps,
  hgRewriteHookLine, hgGraftHookLine, withHgHooks, hgRewriteKind, hgSourcesFromExtras, parseHgExtras,
} from '../hg-attribution.js';
import { memoryHgRecordJournal } from '../hg-record-journal.js';
import { buildAttributionRecordForCommit } from '../attribution-note.js';
import { AttributionExportError } from '../attribution-export.js';

const HAS_HG = spawnSync('hg', ['--version'], { encoding: 'utf-8' }).status === 0;
const SESSION = '6f1c2d3e-0000-4000-8000-00000000abcd';

function hgRecord(node: string) {
  const b = buildAttributionRecordForCommit(node, { sessionId: SESSION, agentId: 'claude-code' } as any,
    { recordedAt: new Date('2026-11-19T10:00:00Z'), producerVersion: '0.20261119.1200', vcs: 'hg' });
  if (!('record' in b) || !b.record) throw new Error(`no record: ${(b as any).reason}`);
  return b.record as any;
}
const grant = (repoId = 77) => `h.${Buffer.from(JSON.stringify({ repo_id: repoId })).toString('base64url')}.s`;

describe('rangeToRevset', () => {
  it('translates Git range syntax', () => {
    expect(rangeToRevset('abc')).toBe('::"abc"');
    expect(rangeToRevset('A..B')).toBe('only("B", "A")');
    expect(rangeToRevset('A...B')).toBe('only("A", "B") + only("B", "A")');
    expect(rangeToRevset('abc^..abc')).toBe('only("abc", "abc"^)');
    expect(rangeToRevset('x~2..y^2')).toBe('only("y"^2, "x"~2)');
  });
  it('rejects what the Git export rejects', () => {
    expect(() => rangeToRevset('a..b..c')).toThrow(AttributionExportError);
    expect(() => rangeToRevset('-r')).toThrow(AttributionExportError);
    expect(() => rangeToRevset('a;b')).toThrow(AttributionExportError);
  });
});

describe('the hg record builder', () => {
  it('builds a commit-level hg record and keeps git the default', () => {
    const node = 'a'.repeat(40);
    expect(hgRecord(node).revision).toEqual({ vcs: 'hg', id: node });
    const git = buildAttributionRecordForCommit(node, { sessionId: SESSION, agentId: 'claude-code' } as any,
      { recordedAt: new Date(), producerVersion: '1' });
    expect((git as any).record.revision.vcs).toBe('git');
    const bad = buildAttributionRecordForCommit('a'.repeat(64), { sessionId: SESSION, agentId: 'claude-code' } as any,
      { recordedAt: new Date(), producerVersion: '1', vcs: 'hg' });
    expect((bad as any).reason).toMatch(/hg node/);
  });
});

describe.skipIf(!HAS_HG)('export in a real Mercurial repository', () => {
  let dir = '';
  let nodes: string[] = [];
  const hg = (...args: string[]) => {
    const r = spawnSync('hg', ['--config', 'ui.username=Test <t@example.com>', ...args], { cwd: dir, env: hgEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-'));
    hg('init');
    for (const n of [1, 2, 3]) {
      fs.writeFileSync(path.join(dir, 'f.txt'), `v${n}\n`);
      hg('commit', '-A', '-m', `c${n}`);
    }
    nodes = hg('log', '-r', 'sort(all(), rev)', '-T', '{node}\\n').trim().split('\n');
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('lists ranges like git rev-list, root included', () => {
    expect(findHgRoot(dir)).toBe(fs.realpathSync(dir) === dir ? dir : findHgRoot(dir));
    expect(listHgRangeRevisions(dir, `${nodes[0]}..${nodes[2]}`)).toEqual([nodes[1], nodes[2]]);
    expect(listHgRangeRevisions(dir, `${nodes[2]}^..${nodes[2]}`)).toEqual([nodes[2]]);
    expect(listHgRangeRevisions(dir, `${nodes[0]}^..${nodes[0]}`)).toEqual([nodes[0]]);
    expect(listHgRangeRevisions(dir, nodes[1])).toEqual([nodes[0], nodes[1]]);
    expect(() => listHgRangeRevisions(dir, 'nosuchrev')).toThrow(AttributionExportError);
  });

  it('reads records from Origin with the grant, skipping a mismatched one', async () => {
    let sent: any = null;
    const fetchImpl = async (url: string, init: any) => {
      sent = { url, body: JSON.parse(init.body) };
      return { ok: true, status: 200, json: async () => ({ records: [
        { revisionId: nodes[1], record: hgRecord(nodes[1]) },
        { revisionId: nodes[2], record: hgRecord(nodes[0]) },
      ] }) };
    };
    const env = { ORIGIN_RHODECODE_READ_GRANT: grant(), ORIGIN_RHODECODE_API_URL: 'https://origin.test/' };
    const out = await exportHgAttributionRecords(dir, `${nodes[0]}..${nodes[2]}`, { env, fetchImpl });
    expect(sent.url).toBe('https://origin.test/api/rhodecode/attribution/revisions:lookup');
    expect(sent.body).toMatchObject({ repoId: 77, vcs: 'hg', revisionIds: [nodes[1], nodes[2]] });
    expect(out.records.map((r: any) => r.revision.id)).toEqual([nodes[1]]);
    expect(out.skipped).toEqual([{ sha: nodes[2], reason: 'revision-mismatch', message: expect.any(String) }]);
  });

  it('is a usage error without a grant, and an origin-api error when Origin refuses', async () => {
    await expect(exportHgAttributionRecords(dir, nodes[0], { env: {} })).rejects.toMatchObject({ kind: 'usage' });
    const refuse = async () => ({ ok: false, status: 403, json: async () => ({}) });
    const env = { ORIGIN_RHODECODE_READ_GRANT: grant(), ORIGIN_RHODECODE_API_URL: 'https://origin.test' };
    const err = await exportHgAttributionRecords(dir, nodes[0], { env, fetchImpl: refuse }).catch((e) => e);
    expect(err).toMatchObject({ kind: 'origin-api' });
    expect(String(err.message)).not.toContain(env.ORIGIN_RHODECODE_READ_GRANT);
  });
});

describe.skipIf(!HAS_HG)('a largefiles repository', () => {
  it('is read with the largefiles extension switched on', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-lf-'));
    const hg = (...args: string[]) => {
      const r = spawnSync('hg', ['--config', 'extensions.largefiles=', '--config', 'ui.username=T <t@example.com>', ...args],
        { cwd: dir, env: hgEnv(), encoding: 'utf-8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    };
    try {
      hg('init');
      fs.writeFileSync(path.join(dir, 'big.bin'), 'x'.repeat(1024));
      hg('add', '--large', 'big.bin');
      hg('commit', '-m', 'large');
      const req = ['requires', 'store/requires'].map((f) => {
        try { return fs.readFileSync(path.join(dir, '.hg', f), 'utf-8'); } catch { return ''; }
      }).join('');
      expect(req).toContain('largefiles');
      const node = hg('log', '-r', '.', '-T', '{node}').trim();
      expect(listHgRangeRevisions(dir, node)).toEqual([node]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the hg commit hook', () => {
  let root = '';
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-hook-'));
    fs.mkdirSync(path.join(root, '.hg'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const deps = (patch: Partial<HgHookDeps> = {}): HgHookDeps & { calls: string[] } => {
    const calls: string[] = [];
    return {
      calls,
      env: { HG_NODE: 'c'.repeat(40) },
      cwd: root,
      loggedIn: () => true,
      // R12: the lone session announced this commit (pre-tool-use claim, turn 0 open).
      liveSessions: () => [{
        sessionId: SESSION, repoPath: root, agentSlug: 'claude-code', status: 'RUNNING',
        commitCommandInFlight: { at: '2026-11-19T09:59:58Z', toolCallId: 't0', cwd: root, turn: 0 },
      }],
      defaultPath: () => 'https://code.example.com/acme/hg-repo',
      cliVersion: () => '0.20261119.1200',
      publish: async () => { calls.push('publish'); return {}; },
      isRetriable: (e: any) => !e?.status || e.status >= 500,
      enqueue: () => { calls.push('enqueue'); },
      drain: async () => { calls.push('drain'); },
      log: () => {},
      now: () => new Date('2026-11-19T10:00:00Z'),
      // OR-71: a plain commit (no rewrite extras) unless a test says otherwise.
      extras: () => ({}),
      ...patch,
    };
  };

  // OR-71: a changeset rebase, histedit or graft wrote is never the live session's.
  describe('on a rewritten changeset', () => {
    const OLD = 'a'.repeat(40);
    // R1: the commit hook carries nothing; graft goes through post-graft.
    it.each(['amend_source', 'rebase_source', 'histedit_source', 'source'])('%s → rewrite, nothing published', async (key) => {
      const d = deps({ extras: () => ({ branch: 'default', [key]: OLD }) });
      expect(await runHgCommitHook(d)).toBe('rewrite');
      expect(d.calls).toEqual([]);
    });
    it('without a picked session the extras are not read (a person\'s commit pays nothing)', async () => {
      let read = 0;
      const journal = memoryHgRecordJournal();
      journal.write(root, OLD, { any: 1 }); // a journal with agent records changes nothing
      const d = deps({ liveSessions: () => [], journal, extras: () => { read++; return { source: OLD }; } });
      expect(await runHgCommitHook(d)).toBe('no-session');
      expect(read).toBe(0);
      expect(d.calls).toEqual([]);
    });
    it('a node the repository no longer has gets nothing', async () => {
      const d = deps({ extras: () => 'unknown' });
      expect(await runHgCommitHook(d)).toBe('gone');
      expect(d.calls).toEqual([]);
    });
    it('extras hg cannot read: the plain commit path, as before', async () => {
      expect(await runHgCommitHook(deps({ extras: () => null }))).toBe('published');
    });
  });

  describe('the record journal (OR-71)', () => {
    const node = 'c'.repeat(40);
    it('keeps the record when published and when queued, not when refused', async () => {
      const published = memoryHgRecordJournal();
      expect(await runHgCommitHook(deps({ journal: published }))).toBe('published');
      expect(published.read(root, node)?.revision).toEqual({ vcs: 'hg', id: node });
      const queued = memoryHgRecordJournal();
      expect(await runHgCommitHook(deps({ journal: queued, publish: async () => { throw Object.assign(new Error('down'), { status: 503 }); } }))).toBe('queued');
      expect(queued.read(root, node)).not.toBeNull();
      const refused = memoryHgRecordJournal();
      expect(await runHgCommitHook(deps({ journal: refused, publish: async () => { throw Object.assign(new Error('no'), { status: 403 }); } }))).toBe('refused');
      expect(refused.entries.size).toBe(0);
    });
    it('a journal that throws does not fail the hook', async () => {
      const journal = { read: () => null, write: () => { throw new Error('disk full'); } };
      expect(await runHgCommitHook(deps({ journal }))).toBe('published');
    });
  });

  it('publishes a record for the one live session', async () => {
    let payload: any;
    const d = deps({ publish: async (p) => { payload = p; return {}; } });
    expect(await runHgCommitHook(d)).toBe('published');
    expect(payload).toMatchObject({ vcs: 'hg', revisionId: 'c'.repeat(40), repoUrl: 'https://code.example.com/acme/hg-repo' });
    expect(payload).not.toHaveProperty('sessionId');
    expect(payload.record.revision).toEqual({ vcs: 'hg', id: 'c'.repeat(40) });
  });

  it('is a no-op without login, without a session, or with two sessions', async () => {
    expect(await runHgCommitHook(deps({ loggedIn: () => false }))).toBe('not-logged-in');
    expect(await runHgCommitHook(deps({ liveSessions: () => [] }))).toBe('no-session');
    const two = [{ sessionId: SESSION, repoPath: root }, { sessionId: 'other-1', repoPath: path.join(root, 'sub') }];
    const d = deps({ liveSessions: () => two });
    expect(await runHgCommitHook(d)).toBe('no-session');
    expect(d.calls).toEqual([]);
  });

  it('queues a retriable failure and drops a refusal', async () => {
    const down = deps({ publish: async () => { throw Object.assign(new Error('down'), { status: 503 }); } });
    expect(await runHgCommitHook(down)).toBe('queued');
    expect(down.calls).toEqual(['enqueue']);
    const refused = deps({ publish: async () => { throw Object.assign(new Error('no'), { status: 403 }); } });
    expect(await runHgCommitHook(refused)).toBe('refused');
    expect(refused.calls).toEqual([]);
  });

  it('never throws', async () => {
    expect(await runHgCommitHook(deps({ liveSessions: () => { throw new Error('boom'); } }))).toBe('error');
  });

  it('picks only sessions inside the repository', () => {
    expect(pickHgSession([{ sessionId: 'x', repoPath: '/elsewhere' }], root).session).toBeNull();
    expect(pickHgSession([{ sessionId: 'x', repoPath: root, status: 'ENDED' }], root).session).toBeNull();
  });

  // OR-70 R10: several live sessions in one clone — the `hg commit` claim decides.
  describe('with several live sessions', () => {
    const NOW = new Date('2026-11-19T10:00:00Z');
    const claim = (over: Record<string, unknown> = {}) => ({
      at: new Date(NOW.getTime() - 3_000).toISOString(), toolCallId: 't1', cwd: root, turn: 4, ...over,
    });
    const live = (id: string, extra: Record<string, unknown> = {}) =>
      ({ sessionId: id, repoPath: root, agentSlug: 'claude-code', status: 'RUNNING', lastClosedTurnIndex: 3, ...extra });

    it('(a) publishes for the one whose claim is live here', async () => {
      const logs: any[] = [];
      let payload: any;
      const d = deps({
        liveSessions: () => [live('idle-1'), live(SESSION, { commitCommandInFlight: claim() })],
        publish: async (p) => { payload = p; return {}; },
        log: (e, m, data) => { logs.push([e, m, data]); },
      });
      expect(await runHgCommitHook(d)).toBe('published');
      expect(JSON.stringify(payload.record.contributions)).toContain(SESSION);
      expect(JSON.stringify(payload.record.contributions)).not.toContain('idle-1');
      expect(logs).toContainEqual(['hg-commit', 'published', { sessionId: SESSION, via: 'commit command in flight' }]);
    });

    it('(b) no claims: no-session, and the log says why', async () => {
      const logs: any[] = [];
      const d = deps({ liveSessions: () => [live('a'), live('b')], log: (e, m, data) => { logs.push([e, m, data]); } });
      expect(await runHgCommitHook(d)).toBe('no-session');
      expect(logs).toContainEqual(['hg-commit', 'no-session', { live: 2, why: 'no session announced a commit here' }]);
      expect(d.calls).toEqual([]);
    });

    it('(c) claims from both: no-session', () => {
      const pick = pickHgSession([live('a', { commitCommandInFlight: claim() }), live('b', { commitCommandInFlight: claim() })], root, NOW.getTime());
      expect(pick).toEqual({ session: null, live: 2, why: 'several sessions announced a commit here' });
    });

    it('(d) a claim past its TTL or from a closed turn does not count', () => {
      const old = claim({ at: new Date(NOW.getTime() - 11 * 60_000).toISOString() });
      expect(pickHgSession([live('a'), live('b', { commitCommandInFlight: old })], root, NOW.getTime()).session).toBeNull();
      const closed = live('b', { commitCommandInFlight: claim({ turn: 3 }) });
      expect(pickHgSession([live('a'), closed], root, NOW.getTime()).session).toBeNull();
      const ended = claim({ endedAt: new Date(NOW.getTime() - 60_000).toISOString(), at: new Date(NOW.getTime() - 120_000).toISOString() });
      expect(pickHgSession([live('a'), live('b', { commitCommandInFlight: ended })], root, NOW.getTime()).session).toBeNull();
    });

    it('(e) a claim made in another hg clone does not count', () => {
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-other-'));
      fs.mkdirSync(path.join(other, '.hg'));
      try {
        const elsewhere = live('b', { commitCommandInFlight: claim({ cwd: other }) });
        expect(pickHgSession([live('a'), elsewhere], root, NOW.getTime()).session).toBeNull();
        // A claim from a subdirectory of THIS clone counts.
        fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
        const sub = live('b', { commitCommandInFlight: claim({ cwd: path.join(root, 'sub') }) });
        expect(pickHgSession([live('a'), sub], root, NOW.getTime()).session?.sessionId).toBe('b');
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    });

    it('(f) one live session without a claim: no longer taken on its own (R12)', () => {
      expect(pickHgSession([live('a')], root, NOW.getTime()))
        .toEqual({ session: null, live: 1, why: 'the only live session did not announce a commit here' });
    });
  });

  // OR-70 R12 (Ревью №14): one live session is not proof — a person commits while the agent's window is open.
  describe('with one live session', () => {
    const NOW = new Date('2026-11-19T10:00:00Z');
    const live = (extra: Record<string, unknown> = {}) =>
      ({ sessionId: SESSION, repoPath: root, agentSlug: 'claude-code', status: 'RUNNING', lastClosedTurnIndex: 3, ...extra });
    const openTurn = (files: string[]) => ({
      activeTurn: { index: 4 },
      liveEdits: [{ promptIndex: 4, edits: files.map((file) => ({ file })) }],
    });
    const run = async (session: Record<string, unknown>, files: string[]) => {
      const logs: any[] = [];
      let payload: any;
      const d = deps({
        liveSessions: () => [session as any],
        changesetFiles: () => files,
        publish: async (p) => { payload = p; return {}; },
        log: (e, m, data) => { logs.push([e, m, data]); },
      });
      return { outcome: await runHgCommitHook(d), logs, payload, calls: d.calls };
    };

    it("(a) a person's commit, the agent's turn closed, no claim → no-session", async () => {
      const r = await run(live(), ['calc.py']);
      expect(r.outcome).toBe('no-session');
      expect(r.logs).toContainEqual(['hg-commit', 'no-session', { live: 1, why: 'the only live session did not announce a commit here' }]);
      expect(r.calls).toEqual([]);
    });

    it('(b) the session announced the commit → published via the claim', async () => {
      const claim = { at: new Date(NOW.getTime() - 2_000).toISOString(), toolCallId: 't1', cwd: root, turn: 4 };
      const r = await run(live({ commitCommandInFlight: claim }), ['calc.py']);
      expect(r.outcome).toBe('published');
      expect(r.logs).toContainEqual(['hg-commit', 'published', { sessionId: SESSION, via: 'commit command in flight' }]);
    });

    it("(c) open turn whose ledger holds a changeset file, no claim → published", async () => {
      const r = await run(live(openTurn(['calc.py'])), ['README', 'calc.py']);
      expect(r.outcome).toBe('published');
      expect(r.logs).toContainEqual(['hg-commit', 'published', { sessionId: SESSION, via: "open turn's ledger holds a changeset file" }]);
    });

    it('(c) a ledger path relative to a session started in a subdirectory still matches', () => {
      const sub = path.join(root, 'pkg');
      const s = live({ repoPath: sub, ...openTurn(['calc.py']) });
      expect(pickHgSession([s as any], root, NOW.getTime(), findHgRoot, () => ['pkg/calc.py']).session?.sessionId).toBe(SESSION);
      expect(pickHgSession([s as any], root, NOW.getTime(), findHgRoot, () => ['calc.py']).session).toBeNull();
    });

    it("(d) open turn, but the changeset's files are not in its ledger → no-session", async () => {
      expect((await run(live(openTurn(['other.py'])), ['calc.py'])).outcome).toBe('no-session');
      // A turn already closed by Stop is not open, whatever activeTurn still says.
      expect((await run(live({ ...openTurn(['calc.py']), lastClosedTurnIndex: 4 }), ['calc.py'])).outcome).toBe('no-session');
      // hg could not list the changeset: no evidence.
      expect((await run(live(openTurn(['calc.py'])), [])).outcome).toBe('no-session');
    });
  });
});

describe.skipIf(!HAS_HG)('hgChangesetFiles', () => {
  it("lists a changeset's files root-relative, and nothing for an unknown node", () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-files-')));
    const hg = (...a: string[]) => spawnSync('hg', ['--noninteractive', ...a], { cwd: dir, env: hgEnv(), encoding: 'utf-8' }).stdout;
    try {
      hg('init');
      fs.mkdirSync(path.join(dir, 'pkg'));
      fs.writeFileSync(path.join(dir, 'pkg', 'calc.py'), 'x = 1\n');
      fs.writeFileSync(path.join(dir, 'README'), 'r\n');
      hg('commit', '-A', '-u', 'T', '-m', 'one');
      const node = hg('log', '-r', '.', '-T', '{node}').trim();
      expect(hgChangesetFiles(dir, node).sort()).toEqual(['README', 'pkg/calc.py']);
      expect(hgChangesetFiles(dir, 'f'.repeat(40))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('rewrite extras', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  it('parses extras and reads every source, histedit\'s list included', () => {
    const extras = parseHgExtras(`branch=default\x1fhistedit_source=${a},${b}\x1famend_source=${a}`);
    expect(extras).toEqual({ branch: 'default', histedit_source: `${a},${b}`, amend_source: a });
    expect(hgSourcesFromExtras(extras, ['amend_source', 'histedit_source'])).toEqual([a, b]);
    expect(hgSourcesFromExtras({ source: 'not-a-node' }, ['source'])).toEqual([]);
  });
  it('tells a rewrite from a graft from a plain commit', () => {
    expect(hgRewriteKind({ rebase_source: a })).toBe('rewrite');
    expect(hgRewriteKind({ source: a, amend_source: b })).toBe('rewrite');
    expect(hgRewriteKind({ source: a })).toBe('graft');
    expect(hgRewriteKind({ branch: 'default' })).toBeNull();
    expect(hgRewriteKind(null)).toBeNull();
  });
});

describe('hgrc install', () => {
  const line = hgHookLine(['/usr/bin/node', '/opt/origin/dist/index.js']);
  it('adds once, keeps other hooks, and removes only its own line', () => {
    const user = '[ui]\nusername = Me\n\n[hooks]\ncommit.mine = echo hi\n';
    const once = withHgHook(user, line);
    expect(withHgHook(once, line)).toBe(once);
    expect(once).toContain('commit.mine = echo hi');
    expect(once).toContain(line);
    expect(withoutHgHook(once)).toBe(user);
    expect(withHgHook('', line)).toBe(`[hooks]\n${line}\n`);
  });
  // OR-71: the commit hook and the txnclose rewrite hook, as a pair.
  it('sets all three lines once, refreshes a stale one, keeps other hooks, removes all three', () => {
    const cmd = ['/usr/bin/node', '/opt/origin/dist/index.js'];
    const user = '[ui]\nusername = Me\n\n[hooks]\ncommit.mine = echo hi\ntxnclose.mine = echo bye\npost-graft.mine = echo g\n';
    const both = withHgHooks(user, cmd);
    expect(both).toContain(hgHookLine(cmd));
    expect(both).toContain(hgRewriteHookLine(cmd));
    expect(both).toContain(hgGraftHookLine(cmd));
    expect(hgRewriteHookLine(cmd)).toBe('txnclose.origin = /usr/bin/node /opt/origin/dist/index.js hooks hg-rewrite');
    expect(hgGraftHookLine(cmd)).toBe('post-graft.origin = /usr/bin/node /opt/origin/dist/index.js hooks hg-rewrite');
    expect(withHgHooks(both, cmd)).toBe(both);
    expect(both).toContain('commit.mine = echo hi');
    expect(both).toContain('txnclose.mine = echo bye');
    expect(both).toContain('post-graft.mine = echo g');
    expect(both.indexOf('commit.origin')).toBeLessThan(both.indexOf('txnclose.origin'));
    expect(both.indexOf('txnclose.origin')).toBeLessThan(both.indexOf('post-graft.origin'));
    const moved = withHgHooks(both, ['/usr/bin/node', '/new/index.js']);
    expect(moved.match(/txnclose\.origin/g)).toHaveLength(1);
    expect(moved).toContain('txnclose.origin = /usr/bin/node /new/index.js hooks hg-rewrite');
    expect(moved.match(/post-graft\.origin/g)).toHaveLength(1);
    expect(moved).toContain('post-graft.origin = /usr/bin/node /new/index.js hooks hg-rewrite');
    expect(withoutHgHook(both)).toBe(user);
    expect(withHgHooks('', cmd)).toBe(`[hooks]\n${hgHookLine(cmd)}\n${hgRewriteHookLine(cmd)}\n${hgGraftHookLine(cmd)}\n`);
  });
  it('adds the rewrite and graft hooks to a repository that has only the OR-51 commit hook', () => {
    const cmd = ['/usr/bin/node', '/x.js'];
    const old = `[hooks]\n${hgHookLine(cmd)}\n`;
    const after = withHgHooks(old, cmd);
    expect(after).toContain(hgRewriteHookLine(cmd));
    expect(after).toContain(hgGraftHookLine(cmd));
    expect(after.match(/commit\.origin/g)).toHaveLength(1);
  });
  it('installs and removes in a repository', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hgrc-'));
    fs.mkdirSync(path.join(root, '.hg'));
    expect(installHgHook(root, ['/usr/bin/node', '/x.js'])).toBe(true);
    expect(installHgHook(root, ['/usr/bin/node', '/x.js'])).toBe(false);
    expect(removeHgHook(root)).toBe(true);
    expect(fs.readFileSync(path.join(root, '.hg', 'hgrc'), 'utf-8')).not.toContain('commit.origin');
    expect(fs.readFileSync(path.join(root, '.hg', 'hgrc'), 'utf-8')).not.toContain('txnclose.origin');
    expect(fs.readFileSync(path.join(root, '.hg', 'hgrc'), 'utf-8')).not.toContain('post-graft.origin');
    fs.rmSync(root, { recursive: true, force: true });
  });
});
