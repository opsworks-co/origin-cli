// OR-52: Subversion capture (agent tool hooks), publish and export (svn-attribution.ts).
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import {
  commandMakesSvnCommit, svnCommitInvocations, parseCommittedRevision, svnRangeRevisions, toolOutputText,
  noteSvnCommitFromHook, settleSvnCommitFromHook, takeSvnCommitClaim, writeSvnCommitClaim, captureSvnCommit,
  svnWorkingCopyInfo, svnEnv, isSvnServerRepo, readSvnServerRepo, findSvnWorkingCopy, exportSvnAttributionRecords,
  svnOutputMayBeTranslated, svnMaxWorkingRevision,
  type SvnCaptureDeps, type SvnCommitClaim, type SvnRevisionProbe,
} from '../svn-attribution.js';
import { buildAttributionRecordForCommit } from '../attribution-note.js';
import { AttributionExportError } from '../attribution-export.js';
import { COMMIT_COMMAND_TTL_MS } from '../commit-command-in-flight.js';

const HAS_SVN = spawnSync('svn', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0
  && spawnSync('svnadmin', ['--version', '--quiet'], { encoding: 'utf-8' }).status === 0;
const SESSION = '6f1c2d3e-0000-4000-8000-00000000abcd';
const SESSION_STATE = { sessionId: SESSION, agentSlug: 'claude-code', model: 'claude-opus-5', startedAt: '2026-11-23T09:00:00.000Z' };
const UUID = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0';

function svnRecord(rev: string) {
  const b = buildAttributionRecordForCommit(rev, { sessionId: SESSION, agentId: 'claude-code' } as any,
    { recordedAt: new Date('2026-11-23T10:00:00Z'), producerVersion: '0.20261123.1200', vcs: 'svn' });
  if (!('record' in b) || !b.record) throw new Error(`no record: ${(b as any).reason}`);
  return b.record as any;
}
const grant = (repoId = 79) => `h.${Buffer.from(JSON.stringify({ repo_id: repoId })).toString('base64url')}.s`;
const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe('commandMakesSvnCommit', () => {
  it.each([
    'svn commit -m "x"',
    'svn ci -m x',
    'cd wc && svn commit -m "fix"',
    '/usr/bin/svn commit -m x',
    '/opt/homebrew/bin/svn ci',
    'svn --non-interactive commit -m x',
    'svn -m "status" commit',
    'LC_ALL=C svn commit -m x',
    'env LANG=C svn ci -m x',
    'svn update; svn commit -m x',
    'make && svn commit -m x',
    'bash -lc "svn commit -m x"',
    'svn commit --message=x file.txt',
  ])('true for %s', (cmd) => {
    expect(commandMakesSvnCommit(cmd)).toBe(true);
  });

  it.each([
    'svn status',
    'svn log -m',
    'svn log -m commit',
    'svn help commit',
    'echo "svn commit"',
    'echo svn commit',
    'git commit -m "svn commit"',
    'svnadmin create repo',
    'svn diff | grep commit',
    'svn -m commit status',
    '',
  ])('false for %s', (cmd) => {
    expect(commandMakesSvnCommit(cmd)).toBe(false);
  });

  it('follows cd to the directory svn runs in, and resolves its paths', () => {
    expect(svnCommitInvocations('cd sub && svn ci -m x a.txt', '/w')).toEqual([{ cwd: '/w/sub', targets: ['/w/sub/a.txt'] }]);
    expect(svnCommitInvocations('svn commit -m x', '/w')).toEqual([{ cwd: '/w', targets: [] }]);
    expect(svnCommitInvocations('cd /abs; svn ci -F msg.txt', '/w')).toEqual([{ cwd: '/abs', targets: [] }]);
    expect(svnCommitInvocations('svn ci -m a x && svn ci -m b y', '/w')).toHaveLength(2);
  });
});

describe('parseCommittedRevision', () => {
  it('takes the revision only when exactly one is reported', () => {
    expect(parseCommittedRevision('')).toEqual({ revision: null, matches: 0 });
    expect(parseCommittedRevision('Sending  a.txt\nTransmitting file data .done\nCommitting transaction...\nCommitted revision 12.\n'))
      .toEqual({ revision: '12', matches: 1 });
    expect(parseCommittedRevision('Committed revision 3.\r\n')).toEqual({ revision: '3', matches: 1 });
    expect(parseCommittedRevision('Committed revision 3.\nCommitted revision 4.\n')).toEqual({ revision: null, matches: 2 });
    expect(parseCommittedRevision('Ревизия 5 зафиксирована.\n')).toEqual({ revision: null, matches: 0 });
    expect(parseCommittedRevision('echo: Committed revision 7. (quoted)')).toEqual({ revision: null, matches: 0 });
  });

  it('reads the output across tool_response shapes', () => {
    expect(toolOutputText({ tool_response: { stdout: 'Committed revision 2.', stderr: '' } })).toContain('revision 2');
    expect(toolOutputText({ tool_response: 'Committed revision 2.' })).toBe('Committed revision 2.');
    expect(toolOutputText({})).toBe('');
  });
});

describe('svnRangeRevisions', () => {
  it('translates Git range syntax on a linear history', () => {
    expect(svnRangeRevisions('3', 10)).toEqual(['1', '2', '3']);
    expect(svnRangeRevisions('2..5', 10)).toEqual(['3', '4', '5']);
    expect(svnRangeRevisions('2...5', 10)).toEqual(['3', '4', '5']);
    expect(svnRangeRevisions('5^..5', 10)).toEqual(['5']);
    expect(svnRangeRevisions('1^..1', 10)).toEqual(['1']);
    expect(svnRangeRevisions('5~2..5', 10)).toEqual(['4', '5']);
    expect(svnRangeRevisions('5~2', 10)).toEqual(['1', '2', '3']);
    expect(svnRangeRevisions('2~5', 10)).toEqual([]);
    expect(svnRangeRevisions('0', 10)).toEqual([]);
    expect(svnRangeRevisions('5..2', 10)).toEqual([]);
  });

  it('accepts the catch-up window ranges ingestion.py sends', () => {
    const span = (low: number, high: number) => Array.from({ length: high - low + 1 }, (_, i) => String(low + i));
    expect(svnRangeRevisions('0..12', 12)).toEqual(span(1, 12));
    expect(svnRangeRevisions('10..30', 30)).toEqual(span(11, 30));
  });

  it('refuses a revision above the youngest, HEAD, names and second parents', () => {
    for (const r of ['11', '1..11', 'HEAD', 'trunk', '5^2..5', '01', 'a..b..c', '-r']) {
      expect(() => svnRangeRevisions(r, 10), r).toThrow(AttributionExportError);
    }
  });

  it('refuses more than 500 revisions', () => {
    expect(svnRangeRevisions('500', 1000)).toHaveLength(500);
    expect(() => svnRangeRevisions('501', 1000)).toThrow(/501 revisions/);
  });
});

describe('the svn record builder', () => {
  it('builds a commit-level svn record and refuses ids that are not revision numbers', () => {
    expect(svnRecord('12').revision).toEqual({ vcs: 'svn', id: '12' });
    expect(svnRecord('12').attribution_level).toBe('commit');
    for (const id of ['0', '01', 'a'.repeat(40), '-1']) {
      const b = buildAttributionRecordForCommit(id, { sessionId: SESSION, agentId: 'claude-code' } as any,
        { recordedAt: new Date(), producerVersion: '1', vcs: 'svn' });
      expect((b as any).reason, id).toMatch(/svn revision number/);
    }
  });
});

describe('the svn commit claim', () => {
  let dir = '';
  beforeAll(() => { dir = tmp('origin-svn-claims-'); });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const claim = (patch: Partial<SvnCommitClaim> = {}): SvnCommitClaim => ({
    at: new Date().toISOString(), sessionKey: 's1', toolCallId: 't1', invocations: [{ cwd: '/w', targets: [] }], ...patch,
  });

  it('is taken once, by its own session and call', () => {
    writeSvnCommitClaim(dir, claim());
    expect(takeSvnCommitClaim(dir, 's2', 't1')).toBeNull();
    expect(takeSvnCommitClaim(dir, 's1', 't2')).toBeNull();
    expect(takeSvnCommitClaim(dir, 's1', 't1')?.invocations).toEqual([{ cwd: '/w', targets: [] }]);
    expect(takeSvnCommitClaim(dir, 's1', 't1')).toBeNull();
  });

  it('expires with the Git commit claim TTL', () => {
    const old = new Date(Date.now() - COMMIT_COMMAND_TTL_MS - 1000).toISOString();
    writeSvnCommitClaim(dir, claim({ at: old }));
    expect(takeSvnCommitClaim(dir, 's1', 't1')).toBeNull();
  });

  it('is written for a svn commit shell call only', () => {
    const input = (command: string, tool = 'Bash') => ({ tool_name: tool, tool_input: { command }, cwd: '/w', tool_use_id: 't9' });
    expect(noteSvnCommitFromHook('s1', input('svn status'), { claimDir: dir })).toBe(0);
    expect(noteSvnCommitFromHook('s1', input('svn commit -m x', 'Write'), { claimDir: dir })).toBe(0);
    expect(noteSvnCommitFromHook(undefined, input('svn commit -m x'), { claimDir: dir })).toBe(0);
    expect(takeSvnCommitClaim(dir, 's1', 't9')).toBeNull();
    expect(noteSvnCommitFromHook('s1', input('svn commit -m x'), { claimDir: dir })).toBe(1);
    expect(takeSvnCommitClaim(dir, 's1', 't9')).not.toBeNull();
  });
});

function captureDeps(patch: Partial<SvnCaptureDeps> = {}) {
  const published: Array<Record<string, unknown>> = [];
  const queued: Array<{ sessionId: string; payload: Record<string, unknown> }> = [];
  const deps: SvnCaptureDeps = {
    loggedIn: () => true,
    wcInfo: svnWorkingCopyInfo,
    cliVersion: () => '0.20261123.1200',
    publish: async (p) => { published.push(p); return { stored: true }; },
    isRetriable: (err: any) => typeof err?.status !== 'number' || err.status >= 500,
    enqueue: (sessionId, payload) => { queued.push({ sessionId, payload }); },
    drain: async () => undefined,
    log: () => undefined,
    // Real time: the claim's TTL is read against it.
    now: () => new Date(),
    ...patch,
  };
  return { deps, published, queued };
}

describe.skipIf(!HAS_SVN)('capture in a real working copy (file://)', () => {
  let root = '';
  let repo = '';
  let wc = '';
  let repoUrl = '';
  let uuid = '';
  let claimDir = '';
  const run = (cmd: string, args: string[], cwd = wc) => {
    const r = spawnSync(cmd, args, { cwd, env: svnEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  // The agent's shell call, end to end through both hook halves.
  async function agentRuns(command: string, act: () => string, deps: SvnCaptureDeps, id: string, cwd = wc) {
    const input = { tool_name: 'Bash', tool_input: { command }, cwd, tool_use_id: id };
    noteSvnCommitFromHook(SESSION, input, { claimDir });
    const stdout = act();
    return settleSvnCommitFromHook(SESSION_STATE, { ...input, tool_response: { stdout, stderr: '' } }, false, { ...deps, claimDir });
  }

  beforeAll(() => {
    root = fs.realpathSync(tmp('origin-svn-'));
    repo = path.join(root, 'repo');
    wc = path.join(root, 'wc');
    claimDir = path.join(root, 'claims');
    run('svnadmin', ['create', repo], root);
    repoUrl = pathToFileURL(repo).href;
    run('svn', ['mkdir', '-q', '--non-interactive', '-m', 'layout', `${repoUrl}/trunk`], root);
    run('svn', ['checkout', '-q', '--non-interactive', `${repoUrl}/trunk`, wc], root);
    uuid = fs.readFileSync(path.join(repo, 'db', 'uuid'), 'utf-8').split('\n')[0].trim();
  }, 60_000);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('reads the working copy locally: root URL (not /trunk), UUID, wc root', () => {
    const info = svnWorkingCopyInfo(wc)!;
    expect(info).toEqual({ wcRoot: wc, reposRootUrl: repoUrl.replace(/\/$/, ''), reposUuid: uuid });
    expect(svnWorkingCopyInfo(root)).toBeNull();
    expect(findSvnWorkingCopy(path.join(wc))).toBe(wc);
    expect(findSvnWorkingCopy(root)).toBeNull();
  });

  it('publishes one record of the committed revision, for the hook\'s own session', async () => {
    const { deps, published, queued } = captureDeps();
    fs.writeFileSync(path.join(wc, 'a.txt'), 'one\n');
    run('svn', ['add', '-q', 'a.txt']);
    const outcome = await agentRuns('svn commit -m "add a"', () => run('svn', ['commit', '--non-interactive', '-m', 'add a']), deps, 'c1');
    expect(outcome).toBe('published');
    expect(queued).toEqual([]);
    expect(published).toHaveLength(1);
    const p = published[0] as any;
    expect(p).toMatchObject({ vcs: 'svn', revisionId: '2', repoUuid: uuid, repoUrl: repoUrl.replace(/\/$/, '') });
    expect(p.record.revision).toEqual({ vcs: 'svn', id: '2' });
    expect(p.record.contributions[0].session.id).toBe(SESSION);
    expect(p).not.toHaveProperty('sessionId');
  });

  it('follows `cd` into the working copy from outside it', async () => {
    const { deps, published } = captureDeps();
    fs.writeFileSync(path.join(wc, 'a.txt'), 'two\n');
    const outcome = await agentRuns('cd wc && svn ci -m two', () => run('svn', ['ci', '--non-interactive', '-m', 'two']), deps, 'c2', root);
    expect(outcome).toBe('published');
    expect((published[0] as any).revisionId).toBe('3');
  });

  it('does nothing for an empty commit, outside a working copy, or without a login', async () => {
    const empty = captureDeps();
    expect(await agentRuns('svn commit -m nothing', () => run('svn', ['commit', '--non-interactive', '-m', 'nothing']), empty.deps, 'c3'))
      .toBe('no-revision');
    expect(empty.published).toEqual([]);

    const outside = captureDeps();
    expect(await agentRuns('svn commit -m x', () => 'Committed revision 9.\n', outside.deps, 'c4', root)).toBe('not-svn');
    expect(outside.published).toEqual([]);

    const anon = captureDeps({ loggedIn: () => false });
    fs.writeFileSync(path.join(wc, 'a.txt'), 'three\n');
    expect(await agentRuns('svn commit -m x', () => run('svn', ['commit', '--non-interactive', '-m', 'x']), anon.deps, 'c5'))
      .toBe('not-logged-in');
    expect(anon.published).toEqual([]);
  });

  it('does nothing for a failed call or a call that is not a svn commit', async () => {
    const { deps, published } = captureDeps();
    const input = { tool_name: 'Bash', tool_input: { command: 'svn commit -m x' }, cwd: wc, tool_use_id: 'c6' };
    noteSvnCommitFromHook(SESSION, input, { claimDir });
    expect(await settleSvnCommitFromHook(SESSION_STATE, { ...input, tool_response: 'Committed revision 9.' }, true, { ...deps, claimDir }))
      .toBe('failed-call');
    const status = { tool_name: 'Bash', tool_input: { command: 'svn status' }, cwd: wc, tool_use_id: 'c7' };
    noteSvnCommitFromHook(SESSION, status, { claimDir });
    expect(await settleSvnCommitFromHook(SESSION_STATE, { ...status, tool_response: 'Committed revision 9.' }, false, { ...deps, claimDir }))
      .toBeNull();
    expect(published).toEqual([]);
  });

  it('skips a call that made several commits', async () => {
    const { deps, published } = captureDeps();
    const out = 'Committed revision 7.\nCommitted revision 8.\n';
    expect(await agentRuns('svn ci -m a a.txt && svn ci -m b b.txt', () => out, deps, 'c8')).toBe('several-commits');
    expect(await agentRuns('svn ci -m a', () => out, deps, 'c9')).toBe('several-revisions');
    expect(published).toEqual([]);
  });

  it('queues a retriable failure and drops a refusal', async () => {
    const down = captureDeps({ publish: async () => { throw Object.assign(new Error('down'), { status: 503 }); } });
    const claim: SvnCommitClaim = { at: new Date().toISOString(), sessionKey: SESSION, invocations: [{ cwd: wc, targets: [] }] };
    expect(await captureSvnCommit(claim, 'Committed revision 3.\n', false, SESSION_STATE, down.deps)).toBe('queued');
    expect(down.queued).toHaveLength(1);
    expect(down.queued[0]).toMatchObject({ sessionId: SESSION, payload: { vcs: 'svn', revisionId: '3', repoUuid: uuid } });

    const refused = captureDeps({ publish: async () => { throw Object.assign(new Error('no'), { status: 422 }); } });
    expect(await captureSvnCommit(claim, 'Committed revision 3.\n', false, SESSION_STATE, refused.deps)).toBe('refused');
    expect(refused.queued).toEqual([]);
  });

  it('never throws', async () => {
    const broken = captureDeps({ wcInfo: () => { throw new Error('boom'); } });
    const claim: SvnCommitClaim = { at: new Date().toISOString(), sessionKey: SESSION, invocations: [{ cwd: wc, targets: [] }] };
    expect(await captureSvnCommit(claim, 'Committed revision 3.\n', false, SESSION_STATE, broken.deps)).toBe('error');
  });

  describe('export in the server-side repository', () => {
    const env = (patch: Record<string, string | undefined> = {}) =>
      ({ ORIGIN_RHODECODE_READ_GRANT: grant(), ORIGIN_RHODECODE_API_URL: 'https://origin.example', ...patch } as NodeJS.ProcessEnv);

    it('recognises FSFS on disk without the svn binary, and not a working copy', () => {
      expect(isSvnServerRepo(repo)).toBe(true);
      expect(isSvnServerRepo(wc)).toBe(false);
      // r1 layout, r2 and r3 published above, r4 committed without a login.
      expect(readSvnServerRepo(repo)).toEqual({ youngest: 4, uuid });
    });

    it('reads records from Origin with the grant and UUID, skipping a mismatched one', async () => {
      const calls: any[] = [];
      const fetchImpl = async (url: string, init: any) => {
        calls.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200, json: async () => ({ records: [
          { revisionId: '2', record: svnRecord('2') },
          { revisionId: '3', record: svnRecord('2') },
        ] }) };
      };
      const out = await exportSvnAttributionRecords(repo, '1..3', { env: env(), fetchImpl });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('https://origin.example/api/rhodecode/attribution/revisions:lookup');
      expect(calls[0].body).toMatchObject({ repoId: 79, vcs: 'svn', repoUuid: uuid, revisionIds: ['2', '3'] });
      expect(out.records.map((r: any) => r.revision.id)).toEqual(['2']);
      expect(out.skipped).toEqual([{ sha: '3', reason: 'revision-mismatch', message: 'the attribution record names another revision' }]);
    });

    it('is a usage error without a grant or above the youngest revision, an origin-api error when refused', async () => {
      const fetchImpl = async () => ({ ok: false, status: 403, json: async () => ({}) });
      await expect(exportSvnAttributionRecords(repo, '3', { env: env({ ORIGIN_RHODECODE_READ_GRANT: undefined }) }))
        .rejects.toMatchObject({ kind: 'usage' });
      await expect(exportSvnAttributionRecords(repo, '5', { env: env(), fetchImpl })).rejects.toMatchObject({ kind: 'usage' });
      await expect(exportSvnAttributionRecords(repo, '3', { env: env(), fetchImpl })).rejects.toMatchObject({ kind: 'origin-api' });
    });
  });
});

// Review R1: `svn commit -q` (and svn in another language) prints no
// "Committed revision N." line; the revision is read off the working copy.
describe('when svn output may not name the revision', () => {
  it('reads -q / --quiet off the command', () => {
    expect(svnCommitInvocations('svn commit -q -m x', '/w')).toEqual([{ cwd: '/w', targets: [], quiet: true }]);
    expect(svnCommitInvocations('svn --quiet ci a', '/w')).toEqual([{ cwd: '/w', targets: ['/w/a'], quiet: true }]);
    expect(svnCommitInvocations('svn ci -m -q', '/w')).toEqual([{ cwd: '/w', targets: [] }]);
  });

  it.each([
    [{}, false], [{ LANG: 'C' }, false], [{ LANG: 'en_US.UTF-8' }, false], [{ LC_ALL: 'POSIX' }, false],
    [{ LANG: 'C.UTF-8' }, false], [{ LANG: 'ru_RU.UTF-8' }, true], [{ LC_ALL: 'de_DE', LANG: 'en_US' }, true],
    [{ LC_ALL: '', LC_MESSAGES: 'uk_UA.UTF-8', LANG: 'en_US' }, true], [{ LC_ALL: 'en_GB', LANG: 'ru_RU' }, false],
  ])('locale %j may be translated: %s', (env, expected) => {
    expect(svnOutputMayBeTranslated(env as NodeJS.ProcessEnv)).toBe(expected);
  });
});

describe.skipIf(!HAS_SVN)('quiet and translated commits in a real working copy (file://)', () => {
  let root = '';
  let repo = '';
  let wc = '';
  let other = '';
  let claimDir = '';
  const run = (cmd: string, args: string[], cwd = wc) => {
    const r = spawnSync(cmd, args, { cwd, env: svnEnv(), encoding: 'utf-8' });
    if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  const youngest = () => readSvnServerRepo(repo).youngest;
  const counting = () => {
    const calls: string[][] = [];
    const probe: SvnRevisionProbe = (targets) => { calls.push(targets); return svnMaxWorkingRevision(targets); };
    return { calls, probe };
  };
  async function agentRuns(
    command: string, act: () => string, deps: SvnCaptureDeps, id: string,
    env: NodeJS.ProcessEnv = { LANG: 'en_US.UTF-8' }, probe?: SvnRevisionProbe,
  ) {
    const input = { tool_name: 'Bash', tool_input: { command }, cwd: wc, tool_use_id: id };
    noteSvnCommitFromHook(SESSION, input, { claimDir, env, ...(probe ? { maxRevision: probe } : {}) });
    const stdout = act();
    return settleSvnCommitFromHook(SESSION_STATE, { ...input, tool_response: { stdout, stderr: '' } }, false, {
      ...deps, ...(probe ? { maxRevision: probe } : {}), claimDir,
    });
  }

  beforeAll(() => {
    root = fs.realpathSync(tmp('origin-svn-q-'));
    repo = path.join(root, 'repo');
    wc = path.join(root, 'wc');
    other = path.join(root, 'other');
    claimDir = path.join(root, 'claims');
    run('svnadmin', ['create', repo], root);
    const url = pathToFileURL(repo).href;
    run('svn', ['mkdir', '-q', '--non-interactive', '-m', 'layout', `${url}/trunk`], root);
    run('svn', ['checkout', '-q', '--non-interactive', `${url}/trunk`, wc], root);
    run('svn', ['checkout', '-q', '--non-interactive', `${url}/trunk`, other], root);
  }, 60_000);
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('publishes the right revision for `svn commit -q`, which prints nothing', async () => {
    const { deps, published } = captureDeps();
    fs.writeFileSync(path.join(wc, 'q.txt'), 'one\n');
    run('svn', ['add', '-q', 'q.txt']);
    let out = 'unset';
    const outcome = await agentRuns('svn commit -q -m quiet', () => (out = run('svn', ['commit', '-q', '--non-interactive', '-m', 'quiet'])), deps, 'q1');
    expect(out).toBe('');
    expect(outcome).toBe('published');
    expect((published[0] as any).revisionId).toBe(String(youngest()));
  });

  it('publishes nothing for a quiet commit with nothing to commit', async () => {
    const { deps, published } = captureDeps();
    const before = youngest();
    expect(await agentRuns('svn commit -q -m nothing', () => run('svn', ['commit', '-q', '--non-interactive', '-m', 'nothing']), deps, 'q2'))
      .toBe('no-revision');
    expect(youngest()).toBe(before);
    expect(published).toEqual([]);
  });

  it('names the commit\'s own revision, not a newer one the working copy was updated to', async () => {
    // Someone else commits, and this working copy is updated to it first.
    fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
    run('svn', ['add', '-q', 'theirs.txt'], other);
    run('svn', ['commit', '-q', '--non-interactive', '-m', 'theirs'], other);
    const theirs = youngest();
    run('svn', ['update', '-q', '--non-interactive']);
    const { deps, published } = captureDeps();
    fs.writeFileSync(path.join(wc, 'q.txt'), 'two\n');
    expect(await agentRuns('svn ci -q -m mine', () => run('svn', ['ci', '-q', '--non-interactive', '-m', 'mine']), deps, 'q3'))
      .toBe('published');
    expect(youngest()).toBe(theirs + 1);
    expect((published[0] as any).revisionId).toBe(String(theirs + 1));
  });

  it('reads the revision off the working copy when svn speaks another language', async () => {
    const { deps, published } = captureDeps();
    fs.writeFileSync(path.join(wc, 'q.txt'), 'three\n');
    const outcome = await agentRuns('svn commit -m translated', () => {
      run('svn', ['commit', '--non-interactive', '-m', 'translated']);
      return `Передаю данные .готово\nФиксирую транзакцию...\nЗафиксирована ревизия ${youngest()}.\n`;
    }, deps, 'q4', { LC_ALL: '', LANG: 'ru_RU.UTF-8' });
    expect(outcome).toBe('published');
    expect((published[0] as any).revisionId).toBe(String(youngest()));
  });

  it('runs no `svn info -R` for an English commit without -q', async () => {
    const { deps, published } = captureDeps();
    const { calls, probe } = counting();
    fs.writeFileSync(path.join(wc, 'q.txt'), 'four\n');
    const outcome = await agentRuns('svn commit -m plain', () => run('svn', ['commit', '--non-interactive', '-m', 'plain']), deps, 'q5',
      { LANG: 'en_US.UTF-8' }, probe);
    expect(outcome).toBe('published');
    expect((published[0] as any).revisionId).toBe(String(youngest()));
    expect(calls).toEqual([]);
  });

  it('probes the named targets, or the working copy root without them', async () => {
    const { deps } = captureDeps();
    const { calls, probe } = counting();
    fs.writeFileSync(path.join(wc, 'q.txt'), 'five\n');
    await agentRuns('svn ci -q -m t q.txt', () => run('svn', ['ci', '-q', '--non-interactive', '-m', 't', 'q.txt']), deps, 'q6', undefined, probe);
    await agentRuns('svn ci -q -m e', () => run('svn', ['ci', '-q', '--non-interactive', '-m', 'e']), deps, 'q7', undefined, probe);
    expect(calls).toEqual([[path.join(wc, 'q.txt')], [path.join(wc, 'q.txt')], [wc], [wc]]);
  });
});
