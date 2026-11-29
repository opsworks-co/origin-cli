import { describe, it, expect } from 'vitest';
import { sessionLinkLine, sessionPageUrl, type SessionLinkInput } from '../session-link-line.js';

const base: SessionLinkInput = {
  agentSlug: 'claude-code',
  enabled: undefined,
  connected: true,
  sessionId: '96c72f8c-2c3a-4cc2-b0dd-cf0576e11f9d',
  provisional: false,
  apiUrl: 'https://getorigin.io',
  filesChanged: 3,
  headBefore: 'aaaaaaa1',
  headAfter: 'aaaaaaa1',
  branch: 'feat/login',
  alreadyShown: false,
};

describe('sessionPageUrl', () => {
  it('points at the dashboard, whatever shape the server URL has', () => {
    expect(sessionPageUrl('https://getorigin.io', 's1')).toBe('https://getorigin.io/sessions/s1');
    expect(sessionPageUrl('https://origin.example.com/api/', 's1')).toBe('https://origin.example.com/sessions/s1');
    expect(sessionPageUrl(undefined, 's1')).toBe('https://getorigin.io/sessions/s1');
  });
});

describe('sessionLinkLine', () => {
  it('says how many files the first editing turn changed, with the session link', () => {
    const out = sessionLinkLine(base)!;
    expect(out.text).toBe('Origin: 3 files changed. Review it by prompt: https://getorigin.io/sessions/96c72f8c-2c3a-4cc2-b0dd-cf0576e11f9d');
    expect(JSON.parse(out.payload)).toEqual({ systemMessage: out.text });
    expect(out.markShown).toBe(true);
    expect(sessionLinkLine({ ...base, filesChanged: 1 })!.text).toContain('1 file changed.');
  });

  it('does not repeat the plain-edit line later in the same session', () => {
    expect(sessionLinkLine({ ...base, alreadyShown: true })).toBeNull();
  });

  it('speaks on every turn that commits, even after the first line', () => {
    const out = sessionLinkLine({ ...base, alreadyShown: true, headAfter: 'bbbbbbb2cccc' })!;
    expect(out.text).toBe('Origin: committed bbbbbbb on feat/login. Review it by prompt: https://getorigin.io/sessions/96c72f8c-2c3a-4cc2-b0dd-cf0576e11f9d');
  });

  it('leaves the branch out on a detached HEAD', () => {
    expect(sessionLinkLine({ ...base, headAfter: 'bbbbbbb2', branch: 'HEAD' })!.text).toContain('committed bbbbbbb. Review');
  });

  it('says nothing for a turn that only talked', () => {
    expect(sessionLinkLine({ ...base, filesChanged: 0 })).toBeNull();
  });

  it('says nothing when there is no page to link to', () => {
    expect(sessionLinkLine({ ...base, connected: false })).toBeNull();
    expect(sessionLinkLine({ ...base, provisional: true })).toBeNull();
    expect(sessionLinkLine({ ...base, sessionId: null })).toBeNull();
  });

  it('can be switched off', () => {
    expect(sessionLinkLine({ ...base, enabled: false })).toBeNull();
  });

  it('speaks through every agent whose stop hook shows a systemMessage to the user', () => {
    for (const agentSlug of ['claude-code', 'codex', 'gemini']) {
      const out = sessionLinkLine({ ...base, agentSlug })!;
      expect(JSON.parse(out.payload), agentSlug).toEqual({ systemMessage: out.text });
    }
  });

  // cursor's only stop output is a prompt for the model; antigravity expects {};
  // copilot reads a block decision. Writing the line there would break or misfire.
  it('stays silent for agents with no user-only message at the end of a turn', () => {
    for (const agentSlug of ['cursor', 'antigravity', 'copilot', 'devin', 'windsurf', 'aider', undefined]) {
      expect(sessionLinkLine({ ...base, agentSlug }), String(agentSlug)).toBeNull();
    }
  });
});
