// OR-71: carrying Mercurial attribution records across amend, rebase,
// histedit and graft (hg-rewrite.ts), unit and in real repositories.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { carryHgRecord, runHgRewriteHook, dropSourceDescendants, type HgRewriteDeps, type HgRewriteCandidate } from '../hg-rewrite.js';
import { hgRewriteTxn, hgRewriteTrigger } from '../hg-rewrite-txn.js';
import { runHgCommitHook, hgEnv, type HgHookDeps } from '../hg-attribution.js';
import { memoryHgRecordJournal, fileHgRecordJournal } from '../hg-record-journal.js';
import { buildAttributionRecordForCommit } from '../attribution-note.js';
import { validateFull } from '../attribution-record.js';

const HAS_HG = spawnSync('hg', ['--version'], { encoding: 'utf-8' }).status === 0;
const HAS_EVOLVE = HAS_HG && spawnSync('hg', ['--config', 'extensions.evolve=', 'version'], { encoding: 'utf-8', env: hgEnv() }).stderr === '';
const S1 = '6f1c2d3e-0000-4000-8000-00000000abcd';
const S2 = '6f1c2d3e-0000-4000-8000-00000000beef';
const NOW = new Date('2026-11-25T10:00:00Z');
const OPTS = { recordedAt: NOW, producerVersion: '0.20261125.1000' };
const node = (c: string) => c.repeat(40);

function sourceRecord(id: string, over: Record<string, unknown> = {}) {
  const b = buildAttributionRecordForCommit(id, { sessionId: S1, agentId: 'claude-code', ...over } as any,
    { recordedAt: new Date('2026-11-25T09:00:00Z'), producerVersion: '0.20261124.1731', vcs: 'hg' });
  if (!('record' in b) || !b.record) throw new Error(`no record: ${(b as any).reason}`);
  return b.record as Record<string, any>;
}

describe('carryHgRecord', () => {
  const T = node('f');

  it('carries one source as a commit-level hg record of the target', () => {
    const src = sourceRecord(node('a'), { modelId: 'claude-opus-5-5', sessionStartedAt: '2026-11-25T08:00:00Z' });
    const built = carryHgRecord([{ id: node('a'), record: src }], T, OPTS) as any;
    expect(built.record).toMatchObject({
      revision: { vcs: 'hg', id: T }, attribution_level: 'commit', recorded_at: NOW.toISOString(),
      producer: { name: 'origin-cli', version: '0.20261125.1000' },
    });
    expect(built.record.contributions).toEqual([{
      evidence: 'session_capture', agent: { id: 'claude-code' }, model: { id: 'claude-opus-5-5' },
      session: { id: S1, started_at: '2026-11-25T08:00:00.000Z' },
    }]);
    expect(validateFull(built.record).ok).toBe(true);
  });

  it('leaves files, duration, usage behind: a line-level source carries commit-level', () => {
    const src = sourceRecord(node('a'), {
      sessionStartedAt: '2026-11-25T08:00:00Z', costUsd: 1.25,
      lineClaims: { [node('a')]: { status: 'proven', files: [{ path: 'src/a.py', ranges: [{ start_line: 1, end_line: 3 }] }] } },
    });
    expect(src.attribution_level).toBe('line');
    expect(src.contributions[0].session.duration_ms).toBeGreaterThan(0);
    expect(src.contributions[0].session.usage).toBeDefined();
    const c = (carryHgRecord([{ id: node('a'), record: src }], T, OPTS) as any).record.contributions[0];
    expect(c.files).toBeUndefined();
    expect(c.session).toEqual({ id: S1, started_at: '2026-11-25T08:00:00.000Z' });
    expect(JSON.stringify(c)).not.toMatch(/iterations|prompt_count|usage|duration_ms|diff_stats/);
  });

  it('folds two changesets of one session into one record', () => {
    const built = carryHgRecord([
      { id: node('a'), record: sourceRecord(node('a')) },
      { id: node('b'), record: sourceRecord(node('b')) },
    ], T, OPTS) as any;
    expect(built.record.contributions).toHaveLength(1);
    expect(built.record.contributions[0].session.id).toBe(S1);
  });

  it('carries nothing from a fold of two sessions (D3)', () => {
    expect(carryHgRecord([
      { id: node('a'), record: sourceRecord(node('a')) },
      { id: node('b'), record: sourceRecord(node('b'), { sessionId: S2 }) },
    ], T, OPTS)).toMatchObject({ reason: 'multi-session-fold' });
  });

  it('drops the model when one session names two (as OR-11)', () => {
    const built = carryHgRecord([
      { id: node('a'), record: sourceRecord(node('a'), { modelId: 'claude-opus-5-5' }) },
      { id: node('b'), record: sourceRecord(node('b'), { modelId: 'claude-sonnet-5-5' }) },
    ], T, OPTS) as any;
    expect(built.record.contributions[0].model).toBeUndefined();
    expect(built.record.contributions[0].agent).toEqual({ id: 'claude-code' });
  });

  it('a source without a record is manual work; one with a record still carries', () => {
    expect(carryHgRecord([{ id: node('a'), record: null }], T, OPTS)).toEqual({ reason: 'no-source-record' });
    const mixed = carryHgRecord([{ id: node('a'), record: null }, { id: node('b'), record: sourceRecord(node('b')) }], T, OPTS) as any;
    expect(mixed.record.contributions[0].session.id).toBe(S1);
  });

  it('ignores a record that names another revision or is not valid', () => {
    expect(carryHgRecord([{ id: node('a'), record: sourceRecord(node('b')) }], T, OPTS)).toEqual({ reason: 'no-source-record' });
    expect(carryHgRecord([{ id: node('a'), record: { schema_version: '1.0' } }], T, OPTS)).toEqual({ reason: 'no-source-record' });
  });
});

describe('hgRewriteTxn (E1-1)', () => {
  it('takes amend, rebase and cleanup, by the first line only', () => {
    for (const t of ['amend', 'rebase', 'cleanup', 'rebase\nsomething']) expect(hgRewriteTxn({ HG_TXNNAME: t })).toBe(t.split('\n')[0]);
    for (const t of ['commit', 'strip', 'repair', 'pull\nfile:///tmp/up', 'pull', 'unbundle\nremote:ssh', '', 'amendx']) {
      expect(hgRewriteTxn({ HG_TXNNAME: t })).toBeNull();
    }
    expect(hgRewriteTxn({})).toBeNull();
  });
  it('R1: takes the post-graft command hook by HG_HOOKTYPE, whatever the transaction', () => {
    expect(hgRewriteTrigger({ HG_HOOKTYPE: 'post-graft' })).toBe('post-graft');
    expect(hgRewriteTrigger({ HG_HOOKTYPE: 'txnclose', HG_TXNNAME: 'rebase' })).toBe('rebase');
    expect(hgRewriteTrigger({ HG_HOOKTYPE: 'txnclose', HG_TXNNAME: 'commit' })).toBeNull();
    expect(hgRewriteTrigger({ HG_HOOKTYPE: 'post-commit' })).toBeNull();
  });
});

describe('dropSourceDescendants (E1-3)', () => {
  it('drops a candidate that descends from a source', () => {
    const c: HgRewriteCandidate[] = [{ node: node('1'), sources: [node('a')] }, { node: node('2'), sources: [node('a')] }];
    expect(dropSourceDescendants(c, new Set([node('2')]))).toEqual([c[0]]);
  });
});

describe('runHgRewriteHook', () => {
  let root = '';
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-rewrite-'));
    fs.mkdirSync(path.join(root, '.hg'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const deps = (patch: Partial<HgRewriteDeps> = {}) => {
    const published: any[] = [];
    const calls: string[] = [];
    const journal = memoryHgRecordJournal();
    const d: HgRewriteDeps = {
      env: { HG_TXNNAME: 'rebase' },
      cwd: root,
      loggedIn: () => true,
      defaultPath: () => 'https://code.example.com/acme/hg-repo',
      cliVersion: () => OPTS.producerVersion,
      publish: async (p) => { published.push(p); return {}; },
      isRetriable: (e: any) => !e?.status || e.status >= 500,
      enqueue: () => { calls.push('enqueue'); },
      drain: async () => { calls.push('drain'); },
      log: () => {},
      now: () => NOW,
      journal,
      candidates: () => [{ node: node('f'), sources: [node('a')] }],
      ...patch,
    };
    return { d, published, calls, journal: (patch.journal ?? journal) as ReturnType<typeof memoryHgRecordJournal> };
  };

  it('exits early outside amend/rebase/cleanup, without looking for candidates', async () => {
    let looked = 0;
    for (const t of ['commit', 'strip', 'pull\nfile:///tmp/up']) {
      const { d, published } = deps({ env: { HG_TXNNAME: t }, candidates: () => { looked++; return []; } });
      expect(await runHgRewriteHook(d)).toBe('not-rewrite-txn');
      expect(published).toEqual([]);
    }
    expect(looked).toBe(0);
  });

  it('R1: post-graft looks for graft candidates, a transaction for rewrite candidates', async () => {
    const modes: string[] = [];
    const candidates = (_root: string, mode: string) => { modes.push(mode); return []; };
    expect(await runHgRewriteHook(deps({ env: { HG_HOOKTYPE: 'post-graft' }, candidates }).d)).toBe('no-candidates');
    expect(await runHgRewriteHook(deps({ env: { HG_HOOKTYPE: 'txnclose', HG_TXNNAME: 'cleanup' }, candidates }).d)).toBe('no-candidates');
    expect(modes).toEqual(['graft', 'rewrite']);
  });

  it('carries once across two transactions of one command (E1-4)', async () => {
    const { d, published, journal, calls } = deps();
    journal.write(root, node('a'), sourceRecord(node('a')));
    expect(await runHgRewriteHook(d)).toBe('carried=1');
    expect(await runHgRewriteHook({ ...d, env: { HG_TXNNAME: 'cleanup' } })).toBe('already-carried=1');
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({ vcs: 'hg', revisionId: node('f'), repoUrl: 'https://code.example.com/acme/hg-repo' });
    expect(published[0]).not.toHaveProperty('sessionId');
    expect(published[0].record.attribution_level).toBe('commit');
    expect(journal.read(root, node('f'))).toEqual(published[0].record);
    expect(journal.read(root, node('a'))).not.toBeNull(); // the old record stays
    expect(calls).toEqual(['drain']);
  });

  it('queues a retriable failure (and journals it); a 403 is logged, not retried', async () => {
    const down = deps({ publish: async () => { throw Object.assign(new Error('down'), { status: 503 }); } });
    down.journal.write(root, node('a'), sourceRecord(node('a')));
    expect(await runHgRewriteHook(down.d)).toBe('queued=1');
    expect(down.calls).toEqual(['enqueue']);
    expect(down.journal.read(root, node('f'))).not.toBeNull();

    const logs: unknown[] = [];
    const refused = deps({ publish: async () => { throw Object.assign(new Error('no'), { status: 403 }); }, log: (e, m, x) => { logs.push([e, m, x]); } });
    refused.journal.write(root, node('a'), sourceRecord(node('a')));
    expect(await runHgRewriteHook(refused.d)).toBe('refused=1');
    expect(refused.calls).toEqual([]);
    expect(refused.journal.read(root, node('f'))).toBeNull();
    expect(logs).toContainEqual(['hg-rewrite', 'publish refused', { node: node('f'), status: 403 }]);
  });

  it('logs the reason a fold of two sessions carries nothing', async () => {
    const logs: any[] = [];
    const { d, published, journal } = deps({
      candidates: () => [{ node: node('f'), sources: [node('a'), node('b')] }],
      log: (e, m, x) => { logs.push([e, m, x]); },
    });
    journal.write(root, node('a'), sourceRecord(node('a')));
    journal.write(root, node('b'), sourceRecord(node('b'), { sessionId: S2 }));
    expect(await runHgRewriteHook(d)).toBe('multi-session-fold=1');
    expect(published).toEqual([]);
    expect(logs.some(([e, m]) => e === 'hg-rewrite' && m === 'multi-session-fold')).toBe(true);
  });

  it('is a no-op when not logged in, and never throws', async () => {
    expect(await runHgRewriteHook(deps({ loggedIn: () => false }).d)).toBe('not-logged-in');
    expect(await runHgRewriteHook(deps({ candidates: () => { throw new Error('boom'); } }).d)).toBe('error');
    expect(await runHgRewriteHook(deps({ candidates: () => null }).d)).toBe('read-failure');
  });
});

describe('the file journal', () => {
  it('writes and reads per repository; a missing or bad file is null', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-journal-'));
    try {
      const j = fileHgRecordJournal(base);
      j.write('/repo/one', node('a'), { x: 1 });
      expect(j.read('/repo/one', node('a'))).toEqual({ x: 1 });
      expect(j.read('/repo/two', node('a'))).toBeNull();
      expect(j.read('/repo/one', 'not-a-node')).toBeNull();
      j.write('/repo/one', '../escape', { x: 2 });
      expect(fs.readdirSync(base)).toHaveLength(1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

// ── real Mercurial: the hooks replayed in the order hg runs them ─────────────
//
// The repository's own hgrc logs every `commit` hook (HG_NODE) and `txnclose`
// (first line of HG_TXNNAME). Mercurial runs both after the command releases
// its lock; the test then replays them, in that order, through
// runHgCommitHook / runHgRewriteHook — with the agent session's commit claim
// live the whole time (the worst case for the OR-71 bug).

for (const mode of ['strip', 'obsmarkers'] as const) {
  describe.skipIf(!HAS_HG)(`real hg, ${mode === 'strip' ? 'without obsmarkers' : 'experimental.evolution=createmarkers'}`, () => {
    let tmp = '';
    let dir = '';
    let events = '';
    let seen = 0;
    let published: any[] = [];
    let journal = memoryHgRecordJournal();

    const env = () => ({ ...hgEnv(), HGEDITOR: 'true' });
    const hgIn = (cwd: string, ...args: string[]) => {
      const r = spawnSync('hg', ['--noninteractive', '--config', 'ui.username=T <t@example.com>',
        '--config', 'extensions.rebase=', '--config', 'extensions.histedit=', ...args], { cwd, env: env(), encoding: 'utf-8' });
      if (r.status !== 0) throw new Error(`hg ${args.join(' ')}: ${r.stderr}`);
      return r.stdout;
    };
    const hg = (...args: string[]) => hgIn(dir, ...args);
    const nodeOf = (rev: string) => hg('log', '-r', rev, '-T', '{node}').trim();
    const write = (file: string, text: string) => fs.appendFileSync(path.join(dir, file), text);

    const initRepo = (where: string) => {
      fs.mkdirSync(where, { recursive: true });
      hgIn(where, 'init');
      let rc = `[hooks]\ncommit.rec = echo "commit $HG_NODE" >> '${events}'\ntxnclose.rec = echo "txn $HG_TXNNAME" | head -1 >> '${events}'\npost-graft.rec = echo "post-graft $HG_HOOKTYPE" >> '${events}'\n`;
      if (mode === 'obsmarkers') rc += '[experimental]\nevolution = createmarkers,allowunstable\n';
      fs.writeFileSync(path.join(where, '.hg', 'hgrc'), rc);
    };

    beforeEach(() => {
      tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `origin-hg-rw-${mode}-`)));
      dir = path.join(tmp, 'repo');
      events = path.join(tmp, 'events.log');
      fs.writeFileSync(events, '');
      seen = 0;
      published = [];
      journal = memoryHgRecordJournal();
      initRepo(dir);
    });
    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const publishDeps = (repo: string) => ({
      defaultPath: () => 'https://code.example.com/acme/hg-repo',
      cliVersion: () => OPTS.producerVersion,
      publish: async (p: any) => { published.push(p); return {}; },
      isRetriable: () => false,
      enqueue: () => {},
      drain: async () => {},
      log: () => {},
      now: () => NOW,
      journal,
      cwd: repo,
      loggedIn: () => true,
    });
    const liveSession = (repo: string, sessionId: string | null) => (sessionId ? [{
      sessionId, repoPath: repo, agentSlug: 'claude-code', status: 'RUNNING',
      commitCommandInFlight: { at: new Date(NOW.getTime() - 2_000).toISOString(), toolCallId: 't', cwd: repo, turn: 0 },
    }] : []);

    /** Replay the hooks hg ran since the last call: `hook:<outcome>` (commit hook), `txn:<name>:<outcome>`, `post-graft:<outcome>`. */
    const replay = async (sessionId: string | null = S1, repo = dir): Promise<string[]> => {
      const lines = fs.readFileSync(events, 'utf-8').split('\n').filter(Boolean);
      const out: string[] = [];
      for (const line of lines.slice(seen)) {
        const [kind, value] = [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)];
        if (kind === 'commit') {
          const d: HgHookDeps = { ...publishDeps(repo), env: { HG_NODE: value }, liveSessions: () => liveSession(repo, sessionId) };
          out.push(`hook:${await runHgCommitHook(d)}`);
        } else if (kind === 'post-graft') {
          out.push(`post-graft:${await runHgRewriteHook({ ...publishDeps(repo), env: { HG_HOOKTYPE: value } })}`);
        } else {
          out.push(`txn:${value}:${await runHgRewriteHook({ ...publishDeps(repo), env: { HG_TXNNAME: value } })}`);
        }
      }
      seen = lines.length;
      return out;
    };
    const commit = async (file: string, msg: string, sessionId: string | null = S1) => {
      write(file, `${msg}\n`);
      hg('commit', '-A', '-m', msg);
      const outcomes = (await replay(sessionId)).filter((o) => o.startsWith('hook:'));
      return { node: nodeOf('.'), outcomes };
    };
    const recordOf = (n: string) => published.filter((p) => p.revisionId === n).map((p) => p.record);

    it('amend → the new node gets the session\'s commit-level record; the old one stays', async () => {
      const a = await commit('a.py', 'agent work');
      expect(a.outcomes).toEqual(['hook:published']);
      write('a.py', 'more\n');
      hg('commit', '--amend', '-m', 'agent work, amended');
      const outcomes = await replay();
      const amended = nodeOf('.');
      expect(outcomes).toContain('txn:amend:carried=1');
      expect(outcomes.filter((o) => o.startsWith('hook:'))).toEqual([]); // no commit hook on amend
      const [rec] = recordOf(amended);
      expect(rec).toMatchObject({ attribution_level: 'commit', revision: { vcs: 'hg', id: amended } });
      expect(rec.contributions[0].session.id).toBe(S1);
      expect(journal.read(dir, a.node)).not.toBeNull();
    });

    it('rebase → carried, and the commit hook does not publish for the live session (the bug)', async () => {
      await commit('base.py', 'base', null);
      const theirs = await commit('theirs.py', 'their manual work', null);
      expect(theirs.outcomes).toEqual(['hook:no-session']);
      hg('update', '-r', 'desc(base)');
      const mine = await commit('mine.py', 'agent work');
      hg('rebase', '-s', mine.node, '-d', theirs.node);
      const outcomes = await replay(); // the agent's commit claim is live throughout
      const rebased = nodeOf(`desc('agent work') and descendants(${theirs.node})`);
      expect(outcomes).toContain('hook:rewrite');
      expect(outcomes).toContain('txn:rebase:carried=1');
      expect(outcomes).not.toContain('hook:published');
      expect(recordOf(rebased)).toHaveLength(1);

      // A rebase of the manual work while the session is open: nobody's record.
      hg('update', '-r', 'desc(base)');
      const manual = await commit('m.py', 'manual', null);
      hg('rebase', '-s', manual.node, '-d', rebased);
      const second = await replay();
      expect(second).toContain('hook:rewrite');
      expect(second.some((o) => /[: ]carried=/.test(o)), JSON.stringify(second)).toBe(false);
      expect(second).toContain('txn:rebase:already-carried=1 no-source-record=1');
      expect(published.map((p) => p.revisionId)).not.toContain(nodeOf(`desc(manual) and descendants(${rebased})`));
    });

    it('histedit fold of one session → exactly one record, for the folded node', async () => {
      await commit('base.py', 'base', null);
      const one = await commit('a.py', 'agent one');
      await commit('b.py', 'agent two');
      const before = published.length;
      fs.writeFileSync(path.join(tmp, 'plan'), `pick ${one.node.slice(0, 12)}\nfold ${nodeOf('desc("agent two")').slice(0, 12)}\n`);
      hg('histedit', '--commands', path.join(tmp, 'plan'), one.node);
      const outcomes = await replay();
      const folded = nodeOf('tip');
      expect(outcomes.filter((o) => o.startsWith('hook:') && o !== 'hook:rewrite' && o !== 'hook:gone')).toEqual([]);
      const carried = published.slice(before);
      expect(carried.map((p) => p.revisionId)).toEqual([folded]); // none for fold-temp-revision
      expect(carried[0].record.contributions[0].session.id).toBe(S1);
      if (mode === 'obsmarkers') {
        const temp = hg('log', '--hidden', '-r', 'desc("fold-temp-revision")', '-T', '{node}\n').trim();
        expect(temp).not.toBe('');
        expect(published.map((p) => p.revisionId)).not.toContain(temp);
      }
    });

    it('histedit fold of two sessions → no record', async () => {
      await commit('base.py', 'base', null);
      const one = await commit('a.py', 'agent one', S1);
      await commit('b.py', 'agent two', S2);
      const before = published.length;
      fs.writeFileSync(path.join(tmp, 'plan'), `pick ${one.node.slice(0, 12)}\nfold ${nodeOf('desc("agent two")').slice(0, 12)}\n`);
      hg('histedit', '--commands', path.join(tmp, 'plan'), one.node);
      const outcomes = await replay();
      expect(outcomes).toContain('txn:cleanup:multi-session-fold=1');
      expect(published.length).toBe(before);
    });

    it('amend → rebase: the record follows to the last node', async () => {
      await commit('base.py', 'base', null);
      const other = await commit('o.py', 'other', null);
      hg('update', '-r', 'desc(base)');
      await commit('a.py', 'agent work');
      write('a.py', 'fix\n');
      hg('commit', '--amend', '-m', 'agent work v2');
      await replay();
      hg('rebase', '-s', '.', '-d', other.node);
      await replay();
      const last = nodeOf('.');
      expect(hg('log', '-r', '.', '-T', '{desc}')).toBe('agent work v2');
      expect(recordOf(last)).toHaveLength(1);
      expect(recordOf(last)[0].contributions[0].session.id).toBe(S1);
    });

    it('graft with the session live → commit hook says rewrite, post-graft carries, one record', async () => {
      await commit('base.py', 'base', null);
      const agent = await commit('a.py', 'agent work');
      hg('update', '-r', 'desc(base)');
      await commit('o.py', 'other branch', null);
      const before = published.length;
      hg('graft', '-r', agent.node);
      const outcomes = await replay(); // the claim is live: the old code published a fresh record here
      expect(outcomes).toContain('hook:rewrite');
      expect(outcomes).toContain('post-graft:carried=1');
      expect(outcomes[outcomes.length - 1]).toBe('post-graft:carried=1'); // hg runs it last
      const grafted = nodeOf('.');
      expect(published.slice(before).map((p) => p.revisionId)).toEqual([grafted]);
      expect(recordOf(grafted)[0]).toMatchObject({ attribution_level: 'commit' });
      expect(recordOf(grafted)[0].contributions[0].session.id).toBe(S1);
    });

    it('graft by a person after the session ended → carried through post-graft', async () => {
      await commit('base.py', 'base', null);
      const agent = await commit('a.py', 'agent work');
      hg('update', '-r', 'desc(base)');
      await commit('o.py', 'other branch', null);
      hg('graft', '-r', agent.node);
      const outcomes = await replay(null);
      expect(outcomes).toContain('hook:no-session');
      expect(outcomes).toContain('post-graft:carried=1');
      expect(recordOf(nodeOf('.'))[0].contributions[0].session.id).toBe(S1);
    });

    it('graft of manual work → nothing; a second post-graft carries nothing twice', async () => {
      await commit('base.py', 'base', null);
      const agent = await commit('a.py', 'agent work');
      const manual = await commit('m.py', 'manual', null);
      hg('update', '-r', 'desc(base)');
      hg('graft', '-r', agent.node);
      expect(await replay(null)).toContain('post-graft:carried=1');
      const before = published.length;
      hg('graft', '-r', manual.node);
      const second = await replay(null);
      expect(second).toContain('post-graft:already-carried=1 no-source-record=1');
      expect(published.length).toBe(before);
    });

    it('pull --rebase → carried', async () => {
      await commit('base.py', 'base', null);
      const down = path.join(tmp, 'down');
      hgIn(tmp, 'clone', dir, down);
      fs.appendFileSync(path.join(down, '.hg', 'hgrc'),
        `[hooks]\ncommit.rec = echo "commit $HG_NODE" >> '${events}'\ntxnclose.rec = echo "txn $HG_TXNNAME" | head -1 >> '${events}'\npost-graft.rec = echo "post-graft $HG_HOOKTYPE" >> '${events}'\n`
        + (mode === 'obsmarkers' ? '[experimental]\nevolution = createmarkers,allowunstable\n' : ''));
      await commit('up.py', 'upstream', null);
      fs.writeFileSync(path.join(down, 'mine.py'), 'agent\n');
      hgIn(down, 'commit', '-A', '-m', 'agent work');
      expect((await replay(S1, down)).sort()).toEqual(['hook:published', 'txn:commit:not-rewrite-txn']);
      hgIn(down, 'pull', '--rebase');
      const outcomes = await replay(S1, down);
      expect(outcomes).toContain('txn:pull:not-rewrite-txn');
      expect(outcomes).toContain('txn:rebase:carried=1');
      const rebased = hgIn(down, 'log', '-r', 'desc("agent work")', '-T', '{node}').trim();
      expect(published.filter((p) => p.revisionId === rebased)).toHaveLength(1);
    });
  });
}

describe.skipIf(!HAS_EVOLVE)('real hg with the evolve extension', () => {
  it('metaedit (obsmarkers only, no extras) carries through predecessors', async () => {
    const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-evolve-')));
    try {
      const hg = (...args: string[]) => {
        const r = spawnSync('hg', ['--noninteractive', '--config', 'ui.username=T <t@example.com>', '--config', 'extensions.evolve=', ...args],
          { cwd: tmp, env: { ...hgEnv(), HGEDITOR: 'true' }, encoding: 'utf-8' });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout;
      };
      hg('init');
      fs.writeFileSync(path.join(tmp, '.hg', 'hgrc'), '[experimental]\nevolution = all\n');
      fs.writeFileSync(path.join(tmp, 'a'), 'a\n');
      hg('commit', '-A', '-m', 'agent');
      const old = hg('log', '-r', '.', '-T', '{node}').trim();
      const journal = memoryHgRecordJournal();
      journal.write(tmp, old, sourceRecord(old));
      hg('metaedit', '-m', 'agent, reworded');
      const published: any[] = [];
      const out = await runHgRewriteHook({
        env: { HG_TXNNAME: 'cleanup' }, cwd: tmp, loggedIn: () => true, defaultPath: () => 'https://x.example/r',
        cliVersion: () => '1', publish: async (p) => { published.push(p); return {}; }, isRetriable: () => false,
        enqueue: () => {}, drain: async () => {}, log: () => {}, now: () => NOW, journal,
      });
      expect(out).toBe('carried=1');
      expect(published[0].revisionId).toBe(hg('log', '-r', '.', '-T', '{node}').trim());
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
