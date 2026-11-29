// OR-70 R10: which shell commands make a Mercurial commit.
//
// Mercurial's `commit` hook runs in its own process, like git's
// prepare-commit-msg, so with several live sessions in one hg clone it cannot
// tell from the inside whose commit it is. The pre-tool-use hook sees the
// command before it runs and records the same claim the Git path uses
// (commit-command-in-flight.ts); this module is only the recognizer. Kept
// apart from the Git rules (commandMakesCommit), which do not change.
import os from 'os';
import path from 'path';
import { shellCommandParts } from './commit-command-in-flight.js';

// Global options that take their value as the NEXT word. `--opt=value` and a
// glued short form (`-R../r`) are one word and need no entry here.
const HG_OPTS_WITH_VALUE = new Set([
  '-R', '--repository', '--repo', '--cwd', '--config', '--encoding', '--encodingmode', '--color', '--pager', '--profile-output',
]);

/**
 * `commit` and its alias `ci`, plus the prefixes Mercurial resolves to
 * `commit` unambiguously (`com`, `comm`, `commi`). `co` is `checkout`.
 */
const HG_COMMIT_VERBS = new Set(['commit', 'ci', 'com', 'comm', 'commi']);

/** Where a `hg commit` runs: the directory Mercurial looks up the repository from. */
export interface HgCommitInvocation {
  dir: string;
}

function hgCommitDir(args: string[], dir: string): string | null {
  const home = (p: string) => p.replace(/^~(?=$|\/)/, os.homedir());
  let repo: string | undefined;
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    const eq = a.indexOf('=');
    const name = eq >= 0 && a.startsWith('--') ? a.slice(0, eq) : a;
    let value: string | undefined;
    if (name !== a) value = a.slice(eq + 1);
    else if (HG_OPTS_WITH_VALUE.has(a)) { value = args[i + 1]; i++; }
    else if (/^-R./.test(a)) value = a.slice(2);
    if (value !== undefined) {
      // Mercurial applies --cwd first and reads -R from there, whatever the order.
      if (name === '--cwd') dir = path.resolve(dir, home(value));
      else if (name === '-R' || name.startsWith('-R') || name === '--repository' || name === '--repo') repo = home(value);
    }
    i++;
  }
  const verb = args[i];
  if (verb === undefined || !HG_COMMIT_VERBS.has(verb)) return null;
  return repo === undefined ? dir : path.resolve(dir, repo);
}

function scan(command: string, startDir: string, depth: number, out: HgCommitInvocation[]): void {
  const { words, program, SEP, WRAPPERS, SHELLS } = shellCommandParts;
  let dir = startDir;
  let cmd: string[] = [];
  const check = (): void => {
    let i = 0;
    for (;;) {
      while (i < cmd.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(cmd[i])) i++; // HGPLAIN=1 hg …
      const prog = cmd[i] === undefined ? '' : program(cmd[i]);
      if (!WRAPPERS.has(prog)) break;
      i++;
      while (i < cmd.length && (cmd[i].startsWith('-') || /^\d+[smhd]?$/.test(cmd[i]))) i++;
    }
    if (i >= cmd.length) return;
    const prog = program(cmd[i]);
    const args = cmd.slice(i + 1);
    if (prog === 'cd' || prog === 'pushd') {
      const to = args.find((a) => !a.startsWith('-'));
      dir = to === undefined ? os.homedir() : path.resolve(dir, to.replace(/^~(?=$|\/)/, os.homedir()));
      return;
    }
    if (prog === 'hg' || prog === 'chg') {
      const at = hgCommitDir(args, dir);
      if (at) out.push({ dir: at });
      return;
    }
    // `bash -lc "hg commit …"` — the script is the word after the -c flag.
    if (SHELLS.has(prog) && depth < 3) {
      for (let j = 0; j < args.length; j++) {
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[j])) { if (args[j + 1]) scan(args[j + 1], dir, depth + 1, out); return; }
        if (!args[j].startsWith('-')) return;
      }
    }
  };
  for (const w of words(command)) {
    if (w === SEP) { check(); cmd = []; continue; }
    cmd.push(w);
  }
  check();
}

/**
 * Every `hg commit` the command line runs, with the directory it runs in
 * (`cd X &&`, `hg -R <path>`, `hg --cwd <path>` followed). `hg log`,
 * `hg status`, `hg co`, `echo "hg commit"` do not count. Nothing is run.
 */
export function hgCommitInvocations(command: string, cwd: string): HgCommitInvocation[] {
  if (!command || typeof command !== 'string') return [];
  const out: HgCommitInvocation[] = [];
  scan(command, path.resolve(cwd || '/'), 0, out);
  return out;
}

/** Does this shell command run `hg commit`? Separate from the Git rule (commandMakesCommit). */
export function commandMakesHgCommit(command: string): boolean {
  return hgCommitInvocations(command, '/').length > 0;
}
