import fs from 'fs';
import os from 'os';
import path from 'path';
import chalk from 'chalk';
import { getGitRoot, clearSessionState } from '../session-state.js';
import { MCP_SUPPORTED_AGENTS, uninstallMcpForAgent } from '../mcp/install.js';
import { forgetEnabledRepo } from '../enabled-repos.js';
import { restorePreviousHooksPath } from '../global-hooks-path.js';
// Same matcher enable uses to find its own entries: it keys off `hooks <agent>`,
// so the `PATH="<binDir>:$PATH" origin hooks …` form enable writes is caught —
// a literal `startsWith('origin hooks')` missed it and disable removed nothing.
import { isOriginHookCommand } from './enable.js';
import { removeOriginStatusLine } from './statusline.js';
import { parse as parseToml } from 'smol-toml';
import { removeCodexConfigTrust } from '../codex-config.js';

function removeOriginHooksFromFile(
  filePath: string,
  label: string,
  filterFn: (settings: Record<string, any>) => Record<string, any>
): number {
  if (!fs.existsSync(filePath)) return 0;

  try {
    const settings = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const beforeJson = JSON.stringify(settings);
    const cleaned = filterFn(settings);
    const afterJson = JSON.stringify(cleaned);

    if (beforeJson !== afterJson) {
      fs.writeFileSync(filePath, JSON.stringify(cleaned, null, 2) + '\n');
      console.log(chalk.green(`  ✓ Removed Origin hooks from ${label}`));
      return 1;
    }
    return 0;
  } catch {
    return 0;
  }
}

function removeCodexTrustFromConfig(): number {
  const configTomlPath = path.join(os.homedir(), '.codex', 'config.toml');
  if (!fs.existsSync(configTomlPath)) return 0;

  try {
    const toml = fs.readFileSync(configTomlPath, 'utf-8');
    const next = removeCodexConfigTrust(toml);
    if (next === toml) return 0;

    const backupPath = configTomlPath + '.bak';
    if (!fs.existsSync(backupPath)) {
      try { fs.copyFileSync(configTomlPath, backupPath); } catch { /* best-effort */ }
    }
    fs.writeFileSync(configTomlPath, next);
    try {
      parseToml(next);
    } catch {
      // Restore and leave Codex bootable.
      fs.writeFileSync(configTomlPath, toml);
      return 0;
    }
    console.log(chalk.green('  ✓ Removed Origin trusted-hooks block from ~/.codex/config.toml'));
    return 1;
  } catch {
    return 0;
  }
}

function filterClaudeOrGeminiHooks(settings: Record<string, any>): Record<string, any> {
  if (!settings.hooks) return settings;

  for (const eventType of Object.keys(settings.hooks)) {
    settings.hooks[eventType] = settings.hooks[eventType].filter((entry: any) => {
      if (!entry.hooks) return true;
      // Filter out Origin hooks inside the hooks array
      entry.hooks = entry.hooks.filter(
        (h: any) => !isOriginHookCommand(h?.command)
      );
      return entry.hooks.length > 0;
    });

    if (settings.hooks[eventType].length === 0) {
      delete settings.hooks[eventType];
    }
  }

  if (Object.keys(settings.hooks).length === 0) {
    delete settings.hooks;
  }

  return settings;
}

function filterCursorHooks(config: Record<string, any>): Record<string, any> {
  if (!config.hooks) return config;

  for (const eventType of Object.keys(config.hooks)) {
    config.hooks[eventType] = config.hooks[eventType].filter(
      (h: any) => !isOriginHookCommand(h?.command)
    );

    if (config.hooks[eventType].length === 0) {
      delete config.hooks[eventType];
    }
  }

  if (Object.keys(config.hooks).length === 0) {
    delete config.hooks;
  }

  return config;
}

// Devin's .devin/hooks.v1.json uses top-level event keys (SessionStart, …)
// with no `hooks` wrapper — the Claude-Code entry shape but one level up. Strip
// Origin command entries from each event array and drop empties.
function filterDevinHooks(config: Record<string, any>): Record<string, any> {
  for (const eventType of Object.keys(config)) {
    if (!Array.isArray(config[eventType])) continue;
    config[eventType] = config[eventType].filter((entry: any) => {
      if (!entry?.hooks) return true;
      entry.hooks = entry.hooks.filter(
        (h: any) => !isOriginHookCommand(h?.command),
      );
      return entry.hooks.length > 0;
    });
    if (config[eventType].length === 0) delete config[eventType];
  }
  return config;
}

// Antigravity stores all Origin hooks under a single "origin" named group in
// `.agents/hooks.json` (or ~/.gemini/config/hooks.json), so removal is a
// single-key delete — guarded so we only drop a group that's actually ours.
function filterAntigravityHooks(config: Record<string, any>): Record<string, any> {
  const group = config.origin;
  if (!group || typeof group !== 'object') return config;
  if (JSON.stringify(group).includes('origin hooks antigravity')) {
    delete config.origin;
  }
  return config;
}

function removeAiderConfig(filePath: string): number {
  if (!fs.existsSync(filePath)) return 0;
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    if (!content.includes('# origin-hooks')) return 0;

    // Remove the origin-hooks block (from marker to next non-comment/non-origin line or EOF)
    const cleaned = content
      .replace(/\n# origin-hooks[\s\S]*?(?=\n[^\s#n]|\s*$)/g, '')
      .trimEnd() + '\n';

    fs.writeFileSync(filePath, cleaned);
    console.log(chalk.green('  ✓ Removed Origin config from .aider.conf.yml'));
    return 1;
  } catch {
    return 0;
  }
}

export async function disableCommand(opts?: { global?: boolean }): Promise<void> {
  const isGlobal = !!opts?.global;
  let basePath: string;

  if (isGlobal) {
    basePath = os.homedir();
    console.log(chalk.bold('\n🔌 Disabling Origin session tracking globally\n'));
  } else {
    const gitRoot = getGitRoot();
    if (!gitRoot) {
      console.log(chalk.red('Not inside a git repository.'));
      console.log(chalk.gray('  Tip: Use --global to remove global hooks from ~/.'));
      process.exit(1);
    }
    basePath = gitRoot;
    console.log(chalk.bold('\n🔌 Disabling Origin session tracking\n'));
  }

  // Drop it from the repo registry `origin upgrade` walks — its hooks are
  // about to be gone, so there is nothing left to keep in sync.
  if (!isGlobal) forgetEnabledRepo(basePath);

  let removedCount = 0;

  // Claude Code — .claude/settings.json
  const claudeLabel = isGlobal ? '~/.claude/settings.json' : '.claude/settings.json';
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.claude', 'settings.json'),
    claudeLabel,
    filterClaudeOrGeminiHooks
  );

  // Cursor — .cursor/hooks.json
  const cursorLabel = isGlobal ? '~/.cursor/hooks.json' : '.cursor/hooks.json';
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.cursor', 'hooks.json'),
    cursorLabel,
    filterCursorHooks
  );

  // Gemini CLI — .gemini/settings.json
  const geminiLabel = isGlobal ? '~/.gemini/settings.json' : '.gemini/settings.json';
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.gemini', 'settings.json'),
    geminiLabel,
    filterClaudeOrGeminiHooks
  );

  // Codex CLI — .codex/hooks.json (same nested format as Claude/Gemini)
  const codexLabel = isGlobal ? '~/.codex/hooks.json' : '.codex/hooks.json';
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.codex', 'hooks.json'),
    codexLabel,
    filterClaudeOrGeminiHooks
  );

  // Codex also stores Origin's trusted-hook pre-approvals (and, on Windows, the
  // inline hook copy) in the always-global ~/.codex/config.toml. Remove only
  // Origin's managed block — markers + the Codex hooks.state tables + the inline
  // block — leaving the rest valid TOML.
  removedCount += removeCodexTrustFromConfig();

  // Devin — .devin/hooks.v1.json (Claude-Code hook format). Also sweep the
  // legacy Windsurf .windsurf/hooks.json in case an older install left one.
  const devinLabel = isGlobal ? '~/.devin/hooks.v1.json' : '.devin/hooks.v1.json';
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.devin', 'hooks.v1.json'),
    devinLabel,
    filterDevinHooks,
  );
  removedCount += removeOriginHooksFromFile(
    path.join(basePath, '.windsurf', 'hooks.json'),
    isGlobal ? '~/.windsurf/hooks.json' : '.windsurf/hooks.json',
    filterCursorHooks,
  );

  // Aider — .aider.conf.yml (only for per-repo mode)
  if (!isGlobal) {
    removedCount += removeAiderConfig(path.join(basePath, '.aider.conf.yml'));
  }

  // Antigravity — .agents/hooks.json (local) or ~/.gemini/config/hooks.json (global)
  const antigravityPath = isGlobal
    ? path.join(basePath, '.gemini', 'config', 'hooks.json')
    : path.join(basePath, '.agents', 'hooks.json');
  const antigravityLabel = isGlobal ? '~/.gemini/config/hooks.json' : '.agents/hooks.json';
  removedCount += removeOriginHooksFromFile(antigravityPath, antigravityLabel, filterAntigravityHooks);

  // Un-register the MCP server. Without this, disabling leaves every agent
  // pointing at `origin mcp serve` — a live tracking surface the user just
  // asked us to remove, and a server that breaks outright if they later
  // uninstall the binary. Sweeps ALL supported agents rather than the detected
  // set: `enable` may have registered under a different detection outcome, and
  // removing an entry that isn't there is a no-op.
  for (const agent of MCP_SUPPORTED_AGENTS) {
    try {
      const r = uninstallMcpForAgent(agent, basePath);
      if (r.status === 'updated') {
        removedCount++;
        console.log(chalk.gray(`  ✓ MCP server removed from ${r.file.replace(os.homedir(), '~')}`));
      }
    } catch { /* best effort — never block disable */ }
  }

  // Claude Code's status line is a per-user setting that enable points at
  // `origin statusline`; machine-wide disable takes it back off (restoring the
  // user's own, if Origin chained one). A status line that isn't Origin's stays.
  if (isGlobal) {
    try {
      const r = removeOriginStatusLine();
      if (r !== 'none') {
        removedCount++;
        console.log(chalk.green(`  ✓ Removed Origin's status line from ~/.claude/settings.json${r === 'restored' ? ' (your previous one is back)' : ''}`));
      }
    } catch { /* best effort — never block disable */ }
  }

  if (removedCount === 0) {
    console.log(chalk.gray('  No Origin hooks found in any agent config.'));
  }

  // Global git hooks: hand core.hooksPath back — the dir the user had before
  // `enable --global`, or unset — instead of leaving Origin's hooks firing.
  if (isGlobal) {
    try {
      const r = restorePreviousHooksPath();
      if (r.action === 'restored') console.log(chalk.green(`  ✓ Restored core.hooksPath to ${r.value}`));
      else if (r.action === 'unset') console.log(chalk.green('  ✓ Removed Origin\'s global core.hooksPath'));
    } catch (err: any) {
      console.log(chalk.yellow(`  ⚠ Could not restore core.hooksPath: ${err.message}`));
    }
  }

  // Clean up session state
  clearSessionState();
  console.log(chalk.gray('  ✓ Cleaned up session state'));

  console.log(chalk.green(`\n✓ Origin session tracking disabled${isGlobal ? ' globally' : ''}.\n`));
}
