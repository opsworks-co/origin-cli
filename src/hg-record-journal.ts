// OR-71: the local journal of Mercurial attribution records this CLI published
// or queued. Origin does not hand a record back to the developer's CLI (its
// read path needs a RhodeCode read grant), so a rewrite (amend, rebase,
// histedit, graft) finds its predecessor's record here.
//
//   ~/.origin/hg-records/<sha256(realpath of the hg root)>/<node>.json
//
// One file per changeset that got a record; nothing is ever removed here, so
// the old record stays after a rewrite. Reads and writes never throw.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const HG_NODE = /^[0-9a-f]{40}$/;

export interface HgRecordJournal {
  /** The v1 record kept for `node` in this repository, or null. */
  read(hgRoot: string, node: string): Record<string, any> | null;
  /** Keep `record` for `node`; a failure is swallowed (a hook never fails on it). */
  write(hgRoot: string, node: string, record: Record<string, any>): void;
}

function rootKey(hgRoot: string): string {
  let root = path.resolve(hgRoot);
  try { root = fs.realpathSync(root); } catch { /* keep the resolved path */ }
  return crypto.createHash('sha256').update(root).digest('hex');
}

export function defaultHgJournalDir(): string {
  return path.join(os.homedir(), '.origin', 'hg-records');
}

export function fileHgRecordJournal(baseDir: string = defaultHgJournalDir()): HgRecordJournal {
  const fileOf = (hgRoot: string, node: string) => path.join(baseDir, rootKey(hgRoot), `${node}.json`);
  return {
    read(hgRoot, node) {
      if (!HG_NODE.test(node)) return null;
      try {
        const parsed = JSON.parse(fs.readFileSync(fileOf(hgRoot, node), 'utf-8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    write(hgRoot, node, record) {
      if (!HG_NODE.test(node)) return;
      try {
        const file = fileOf(hgRoot, node);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch { /* never fail the hook */ }
    },
  };
}

/** For tests: the same contract, in memory. */
export function memoryHgRecordJournal(): HgRecordJournal & { entries: Map<string, Record<string, any>> } {
  const entries = new Map<string, Record<string, any>>();
  const key = (hgRoot: string, node: string) => `${path.resolve(hgRoot)}\0${node}`;
  return {
    entries,
    read: (hgRoot, node) => entries.get(key(hgRoot, node)) ?? null,
    write: (hgRoot, node, record) => { entries.set(key(hgRoot, node), record); },
  };
}
