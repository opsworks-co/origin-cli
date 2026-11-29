import { describe, it, expect } from 'vitest';
import { buildIssuePrompt, isInvestigation, memoryTerms, selectMemoryLines, tidyMemoryText, type PromptMemorySession } from '../issue-prompt.js';

// A repo's memory as the note records it: most sessions mention a repo and a
// commit, one is about the RhodeCode changesets call.
function filler(i: number): PromptMemorySession {
  return {
    sessionId: `f${String(i).padStart(7, '0')}-x`, agentSlug: 'claude-code', endedAt: `2026-11-${String(10 + (i % 18)).padStart(2, '0')}`,
    summary: `feat(web): page ${i} shows the repo and its last commit in one code panel`,
    decisions: [`kept the commit list on the repo page ${i}`],
    filesChanged: [`apps/web/src/pages/Page${i}.tsx`],
  };
}
const RC: PromptMemorySession = {
  sessionId: 'rc000001-a', agentSlug: 'claude-code', endedAt: '2026-11-20',
  summary: 'fix(sync): rhodecode sync pages get_repo_changesets in batches',
  decisions: ['get_repo_changesets is paged at 50 — the server times out above that'],
  filesChanged: ['apps/api/src/services/rhodecode-sync.ts'],
};
const TITLE = 'Find out why `get_repo_changesets` on code.rhodecode.com takes 9–60 s even for a one-commit repo';

describe('memoryTerms', () => {
  it('keeps an identifier whole and gives its rare parts, without the words every session uses', () => {
    const t = memoryTerms(TITLE);
    expect(t.has('get_repo_changesets')).toBe(true);
    expect(t.has('changesets')).toBe(true);
    expect(t.has('rhodecode')).toBe(true);
    for (const w of ['repo', 'commit', 'code', 'one', 'get', 'why', 'takes', '60']) expect(t.has(w)).toBe(false);
  });
});

describe('selectMemoryLines', () => {
  const sessions = [...Array.from({ length: 30 }, (_, i) => filler(i)), RC];

  it('picks the session about the call, not the ones that merely mention a repo and a commit', () => {
    const lines = selectMemoryLines({ sessions, title: TITLE });
    expect(lines.some((l) => l.includes('rc000001'))).toBe(true);
    expect(lines.some((l) => /page \d+ shows/.test(l))).toBe(false);
  });

  it('lists nothing when only common words match', () => {
    expect(selectMemoryLines({ sessions, title: 'Show the last commit on the repo page' })).toEqual([]);
  });

  it("leads with a memory TODO's own session", () => {
    const src: PromptMemorySession = { sessionId: 'a512ecc6-6d2b', agentSlug: 'claude-code', endedAt: '2026-11-23', summary: 'raised the RhodeCode call timeout', decisions: ['timeout raised only for get_repo_changesets'] };
    const lines = selectMemoryLines({ sessions: [...sessions, src], title: TITLE, sourceSessionId: 'a512ecc6-6d2b-4711' });
    expect(lines[0]).toMatch(/^Recorded by session a512ecc6/);
    expect(lines[1]).toBe('Decision (a512ecc6): timeout raised only for get_repo_changesets');
  });

  it('falls back to the archived decisions of a session the note no longer holds', () => {
    const lines = selectMemoryLines({
      sessions, title: TITLE, sourceSessionId: 'a512ecc6-6d2b',
      archivedDecisions: [{ text: 'measured: only get_repo_changesets is slow', sessionId: 'a512ecc6-6d2b' }, { text: 'unrelated', sessionId: 'zzzzzzzz' }],
    });
    expect(lines[0]).toBe('Decision (a512ecc6, the session that recorded this): measured: only get_repo_changesets is slow');
    expect(lines.join('\n')).not.toContain('unrelated');
  });

  it("lists a matching open TODO without the summary of a session that is otherwise off topic", () => {
    const carrier: PromptMemorySession = { ...filler(99), sessionId: 'c0000099-z', openTodos: ['Git sync should not call get_repo_changesets for hg repos'] };
    const lines = selectMemoryLines({ sessions: [...sessions, carrier], title: TITLE });
    expect(lines).toContain('Open TODO from c0000099: Git sync should not call get_repo_changesets for hg repos');
    expect(lines.some((l) => l.startsWith('Session c0000099'))).toBe(false);
  });

  it('keeps code blocks and home directories out of a line', () => {
    const chatty: PromptMemorySession = { ...RC, summary: 'Ready. **Commit message** in `/Users/someone/Tasks/MSG.txt`: ```\nfix: x\n``` get_repo_changesets done' };
    const line = selectMemoryLines({ sessions: [...sessions.slice(0, 30), chatty], title: TITLE }).find((l) => l.startsWith('Session'))!;
    expect(line).toContain('~/Tasks/MSG.txt');
    expect(line).not.toContain('/Users/someone');
    expect(line).not.toContain('```');
    expect(line).not.toContain('**');
  });
});

describe('tidyMemoryText', () => {
  it('drops an unterminated code block and Windows home paths too', () => {
    expect(tidyMemoryText('see C:\\Users\\bob\\x.txt then ```\ncode')).toBe('see ~\\x.txt then');
  });
});

describe('buildIssuePrompt', () => {
  const base = { shortId: '9a76f36f', title: TITLE, description: TITLE, source: 'memory', branch: 'issue/9a76f36f-x', memoryTodoId: '9a76f36f' };

  it('leaves out "Details:" when the body only repeats the title', () => {
    expect(buildIssuePrompt(base)).not.toContain('Details:');
    expect(buildIssuePrompt({ ...base, description: `${TITLE}\n\nSeen on the nightly sync.` })).toContain('Details:');
  });

  it('asks an investigation for findings, and to commit only a clear fix', () => {
    const p = buildIssuePrompt(base);
    expect(p).toContain('This issue asks a question: what you find is the result.');
    expect(p).toContain('If nothing here needs to change, commit nothing.');
    expect(p).toContain('[Origin: Outcome] done — <the cause, in a line>');
    expect(p).not.toContain('- Commit your work on the branch');
  });

  it('keeps the plain closing for a change', () => {
    const p = buildIssuePrompt({ ...base, title: 'Page get_repo_changesets in batches of 50', description: null });
    expect(p).toContain('- Commit your work on the branch `issue/9a76f36f-x`');
    expect(p).not.toContain('asks a question');
  });

  it('puts the Closes marker on a line of its own', () => {
    const lines = buildIssuePrompt(base).split('\n');
    expect(lines).toContain('  [Origin: Closes] 9a76f36f');
  });
});

describe('isInvestigation', () => {
  it.each([
    ['Find out why sync is slow', true], ['Investigate the 503s', true], ['Why does the badge flicker?', true],
    ['Check whether the hook fires on rebase', true], ['Fix the badge flicker', false], ['Add a why column', false],
  ])('%s → %s', (title, want) => expect(isInvestigation({ title })).toBe(want));
  it('takes a spike type', () => expect(isInvestigation({ title: 'Sync speed', type: 'spike' })).toBe(true));
});
