/**
 * The agent page's "Allowed tools" list, enforced at the pre-tool hook.
 *
 * The list was saved and versioned and read by nothing, so every agent could
 * run every tool. The server now ships it as an ALLOWED_TOOLS rule; the hook
 * refuses any other tool — exit 2 where the agent honours it (Claude Code,
 * Gemini CLI), a warning elsewhere — and a list written in Claude Code's names
 * means the same for an agent that names its tools differently.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const refreshSessionPolicies = vi.fn();
const reportViolation = vi.fn();
let connected = true;
vi.mock('../api.js', () => ({ api: { refreshSessionPolicies: (...a: unknown[]) => refreshSessionPolicies(...a), reportViolation: (...a: unknown[]) => reportViolation(...a) } }));
vi.mock('../config.js', async (orig) => ({
  ...(await orig<typeof import('../config.js')>()),
  isConnectedMode: () => connected,
  loadConfig: () => ({ machineId: 'm-1' }),
}));
vi.mock('../session-state.js', async (orig) => ({
  ...(await orig<typeof import('../session-state.js')>()),
  saveSessionState: vi.fn(),
}));

import { allowedToolsFromRules, canonicalToolName, isToolAllowed } from '../allowed-tools.js';
import { enforceAllowedTools } from '../commands/hooks/tool-use.js';
import type { SessionState } from '../session-state.js';

const rule = (tools: unknown) => ({ type: 'ALLOWED_TOOLS', condition: JSON.stringify(tools), action: 'BLOCK', severity: 'HIGH', policyName: 'Gemini allowed tools' });

describe('which tools a list allows', () => {
  it('allows every tool with no list, an empty list, or an unreadable one', () => {
    expect(allowedToolsFromRules(undefined)).toBeNull();
    expect(allowedToolsFromRules([rule([])])).toBeNull();
    expect(allowedToolsFromRules([{ type: 'ALLOWED_TOOLS', condition: 'not json' }])).toBeNull();
    expect(allowedToolsFromRules([{ type: 'FILE_RESTRICTION', condition: '["Read"]' }])).toBeNull();
    expect(isToolAllowed(null, 'Bash')).toBe(true);
  });

  it("matches Claude Code's names, case-insensitively", () => {
    const allowed = allowedToolsFromRules([rule(['Read', 'Edit', 'Bash'])]);
    expect(isToolAllowed(allowed, 'Read')).toBe(true);
    expect(isToolAllowed(allowed, 'bash')).toBe(true);
    expect(isToolAllowed(allowed, 'Write')).toBe(false);
    expect(isToolAllowed(allowed, 'WebFetch')).toBe(false);
  });

  it("maps other agents' tool names onto Claude Code's", () => {
    const allowed = ['Read', 'Edit', 'Bash'];
    // Gemini CLI
    expect(isToolAllowed(allowed, 'run_shell_command')).toBe(true);
    expect(isToolAllowed(allowed, 'replace')).toBe(true);
    expect(isToolAllowed(allowed, 'read_file')).toBe(true);
    expect(isToolAllowed(allowed, 'write_file')).toBe(false);
    expect(isToolAllowed(allowed, 'google_web_search')).toBe(false);
    expect(canonicalToolName('search_file_content')).toBe('Grep');
    // An agent's own name in the list works too.
    expect(isToolAllowed(['write_file'], 'write_file')).toBe(true);
  });

  it('takes globs, and checks only the tool part of a Claude argument pattern', () => {
    expect(isToolAllowed(['mcp__origin__*'], 'mcp__origin__get_repo_memory')).toBe(true);
    expect(isToolAllowed(['mcp__origin__*'], 'mcp__github__create_issue')).toBe(false);
    expect(isToolAllowed(['Bash(git:*)'], 'Bash')).toBe(true);
    expect(isToolAllowed(['Bash(git:*)'], 'Edit')).toBe(false);
    // Regex characters in a name are literal.
    expect(isToolAllowed(['a.b'], 'axb')).toBe(false);
  });

  it('never blocks a call that names no tool', () => {
    expect(isToolAllowed(['Read'], undefined)).toBe(true);
  });
});

describe('enforceAllowedTools at the pre-tool hook', () => {
  let exit: ReturnType<typeof vi.spyOn>;
  let stderr: ReturnType<typeof vi.spyOn>;

  const state = (over: Partial<SessionState> = {}) => ({
    sessionId: 'sess-1', sessionTag: 't', agentSlug: 'claude-code',
    enforcementRules: [rule(['Read', 'Edit'])], enforcementRulesFetchedAt: Date.now(),
    ...over,
  }) as unknown as SessionState;

  beforeEach(() => {
    connected = true;
    refreshSessionPolicies.mockReset();
    reportViolation.mockReset().mockResolvedValue({});
    exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    exit.mockRestore();
    stderr.mockRestore();
  });

  it('lets an allowed tool through', async () => {
    await enforceAllowedTools(state(), { tool_name: 'Edit' }, 'claude-code', '/w', 30_000);
    expect(exit).not.toHaveBeenCalled();
    expect(reportViolation).not.toHaveBeenCalled();
  });

  it('blocks Claude Code with exit 2, tells it why, and reports it', async () => {
    await expect(enforceAllowedTools(state(), { tool_name: 'Bash' }, 'claude-code', '/w', 30_000)).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(2);
    expect(String(stderr.mock.calls[0][0])).toContain('"Bash" is not an allowed tool for this agent. Allowed: Read, Edit.');
    expect(reportViolation).toHaveBeenCalledWith(expect.objectContaining({ policyType: 'ALLOWED_TOOLS', policyName: 'Gemini allowed tools', sessionId: 'sess-1' }));
  });

  it("blocks Gemini CLI by its own tool name", async () => {
    await expect(enforceAllowedTools(state({ agentSlug: 'gemini' }), { tool_name: 'run_shell_command' }, 'gemini', '/w', 30_000)).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('only warns an agent that ignores exit 2', async () => {
    await enforceAllowedTools(state({ agentSlug: 'cursor' }), { tool_name: 'Bash' }, 'cursor', '/w', 30_000);
    expect(exit).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls[0][0])).toContain('not an allowed tool');
    expect(reportViolation).toHaveBeenCalledWith(expect.objectContaining({ description: expect.stringContaining('warned (agent cannot block)') }));
  });

  it('re-reads a stale list before refusing, so a widened list unblocks a running session', async () => {
    refreshSessionPolicies.mockResolvedValue({ enforcementRules: [rule(['Read', 'Edit', 'Bash'])], activePolicies: [] });
    const s = state({ enforcementRulesFetchedAt: Date.now() - 60_000 });
    await enforceAllowedTools(s, { tool_name: 'Bash' }, 'claude-code', '/w', 30_000);
    expect(refreshSessionPolicies).toHaveBeenCalledWith('sess-1');
    expect(exit).not.toHaveBeenCalled();
  });

  it('keeps blocking on the cached list when the re-read fails', async () => {
    refreshSessionPolicies.mockRejectedValue(new Error('offline'));
    const s = state({ enforcementRulesFetchedAt: 0 });
    await expect(enforceAllowedTools(s, { tool_name: 'Bash' }, 'claude-code', '/w', 30_000)).rejects.toThrow('exit');
  });

  it('does nothing when the agent allows every tool', async () => {
    await enforceAllowedTools(state({ enforcementRules: [] }), { tool_name: 'Bash' }, 'claude-code', '/w', 30_000);
    expect(exit).not.toHaveBeenCalled();
    expect(refreshSessionPolicies).not.toHaveBeenCalled();
  });
});
