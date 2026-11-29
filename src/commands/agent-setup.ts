// `origin agents check` and `origin agents login <agent>`: what Settings →
// Agents shows and its Sign in button (see ../agent-setup.ts,
// docs/AGENT_SIGN_IN.md).
import chalk from 'chalk';
import { spawnSync } from 'child_process';
import os from 'os';
import {
  checkAgents, isSetupAgent, loginSteps, signsInWithoutTerminal, SETUP_AGENTS, type AgentSetupReport, type SetupAgent,
} from '../agent-setup.js';
import { sendDesktopNotification } from '../session-limits.js';

/** A background sign-in nobody finishes in the browser is given up after this. */
export const BACKGROUND_LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

const AGENT_NAMES: Record<SetupAgent, string> = {
  claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', gemini: 'Gemini CLI',
  copilot: 'Copilot CLI', antigravity: 'Antigravity', devin: 'Devin',
};

/** The desktop notification a background sign-in ends with. */
export function backgroundLoginNotice(agent: SetupAgent, after: { signedIn: boolean | null; account: string | null } | null, failed: string | null): { title: string; body: string } {
  const name = AGENT_NAMES[agent];
  if (!failed && after?.signedIn !== false) {
    return { title: `${name} is signed in`, body: after?.account ? `Signed in as ${after.account}.` : 'The sign-in finished.' };
  }
  return { title: `${name} sign-in did not finish`, body: failed ? `${failed}. Try Sign in again from Origin.` : 'Try Sign in again from Origin.' };
}

/** Send the report to Origin, on this machine's row. Never throws. */
export async function reportAgentSetup(report: AgentSetupReport): Promise<boolean> {
  try {
    const { isConnectedMode, loadAgentConfig } = await import('../config.js');
    if (!isConnectedMode()) return false;
    const cfg = loadAgentConfig();
    const { api } = await import('../api.js');
    await api.reportAgentStatus({
      machineId: cfg?.machineId,
      hostname: cfg?.hostname || os.hostname(),
      report,
    });
    return true;
  } catch {
    return false;
  }
}

function line(a: AgentSetupReport['agents'][number]): string {
  const name = a.agent.padEnd(12);
  if (!a.installed) return `  ${chalk.gray('·')} ${name} ${chalk.gray('not installed')}`;
  const who = a.signedIn === true
    ? chalk.green(a.account || 'signed in') + (a.plan ? chalk.gray(` (${a.plan})`) : '')
    : a.signedIn === false ? chalk.yellow('signed out') : chalk.gray('account unknown');
  const mark = a.usable ? (a.signedIn === null ? chalk.gray('?') : chalk.green('✓')) : chalk.yellow('!');
  return `  ${mark} ${name} ${chalk.gray((a.version || '').padEnd(20))} ${who}${a.problem && a.signedIn !== false ? chalk.yellow(`  ${a.problem}`) : ''}`;
}

export async function agentsCheckAction(opts: { json?: boolean; report?: boolean; quiet?: boolean }): Promise<void> {
  const report = await checkAgents();
  let sent = false;
  if (opts.report) sent = await reportAgentSetup(report);
  if (opts.quiet) return;
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(chalk.bold('\nCoding agents on this machine\n'));
  for (const a of report.agents) console.log(line(a));
  console.log('');
  if (opts.report) console.log(sent ? chalk.gray('Sent to Origin (Settings → Agents).') : chalk.yellow('Could not send this to Origin (not logged in?).'));
  else console.log(chalk.gray(`Sign in: origin agents login <${SETUP_AGENTS.join('|')}> [--switch]`));
}

export interface LoginRunDeps {
  run: (argv: string[]) => { ok: boolean; error?: string };
  /** Check the agents and send the report to Origin; true when it was sent. */
  checkAndReport: () => Promise<{ sent: boolean; line: string | null }>;
  log: (msg: string) => void;
}

/**
 * Run the sign-out steps, report, then the sign-in steps, and report again.
 * The report straight after the sign-out is what keeps the Agents page honest
 * when the sign-in is abandoned — the window closed, the browser flow never
 * finished: it then says "signed out" instead of the account that is gone.
 */
export async function runLoginSteps(steps: string[][], signOut: number, deps: LoginRunDeps): Promise<{ failed: boolean }> {
  for (let i = 0; i < steps.length; i++) {
    deps.log(chalk.gray(`$ ${steps[i].join(' ')}`));
    const r = deps.run(steps[i]);
    if (!r.ok) {
      deps.log(chalk.red(`Could not run ${steps[i][0]}: ${r.error}`));
      // Whatever ran (a sign-out) is still worth reporting.
      if (i > 0) await deps.checkAndReport();
      return { failed: true };
    }
    if (i === signOut - 1 && i < steps.length - 1) {
      const { sent } = await deps.checkAndReport();
      deps.log(chalk.gray(sent ? 'Signed out — sent to Origin. Now sign in with the new account.' : 'Signed out. Now sign in with the new account.'));
    }
  }
  return { failed: false };
}

export async function agentsLoginAction(agent: string, opts: { switch?: boolean; background?: boolean }): Promise<void> {
  if (!isSetupAgent(agent)) {
    console.error(chalk.red(`Unknown agent "${agent}". One of: ${SETUP_AGENTS.join(', ')}.`));
    process.exitCode = 2;
    return;
  }
  const background = !!opts.background;
  if (background && !signsInWithoutTerminal(agent)) {
    console.error(chalk.red(`${agent} signs in inside its own app, so it needs a terminal: run \`origin agents login ${agent}\` without --background.`));
    process.exitCode = 2;
    return;
  }
  const { steps, signOut, note } = loginSteps(agent, !!opts.switch, background);
  console.log(chalk.bold(`\nOrigin: ${opts.switch ? 'switching the account of' : 'signing in to'} ${agent}`));
  console.log(chalk.gray('You sign in with the agent itself; Origin never sees your password or token.'));
  if (note) console.log(chalk.cyan(note));
  console.log('');
  const checkAndReport = async () => {
    const report = await checkAgents();
    const mine = report.agents.find((a) => a.agent === agent);
    return { sent: await reportAgentSetup(report), line: mine ? line(mine) : null, status: mine ? { signedIn: mine.signedIn, account: mine.account } : null };
  };
  let lastError: string | null = null;
  const { failed } = await runLoginSteps(steps, signOut, {
    run: (argv) => {
      // In the background there is no terminal to type into: stdin is closed,
      // the agent opens its sign-in page in the browser, and a sign-in nobody
      // finishes is given up instead of waiting forever.
      const r = spawnSync(argv[0], argv.slice(1), {
        stdio: background ? ['ignore', 'inherit', 'inherit'] : 'inherit',
        shell: process.platform === 'win32',
        windowsHide: background,
        ...(background ? { timeout: BACKGROUND_LOGIN_TIMEOUT_MS, killSignal: 'SIGTERM' as const } : {}),
      });
      if (r.error) {
        const code = (r.error as any).code;
        lastError = code === 'ENOENT' ? 'not installed' : code === 'ETIMEDOUT' ? 'no sign-in within 10 minutes' : r.error.message;
        return { ok: false, error: lastError };
      }
      return { ok: true };
    },
    checkAndReport,
    log: (m) => console.log(m),
  });
  const notice = (line: { signedIn: boolean | null; account: string | null } | null) => {
    if (!background) return;
    const n = backgroundLoginNotice(agent, line, lastError);
    sendDesktopNotification(n.title, n.body);
  };
  if (failed) { process.exitCode = 1; notice(null); return; }
  console.log(chalk.gray('\nChecking the agents again…'));
  const after = await checkAndReport();
  if (after.line) console.log(after.line);
  console.log(after.sent ? chalk.gray('Sent to Origin — the settings page updates by itself.') : chalk.yellow('Could not send this to Origin (not logged in?).'));
  notice(after.status);
}
