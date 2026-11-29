// OR-70 stage 1: line claims captured for Mercurial changesets and Subversion
// revisions (vcs-line-claims.ts, vcs-commit-patch-source.ts), on REAL
// temporary repositories. Skipped where hg / svn is not installed.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { attestVcsCommitTurn, mapCapturePaths, rootRelativePathMapper, vcsLineClaims } from '../vcs-line-claims.js';
import { hgCommitPatchSource, normalizeSvnGitDiff, parseSvnLogPaths, svnCommitPatchSource } from '../vcs-commit-patch-source.js';
import { parseCommitPatch, projectCommitLineClaims } from '../attribution-line-ranges.js';
import { buildAttributionRecordForCommit } from '../attribution-note.js';
import { validateFull } from '../attribution-record.js';
import { runHgCommitHook, hgEnv, type HgHookDeps } from '../hg-attribution.js';
import { captureSvnCommit, svnEnv, svnWcRepoPrefix, svnWorkingCopyInfo, type SvnCaptureDeps } from '../svn-attribution.js';
import { SVN_LINE_CLAIM_BUDGET_MS, LINE_CLAIM_LATE_BUDGET_MS, VCS_LINE_CLAIM_BUDGET_MS } from '../attribution-line-claims.js';
import type { CommitPatchSource } from '../attribution-line-ranges.js';
import { keepCommitRecordsSavedMeanwhile } from '../session-state.js';

const HAS_HG = spawnSync('hg', ['--version'], { encoding: 'utf-8' }).status === 0;
const HAS_SVN = spawnSync('svn', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0
  && spawnSync('svnadmin', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0;
const SESSION = '6f1c2d3e-0000-4000-8000-00000000abcd';
const NOW = new Date('2026-11-24T10:00:00Z');

const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `Row ${from + i}`).join('\n') + '\n';
const edit = (file: string, oldContent: string, newContent: string) =>
  ({ file, op: 'edit' as const, oldContent, newContent, source: 'tool_call' as const, evidence: 'tool_call' as const });

/** A session whose running turn is t1 (prompt 1) and whose ledger holds `edits` under it. */
function session(repoPath: string, edits: any[], extra: Record<string, unknown> = {}): any {
  return {
    sessionId: SESSION, agentSlug: 'claude-code', repoPath,
    prompts: ['p0', 'p1'], promptTurnIds: ['t0', 't1'],
    activeTurn: { index: 1, turnId: 't1', promptText: 'p1', openedAt: NOW.toISOString() },
    liveEdits: edits.length ? [{ promptIndex: 1, toolName: 'Edit', capturedAt: NOW.toISOString(), edits }] : [],
    ...extra,
  };
}

function lineRecord(vcs: 'hg' | 'svn', id: string, lineClaims: any, iterationIndexBySha?: Record<string, number>) {
  const b = buildAttributionRecordForCommit(id, { sessionId: SESSION, agentId: 'claude-code', lineClaims, iterationIndexBySha } as any,
    { recordedAt: NOW, producerVersion: '0.20261124.1200', vcs });
  if (!('record' in b) || !b.record) throw new Error(`no record: ${(b as any).reason}`);
  return b.record as any;
}

describe('pure helpers', () => {
  it('maps ledger paths to root-relative ones, with a prefix, and drops what is outside', () => {
    const map = rootRelativePathMapper('/w/trunk-wc/src', '/w/trunk-wc', 'trunk/');
    expect(map('a.py')).toBe('trunk/src/a.py');
    expect(map('../../elsewhere.py')).toBeNull();
    const caps = mapCapturePaths([{ promptIndex: 1, edits: [edit('a.py', 'x', 'y'), edit('/etc/passwd', 'x', 'y')] }], map);
    expect(caps[0].edits.map((e) => e.file)).toEqual(['trunk/src/a.py']);
  });

  it('attests only an open turn, once', () => {
    const s: any = session('/r', []);
    expect(attestVcsCommitTurn(s, 'hg', 'a'.repeat(40), NOW)).toBe(true);
    expect(attestVcsCommitTurn(s, 'hg', 'a'.repeat(40), NOW)).toBe(false);
    expect(s.vcsCommitTurns).toEqual([{ vcs: 'hg', id: 'a'.repeat(40), turnId: 't1', at: NOW.toISOString(), via: 'post-commit' }]);
    const closed: any = session('/r', [], { activeTurn: null });
    expect(attestVcsCommitTurn(closed, 'svn', '7', NOW)).toBe(false);
  });

  it('keeps an hg/svn attestation another hook saved meanwhile, and leaves commitTurns alone', () => {
    const mine: any = { sessionId: SESSION, vcsCommitTurns: [{ vcs: 'svn', id: '1', turnId: 't0', at: 'x', via: 'post-commit' }] };
    const disk = {
      sessionId: SESSION,
      vcsCommitTurns: [{ vcs: 'svn', id: '1', turnId: 't0', at: 'x', via: 'post-commit' }, { vcs: 'svn', id: '12', turnId: 't1', at: 'y', via: 'post-commit' }],
    } as any;
    // Only an attestation came from disk: still reported, so the debug log fires.
    expect(keepCommitRecordsSavedMeanwhile(mine, disk)).toEqual({ shas: [], turns: 0, pairs: 0, vcsTurns: 1 });
    expect(keepCommitRecordsSavedMeanwhile(mine, disk)).toBeNull();
    expect(mine.vcsCommitTurns.map((c: any) => c.id)).toEqual(['1', '12']);
    expect(mine.commitTurns).toBeUndefined();
  });

  it('reads Mercurial copy headers; Git without -C never prints them', () => {
    const [fd] = parseCommitPatch('diff --git a/g b/k\ncopy from g\ncopy to k\n--- a/g\n+++ b/k\n@@ -4,0 +5,1 @@\n+z\n');
    expect(fd).toMatchObject({ path: 'k', oldPath: 'g', unparseable: false });
    expect([...fd.addedLines]).toEqual([5]);
  });

  it('normalises svn diff headers to the Git form', () => {
    const svn = 'Index: trunk/g\n' + '='.repeat(67) + '\ndiff --git a/trunk/g b/trunk/g\nnew file mode 100644\n'
      + '--- a/trunk/g\t(nonexistent)\n+++ b/trunk/g\t(revision 4)\n@@ -0,0 +1 @@\n+x\n';
    const [fd] = parseCommitPatch(normalizeSvnGitDiff(svn));
    expect(fd).toMatchObject({ path: 'trunk/g', oldPath: null, unparseable: false });
    expect([...fd.addedLines]).toEqual([1]);
  });

  it('reads svn log copy sources', () => {
    const xml = '<log><logentry revision="4"><paths><path action="D" kind="file">/trunk/f</path>'
      + '<path action="A" copyfrom-path="/trunk/f" copyfrom-rev="3" kind="file">/trunk/g</path></paths></logentry></log>';
    expect(parseSvnLogPaths(xml)).toEqual([
      { action: 'D', path: 'trunk/f', copyFrom: null }, { action: 'A', path: 'trunk/g', copyFrom: 'trunk/f' },
    ]);
  });

  it('builds a line-level hg/svn record without iteration_index, even when an iteration is known', () => {
    const node = 'c'.repeat(40);
    const files = [{ path: 'a.py', ranges: [{ start_line: 2, end_line: 3, iteration_index: 1 }] }];
    const r = lineRecord('hg', node, { [node]: { status: 'proven', files } }, { [node]: 1 });
    expect(r.attribution_level).toBe('line');
    expect(r.contributions[0].session.iterations).toBeUndefined();
    expect(r.contributions[0].files).toEqual([{ path: 'a.py', ranges: [{ start_line: 2, end_line: 3 }] }]);
    expect(validateFull(r).ok).toBe(true);
    const s = lineRecord('svn', '12', { '12': { status: 'proven', files: [{ path: 'trunk/a.py', ranges: [{ start_line: 1, end_line: 1 }] }] } });
    expect(s.attribution_level).toBe('line');
    expect(validateFull(s).ok).toBe(true);
  });

  it('keeps a degraded or missing decision commit-level for hg', () => {
    const node = 'c'.repeat(40);
    expect(lineRecord('hg', node, { [node]: { status: 'degraded', reason: 'timeout' } }).attribution_level).toBe('commit');
    expect(lineRecord('hg', node, undefined).attribution_level).toBe('commit');
  });
});

// ── Mercurial ───────────────────────────────────────────────────

describe.skipIf(!HAS_HG)('Mercurial changesets (real repository)', () => {
  let root = '';
  const hg = (...args: string[]) => {
    const r = spawnSync('hg', ['--noninteractive', ...args], { cwd: root, env: hgEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`hg ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (f: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); };
  const commit = (msg: string) => { hg('commit', '-u', 'dev <dev@example.com>', '-m', msg); return hg('log', '-r', '.', '-T', '{node}').trim(); };
  const claims = (s: any, node: string, sessionDir = root) => {
    attestVcsCommitTurn(s, 'hg', node, NOW);
    return vcsLineClaims(s, { vcs: 'hg', id: node, root, source: hgCommitPatchSource(root), mapPath: rootRelativePathMapper(sessionDir, root), budgetMs: 20_000 })[node];
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-hg-lines-'));
    hg('init');
    write('a.py', rows(1, 10));
    hg('add', 'a.py');
    commit('base');
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('claims exactly the agent\'s lines; a human\'s neighbouring edit in the same changeset stays out', () => {
    write('a.py', rows(1, 10).replace('Row 4\n', 'Row four\nRow four b\n').replace('Row 5\n', 'Row five (human)\n'));
    const s = session(root, [edit('a.py', 'Row 4\n', 'Row four\nRow four b\n')]);
    const node = commit('agent + human');
    expect(claims(s, node)).toEqual({ status: 'proven', files: [{ path: 'a.py', ranges: [{ start_line: 4, end_line: 5 }] }] });
    expect(s.vcsCommitTurns).toHaveLength(1);
  });

  it('translates paths of a session started in a subdirectory', () => {
    write('pkg/b.py', rows(1, 3));
    hg('add', 'pkg/b.py');
    commit('add b');
    write('pkg/b.py', rows(1, 3).replace('Row 2\n', 'Row two\n'));
    const s = session(path.join(root, 'pkg'), [edit('b.py', 'Row 2\n', 'Row two\n')]);
    const node = commit('edit b');
    expect(claims(s, node, path.join(root, 'pkg'))).toEqual({ status: 'proven', files: [{ path: 'pkg/b.py', ranges: [{ start_line: 2, end_line: 2 }] }] });
  });

  it('follows an hg mv: the agent\'s edit lands on the new path', () => {
    hg('mv', 'pkg/b.py', 'pkg/c.py');
    write('pkg/c.py', rows(1, 3).replace('Row 2\n', 'Row two\n').replace('Row 3\n', 'Row three\n'));
    const s = session(root, [
      { file: 'pkg/c.py', oldPath: 'pkg/b.py', op: 'rename', source: 'tool_call', evidence: 'tool_call' },
      edit('pkg/c.py', 'Row 3\n', 'Row three\n'),
    ]);
    const node = commit('move c');
    expect(claims(s, node)).toEqual({ status: 'proven', files: [{ path: 'pkg/c.py', ranges: [{ start_line: 3, end_line: 3 }] }] });
  });

  it('an hg cp keeps the copied lines inherited: only the agent\'s new line is claimed', () => {
    hg('cp', 'pkg/c.py', 'pkg/d.py');
    write('pkg/d.py', rows(1, 3).replace('Row 2\n', 'Row two\n').replace('Row 3\n', 'Row three\n') + 'Row 4\n');
    const s = session(root, [edit('pkg/d.py', 'Row three\n', 'Row three\nRow 4\n')]);
    const node = commit('copy d');
    expect(claims(s, node)).toEqual({ status: 'proven', files: [{ path: 'pkg/d.py', ranges: [{ start_line: 4, end_line: 4 }] }] });
  });

  it('an add next to an unrecorded removal degrades (possible rename)', () => {
    hg('rm', 'pkg/d.py');
    write('pkg/e.py', 'new\n');
    hg('add', 'pkg/e.py');
    const s = session(root, [{ file: 'pkg/e.py', op: 'write', oldContent: '', newContent: 'new\n', source: 'tool_call', evidence: 'tool_call' }]);
    const node = commit('rm d, add e');
    expect(claims(s, node)).toEqual({ status: 'degraded', reason: 'possible_rename' });
  });

  it('a merge is projected by the Git rule: an exact replay of the first-parent diff, nothing from the merged side', () => {
    const base = hg('log', '-r', '.', '-T', '{node}').trim();
    write('a.py', fs.readFileSync(path.join(root, 'a.py'), 'utf-8') + 'Row tail (side)\n');
    const side = commit('side');
    hg('update', '-r', base);
    write('pkg/c.py', fs.readFileSync(path.join(root, 'pkg/c.py'), 'utf-8') + 'Row main\n');
    commit('main');
    hg('merge', '-r', side);
    const s = session(root, [edit('pkg/c.py', 'Row three\n', 'Row three\nRow merged\n')]);
    write('pkg/c.py', fs.readFileSync(path.join(root, 'pkg/c.py'), 'utf-8').replace('Row three\n', 'Row three\nRow merged\n'));
    const node = commit('merge');
    expect(hg('log', '-r', node, '-T', '{p2node}').trim()).not.toBe('0'.repeat(40));
    // The first-parent diff of pkg/c.py is exactly the agent's replay, so its line
    // is proven (tool_call evidence is admitted on a merge); the side branch's
    // a.py line arrives through the merge and is nobody's claim here.
    expect(claims(s, node)).toEqual({ status: 'proven', files: [{ path: 'pkg/c.py', ranges: [{ start_line: 4, end_line: 4 }] }] });
  });

  it('with no open turn the changeset is not evaluated (commit-level)', () => {
    write('a.py', fs.readFileSync(path.join(root, 'a.py'), 'utf-8') + 'Row human\n');
    const node = commit('between prompts');
    const s = session(root, [edit('a.py', 'x', 'y')], { activeTurn: null });
    expect(attestVcsCommitTurn(s, 'hg', node, NOW)).toBe(false);
    expect(vcsLineClaims(s, { vcs: 'hg', id: node, root, source: hgCommitPatchSource(root), mapPath: rootRelativePathMapper(root, root) })[node]).toEqual({ status: 'not_evaluated' });
  });

  it('the commit hook publishes a line-level record through its lineClaims dependency', async () => {
    write('a.py', fs.readFileSync(path.join(root, 'a.py'), 'utf-8').replace('Row 9\n', 'Row nine\n'));
    const node = commit('agent');
    const s = session(root, [edit('a.py', 'Row 9\n', 'Row nine\n')]);
    let payload: any;
    const deps: HgHookDeps = {
      env: { HG_NODE: node }, cwd: root, loggedIn: () => true,
      liveSessions: () => [s], defaultPath: () => 'https://code.example.com/acme/hg-repo', cliVersion: () => '0.20261124.1200',
      publish: async (p) => { payload = p; return {}; }, isRetriable: () => false, enqueue: () => {}, drain: async () => {},
      log: () => {}, now: () => NOW,
      lineClaims: (sess, n, r) => {
        attestVcsCommitTurn(sess as any, 'hg', n, NOW);
        return vcsLineClaims(sess as any, { vcs: 'hg', id: n, root: r, source: hgCommitPatchSource(r), mapPath: rootRelativePathMapper(r, r), budgetMs: 20_000 });
      },
    };
    expect(await runHgCommitHook(deps)).toBe('published');
    expect(payload.record.attribution_level).toBe('line');
    expect(payload.record.revision).toEqual({ vcs: 'hg', id: node });
    expect(payload.record.contributions[0].files).toEqual([{ path: 'a.py', ranges: [{ start_line: 10, end_line: 10 }] }]); // "Row four b" sits above
    expect(validateFull(payload.record).ok).toBe(true);
  });

  it('a throwing lineClaims dependency leaves the hook commit-level', async () => {
    let payload: any;
    // R12: a lone live session owns the changeset only through a file of it in its open turn's ledger.
    write('a.py', fs.readFileSync(path.join(root, 'a.py'), 'utf-8').replace('Row 8\n', 'Row eight\n'));
    const node = commit('agent');
    const deps: HgHookDeps = {
      env: { HG_NODE: node }, cwd: root, loggedIn: () => true,
      liveSessions: () => [session(root, [edit('a.py', 'Row 8\n', 'Row eight\n')])], defaultPath: () => 'u', cliVersion: () => '0.1.1',
      publish: async (p) => { payload = p; return {}; }, isRetriable: () => false, enqueue: () => {}, drain: async () => {},
      log: () => {}, now: () => NOW, lineClaims: () => { throw new Error('boom'); },
    };
    expect(await runHgCommitHook(deps)).toBe('published');
    expect(payload.record.attribution_level).toBe('commit');
  });
});

// ── Subversion ──────────────────────────────────────────────────

describe.skipIf(!HAS_SVN)('Subversion revisions (real file:// repository, WC of ^/trunk)', () => {
  let tmp = '';
  let url = '';
  let wc = '';
  const run = (cmd: string, args: string[], cwd = tmp) => {
    const r = spawnSync(cmd, args, { cwd, env: svnEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const write = (f: string, text: string) => fs.writeFileSync(path.join(wc, f), text);
  const commit = (msg: string) => {
    const out = run('svn', ['commit', '-m', msg, '--non-interactive'], wc);
    return /Committed revision (\d+)\./.exec(out)![1];
  };
  const claims = (s: any, rev: string) => {
    attestVcsCommitTurn(s, 'svn', rev, NOW);
    const prefix = svnWcRepoPrefix(wc);
    return vcsLineClaims(s, {
      vcs: 'svn', id: rev, root: wc, source: svnCommitPatchSource(url), mapPath: rootRelativePathMapper(wc, wc, prefix!), budgetMs: 20_000,
    })[rev];
  };

  beforeAll(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-svn-lines-')));
    run('svnadmin', ['create', 'repo']);
    url = `file://${path.join(tmp, 'repo')}`;
    run('svn', ['mkdir', '-m', 'layout', `${url}/trunk`, `${url}/branches`]);
    run('svn', ['checkout', '-q', `${url}/trunk`, 'wc']);
    wc = path.join(tmp, 'wc');
    write('a.py', rows(1, 10));
    run('svn', ['add', '-q', 'a.py'], wc);
    commit('base');
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('reads the checkout\'s repository prefix', () => {
    expect(svnWcRepoPrefix(wc)).toBe('trunk/');
  });

  it('claims the agent\'s lines under repository-root paths (trunk/…); the human\'s line stays out', () => {
    write('a.py', rows(1, 10).replace('Row 2\n', 'Row two\n').replace('Row 7\n', 'Row seven (human)\n'));
    const s = session(wc, [edit('a.py', 'Row 2\n', 'Row two\n')]);
    const rev = commit('agent + human');
    expect(claims(s, rev)).toEqual({ status: 'proven', files: [{ path: 'trunk/a.py', ranges: [{ start_line: 2, end_line: 2 }] }] });
    const record = lineRecord('svn', rev, { [rev]: claims(session(wc, [edit('a.py', 'Row 2\n', 'Row two\n')]), rev) });
    expect(record.attribution_level).toBe('line');
    expect(validateFull(record).ok).toBe(true);
  });

  it('claims a brand-new file from its first line', () => {
    write('n.py', 'one\ntwo\n');
    run('svn', ['add', '-q', 'n.py'], wc);
    const s = session(wc, [{ file: 'n.py', op: 'write', oldContent: '', newContent: 'one\ntwo\n', source: 'tool_call', evidence: 'tool_call' }]);
    const rev = commit('new file');
    expect(claims(s, rev)).toEqual({ status: 'proven', files: [{ path: 'trunk/n.py', ranges: [{ start_line: 1, end_line: 2 }] }] });
  });

  it('a file svn moved in the same revision degrades (svn prints the move as a plain add)', () => {
    run('svn', ['mv', '-q', 'n.py', 'm.py'], wc);
    write('m.py', 'one\ntwo\nthree\n');
    const s = session(wc, [edit('m.py', 'two\n', 'two\nthree\n')]);
    const rev = commit('move');
    expect(claims(s, rev)).toEqual({ status: 'degraded', reason: 'possible_rename' });
  });

  it('a svn projection gets the late budget (5000 ms), hg keeps 2000 ms', () => {
    expect(SVN_LINE_CLAIM_BUDGET_MS).toBe(LINE_CLAIM_LATE_BUDGET_MS);
    expect(SVN_LINE_CLAIM_BUDGET_MS).toBe(5_000);
    expect(VCS_LINE_CLAIM_BUDGET_MS).toBe(2_000);
  });

  it('a slow repository runs the svn budget out: the hook publishes commit-level, starts no read past the deadline', async () => {
    write('a.py', rows(1, 10).replace('Row 3\n', 'Row three\n'));
    const s = session(wc, [edit('a.py', 'Row 3\n', 'Row three\n')]);
    const rev = commit('slow server');
    // Every read of a remote repository "takes" 2000 ms on an injected clock.
    let clock = 0;
    const deadlineAt = SVN_LINE_CLAIM_BUDGET_MS;
    const started: Array<{ read: string; at: number }> = [];
    const real = svnCommitPatchSource(url);
    const slow = <A extends unknown[], R>(read: string, fn: (...a: A) => R) => (...a: A): R => {
      started.push({ read, at: clock });
      clock += 2_000;
      return fn(...a);
    };
    const source: CommitPatchSource = {
      ...real,
      parents: slow('parents', real.parents),
      patch: slow('patch', real.patch),
      renameTargets: slow('renameTargets', real.renameTargets),
      fileText: slow('fileText', real.fileText),
    };
    let decision: any;
    let payload: any;
    const deps: SvnCaptureDeps = {
      loggedIn: () => true, wcInfo: svnWorkingCopyInfo, cliVersion: () => '0.20261124.1200',
      publish: async (p) => { payload = p; return {}; }, isRetriable: () => false, enqueue: () => {}, drain: async () => {},
      log: () => {}, now: () => NOW,
      lineClaims: (revision, info) => {
        attestVcsCommitTurn(s, 'svn', revision, NOW);
        const out = vcsLineClaims(s, {
          vcs: 'svn', id: revision, root: info.wcRoot, source, mapPath: rootRelativePathMapper(wc, info.wcRoot, svnWcRepoPrefix(info.wcRoot)!),
          budgetMs: SVN_LINE_CLAIM_BUDGET_MS, now: () => clock,
        });
        decision = out[revision];
        return out;
      },
    };
    const claim = { at: NOW.toISOString(), sessionKey: SESSION, invocations: [{ cwd: wc, targets: [] }] };
    const outcome = await captureSvnCommit(claim, `Committed revision ${rev}.\n`, false, { sessionId: SESSION, agentSlug: 'claude-code' }, deps);
    expect(outcome).toBe('published');
    expect(decision).toEqual({ status: 'degraded', reason: 'timeout' });
    expect(started.length).toBeGreaterThan(0);
    expect(started.filter((r) => r.at >= deadlineAt)).toEqual([]);
    expect(payload.revisionId).toBe(rev);
    expect(payload.record.attribution_level).toBe('commit');
    expect(validateFull(payload.record).ok).toBe(true);
  });

  it('the Git projector is untouched by the svn source: a svn revision id is not a git commit', () => {
    const p = projectCommitLineClaims({ repoPath: wc, commitSha: '3', turns: [], binding: 'post-commit' });
    expect(p.diagnostics).toEqual([{ reason: 'commit_unreadable' }]);
  });
});
