// The quality gate keeps deictic / non-self-contained items from becoming
// "agent TODO" issues. Real issue 8a364f3b ("fix that - it should give agents
// to choose from") is the canonical case: an agent echoed a vague instruction
// into an [Origin: Open] marker and it surfaced as a task nobody could act on.
import { describe, it, expect } from 'vitest';
import { isActionableTodo, rejectReason, filterActionableTodos } from '../todo-quality.js';

describe('isActionableTodo — rejects senseless/useless TODOs', () => {
  it('rejects the reported case and its family', () => {
    expect(isActionableTodo('fix that - it should give agents to choose from')).toBe(false);
    expect(rejectReason('fix that - it should give agents to choose from')).toBe('deictic-object');
  });

  it('rejects deictic objects (verb + bare pronoun)', () => {
    for (const t of ['fix that', 'handle this', 'sort it out', 'look into those', 'make it work', 'redo this', 'clean that up']) {
      expect(isActionableTodo(t)).toBe(false);
    }
  });

  it('rejects bare pronoun subjects', () => {
    expect(rejectReason('it should give agents to choose from')).toBe('pronoun-subject');
    expect(isActionableTodo('this needs a rewrite')).toBe(false);
    expect(isActionableTodo('that has to be faster')).toBe(false);
  });

  it('still catches a vague item behind a priority tag (P1–P4)', () => {
    // main's structured format lets an agent prefix a priority; it must not
    // shield a deictic task from the gate.
    expect(isActionableTodo('P2 fix that')).toBe(false);
    expect(isActionableTodo('[P1] make it work')).toBe(false);
    expect(isActionableTodo('P3: fix that - it should give agents to choose from')).toBe(false);
    // a tagged real task survives
    expect(isActionableTodo('P1 add pagination to the results list')).toBe(true);
  });

  it('rejects questions and too-short items', () => {
    expect(rejectReason('should we use bcrypt or argon2?')).toBe('question');
    expect(rejectReason('fix it')).toBe('too-short');
    expect(rejectReason('try again')).toBe('too-short');
  });
});

describe('isActionableTodo — keeps genuine TODOs', () => {
  it('keeps self-contained work items', () => {
    const real = [
      'Fix the flaky upload test',
      'Remove dead code',
      "Cursor, Codex, Gemini and Devin don't record agent replies separately yet",
      'The release gate grades zero sessions',
      'add pagination to the results list',
      'implement the retry backoff',
      'wire refresh-token rotation',
      // concrete subject that merely starts with a demonstrative word
      'These tests should run in CI before merge',
      // "we"/"they" name real work and must survive
      'we need to migrate the oracle to the new schema',
      'they should record agent replies separately',
    ];
    for (const t of real) expect(isActionableTodo(t)).toBe(true);
  });
});

describe('filterActionableTodos', () => {
  it('drops junk and preserves order of the rest', () => {
    expect(filterActionableTodos([
      'fix that - it should give agents to choose from',
      'add pagination to the results list',
      'handle this',
      'wire refresh-token rotation',
    ])).toEqual([
      'add pagination to the results list',
      'wire refresh-token rotation',
    ]);
  });
});
