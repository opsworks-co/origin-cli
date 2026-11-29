/**
 * `readFileAtRev` of a DIRECTORY is null, not the tree listing.
 *
 * `git show <rev>:<dir>` succeeds and prints `tree <rev>:<dir>`, a blank line
 * and the entry names. Session 9ead5013 turn 3 had the journal report
 * `docker/actions/bootstrap` (a folder) as gone; the before-state read came
 * back as that listing, so the turn was recorded deleting a 5-line "file"
 * whose content was `tree 80ac…:docker/actions/bootstrap`, and AI Blame listed
 * the folder beside the real files.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { readFileAtRev } from '../git-capture.js';
import { serializeRecord, serializeTurnMark, parseJournalEntries } from '../write-journal.js';
import { captureTurnFromLedger } from '../capture-from-ledger.js';

const gitIn = (dir: string, args: string[]) =>
  execFileSync('git', args, { cwd: dir, encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();

describe('readFileAtRev of a directory', () => {
  let dir: string;
  let sha: string;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-dir-read-')));
    gitIn(dir, ['init', '-q', '-b', 'main']);
    gitIn(dir, ['config', 'user.email', 't@t.co']);
    gitIn(dir, ['config', 'user.name', 'T']);
    gitIn(dir, ['config', 'commit.gpgsign', 'false']);
    fs.mkdirSync(path.join(dir, 'docker', 'actions', 'bootstrap'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docker', 'actions', 'bootstrap', 'init-env.sh'), 'echo hi\n');
    fs.writeFileSync(path.join(dir, 'docker', 'actions', 'bootstrap', 'start.sh'), 'echo go\n');
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'seed']);
    sha = gitIn(dir, ['rev-parse', 'HEAD']);
  });

  afterEach(() => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('is null for a folder, and still reads the files in it', () => {
    expect(readFileAtRev(dir, sha, 'docker/actions/bootstrap')).toBeNull();
    expect(readFileAtRev(dir, sha, 'docker/actions')).toBeNull();
    expect(readFileAtRev(dir, sha, 'docker/actions/bootstrap/init-env.sh')).toBe('echo hi\n');
  });

  it('a folder the journal saw vanish is not a deleted file on the turn', () => {
    const log = serializeTurnMark({ at: 1, turnId: 'T1' })
      + serializeRecord({ file: 'docker/actions/bootstrap', at: 2, gone: true });
    const cap = captureTurnFromLedger({
      entries: parseJournalEntries(log),
      turnId: 'T1',
      snapshotDir: path.join(dir, '.snap'),
      baselineSha: sha,
      readAtRev: (rev, file) => readFileAtRev(dir, rev, file),
    });
    expect(cap).not.toBeNull();
    expect(cap!.filesChanged).toEqual([]);
    expect(cap!.diff).toBe('');
    expect(cap!.linesRemoved).toBe(0);
  });
});
