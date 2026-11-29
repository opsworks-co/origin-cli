/**
 * The ledger capture in a real checkout with `core.autocrlf=true`.
 *
 * git holds LF, the working tree holds CRLF, and git's own diff of an 8-line
 * edit shows 8 lines. The capture has to agree: session 9ead5013 turn 3 was
 * recorded rewriting the whole of `repo_edit.mako` (`@@ -1,103 +1,111 @@`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { readFileAtRev } from '../git-capture.js';
import { serializeRecord, serializeTurnMark, parseJournalEntries } from '../write-journal.js';
import { putSnapshot } from '../write-journal-store.js';
import { captureTurnFromLedger } from '../capture-from-ledger.js';

const gitIn = (dir: string, args: string[]) =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).toString();

describe('ledger capture in an autocrlf checkout', () => {
  let dir: string;
  let store: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-autocrlf-')));
    store = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-autocrlf-snap-'));
    gitIn(dir, ['init', '-q', '-b', 'main']);
    gitIn(dir, ['config', 'user.email', 't@t.co']);
    gitIn(dir, ['config', 'user.name', 'T']);
    gitIn(dir, ['config', 'commit.gpgsign', 'false']);
    gitIn(dir, ['config', 'core.autocrlf', 'true']);
    gitIn(dir, ['config', 'core.safecrlf', 'false']);
    fs.writeFileSync(path.join(dir, 'page.mako'), 'one\r\ntwo\r\nthree\r\n');
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'seed']);
  });

  afterEach(() => {
    for (const d of [dir, store]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
  });

  it('records the lines the turn added, as git diff does', () => {
    const sha = gitIn(dir, ['rev-parse', 'HEAD']).trim();
    // The premise: LF in git, CRLF on disk.
    expect(readFileAtRev(dir, sha, 'page.mako')).toBe('one\ntwo\nthree\n');
    const edited = 'one\r\ntwo\r\nNEW\r\nthree\r\n';
    fs.writeFileSync(path.join(dir, 'page.mako'), edited);
    expect(gitIn(dir, ['diff', '--numstat']).trim()).toBe('1\t0\tpage.mako');

    const log = serializeTurnMark({ at: 1, turnId: 'T1' })
      + serializeRecord({ file: 'page.mako', at: 2, hash: putSnapshot(store, edited).hash, retained: true });
    const cap = captureTurnFromLedger({
      entries: parseJournalEntries(log), turnId: 'T1', snapshotDir: store,
      baselineSha: sha, readAtRev: (rev, file) => readFileAtRev(dir, rev, file),
    })!;
    expect(cap.filesChanged).toEqual(['page.mako']);
    expect([cap.linesAdded, cap.linesRemoved]).toEqual([1, 0]);
    expect(cap.diff).toContain('+NEW');
    expect(cap.diff).not.toContain('\r');
  });
});
