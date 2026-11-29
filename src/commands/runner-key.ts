// `origin review runner use-runner-key [--revoke-old]` — on a runner box that
// signed in with its owner's personal API key (an "Add a host" from before
// runner keys), trade it for a runner key: one that works only for what a
// runner and its sessions' capture call, bound to this machine's runner
// (apps/api services/runner-key.ts). The new key replaces the old one in
// ~/.origin/config.json; a running runner picks it up on its next request.
// With --revoke-old the personal key is deleted on Origin too.
//
// For a box that only runs the runner. On your own computer keep your
// personal key: a runner key cannot list sessions, open PRs or change settings.
import os from 'os';
import chalk from 'chalk';

export interface RunnerKeyDeps {
  machineId: string;
  load: () => { apiKey: string; [k: string]: unknown } | null;
  save: (config: { apiKey: string; [k: string]: unknown }) => void;
  mint: (machineId: string, revokeCurrent: boolean) => Promise<{ apiKey?: string; revoked?: boolean; error?: string }>;
  log: (line: string) => void;
}

/** Returns the exit code. */
export async function useRunnerKey(opts: { revokeOld?: boolean }, deps: RunnerKeyDeps): Promise<number> {
  const config = deps.load();
  if (!config?.apiKey) { deps.log(chalk.red('Not signed in: run `origin login` first.')); return 1; }
  let r: { apiKey?: string; revoked?: boolean; error?: string };
  try {
    r = await deps.mint(deps.machineId, !!opts.revokeOld);
  } catch (err: any) {
    deps.log(chalk.red(`Origin did not give a runner key: ${err?.message || err}`));
    return 1;
  }
  if (!r?.apiKey) { deps.log(chalk.red(`Origin did not give a runner key${r?.error ? `: ${r.error}` : ''}`)); return 1; }
  deps.save({ ...config, apiKey: r.apiKey });
  deps.log(chalk.green(`✓ This box (${deps.machineId}) now signs in with a runner key.`));
  deps.log(chalk.gray('  It works only for the runner and its sessions\' capture. The running runner picks it up on its next request.'));
  if (opts.revokeOld) deps.log(r.revoked ? chalk.gray('  The personal key it had is deleted on Origin.') : chalk.yellow('  The personal key it had could not be deleted: remove it in Settings → API keys.'));
  else deps.log(chalk.gray('  The personal key it had still works: delete it in Settings → API keys, or run this again with --revoke-old.'));
  return 0;
}

export async function useRunnerKeyCommand(opts: { revokeOld?: boolean }): Promise<void> {
  const { loadConfig, saveConfig } = await import('../config.js');
  const { api } = await import('../api.js');
  const code = await useRunnerKey(opts, {
    machineId: os.hostname(),
    load: () => loadConfig() as any,
    save: (c) => saveConfig(c as any),
    mint: (machineId, revokeCurrent) => api.runnerKey(machineId, revokeCurrent),
    log: (l) => console.log(l),
  });
  if (code) process.exitCode = code;
}
