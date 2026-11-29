// Stage 2: the ledger as the source of a turn's capture.
//
// The property worth proving above all others: a capture built from the ledger
// CANNOT produce a stage 0 violation. `filesChanged` is read back off the
// emitted diff and the line counts are counted off that same text, so the three
// cannot disagree — four of stage 0's six violation classes become unreachable
// rather than fixed. Every test here ends by running `verifyTurn` over the
// result.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { serializeRecord, serializeTurnMark, serializeFence, parseJournalEntries } from '../write-journal.js';
import { putSnapshot } from '../write-journal-store.js';
import { captureTurnFromLedger, ledgerCaptureIsUsable, applyLedgerToMappings } from '../capture-from-ledger.js';
import { verifyTurn, parseUnifiedDiff } from '../capture-verify.js';

let tmp = '';
let store = '';
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-stage2-'));
  store = path.join(tmp, 'snap');
  fs.mkdirSync(store, { recursive: true });
});
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ } });

/** Put content in the store and hand back a write record line for it. */
const put = (content: string): string => putSnapshot(store, content).hash;
const w = (file: string, at: number, hash: string | null, gone = false): string =>
  serializeRecord({ file, at, ...(hash ? { hash, retained: true } : {}), ...(gone ? { gone: true } : {}) });
const t = (id: string, at: number): string => serializeTurnMark({ at, turnId: id });

const capture = (log: string, turnId: string, extra: Partial<Parameters<typeof captureTurnFromLedger>[0]> = {}) =>
  captureTurnFromLedger({ entries: parseJournalEntries(log), turnId, snapshotDir: store, ...extra });

/** Every capture this module produces must survive the stage 0 gate. */
const expectSelfConsistent = (cap: NonNullable<ReturnType<typeof capture>>) => {
  expect(verifyTurn({
    promptIndex: 0,
    filesChanged: cap.filesChanged,
    diff: cap.diff,
    linesAdded: cap.linesAdded,
    linesRemoved: cap.linesRemoved,
    contentUnavailableFiles: cap.contentUnavailable,
  })).toEqual([]);
};

describe('captureTurnFromLedger', () => {
  it('returns null for a turn the journal never marked, so the caller falls back', () => {
    // Critically NOT an empty capture: "no mark" is unknown, not "wrote nothing".
    expect(capture(t('T1', 1) + w('a.ts', 2, put('x\n')), 'NOPE')).toBeNull();
  });

  it('renders a turn that created a file', () => {
    const cap = capture(t('T1', 1) + w('a.ts', 2, put('one\n')), 'T1');
    expect(cap).not.toBeNull();
    expect(cap!.filesChanged).toEqual(['a.ts']);
    expect(cap!.linesAdded).toBe(1);
    expect(cap!.linesRemoved).toBe(0);
    expect(parseUnifiedDiff(cap!.diff).files[0]).toMatchObject({ isNew: true });
    expectSelfConsistent(cap!);
  });

  it('gives a later turn ONLY its own change', () => {
    const v1 = put('one\n');
    const v2 = put('one\ntwo\n');
    const log = t('T1', 1) + w('a.ts', 2, v1) + t('T2', 3) + w('a.ts', 4, v2);
    const cap = capture(log, 'T2')!;
    expect(cap.linesAdded).toBe(1);
    expect(cap.diff).toContain('+two');
    expect(cap.diff).not.toContain('+one');   // turn 1's work is CONTEXT, not credit
    expectSelfConsistent(cap);
  });

  it('a checkout fence does not end the turn: what it wrote after the checkout is still its own', () => {
    // Session ed0e33c8: `git checkout -B <branch> origin/main`, then two edits.
    // The span used to stop at the fence, so the edits belonged to no turn.
    const log = t('T1', 1) + w('theirs.ts', 2, put('theirs\n'))
      + serializeFence(3, 'aaaaaaa', 'bbbbbbb') + w('mine.ts', 4, put('mine\n'));
    const cap = capture(log, 'T1', { beforeOverrides: new Map([['theirs.ts', 'theirs\n']]) })!;
    expect(cap.filesChanged).toEqual(['mine.ts']);
    expect(cap.netZero).toEqual(['theirs.ts']);
    expect(cap.diff).not.toContain('theirs.ts');
  });

  it('makes the cumulative-diff defect unreachable across many turns', () => {
    // Stage 0's worked example, in miniature: with a stale baseline each turn
    // re-reported its predecessors. Here every turn reports exactly one line.
    let log = '';
    let content = '';
    for (let i = 1; i <= 5; i++) {
      content += `line ${i}\n`;
      log += t(`T${i}`, i * 10) + w('a.ts', i * 10 + 1, put(content));
    }
    const entries = parseJournalEntries(log);
    for (let i = 1; i <= 5; i++) {
      const cap = captureTurnFromLedger({ entries, turnId: `T${i}`, snapshotDir: store })!;
      expect(cap.linesAdded, `turn ${i}`).toBe(1);
      expect(cap.linesRemoved, `turn ${i}`).toBe(0);
      expectSelfConsistent(cap);
    }
  });

  it('renders a deletion', () => {
    const log = t('T1', 1) + w('a.ts', 2, put('bye\n')) + t('T2', 3) + w('a.ts', 4, null, true);
    const cap = capture(log, 'T2')!;
    expect(cap.filesChanged).toEqual(['a.ts']);
    expect(cap.linesRemoved).toBe(1);
    expect(cap.diff).toContain('+++ /dev/null');
    expectSelfConsistent(cap);
  });

  it('reports a net-zero turn as work with no change, not as a phantom edit', () => {
    const v1 = put('same\n');
    const v2 = put('changed\n');
    const log = t('T1', 1) + w('a.ts', 2, v1)
              + t('T2', 3) + w('a.ts', 4, v2) + w('a.ts', 5, v1);
    const cap = capture(log, 'T2')!;
    expect(cap.netZero).toEqual(['a.ts']);
    expect(cap.filesChanged).toEqual([]);   // nothing to show
    expect(cap.diff).toBe('');
    expect(ledgerCaptureIsUsable(cap)).toBe(true); // but the turn DID work
    expectSelfConsistent(cap);
  });

  it('resolves a first-seen file from the baseline, not from nothing', () => {
    const log = t('T1', 1) + w('a.ts', 2, put('old\nnew\n'));
    const cap = capture(log, 'T1', {
      baselineSha: 'abc123',
      readAtRev: (sha, file) => (sha === 'abc123' && file === 'a.ts' ? 'old\n' : null),
    })!;
    // Without the baseline this would read as a 2-line creation.
    expect(cap.linesAdded).toBe(1);
    expect(cap.diff).toContain('+new');
    expect(parseUnifiedDiff(cap.diff).files[0].isNew).toBe(false);
    expectSelfConsistent(cap);
  });

  it('resolves a first-seen .github file from the baseline, not as a creation', () => {
    const file = '.github/workflows/test.yml';
    const log = t('T1', 1) + w(file, 2, put('old\nnew\n'));
    const cap = capture(log, 'T1', {
      baselineSha: 'abc123',
      readAtRev: (sha, rel) => (sha === 'abc123' && rel === file ? 'old\n' : null),
    })!;
    expect(cap.linesAdded).toBe(1);
    expect(parseUnifiedDiff(cap.diff).files[0].isNew).toBe(false);
    expectSelfConsistent(cap);
  });

  it('treats a baseline miss as a creation, which is what it means', () => {
    const log = t('T1', 1) + w('brand-new.ts', 2, put('hello\n'));
    const cap = capture(log, 'T1', { baselineSha: 'abc123', readAtRev: () => null })!;
    expect(parseUnifiedDiff(cap.diff).files[0].isNew).toBe(true);
    expectSelfConsistent(cap);
  });

  it('reports an unretained file instead of dropping it or listing it bare', () => {
    // A hash the store never kept — binary, oversize, or a full store.
    const log = t('T1', 1) + w('big.bin', 2, 'f'.repeat(64));
    const cap = capture(log, 'T1')!;
    expect(cap.contentUnavailable).toEqual(['big.bin']);
    expect(cap.filesChanged).toEqual([]);  // never named without a diff section
    expect(cap.complete).toBe(false);
    expect(ledgerCaptureIsUsable(cap)).toBe(true);
    expectSelfConsistent(cap);  // and it still passes the gate
  });

  it('keeps the files it CAN resolve when another is unretained', () => {
    const log = t('T1', 1) + w('good.ts', 2, put('a\n')) + w('bad.bin', 3, 'f'.repeat(64));
    const cap = capture(log, 'T1')!;
    expect(cap.filesChanged).toEqual(['good.ts']);
    expect(cap.contentUnavailable).toEqual(['bad.bin']);
    expectSelfConsistent(cap);
  });

  it('never emits two sections for one file', () => {
    const log = t('T1', 1) + w('a.ts', 2, put('x\n')) + w('a.ts', 3, put('x\ny\n'));
    const cap = capture(log, 'T1')!;
    expect(parseUnifiedDiff(cap.diff).duplicateFiles).toEqual([]);
    expectSelfConsistent(cap);
  });

  it('counts lines off the diff it emitted, so they cannot disagree', () => {
    const log = t('T1', 1) + w('a.ts', 2, put('1\n2\n3\n'))
              + t('T2', 3) + w('a.ts', 4, put('1\nX\n3\nY\n'));
    const cap = capture(log, 'T2')!;
    const p = parseUnifiedDiff(cap.diff);
    const added = p.files.reduce((n, f) => n + f.added, 0);
    const removed = p.files.reduce((n, f) => n + f.removed, 0);
    expect(cap.linesAdded).toBe(added);
    expect(cap.linesRemoved).toBe(removed);
    expectSelfConsistent(cap);
  });
});

describe('ledgerCaptureIsUsable', () => {
  it('rejects null — an unmarked turn makes no claim', () => {
    expect(ledgerCaptureIsUsable(null)).toBe(false);
  });

  it('rejects an empty capture, because "nothing here" is not "nothing happened"', () => {
    // A watcher that never started looks exactly like a chat-only turn from
    // here. Claiming the turn on this evidence is how real work renders empty.
    const cap = capture(t('T1', 1), 'T1')!;
    expect(cap.filesChanged).toEqual([]);
    expect(ledgerCaptureIsUsable(cap)).toBe(false);
  });

  it('accepts a capture whose only finding is an unretained file', () => {
    const cap = capture(t('T1', 1) + w('b.bin', 2, 'f'.repeat(64)), 'T1')!;
    expect(ledgerCaptureIsUsable(cap)).toBe(true);
  });
});

// ─── the shared applier ─────────────────────────────────────────────────────
//
// Stop, the heartbeat and the transcript watcher all go through this. Each of
// them used to build its own per-turn capture independently, and every one of
// those is a chance to apply the ledger slightly differently — which is how
// this pipeline acquired fourteen producers to begin with.

describe('applyLedgerToMappings', () => {
  const journal = (log: string) => ({ readEntries: () => parseJournalEntries(log) });

  const ledgerState = (turnIds: string[]) => ({
    writeJournalPath: '/does/not/matter',
    writeSnapshotDir: store,
    promptTurnIds: turnIds,
  });

  it('replaces a mapping wholesale and marks its provenance', () => {
    const v1 = put('a\n');
    const v2 = put('a\nb\n');
    const log = t('T1', 1) + w('f.ts', 2, v1) + t('T2', 3) + w('f.ts', 4, v2);
    const pm: Record<string, unknown> = {
      promptIndex: 1,
      filesChanged: ['stale.ts'],
      diff: 'stale diff',
      uncommittedDiff: 'stale uncommitted',
      linesAdded: 999,
      linesRemoved: 999,
    };
    const n = applyLedgerToMappings(ledgerState(['T1', 'T2']), [pm as never], journal(log));
    expect(n).toBe(1);
    expect(pm.filesChanged).toEqual(['f.ts']);
    expect(pm.diff).toContain('+b');
    expect(pm.linesAdded).toBe(1);
    expect(pm.linesRemoved).toBe(0);
    expect(pm.diffSource).toBe('ledger');
    expect(pm.ledgerOwned).toBe(true);
  });

  it('drops the marks of the empty row it fills', () => {
    // c085f0af row 16: blanked by the shadow pass at one Stop (chatOnly,
    // turnWindowCaptured, contentAuthoritative), refilled by the ledger at the
    // next — and saved with all three marks beside 3 files and +48/-4.
    const v1 = put('a\n');
    const v2 = put('a\nb\n');
    const log = t('T1', 1) + w('f.ts', 2, v1) + t('T2', 3) + w('f.ts', 4, v2);
    const pm: Record<string, unknown> = {
      promptIndex: 1, filesChanged: [], diff: '', uncommittedDiff: '',
      chatOnly: true, turnWindowCaptured: true, contentAuthoritative: true, diffSource: 'turn-window',
    };
    expect(applyLedgerToMappings(ledgerState(['T1', 'T2']), [pm as never], journal(log))).toBe(1);
    expect(pm.filesChanged).toEqual(['f.ts']);
    expect(pm.chatOnly).toBeUndefined();
    expect(pm.turnWindowCaptured).toBeUndefined();
    expect(pm.diffSource).toBe('ledger');
  });

  describe('a checkout inside the turn', () => {
    const A = 'a'.repeat(40);
    const B = 'b'.repeat(40);
    /** The branch switch rewrote theirs.ts and shared.ts; the turn then edited shared.ts and mine.ts. */
    const repo = {
      changedFilesBetween: (from: string, to: string) => (from === A && to === B ? ['theirs.ts', 'shared.ts', 'unwritten.ts'] : []),
      readAtRev: (sha: string, file: string) => (sha === B ? ({ 'theirs.ts': 'theirs\n', 'shared.ts': 'base\n' } as Record<string, string>)[file] ?? null : null),
    };
    const rewrites = () => w('theirs.ts', 2, put('theirs\n')) + w('shared.ts', 3, put('base\n'));
    const edits = () => w('shared.ts', 6, put('base\nedited\n')) + w('mine.ts', 7, put('mine\n'));

    it.each([
      ['the watcher beat the hook (rewrites AHEAD of the fence)', () => t('T1', 1) + rewrites() + serializeFence(4, A, B) + edits()],
      ['the hook beat the watcher (rewrites BEHIND the fence)', () => t('T1', 1) + serializeFence(2, A, B) + rewrites() + edits()],
    ])('credits the turn with its edits and not the rewrites — %s', (_name, log) => {
      const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: [], diff: '' };
      expect(applyLedgerToMappings(ledgerState(['T1']), [pm as never], { ...journal(log()), ...repo })).toBe(1);
      expect(pm.filesChanged).toEqual(['shared.ts', 'mine.ts']);
      expect(pm.diff).toContain('+edited');
      expect(pm.diff).not.toContain('theirs');
      expect([pm.linesAdded, pm.linesRemoved]).toEqual([2, 0]);
    });

    describe('a round trip through the checkout — a rebase, a cherry-pick, `git checkout -`', () => {
      // Session c085f0af turn 17 (2026-09-26): the turn only ran
      // `git rebase --onto origin/main` of turn 16's commit. The checkout wrote
      // main's bytes to shared.ts, the replay put the turn's own bytes back,
      // and the fence rule then measured the file from main's bytes: row 17
      // carried turn 16's whole diff as its own.
      const X = 'x'.repeat(40);
      const ours = 'base\nfix\n';
      const rebaseRepo = {
        changedFilesBetween: (from: string, to: string) => (from === A && to === B ? ['shared.ts'] : []),
        readAtRev: (sha: string, file: string) =>
          (file !== 'shared.ts' ? null : sha === B ? 'base\n' : sha === X ? ours : null),
      };
      const run = (log: string, state: Record<string, unknown> = {}) => {
        const pm: Record<string, unknown> = { promptIndex: 1, filesChanged: ['stale.ts'], diff: 'stale' };
        const n = applyLedgerToMappings({ ...ledgerState(['T0', 'T1']), ...state }, [pm as never], { ...journal(log), ...rebaseRepo });
        return { n, pm };
      };
      const earlierTurn = () => t('T0', 1) + w('shared.ts', 2, put(ours));

      it.each([
        ['both rewrites recorded, fence behind them', () => earlierTurn() + t('T1', 10) + w('shared.ts', 11, put('base\n')) + w('shared.ts', 12, put(ours)) + serializeFence(13, A, B)],
        ['the checkout\'s write debounced away, fence behind', () => earlierTurn() + t('T1', 10) + w('shared.ts', 12, put(ours)) + serializeFence(13, A, B)],
        ['fence ahead of the rewrites', () => earlierTurn() + t('T1', 10) + serializeFence(11, A, B) + w('shared.ts', 12, put('base\n')) + w('shared.ts', 13, put(ours))],
      ])('bills the turn nothing: the file ended the turn as it began — %s', (_name, log) => {
        const { n, pm } = run(log());
        expect(n).toBe(1);
        expect(pm.filesChanged).toEqual([]);
        expect(pm.diff).toBe('');
        expect([pm.linesAdded, pm.linesRemoved]).toEqual([0, 0]);
      });

      it('reads what the turn started with from the baseline when the journal has no earlier record', () => {
        const log = t('T1', 10) + w('shared.ts', 12, put(ours)) + serializeFence(13, A, B);
        const { pm } = run(log, { prePromptSha: X });
        expect(pm.filesChanged).toEqual([]);
      });

      it('an edit minutes after the checkout that restores the original bytes is still the turn\'s', () => {
        const log = earlierTurn() + t('T1', 10) + w('shared.ts', 11, put('base\n')) + serializeFence(12, A, B) + w('shared.ts', 12 + 5 * 60_000, put(ours));
        const { pm } = run(log);
        expect(pm.filesChanged).toEqual(['shared.ts']);
        expect(pm.diff).toContain('+fix');
      });

      it('a file the replay left DIFFERENT from what the turn began with is measured from the checkout, as before', () => {
        const log = earlierTurn() + t('T1', 10) + w('shared.ts', 12, put('base\nfix\nmore\n')) + serializeFence(13, A, B);
        const { pm } = run(log);
        expect(pm.filesChanged).toEqual(['shared.ts']);
        expect(pm.diff).toContain('+fix');
        expect(pm.diff).toContain('+more');
      });
    });

    it('`git checkout -b` moves no file, so nothing is measured against it', () => {
      const log = t('T1', 1) + serializeFence(2, A, A) + w('mine.ts', 3, put('mine\n'));
      const pm: Record<string, unknown> = { promptIndex: 0 };
      expect(applyLedgerToMappings(ledgerState(['T1']), [pm as never], journal(log))).toBe(1);
      expect(pm.filesChanged).toEqual(['mine.ts']);
    });

    it('the inherited before-states win over the fence, file by file', () => {
      const log = t('T1', 1) + rewrites() + serializeFence(4, A, B) + edits();
      const pm: Record<string, unknown> = { promptIndex: 0 };
      applyLedgerToMappings({ ...ledgerState(['T1']), prePromptSha: A }, [pm as never], {
        ...journal(log), ...repo,
        inheritedBefore: () => new Map([['shared.ts', 'base\nedited\n']]),
      });
      expect(pm.filesChanged).toEqual(['mine.ts']);
    });

    describe('a merge that STOPPED on a conflict (TODO 1de72a6e)', () => {
      // HEAD did not move, so there is no fence and no inherited commit: what
      // the merge left in each file is known only from `leftByGit`.
      const conflicted = 'a\n<<<<<<< HEAD\nb = 3\n=======\nb = 2 // audit\n>>>>>>> feat/audit\n';
      const resolvedText = 'a\nb = 2 // audit\nc = 1 // resolved\n';
      const left = () => new Map([['settings.ts', conflicted], ['audit.ts', 'retention\n']]);
      const stoppedMerge = () => w('settings.ts', 2, put(conflicted)) + w('audit.ts', 3, put('retention\n'));
      const start = { readAtRev: (sha: string, file: string) => (sha === A && file === 'settings.ts' ? 'a\nb = 3\n' : null) };

      it('measures the resolving write from the conflicted file, and the file the merge brought in cleanly cancels out', () => {
        const log = t('T1', 1) + stoppedMerge() + w('settings.ts', 6, put(resolvedText));
        const pm: Record<string, unknown> = { promptIndex: 0 };
        expect(applyLedgerToMappings({ ...ledgerState(['T1']), prePromptSha: A }, [pm as never], {
          ...journal(log), ...start, leftByGit: left,
        })).toBe(1);
        expect(pm.filesChanged).toEqual(['settings.ts']);
        const added = String(pm.diff).split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
        expect(added).toEqual(['+c = 1 // resolved']);
        expect(pm.diff).toContain('-<<<<<<< HEAD');
        expect([pm.linesAdded, pm.linesRemoved]).toEqual([1, 4]);
      });

      it('wins over the inherited answer for the same file, and takes no start dirt', () => {
        const log = t('T1', 1) + stoppedMerge() + w('settings.ts', 6, put(resolvedText));
        const pm: Record<string, unknown> = { promptIndex: 0 };
        const dirtAsked: string[] = [];
        applyLedgerToMappings({ ...ledgerState(['T1']), prePromptSha: A }, [pm as never], {
          ...journal(log), ...start, leftByGit: left,
          inheritedBefore: () => new Map([['settings.ts', 'a\nb = 2 // audit\n']]),
          startDirt: (_sha, file) => { dirtAsked.push(file); return null; },
        });
        expect(pm.filesChanged).toEqual(['settings.ts']);
        expect(pm.diff).toContain('-<<<<<<< HEAD');
        expect(dirtAsked).toEqual([]);
      });

      it('a turn that only merged and stopped claims nothing', () => {
        const log = t('T1', 1) + stoppedMerge();
        const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: ['stale.ts'], diff: 'stale' };
        expect(applyLedgerToMappings({ ...ledgerState(['T1']), prePromptSha: A }, [pm as never], {
          ...journal(log), ...start, leftByGit: left,
        })).toBe(1);
        expect(pm.filesChanged).toEqual([]);
        expect(pm.diff).toBe('');
      });
    });

    it('stands down when the checkout cannot be read: a fence without heads and no inherited answer', () => {
      const log = t('T1', 1) + rewrites() + serializeFence(4) + edits();
      const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: ['kept.ts'], diff: 'kept' };
      const seen: unknown[] = [];
      expect(applyLedgerToMappings(ledgerState(['T1']), [pm as never], {
        ...journal(log), ...repo, observe: (_i, o) => seen.push(o),
      })).toBe(0);
      expect(pm).toMatchObject({ filesChanged: ['kept.ts'], diff: 'kept' });
      expect(seen).toEqual([{ source: 'ledger', outcome: 'declined', reason: 'a checkout inside the turn could not be read' }]);
    });

    it('the next turn still starts at its own mark', () => {
      const log = t('T1', 1) + serializeFence(2, A, A) + w('one.ts', 3, put('one\n')) + t('T2', 4) + w('two.ts', 5, put('two\n'));
      const rows = [{ promptIndex: 0 }, { promptIndex: 1 }] as Array<Record<string, unknown>>;
      applyLedgerToMappings(ledgerState(['T1', 'T2']), rows as never, journal(log));
      expect(rows.map((r) => r.filesChanged)).toEqual([['one.ts'], ['two.ts']]);
    });
  });

  it('reports what it applied, and why it declined, to the resolver', () => {
    const log = t('T1', 1) + w('f.ts', 2, put('x\n'));
    const applied: Record<string, unknown> = { promptIndex: 0, filesChanged: [], diff: '' };
    const unmarked: Record<string, unknown> = { promptIndex: 1, filesChanged: ['kept.ts'], diff: 'kept' };
    const seen: Array<[number, unknown]> = [];
    applyLedgerToMappings(ledgerState(['T1', 'T_unmarked']), [applied as never, unmarked as never], {
      ...journal(log), observe: (i, o) => seen.push([i, o]),
    });
    expect(seen).toEqual([
      [0, { source: 'ledger', outcome: 'applied', files: ['f.ts'], diff: applied.diff, added: 1, removed: 0, contentUnavailable: [] }],
      [1, { source: 'ledger', outcome: 'declined', reason: 'turn is not marked in the journal' }],
    ]);
  });

  it('reports a contended tree as a decline for every row', () => {
    const seen: Array<[number, unknown]> = [];
    applyLedgerToMappings({ ...ledgerState(['T1']), ledgerContended: true }, [{ promptIndex: 0 } as never], {
      ...journal(t('T1', 1)), observe: (i, o) => seen.push([i, o]),
    });
    expect(seen).toEqual([[0, { source: 'ledger', outcome: 'declined', reason: 'another live session shares this working tree' }]]);
  });

  it('clears uncommittedDiff to the EMPTY STRING, not undefined', () => {
    // `undefined` is dropped by JSON.stringify, so the field arrives ABSENT and
    // the server's "preserve existing on absent" rule keeps the stale value
    // forever. Only an explicit empty string clears it.
    const log = t('T1', 1) + w('f.ts', 2, put('x\n'));
    const pm: Record<string, unknown> = {
      promptIndex: 0, filesChanged: [], diff: '', uncommittedDiff: 'stale',
    };
    applyLedgerToMappings(ledgerState(['T1']), [pm as never], journal(log));
    expect(pm.uncommittedDiff).toBe('');
    expect(JSON.parse(JSON.stringify(pm))).toHaveProperty('uncommittedDiff', '');
  });

  it('declines journal evidence while a live peer shares the working tree', () => {
    const log = t('T1', 1) + w('f.ts', 2, put('x\n'));
    const pm: Record<string, unknown> = {
      promptIndex: 0, filesChanged: ['keep.ts'], diff: 'keep', uncommittedDiff: 'keep-unc',
    };
    const n = applyLedgerToMappings(
      { ...ledgerState(['T1']), ledgerContended: true },
      [pm as never],
      journal(log),
    );
    expect(n).toBe(0);
    expect(pm).toMatchObject({ filesChanged: ['keep.ts'], diff: 'keep', uncommittedDiff: 'keep-unc' });
    expect(pm.diffSource).toBeUndefined();
  });

  // Prod 208f153c turn 27 (2026-11-04): a rival session (2419a3eb) was live in
  // the same checkout while turn 27 ran, so its own Stop declined the ledger.
  // The rival fell idle, turn 28's prompt stamped it gone, and turn 28's Stop
  // — no longer contended for ITS turn — rebuilt every row from the journal.
  // Turn 27's span held the rival's writes (a test it edited, the package
  // version it bumped), and row 27 went out as +110/-23 the turn never wrote.
  it('declines a turn the rival covered even after the rival is gone', () => {
    const log = t('T1', 1000) + w('rival.ts', 1500, put('the rival wrote this\n'))
      + t('T2', 3000) + w('mine.ts', 3500, put('turn 2 wrote this\n'));
    const seen: Array<[number, unknown]> = [];
    const rows: Array<Record<string, unknown>> = [
      { promptIndex: 0, filesChanged: [], diff: '' },
      { promptIndex: 1, filesChanged: [], diff: '' },
    ];
    applyLedgerToMappings({
      ...ledgerState(['T1', 'T2']),
      contendingSessionIds: ['rival'],
      contenderGoneAt: { rival: 2000 },
      promptSubmittedAt: [new Date(1000).toISOString(), new Date(3000).toISOString()],
    }, rows as never, { ...journal(log), observe: (i, o) => seen.push([i, o]) });
    expect(rows[0]).toMatchObject({ filesChanged: [], diff: '' });
    expect(rows[0].diffSource).toBeUndefined();
    expect(seen).toContainEqual([0, { source: 'ledger', outcome: 'declined', reason: 'another live session shared this working tree during the turn' }]);
    expect(rows[1].filesChanged).toEqual(['mine.ts']);
    expect(rows[1].diffSource).toBe('ledger');
  });

  it('leaves a mapping untouched when the journal never marked its turn', () => {
    const log = t('T1', 1) + w('f.ts', 2, put('x\n'));
    const pm: Record<string, unknown> = {
      promptIndex: 1, filesChanged: ['kept.ts'], diff: 'kept', uncommittedDiff: 'kept-unc',
    };
    // promptIndex 1 has no turn id in the journal.
    const n = applyLedgerToMappings(ledgerState(['T1', 'T_unmarked']), [pm as never], journal(log));
    expect(n).toBe(0);
    expect(pm).toMatchObject({ filesChanged: ['kept.ts'], diff: 'kept', uncommittedDiff: 'kept-unc' });
    expect(pm.diffSource).toBeUndefined();
  });

  it('does nothing without a journal path or snapshot dir', () => {
    const pm = { promptIndex: 0, diff: 'kept' } as never;
    expect(applyLedgerToMappings({ writeSnapshotDir: store }, [pm], journal(''))).toBe(0);
    expect(applyLedgerToMappings({ writeJournalPath: '/x' }, [pm], journal(''))).toBe(0);
  });

  it('never throws when reading the journal fails', () => {
    const pm: Record<string, unknown> = { promptIndex: 0, diff: 'kept' };
    const n = applyLedgerToMappings(
      ledgerState(['T1']),
      [pm as never],
      { readEntries: () => { throw new Error('unreadable'); } },
    );
    expect(n).toBe(0);
    expect(pm.diff).toBe('kept');
  });

  it('carries the line counts so they cannot disagree with the diff', () => {
    // The heartbeat and the watcher both set these from their own
    // reconstruction; leaving them is the mosaic stage 0 reports.
    const log = t('T1', 1) + w('f.ts', 2, put('1\n2\n3\n'));
    const pm: Record<string, unknown> = { promptIndex: 0, linesAdded: 42, linesRemoved: 7 };
    applyLedgerToMappings(ledgerState(['T1']), [pm as never], journal(log));
    expect(pm.linesAdded).toBe(3);
    expect(pm.linesRemoved).toBe(0);
  });
});

// ─── generated files ────────────────────────────────────────────────────────

describe('gitignored files are not the turn\'s work', () => {
  const journal = (log: string) => ({ readEntries: () => parseJournalEntries(log) });

  it('drops a file git ignores', () => {
    // Observed on session 1ea7a947: the ledger listed
    // `packages/cli/src/build-info.ts` — written by the build on its way past,
    // gitignored, so it can never appear in a commit. Left in, it inflates the
    // turn's file count and manufactures a turn-vs-commit gap with no cause.
    const log = t('T1', 1) + w('src/real.ts', 2, put('real\n')) + w('src/build-info.ts', 3, put('gen\n'));
    const cap = captureTurnFromLedger({
      entries: parseJournalEntries(log), turnId: 'T1', snapshotDir: store,
      ignoredFiles: (files) => new Set(files.filter((f) => f.endsWith('build-info.ts'))),
    })!;
    expect(cap.filesChanged).toEqual(['src/real.ts']);
    expect(cap.diff).not.toContain('build-info');
    expectSelfConsistent(cap);
  });

  it('keeps everything when the question cannot be answered', () => {
    // Dropping a file the agent really wrote is far worse than keeping a
    // generated one: the first is work that vanishes, the second is a line item
    // a reader can dismiss. So a throwing predicate keeps every write.
    const log = t('T1', 1) + w('src/a.ts', 2, put('a\n'));
    const cap = captureTurnFromLedger({
      entries: parseJournalEntries(log), turnId: 'T1', snapshotDir: store,
      ignoredFiles: () => { throw new Error('no repo'); },
    })!;
    expect(cap.filesChanged).toEqual(['src/a.ts']);
  });

  it('keeps everything when no predicate is supplied', () => {
    const log = t('T1', 1) + w('src/a.ts', 2, put('a\n'));
    const cap = captureTurnFromLedger({
      entries: parseJournalEntries(log), turnId: 'T1', snapshotDir: store,
    })!;
    expect(cap.filesChanged).toEqual(['src/a.ts']);
  });

  it('passes the predicate through the shared applier', () => {
    const log = t('T1', 1) + w('src/a.ts', 2, put('a\n')) + w('dist/out.js', 3, put('built\n'));
    const pm: Record<string, unknown> = { promptIndex: 0 };
    applyLedgerToMappings(
      { writeJournalPath: '/x', writeSnapshotDir: store, promptTurnIds: ['T1'] },
      [pm as never],
      { ...journal(log), ignoredFiles: (files) => new Set(files.filter((f) => f.startsWith('dist/'))) },
    );
    expect(pm.filesChanged).toEqual(['src/a.ts']);
  });
});

describe('a resumed conversation: rows numbered from the base, ids from 0', () => {
  // Prod 8a626742 (2026-09-09), base 21. The mapping for this launch's first
  // turn is row 21; its id is promptTurnIds[0]. Read without the base, row 21
  // had no id and row 0 — turn one from the day before — borrowed this
  // launch's first turn, so the ledger's answer was written onto row 0.
  const journal = (log: string) => ({ readEntries: () => parseJournalEntries(log) });

  it('replaces THIS launch\'s row, found through the base', () => {
    const log = t('T1', 1) + w('f.ts', 2, put('one\n'));
    const pm: Record<string, unknown> = { promptIndex: 21, filesChanged: ['stale.ts'], diff: 'stale' };
    const n = applyLedgerToMappings(
      { writeJournalPath: '/x', writeSnapshotDir: store, promptTurnIds: ['T1'], promptIndexBase: 21 },
      [pm as never], journal(log),
    );
    expect(n).toBe(1);
    expect(pm.filesChanged).toEqual(['f.ts']);
    expect(pm.diffSource).toBe('ledger');
  });

  it('THE BUG: a row from before the launch is left alone, not handed turn one\'s ledger', () => {
    const log = t('T1', 1) + w('f.ts', 2, put('one\n'));
    const rowZero: Record<string, unknown> = { promptIndex: 0, filesChanged: ['theirs.ts'], diff: 'theirs' };
    const n = applyLedgerToMappings(
      { writeJournalPath: '/x', writeSnapshotDir: store, promptTurnIds: ['T1'], promptIndexBase: 21 },
      [rowZero as never], journal(log),
    );
    expect(n).toBe(0);
    expect(rowZero).toMatchObject({ filesChanged: ['theirs.ts'], diff: 'theirs' });
    expect(rowZero.diffSource).toBeUndefined();
  });

  it('reads the turn\'s shadow at its LOCAL index', () => {
    // A shadow recorded for local turn 0 must baseline row 21, not be missed
    // because the row number is looked up in the shadow list.
    const v1 = put('a\n');
    const v2 = put('a\nb\n');
    const log = t('T1', 1) + w('f.ts', 2, v2);
    const pm: Record<string, unknown> = { promptIndex: 21 };
    applyLedgerToMappings(
      {
        writeJournalPath: '/x', writeSnapshotDir: store, promptTurnIds: ['T1'], promptIndexBase: 21,
        promptShadows: [{ promptIndex: 0, shadowSha: 'shadow0' }],
      },
      [pm as never],
      { ...journal(log), readAtRev: (sha, file) => (sha === 'shadow0' && file === 'f.ts' ? 'a\n' : null) },
    );
    // Diffed against the shadow's content: one added line, not a two-line create.
    expect(pm.linesAdded).toBe(1);
    expect(pm.linesRemoved).toBe(0);
    void v1;
  });
});

// Codex may discover several prompts in one poll, after their writes landed.
// Their rollout timestamps repair missing marks without changing wire authority.
describe('missed submit boundaries', () => {
  it('recovers a resumed launch’s rows with only each prompt’s own edits', () => {
    const recorded = parseJournalEntries(t('first', 10)
      + w('a.ts', 20, put('one\n'))
      + w('a.ts', 40, put('one\ntwo\n'))
      + w('a.ts', 60, put('one\ntwo\nthree\n')));
    const state = {
      writeJournalPath: 'journal', writeSnapshotDir: store,
      promptTurnIds: ['first'], promptIndexBase: 7,
      promptShadows: [10, 30, 50].map((at, i) => ({ promptIndex: i, shadowSha: 'base', promptStartedAt: at })),
    };
    const rows = [6, 7, 8, 9].map(promptIndex => ({ promptIndex, diff: 'legacy', editsJson: 'existing evidence' }));
    expect(applyLedgerToMappings(state, rows, { readEntries: () => recorded, readAtRev: () => null })).toBe(3);
    expect(rows[0].diff).toBe('legacy');
    expect(rows.slice(1).map(r => r.diff.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++'))))
      .toEqual([['+one'], ['+two'], ['+three']]);
    for (const row of rows.slice(1)) {
      expect(row).toMatchObject({ diffSource: 'ledger', linesAdded: 1, linesRemoved: 0, editsJson: 'existing evidence' });
      expect(row).not.toHaveProperty('turnId');
      expect(row).not.toHaveProperty('contentAuthoritative');
      expect(verifyTurn(row as any)).toEqual([]);
    }
    expect(state.promptTurnIds).toEqual(['first']);
    expect(recorded.filter(e => e.kind === 'turn')).toHaveLength(1);
  });

  it('still declines a contended journal even with recoverable timestamps', () => {
    const rows = [{ promptIndex: 0, diff: 'legacy' }];
    expect(applyLedgerToMappings({ writeJournalPath: 'journal', writeSnapshotDir: store,
      ledgerContended: true, promptShadows: [{ promptIndex: 0, shadowSha: 'base', promptStartedAt: 10 }],
    }, rows, { readEntries: () => parseJournalEntries(w('a.ts', 20, put('mine?\n'))) })).toBe(0);
    expect(rows[0].diff).toBe('legacy');
  });
});

// Session 588bb84a, 2026-10-20: two shell writes to codex.ts 25 s apart, and
// FSEvents delivered only the first. The journal's last copy of the file was a
// state it merely passed through, and the ledger billed the turn for it
// (+51/-8 against a commit of +53/-8). A turn that never commits has no commit
// patch to put that right, so the ledger checks its copy against the turn's end.
describe('a write the journal missed', () => {
  const BASE = 'a\nb\nc\n';
  const FIRST = 'a\nb\nc\nfirst\n';
  const FINAL = 'a\nB\nc\nfirst\nsecond\n';
  const SHADOW = 'e'.repeat(40);
  const BASELINE = 'f'.repeat(40);
  // The second write happened on disk; the journal only has the first.
  const missedLog = () => t('T1', 1_000) + w('f.ts', 2_000, put(FIRST));
  const ledgerState = (extra: Record<string, unknown> = {}) => ({
    writeJournalPath: '/does/not/matter', writeSnapshotDir: store, promptTurnIds: ['T1'],
    promptShadows: [{ promptIndex: 0, shadowSha: BASELINE }], ...extra,
  });
  const atRev = (byRev: Record<string, Record<string, string>>) => (sha: string, file: string) => byRev[sha]?.[file] ?? null;

  it('an open turn is measured to the file in the working tree', () => {
    const root = fs.mkdtempSync(path.join(tmp, 'tree-'));
    fs.writeFileSync(path.join(root, 'f.ts'), FINAL);
    const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: [], diff: '' };
    const logged: string[] = [];
    expect(applyLedgerToMappings(ledgerState(), [pm as never], {
      readEntries: () => parseJournalEntries(missedLog()),
      readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE } }),
      readWorkingFile: (file) => { try { return fs.readFileSync(path.join(root, file), 'utf-8'); } catch { return null; } },
      log: (event) => logged.push(event),
    })).toBe(1);
    expect(pm.diff).toContain('+second');
    expect(pm.diff).toContain('-b');
    expect([pm.linesAdded, pm.linesRemoved]).toEqual([3, 1]);
    expect(logged).toContain('journal missed a write: after-state taken from the turn end');
  });

  it('a closed turn is measured to its turn-end shadow, not to the tree a later turn left', () => {
    const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: [], diff: '' };
    expect(applyLedgerToMappings(ledgerState({
      turnEndShadows: [{ promptIndex: 0, shadowSha: SHADOW, capturedAt: new Date(3_000).toISOString() }],
    }), [pm as never], {
      readEntries: () => parseJournalEntries(missedLog()),
      readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE }, [SHADOW]: { 'f.ts': FINAL } }),
      readWorkingFile: () => 'what a later turn left\n',
    })).toBe(1);
    expect(pm.diff).toContain('+second');
    expect(pm.diff).not.toContain('later turn');
    expect([pm.linesAdded, pm.linesRemoved]).toEqual([3, 1]);
  });

  it('keeps the journal when it saw a write after the end shadow was cut (a re-opened turn)', () => {
    const cap = capture(t('T1', 1_000) + w('f.ts', 5_000, put(FINAL)), 'T1', {
      baselineSha: BASELINE, readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE } }),
      endState: { read: () => FIRST, at: 3_000 },
    })!;
    expect(cap.diff).toContain('+second');
    expect(cap.missedWrites).toBeUndefined();
  });

  it('a shadow that differs only in line endings is git normalising, not a write', () => {
    const crlf = FIRST.replace(/\n/g, '\r\n');
    const cap = capture(t('T1', 1_000) + w('f.ts', 2_000, put(crlf)), 'T1', {
      baselineSha: BASELINE, readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE.replace(/\n/g, '\r\n') } }),
      endState: { read: () => FIRST },
    })!;
    expect(cap.missedWrites).toBeUndefined();
    expect([cap.linesAdded, cap.linesRemoved]).toEqual([1, 0]);
  });

  it('a missed write followed by a stash is not called discarded: the stash holds bytes the journal never hashed', () => {
    // Wrote FIRST (journaled), wrote FINAL (missed), then `git stash`: the
    // tree is back at BASE and the stash holds FINAL. Measured to the end the
    // file nets to zero, but no recorded hash can find it in the stash.
    const root = fs.mkdtempSync(path.join(tmp, 'tree-'));
    fs.writeFileSync(path.join(root, 'f.ts'), BASE);
    const pm: Record<string, unknown> = { promptIndex: 0, filesChanged: [], diff: '' };
    expect(applyLedgerToMappings(ledgerState(), [pm as never], {
      readEntries: () => parseJournalEntries(missedLog()),
      readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE } }),
      readWorkingFile: (file) => fs.readFileSync(path.join(root, file), 'utf-8'),
      authoredFiles: () => new Set(['f.ts']),
      committedFiles: () => new Set(),
      stashedFiles: () => new Set(),
    })).toBe(1);
    expect(pm.discardedFiles).toEqual([]);
  });

  it('a file absent at the end keeps the journal copy', () => {
    const cap = capture(missedLog(), 'T1', {
      baselineSha: BASELINE, readAtRev: atRev({ [BASELINE]: { 'f.ts': BASE } }),
      endState: { read: () => null },
    })!;
    expect(cap.missedWrites).toBeUndefined();
    expect(cap.diff).toContain('+first');
    expectSelfConsistent(cap);
  });
});

// A checkout with `core.autocrlf` (every Windows clone by default) holds CRLF
// in the working tree and LF in git. The journal snapshots the working file,
// the before-state of a turn's first write comes from git's blob, and the two
// then share no line: session 9ead5013 turn 3 added 8 lines to
// `repo_edit.mako` and was recorded as `@@ -1,103 +1,111 @@`, every old line
// removed and every new one added with a trailing CR. AI Blame showed the
// whole file struck through under itself.
describe('a CRLF working file measured from git\'s LF blob', () => {
  const SHA = 'a'.repeat(40);
  const lf = 'one\ntwo\nthree\n';
  const crlfEdited = 'one\r\ntwo\r\nNEW\r\nthree\r\n';

  it('is the turn\'s edit alone, not the whole file', () => {
    const cap = capture(t('T1', 1) + w('page.mako', 2, put(crlfEdited)), 'T1', {
      baselineSha: SHA, readAtRev: () => lf,
    })!;
    expect(cap.filesChanged).toEqual(['page.mako']);
    expect(cap.linesAdded).toBe(1);
    expect(cap.linesRemoved).toBe(0);
    expect(cap.diff).toContain('+NEW');
    expect(cap.diff).not.toContain('\r');
    expectSelfConsistent(cap);
  });

  it('a CRLF file the turn only touched nets to nothing', () => {
    const cap = capture(t('T1', 1) + w('page.mako', 2, put('one\r\ntwo\r\nthree\r\n')), 'T1', {
      baselineSha: SHA, readAtRev: () => lf,
    })!;
    expect(cap.filesChanged).toEqual([]);
    expect(cap.diff).toBe('');
  });

  it('an inherited before-state in LF is matched the same way', () => {
    const cap = capture(t('T1', 1) + w('page.mako', 2, put(crlfEdited)), 'T1', {
      beforeOverrides: new Map([['page.mako', lf]]),
    })!;
    expect(cap.linesAdded).toBe(1);
    expect(cap.linesRemoved).toBe(0);
  });

  it('a file that is CRLF in git too keeps its CRs and its real diff', () => {
    const cap = capture(t('T1', 1) + w('page.mako', 2, put(crlfEdited)), 'T1', {
      baselineSha: SHA, readAtRev: () => 'one\r\ntwo\r\nthree\r\n',
    })!;
    expect(cap.linesAdded).toBe(1);
    expect(cap.linesRemoved).toBe(0);
    expect(cap.diff).toContain('+NEW\r');
  });

  it('two journal snapshots are compared as written: a turn that converts the endings changed every line', () => {
    const log = t('T1', 1) + w('page.mako', 2, put(lf)) + t('T2', 3) + w('page.mako', 4, put('one\r\ntwo\r\nthree\r\n'));
    const cap = capture(log, 'T2')!;
    expect(cap.linesAdded).toBe(3);
    expect(cap.linesRemoved).toBe(3);
  });
});
