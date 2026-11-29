// OR-70 stage 2: `origin export --format=line-claims` for Mercurial and
// Subversion (vcs-line-claims-export.ts) on REAL temporary repositories, with
// the source records served by a fake Origin lookup. Skipped where hg / svn is
// not installed.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { exportVcsLineClaims, parseSvnBlameXml, parseSvnMergeinfo, sameFileThroughMerge } from '../vcs-line-claims-export.js';
import { LineClaimsExportError, exportLineClaims } from '../attribution-line-claims-export.js';
import { buildAttributionRecordForCommit } from '../attribution-note.js';
import { recordFingerprint } from '../attribution-record-fingerprint.js';
import { hgEnv } from '../hg-attribution.js';
import { svnEnv } from '../svn-attribution.js';
import { exportCommand } from '../commands/export.js';

const HAS_HG = spawnSync('hg', ['--version'], { encoding: 'utf-8' }).status === 0;
const HAS_SVN = spawnSync('svn', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0
  && spawnSync('svnadmin', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0;
const SESSION = '6f1c2d3e-0000-4000-8000-00000000abcd';
const NOW = new Date('2026-11-24T10:00:00Z');
const GRANT = `h.${Buffer.from(JSON.stringify({ repo_id: 7 })).toString('base64url')}.s`;
const ENV = { ORIGIN_RHODECODE_READ_GRANT: GRANT, ORIGIN_RHODECODE_API_URL: 'https://origin.example.com' };

const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Row ${from + i}`).join('\n') + '\n';

/** A line-level record of `id` claiming `files` for one claude-code contribution. */
function lineRecord(vcs: 'hg' | 'svn', id: string, files: { path: string; ranges: { start_line: number; end_line: number }[] }[]) {
  const b = buildAttributionRecordForCommit(id, {
    sessionId: SESSION, agentId: 'claude-code', modelId: 'claude-opus-5-5', lineClaims: { [id]: { status: 'proven', files } },
  } as any, { recordedAt: NOW, producerVersion: '0.20261124.1200', vcs });
  if (!('record' in b) || !b.record) throw new Error(`no record: ${(b as any).reason}`);
  return b.record as any;
}

/** A fake Origin `revisions:lookup` over `records`, recording every request body. */
function origin(records: Map<string, unknown>, opts: { status?: number } = {}) {
  const calls: any[] = [];
  const fetchImpl = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (opts.status) return { ok: false, status: opts.status, json: async () => ({}) };
    return {
      ok: true, status: 200,
      json: async () => ({ records: body.revisionIds.filter((id: string) => records.has(id)).map((id: string) => ({ revisionId: id, record: records.get(id) })) }),
    };
  };
  return { fetchImpl, calls };
}

const fileOf = (doc: any, p: string) => doc.files.find((f: any) => f.path === p);
/** The one reason of the unresolved run that covers lines from..to, or null. */
const covered = (f: any, from: number, to: number) =>
  f.unresolved.find((u: any) => u.start_line <= from && to <= u.end_line)?.reason ?? null;
const span = (c: any) => [c.start_line, c.end_line, c.source_path, c.source_start_line, c.source_end_line];

// ── Mercurial ────────────────────────────────────────────────────

describe.skipIf(!HAS_HG)('Mercurial line-claims export (real repository)', () => {
  let root = '';
  const records = new Map<string, unknown>();
  const hg = (...args: string[]) => {
    const r = spawnSync('hg', ['--config', 'ui.username=Test <t@example.com>', ...args], { cwd: root, env: hgEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`hg ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (f: string, text: string) => fs.writeFileSync(path.join(root, f), text);
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf-8');
  const commit = (msg: string) => { hg('commit', '-q', '-m', msg); return hg('log', '-r', '.', '-T', '{node}').trim(); };
  const exp = (node: string, o: ReturnType<typeof origin> = origin(records)) =>
    exportVcsLineClaims('hg', root, node, { env: ENV, fetchImpl: o.fetchImpl as any }).then((r) => r.document as any);
  let A = '';

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-export-')));
    hg('init', '.');
    write('a.py', rows(1, 10));
    hg('add', '-q', 'a.py');
    commit('base (human)');
    // The agent rewrote rows 4-5; its record claims exactly those lines.
    write('a.py', read('a.py').replace('Row 4\nRow 5\n', 'Row four\nRow five\n'));
    A = commit('agent');
    records.set(A, lineRecord('hg', A, [{ path: 'a.py', ranges: [{ start_line: 4, end_line: 5 }] }]));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('exports the agent\'s own changeset: its claimed lines, the rest unresolved; one lookup, no text', async () => {
    const o = origin(records);
    const doc = await exp(A, o);
    expect(doc.revision).toEqual({ vcs: 'hg', id: A });
    expect(doc.status).toBe('complete');
    const f = fileOf(doc, 'a.py');
    expect(f.claims.map(span)).toEqual([[4, 5, 'a.py', 4, 5]]);
    expect(f.claims[0]).toMatchObject({ source_revision: A, agent_id: 'claude-code', model_id: 'claude-opus-5-5', contribution_index: 0 });
    expect(f.claims[0].iteration_index).toBeUndefined();
    expect(f.unresolved).toEqual([
      { start_line: 1, end_line: 3, reason: 'no_record' },
      { start_line: 6, end_line: 10, reason: 'no_record' },
    ]);
    expect(doc.sources).toEqual({ [A]: { record_fingerprint: recordFingerprint(records.get(A)) } });
    expect(o.calls).toHaveLength(1);
    expect(o.calls[0]).toMatchObject({ grant: GRANT, repoId: 7, vcs: 'hg' });
    expect(JSON.stringify(doc)).not.toContain('Row four');
    expect(JSON.stringify(doc)).not.toContain(SESSION);
  });

  it('a human inserting lines above and editing a neighbouring line: the claim moves, the edited line is not claimed', async () => {
    write('a.py', 'Header 1\nHeader 2\n' + read('a.py').replace('Row 3\n', 'Row 3 (human)\n'));
    const H = commit('human above');
    const f = fileOf(await exp(H), 'a.py');
    expect(f.claims.map(span)).toEqual([[6, 7, 'a.py', 4, 5]]);
    expect(covered(f, 5, 5)).toBe('no_record'); // the human's edited line
    expect(covered(f, 6, 7)).toBeNull();
  });

  it('follows an hg mv: the claim stays on the renamed file', async () => {
    hg('mv', '-q', 'a.py', 'b.py');
    write('b.py', read('b.py') + 'Row tail\n');
    const M = commit('rename');
    const f = fileOf(await exp(M), 'b.py');
    expect(f.claims.map(span)).toEqual([[6, 7, 'a.py', 4, 5]]);
  });

  it('an hg cp keeps its source: lines blame reaches through the copy are copied_origin, not claimed', async () => {
    hg('cp', '-q', 'b.py', 'c.py');
    write('c.py', read('c.py') + 'Row copy\n');
    const C = commit('copy');
    const f = fileOf(await exp(C), 'c.py');
    expect(f.claims).toEqual([]);
    expect(covered(f, 6, 7)).toBe('copied_origin');
  });

  it('repeated lines that could pair either way lose the claim (ambiguous_alignment)', async () => {
    write('d.py', 'x\ny\n');
    hg('add', '-q', 'd.py');
    commit('d base');
    write('d.py', 'x\ndup\ny\n');
    const D = commit('agent dup');
    records.set(D, lineRecord('hg', D, [{ path: 'd.py', ranges: [{ start_line: 2, end_line: 2 }] }]));
    write('d.py', 'x\ndup\ndup\ny\n');
    const H = commit('human dup');
    const f = fileOf(await exp(H), 'd.py');
    expect(f.claims).toEqual([]);
    expect(f.unresolved.some((u: any) => u.reason === 'ambiguous_alignment')).toBe(true);
  });

  it('a merge exports the files that differ from both parents, with the claims of either side', async () => {
    write('m.py', rows(1, 8));
    hg('add', '-q', 'm.py');
    const base = commit('m base');
    write('m.py', read('m.py').replace('Row 2\n', 'Row two\n'));
    const agent = commit('agent on default');
    records.set(agent, lineRecord('hg', agent, [{ path: 'm.py', ranges: [{ start_line: 2, end_line: 2 }] }]));
    hg('update', '-q', base);
    write('m.py', read('m.py').replace('Row 7\n', 'Row seven\n'));
    write('side-only.py', 'side\n');
    hg('add', '-q', 'side-only.py');
    commit('human on a side branch');
    hg('update', '-q', agent);
    hg('merge', '-q', '--tool', 'internal:merge');
    const merge = commit('merge');
    const doc = await exp(merge);
    expect(doc.files.map((f: any) => f.path)).toEqual(['m.py']); // side-only.py equals the side parent
    expect(fileOf(doc, 'm.py').claims.map(span)).toEqual([[2, 2, 'm.py', 2, 2]]);
  });

  it('each file\'s budget counts only its own work: 8 files of 1000 ms and a 3000 ms lookup all resolve; only the slow file times out', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `budget-${i}.py`);
    for (const n of [...names, 'slow.py']) { write(n, rows(1, 3)); hg('add', '-q', n); }
    commit('budget base');
    for (const n of [...names, 'slow.py']) write(n, rows(1, 3).replace('Row 2\n', 'Row two\n'));
    const R = commit('agent touches nine files');
    records.set(R, lineRecord('hg', R, [...names, 'slow.py'].sort().map((p) => ({ path: p, ranges: [{ start_line: 2, end_line: 2 }] }))));
    let clock = 0;
    const o = origin(records);
    const doc = (await exportVcsLineClaims('hg', root, R, {
      env: ENV, now: () => clock,
      // Every annotate "costs" 1000 ms; the slow file's alone costs 6000 ms.
      beforeRead: (_cmd, args) => { if (args.includes('annotate')) clock += args.includes('path:slow.py') ? 6_000 : 1_000; },
      fetchImpl: (async (url: string, init: any) => { clock += 3_000; return o.fetchImpl(url, init); }) as any,
    })).document as any;
    for (const n of names) expect(fileOf(doc, n).claims.map(span), n).toEqual([[2, 2, n, 2, 2]]);
    expect(fileOf(doc, 'slow.py')).toEqual({ path: 'slow.py', status: 'failed', failure: 'timeout' });
    expect(clock).toBeGreaterThan(5_000 * 2); // far past any one shared 5000 ms budget
  });

  it('fails as a whole when Origin refuses or is unreachable — never a document without claims', async () => {
    const err = await exportVcsLineClaims('hg', root, A, { env: ENV, fetchImpl: origin(records, { status: 503 }).fetchImpl as any }).catch((e) => e);
    expect(err).toBeInstanceOf(LineClaimsExportError);
    expect(err.kind).toBe('records_unavailable');
    const down = await exportVcsLineClaims('hg', root, A, { env: ENV, fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as any }).catch((e) => e);
    expect(down.kind).toBe('records_unavailable');
  });

  it('is a usage error without a read grant, or for anything but one full node — before any read', async () => {
    const o = origin(records);
    const noGrant = await exportVcsLineClaims('hg', root, A, { env: {}, fetchImpl: o.fetchImpl as any }).catch((e) => e);
    expect(noGrant.kind).toBe('usage');
    for (const bad of [A.slice(0, 12), 'tip', '0', `${A}..${A}`]) {
      expect((await exportVcsLineClaims('hg', root, bad, { env: ENV, fetchImpl: o.fetchImpl as any }).catch((e) => e)).kind).toBe('usage');
    }
    expect(o.calls).toEqual([]);
    for (const missing of ['f'.repeat(40), '0'.repeat(40), 'e'.repeat(40)]) { // wdir, null, unknown
      expect((await exportVcsLineClaims('hg', root, missing, { env: ENV, fetchImpl: o.fetchImpl as any }).catch((e) => e)).kind).toBe('git');
    }
  });

  it('origin export --format=line-claims in an hg repository prints the document', async () => {
    const out: string[] = [];
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(s); return true; }) as any);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const saved = { ...process.env };
    Object.assign(process.env, ENV, { ORIGIN_RHODECODE_API_URL: 'http://127.0.0.1:9' }); // nothing listens: the read fails
    const before = process.exitCode;
    try {
      await exportCommand(A, { format: 'line-claims' } as any);
      expect(out).toEqual([]);
      expect(String(err.mock.calls[0]?.[0])).toContain('Origin could not be reached');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
      process.env = saved;
      cwd.mockRestore(); write.mockRestore(); err.mockRestore();
    }
  });
});

// ── Subversion ───────────────────────────────────────────────────

describe.skipIf(!HAS_SVN)('Subversion line-claims export (real server repository)', () => {
  let tmp = '';
  let repo = '';
  let url = '';
  let wc = '';
  const records = new Map<string, unknown>();
  const run = (cmd: string, args: string[], cwd = tmp) => {
    const r = spawnSync(cmd, args, { cwd, env: svnEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (f: string, text: string) => fs.writeFileSync(path.join(wc, f), text);
  const read = (f: string) => fs.readFileSync(path.join(wc, f), 'utf-8');
  const commit = (msg: string) => /Committed revision (\d+)\./.exec(run('svn', ['commit', '-m', msg, '--non-interactive'], wc))![1];
  const exp = (rev: string, o: ReturnType<typeof origin> = origin(records)) =>
    exportVcsLineClaims('svn', repo, rev, { env: ENV, fetchImpl: o.fetchImpl as any }).then((r) => r.document as any);
  let A = '';

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-svn-export-')));
    run('svnadmin', ['create', 'repo']);
    repo = path.join(tmp, 'repo');
    url = `file://${repo}`;
    run('svn', ['mkdir', '-m', 'layout', `${url}/trunk`, `${url}/branches`]);
    run('svn', ['checkout', '-q', `${url}/trunk`, 'wc']);
    wc = path.join(tmp, 'wc');
    write('a.py', rows(1, 10));
    run('svn', ['add', '-q', 'a.py'], wc);
    commit('base (human)');
    write('a.py', read('a.py').replace('Row 4\nRow 5\n', 'Row four\nRow five\n'));
    A = commit('agent');
    // A checkout of ^/trunk: the record names repository-root paths (D4).
    records.set(A, lineRecord('svn', A, [{ path: 'trunk/a.py', ranges: [{ start_line: 4, end_line: 5 }] }]));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('exports the agent\'s own revision under repository-root paths (trunk/…), with the svn UUID in the lookup', async () => {
    const o = origin(records);
    const doc = await exp(A, o);
    expect(doc.revision).toEqual({ vcs: 'svn', id: A });
    const f = fileOf(doc, 'trunk/a.py');
    expect(f.claims.map(span)).toEqual([[4, 5, 'trunk/a.py', 4, 5]]);
    expect(f.claims[0].iteration_index).toBeUndefined();
    expect(o.calls).toHaveLength(1);
    expect(o.calls[0]).toMatchObject({ vcs: 'svn', repoId: 7, repoUuid: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  });

  it('a human inserting lines above and editing a neighbouring line: the claim moves (source line from the alignment)', async () => {
    write('a.py', 'Header 1\nHeader 2\n' + read('a.py').replace('Row 3\n', 'Row 3 (human)\n'));
    const H = commit('human above');
    const f = fileOf(await exp(H), 'trunk/a.py');
    expect(f.claims.map(span)).toEqual([[6, 7, 'trunk/a.py', 4, 5]]);
    expect(covered(f, 5, 5)).toBe('no_record'); // the human's edited line
    expect(covered(f, 6, 7)).toBeNull();
  });

  it('follows a svn mv: the claim stays on the moved file', async () => {
    run('svn', ['mv', '-q', 'a.py', 'b.py'], wc);
    write('b.py', read('b.py') + 'Row tail\n');
    const M = commit('move');
    const f = fileOf(await exp(M), 'trunk/b.py');
    expect(f.claims.map(span)).toEqual([[6, 7, 'trunk/a.py', 4, 5]]);
  });

  it('a svn cp of a file keeps its source: the inherited lines are copied_origin', async () => {
    run('svn', ['cp', '-q', 'b.py', 'c.py'], wc);
    write('c.py', read('c.py') + 'Row copy\n');
    const C = commit('copy');
    const f = fileOf(await exp(C), 'trunk/c.py');
    expect(f.claims).toEqual([]);
    expect(covered(f, 6, 7)).toBe('copied_origin');
  });

  it('a branch (directory copy) is followed: a later change on the branch keeps the trunk claim', async () => {
    run('svn', ['cp', '-q', '-m', 'branch', `${url}/trunk`, `${url}/branches/br`]);
    run('svn', ['checkout', '-q', `${url}/branches/br`, 'br']);
    const br = path.join(tmp, 'br');
    fs.writeFileSync(path.join(br, 'b.py'), 'Branch top\n' + fs.readFileSync(path.join(br, 'b.py'), 'utf-8'));
    const B = /Committed revision (\d+)\./.exec(run('svn', ['commit', '-m', 'on branch', '--non-interactive'], br))![1];
    const f = fileOf(await exp(B), 'branches/br/b.py');
    expect(f.claims.map(span)).toEqual([[7, 8, 'trunk/a.py', 4, 5]]);
  });

  it('svn merge of a feature branch keeps the agent\'s branch revision (blame -g): the claim lands on the trunk file', async () => {
    write('g.py', rows(1, 6));
    run('svn', ['add', '-q', 'g.py'], wc);
    commit('g base');
    run('svn', ['cp', '-q', '-m', 'feature branch', `${url}/trunk`, `${url}/branches/feat`]);
    run('svn', ['checkout', '-q', `${url}/branches/feat`, 'feat']);
    const feat = path.join(tmp, 'feat');
    fs.writeFileSync(path.join(feat, 'g.py'), rows(1, 6).replace('Row 3\n', 'Row three\n'));
    const F = /Committed revision (\d+)\./.exec(run('svn', ['commit', '-m', 'agent on branch', '--non-interactive'], feat))![1];
    records.set(F, lineRecord('svn', F, [{ path: 'branches/feat/g.py', ranges: [{ start_line: 3, end_line: 3 }] }]));
    run('svn', ['update', '-q'], wc);
    run('svn', ['merge', '-q', '--non-interactive', `${url}/branches/feat`], wc);
    const M = commit('merge feat');
    const reads: string[] = [];
    const doc = (await exportVcsLineClaims('svn', repo, M, {
      env: ENV, fetchImpl: origin(records).fetchImpl as any, beforeRead: (_c, args) => { reads.push(args[1]); },
    })).document as any;
    // The merged path differs from the file's own history: the claim is
    // proven through the effective svn:mergeinfo (R6), read once.
    expect(reads.filter((a) => a === 'propget')).toHaveLength(1);
    const f = fileOf(doc, 'trunk/g.py');
    expect(f.claims.map(span)).toEqual([[3, 3, 'branches/feat/g.py', 3, 3]]);
    expect(f.claims[0].source_revision).toBe(F);
    expect(covered(f, 1, 2)).toBe('no_record');
  });

  it('a file svn-copied INSIDE the branch and merged: its inherited agent line is copied_origin; the original keeps the claim', async () => {
    run('svn', ['mkdir', '-q', path.join(wc, 'src'), path.join(wc, 'lib')]);
    write('src/s.py', rows(1, 6));
    run('svn', ['add', '-q', 'src/s.py'], wc);
    commit('s base');
    run('svn', ['cp', '-q', '-m', 'feature branch 2', `${url}/trunk`, `${url}/branches/feat2`]);
    run('svn', ['checkout', '-q', `${url}/branches/feat2`, 'feat2']);
    const feat2 = path.join(tmp, 'feat2');
    fs.writeFileSync(path.join(feat2, 'src/s.py'), rows(1, 6).replace('Row 2\n', 'Row two\n'));
    const Ra = /Committed revision (\d+)\./.exec(run('svn', ['commit', '-m', 'agent on branch', '--non-interactive'], feat2))![1];
    records.set(Ra, lineRecord('svn', Ra, [{ path: 'branches/feat2/src/s.py', ranges: [{ start_line: 2, end_line: 2 }] }]));
    // The source stays: a copy, not a rename. svn records the merged lib/s.py
    // as a copy of the branch's, so the file's own history already marks the
    // inherited line; the mergeinfo rule (R6) must not undo that.
    run('svn', ['cp', '-q', 'src/s.py', 'lib/s.py'], feat2);
    fs.writeFileSync(path.join(feat2, 'lib/s.py'), fs.readFileSync(path.join(feat2, 'lib/s.py'), 'utf-8') + 'Row lib\n');
    run('svn', ['commit', '-m', 'copy on branch', '--non-interactive'], feat2);
    run('svn', ['update', '-q'], wc);
    run('svn', ['merge', '-q', '--non-interactive', `${url}/branches/feat2`], wc);
    const M = commit('merge feat2');
    const doc = await exp(M);
    expect(fileOf(doc, 'trunk/src/s.py').claims.map(span)).toEqual([[2, 2, 'branches/feat2/src/s.py', 2, 2]]);
    const copied = fileOf(doc, 'trunk/lib/s.py');
    expect(copied.claims).toEqual([]);
    expect(covered(copied, 2, 2)).toBe('copied_origin');
  });

  it('repeated lines that could pair either way lose the claim (ambiguous_alignment)', async () => {
    write('d.py', 'x\ny\n');
    run('svn', ['add', '-q', 'd.py'], wc);
    commit('d base');
    write('d.py', 'x\ndup\ny\n');
    const D = commit('agent dup');
    records.set(D, lineRecord('svn', D, [{ path: 'trunk/d.py', ranges: [{ start_line: 2, end_line: 2 }] }]));
    write('d.py', 'x\ndup\ndup\ny\n');
    const H = commit('human dup');
    const f = fileOf(await exp(H), 'trunk/d.py');
    expect(f.claims).toEqual([]);
    expect(f.unresolved.some((u: any) => u.reason === 'ambiguous_alignment')).toBe(true);
  });

  it('fails as a whole when Origin refuses; a usage error without a grant or for a non-revision', async () => {
    expect((await exportVcsLineClaims('svn', repo, A, { env: ENV, fetchImpl: origin(records, { status: 500 }).fetchImpl as any }).catch((e) => e)).kind)
      .toBe('records_unavailable');
    expect((await exportVcsLineClaims('svn', repo, A, { env: {} }).catch((e) => e)).kind).toBe('usage');
    for (const bad of ['0', '03', 'HEAD', '1:2']) {
      expect((await exportVcsLineClaims('svn', repo, bad, { env: ENV }).catch((e) => e)).kind).toBe('usage');
    }
    expect((await exportVcsLineClaims('svn', repo, '999', { env: ENV }).catch((e) => e)).kind).toBe('git');
  });

  it('a working copy is still a usage error: RhodeCode runs the export on the server', async () => {
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(wc);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = process.exitCode;
    try {
      await exportCommand(A, { format: 'line-claims' } as any);
      expect(String(err.mock.calls[0]?.[0])).toContain('a working copy has no records');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
      cwd.mockRestore(); err.mockRestore();
    }
  });
});

// ── Git is untouched ─────────────────────────────────────────────

describe('Git line-claims export (regression)', () => {
  it('still documents revision vcs git and has no hg/svn reason', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-git-export-')));
    try {
      const git = (...a: string[]) => spawnSync('git', a, { cwd: repo, encoding: 'utf-8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
      git('init', '-q');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x');
      fs.writeFileSync(path.join(repo, 'a.py'), rows(1, 3));
      git('add', 'a.py');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'a');
      const sha = git('rev-parse', 'HEAD').stdout.trim();
      const { document } = exportLineClaims(repo, sha);
      expect(document.revision).toEqual({ vcs: 'git', id: sha });
      expect(Object.keys(document)).toEqual(['protocol', 'path_selection', 'revision', 'producer', 'status', 'sources', 'files']);
      expect((document.files[0] as any).unresolved).toEqual([{ start_line: 1, end_line: 3, reason: 'no_record' }]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('svn blame -g parsing (pure)', () => {
  it('reads the merged revision and repository-root path of each line', () => {
    const xml = '<?xml version="1.0"?><blame><target path="x"><entry line-number="1"><commit revision="5"><author>a</author></commit>'
      + '<merged path="/branches/x/f"><commit revision="4"><author>b</author></commit></merged></entry>'
      + '<entry line-number="2"><commit revision="2"></commit></entry></target></blame>';
    expect(parseSvnBlameXml(xml)).toEqual([{ revision: '5', merged: { revision: '4', path: 'branches/x/f' } }, { revision: '2' }]);
    expect(parseSvnBlameXml('<blame><entry line-number="1"><merged path="/a"><commit revision="4"/></merged></entry></blame>')).toBeNull();
  });

  it('reads the deepest node carrying svn:mergeinfo, and its merge sources', () => {
    const root = 'file:///srv/repo%20x';
    const xml = '<?xml version="1.0"?><properties>'
      + `<target path="${root}"><inherited_property name="svn:mergeinfo">/branches/old:2-3</inherited_property></target>`
      + `<target path="${root}/trunk"><inherited_property name="svn:mergeinfo">/branches/feat:5-6*\n/branches/fix:8</inherited_property></target>`
      + '</properties>';
    expect(parseSvnMergeinfo(xml, root)).toEqual({ node: 'trunk', sources: ['branches/feat', 'branches/fix'] });
    expect(parseSvnMergeinfo('<?xml version="1.0"?><properties>\n</properties>', root)).toBeNull();
    expect(parseSvnMergeinfo(`<properties><target path="file:///elsewhere/trunk"><property name="svn:mergeinfo">/b:1</property></target></properties>`, root)).toBeNull();
  });

  it('a merged path is this file only as source/T for target R/T with the SAME remainder T', () => {
    const trunk = { node: 'trunk', sources: ['branches/feat'] };
    // (a) the same file in the merged branch
    expect(sameFileThroughMerge('trunk/src/a.py', 'branches/feat/src/a.py', trunk)).toBe(true);
    // (c) the same name in another directory of the branch
    expect(sameFileThroughMerge('trunk/lib/a.py', 'branches/feat/src/a.py', trunk)).toBe(false);
    // renamed on the branch; another branch than the mergeinfo names; no mergeinfo
    expect(sameFileThroughMerge('trunk/a.py', 'branches/feat/b.py', trunk)).toBe(false);
    expect(sameFileThroughMerge('trunk/a.py', 'branches/other/a.py', trunk)).toBe(false);
    expect(sameFileThroughMerge('trunk/a.py', 'branches/feat/a.py', null)).toBe(false);
    // mergeinfo on the file itself: T is empty, the source IS the merged path
    expect(sameFileThroughMerge('trunk/a.py', 'branches/feat/a.py', { node: 'trunk/a.py', sources: ['branches/feat/a.py'] })).toBe(true);
    // a node that is not above the target proves nothing
    expect(sameFileThroughMerge('trunk/a.py', 'branches/feat/a.py', { node: 'tags', sources: ['branches/feat'] })).toBe(false);
  });
});
