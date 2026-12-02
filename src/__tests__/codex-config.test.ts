/**
 * Tests for the Codex `~/.codex/config.toml` trust-state editor.
 *
 * `origin enable` pre-approves its hooks by writing
 * `[hooks.state."<source>:<event>:0:0"]` tables into config.toml. Ways this
 * bricked Codex with "Error loading config.toml: duplicate key":
 *
 *   1. A user-trusted table OUTSIDE Origin's managed block sharing a key Origin
 *      writes INSIDE it — TOML forbids declaring the same table twice.
 *   2. Codex re-serializes config.toml and parks its own tables
 *      (`[marketplaces.*]`, `[plugins.*]`, `[mcp_servers.*]`) between Origin's
 *      last entry and the `# origin-trusted-hooks-end` marker; the old
 *      begin→end span strip then DELETED that user content.
 *   3. `[features]` carrying both `hooks = true` and `codex_hooks = true`:
 *      renaming `codex_hooks`→`hooks` produced a duplicate `hooks = true`.
 *
 * The editor manages ONLY its own tables (by key), leaves everything else
 * untouched, stays idempotent, and always leaves valid TOML.
 */

import { describe, it, expect } from 'vitest';
import { parse as parseToml } from 'smol-toml';
import {
  stripOriginTrustTables,
  ensureHooksFeatureFlag,
  removeCodexConfigTrust,
} from '../codex-config.js';
import { applyCodexHookTrust } from '../commands/enable.js';

const HOOKS_PATH = '/Users/me/.codex/hooks.json';

/** Synthetic codexHookEvents()-shaped object: one group + one handler per event. */
function syntheticHooks(): Record<string, any[]> {
  const mk = (cmd: string) => [{ hooks: [{ type: 'command', command: cmd, timeout: 10 }] }];
  return {
    SessionStart: mk('origin hooks codex session-start'),
    UserPromptSubmit: mk('origin hooks codex user-prompt-submit'),
    Stop: mk('origin hooks codex stop'),
  };
}

function countHeaders(toml: string, key: string): number {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (toml.match(new RegExp(`^\\[hooks\\.state\\."${escaped}"\\]`, 'gm')) || []).length;
}
function countTrustBlocks(toml: string): number {
  return (toml.match(/# origin-trusted-hooks-begin/g) || []).length;
}

// ─── ensureHooksFeatureFlag ────────────────────────────────────────────────

describe('ensureHooksFeatureFlag', () => {
  it('adds [features] hooks = true to an empty config', () => {
    const out = ensureHooksFeatureFlag('');
    expect((parseToml(out) as any).features.hooks).toBe(true);
  });

  it('migrates a legacy codex_hooks flag to canonical hooks', () => {
    const out = ensureHooksFeatureFlag('[features]\ncodex_hooks = true\n');
    const p = parseToml(out) as any;
    expect(p.features.hooks).toBe(true);
    expect(p.features.codex_hooks).toBeUndefined();
  });

  it('drops a redundant legacy flag when both hooks and codex_hooks are set', () => {
    const out = ensureHooksFeatureFlag('[features]\nhooks = true\ncodex_hooks = true\n');
    expect((out.match(/^\s*hooks\s*=\s*true/gm) || []).length).toBe(1);
    expect(out).not.toMatch(/codex_hooks/);
    expect(() => parseToml(out)).not.toThrow();
  });

  it('leaves an already-canonical config alone (idempotent)', () => {
    const input = 'model = "x"\n\n[features]\nhooks = true\n';
    expect(ensureHooksFeatureFlag(ensureHooksFeatureFlag(input))).toBe(ensureHooksFeatureFlag(input));
    expect((parseToml(ensureHooksFeatureFlag(input)) as any).features.hooks).toBe(true);
  });
});

// ─── stripOriginTrustTables ────────────────────────────────────────────────

describe('stripOriginTrustTables', () => {
  const matchHooksPath = (k: string) => k.startsWith(`${HOOKS_PATH}:`);

  it('removes the markers and the matching hooks.state tables', () => {
    const input = [
      'model = "x"',
      '',
      '# origin-trusted-hooks-begin',
      '# Auto-generated.',
      `[hooks.state."${HOOKS_PATH}:stop:0:0"]`,
      'trusted_hash = "sha256:old"',
      '# origin-trusted-hooks-end',
      '',
    ].join('\n');
    const out = stripOriginTrustTables(input, matchHooksPath);
    expect(countTrustBlocks(out)).toBe(0);
    expect(out).not.toMatch(/\[hooks\.state\./);
    expect(out).toContain('model = "x"');
    expect(() => parseToml(out)).not.toThrow();
  });

  it('removes a colliding out-of-block table (duplicate-key fix)', () => {
    const input = [
      `[hooks.state."${HOOKS_PATH}:stop:0:0"]`,
      'trusted_hash = "sha256:user"',
      '',
    ].join('\n');
    const out = stripOriginTrustTables(input, matchHooksPath);
    expect(countHeaders(out, `${HOOKS_PATH}:stop:0:0`)).toBe(0);
  });

  it('preserves Codex tables parked inside the markers (data-loss regression)', () => {
    const input = [
      '# origin-trusted-hooks-begin',
      '# Auto-generated.',
      `[hooks.state."${HOOKS_PATH}:stop:0:0"]`,
      'trusted_hash = "sha256:old"',
      '',
      '[mcp_servers.node_repl]',
      'command = "/usr/bin/node_repl"',
      '# origin-trusted-hooks-end',
      '',
    ].join('\n');
    const out = stripOriginTrustTables(input, matchHooksPath);
    expect(out).toContain('[mcp_servers.node_repl]');
    expect(out).toContain('command = "/usr/bin/node_repl"');
    expect(out).not.toMatch(/\[hooks\.state\./);
    expect(() => parseToml(out)).not.toThrow();
  });

  it('preserves hooks.state entries for other sources', () => {
    const input = [
      '[hooks.state."/some/other/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:keep"',
      '',
    ].join('\n');
    const out = stripOriginTrustTables(input, matchHooksPath);
    expect(out).toContain('[hooks.state."/some/other/hooks.json:stop:0:0"]');
  });
});

// ─── applyCodexHookTrust (real enable path, macOS single-source) ────────────

describe('applyCodexHookTrust', () => {
  const CONFIG = '/Users/me/.codex/config.toml';

  it('collapses a colliding out-of-block entry into one in-block entry that parses', () => {
    const input = [
      'model = "gpt-5.4"',
      '',
      '[features]',
      'hooks = true',
      '',
      `[hooks.state."${HOOKS_PATH}:user_prompt_submit:0:0"]`,
      'trusted_hash = "sha256:72feb0deadbeef"',
      '',
    ].join('\n');
    const { next } = applyCodexHookTrust(input, syntheticHooks(), HOOKS_PATH, CONFIG);
    expect(countHeaders(next, `${HOOKS_PATH}:user_prompt_submit:0:0`)).toBe(1);
    expect(next).not.toContain('72feb0deadbeef');
    expect(countTrustBlocks(next)).toBe(1);
    expect(() => parseToml(next)).not.toThrow();
  });

  it('does NOT delete Codex tables parked inside an old managed block', () => {
    const input = [
      'model = "gpt-5.4"',
      '',
      '# origin-trusted-hooks-begin',
      '# Auto-generated by `origin enable`. Trusts the hooks above so',
      "# Codex 0.130+ doesn't block them behind `/hooks` review.",
      `[hooks.state."${HOOKS_PATH}:session_start:0:0"]`,
      'trusted_hash = "sha256:old1"',
      '',
      '[marketplaces.openai-bundled]',
      'source_type = "local"',
      '',
      '[mcp_servers.node_repl]',
      'command = "/usr/bin/node_repl"',
      '# origin-trusted-hooks-end',
      '',
    ].join('\n');
    const { next } = applyCodexHookTrust(input, syntheticHooks(), HOOKS_PATH, CONFIG);
    expect(next).toContain('[marketplaces.openai-bundled]');
    expect(next).toContain('[mcp_servers.node_repl]');
    expect(next).toContain('command = "/usr/bin/node_repl"');
    expect(countTrustBlocks(next)).toBe(1);
    expect(() => parseToml(next)).not.toThrow();
  });

  it('is idempotent: applying twice yields identical output', () => {
    const base = 'model = "gpt-5.4"\n\n[features]\nhooks = true\n';
    const once = applyCodexHookTrust(base, syntheticHooks(), HOOKS_PATH, CONFIG).next;
    const twice = applyCodexHookTrust(once, syntheticHooks(), HOOKS_PATH, CONFIG).next;
    expect(twice).toBe(once);
    expect(countTrustBlocks(twice)).toBe(1);
    expect(() => parseToml(twice)).not.toThrow();
  });
});

// ─── removeCodexConfigTrust (disable) ──────────────────────────────────────

describe('removeCodexConfigTrust (disable)', () => {
  it('removes markers AND managed hooks.state tables together, leaving valid TOML', () => {
    const withBlock = applyCodexHookTrust(
      'model = "gpt-5.4"\n\n[projects."/Users/me"]\ntrust_level = "trusted"\n',
      syntheticHooks(),
      HOOKS_PATH,
      '/Users/me/.codex/config.toml',
    ).next;
    const out = removeCodexConfigTrust(withBlock);
    expect(countTrustBlocks(out)).toBe(0);
    expect(out).not.toMatch(/\[hooks\.state\./);
    expect(out).toContain('model = "gpt-5.4"');
    expect(out).toContain('[projects."/Users/me"]');
    expect(() => parseToml(out)).not.toThrow();
  });

  it('removes the block regardless of which hooks.json path it references', () => {
    const withBlock = applyCodexHookTrust(
      'model = "x"\n',
      syntheticHooks(),
      '/home/alice/.codex/hooks.json',
      '/home/alice/.codex/config.toml',
    ).next;
    const out = removeCodexConfigTrust(withBlock);
    expect(countTrustBlocks(out)).toBe(0);
    expect(out).not.toMatch(/\[hooks\.state\./);
    expect(() => parseToml(out)).not.toThrow();
  });

  it('preserves unrelated hooks.state entries and Codex content', () => {
    const input = [
      'model = "gpt-5.4"',
      '',
      '[hooks.state."/some/other/tool/hooks.json:stop:0:0"]',
      'trusted_hash = "sha256:unrelated"',
      '',
      '[mcp_servers.node_repl]',
      'command = "/usr/bin/node_repl"',
      '',
      '# origin-trusted-hooks-begin',
      '# Auto-generated.',
      `[hooks.state."${HOOKS_PATH}:stop:0:0"]`,
      'trusted_hash = "sha256:mine"',
      '# origin-trusted-hooks-end',
      '',
    ].join('\n');
    const out = removeCodexConfigTrust(input);
    expect(countTrustBlocks(out)).toBe(0);
    expect(out).toContain('[hooks.state."/some/other/tool/hooks.json:stop:0:0"]');
    expect(out).toContain('trusted_hash = "sha256:unrelated"');
    expect(out).toContain('[mcp_servers.node_repl]');
    expect(out).not.toContain('sha256:mine');
    expect(() => parseToml(out)).not.toThrow();
  });

  it('removes the Windows inline block too', () => {
    const input = [
      'model = "x"',
      '',
      '# origin-codex-inline-hooks-begin',
      '# Auto-generated.',
      '[[hooks.SessionStart]]',
      '[[hooks.SessionStart.hooks]]',
      'type = "command"',
      "command = 'origin hooks codex session-start'",
      'timeout = 10',
      '# origin-codex-inline-hooks-end',
      '',
    ].join('\n');
    const out = removeCodexConfigTrust(input);
    expect(out).not.toContain('origin-codex-inline-hooks');
    expect(out).not.toContain('[[hooks.SessionStart]]');
    expect(out).toContain('model = "x"');
    expect(() => parseToml(out)).not.toThrow();
  });

  it('leaves a config with no managed block unchanged in meaning', () => {
    const input = 'model = "gpt-5.4"\n\n[features]\nhooks = true\n';
    const out = removeCodexConfigTrust(input);
    const p = parseToml(out) as any;
    expect(p.model).toBe('gpt-5.4');
    expect(p.features.hooks).toBe(true);
  });
});
