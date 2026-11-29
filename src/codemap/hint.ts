/**
 * Answer an agent's search from the code map: read the name out of a grep / rg /
 * search call, look it up in the name index, and word where it is defined and who
 * calls it. Runs from a pre-tool hook on every tool call, so: no git, no network,
 * never throws, cheap.
 */
import { codemapDirsNoGit } from './cache.js';
import { readNameEntry, type NameEntry } from './names.js';
import { isShellTool, shellCommandText } from '../shell-write-capture.js';

const MAX_NAMES = 2;

export const COMMON_WORDS: ReadonlySet<string> = new Set(
  (
    // JS / TS
    'abstract any as async await boolean break case catch class const constructor continue debugger declare default delete do else enum export extends false finally for from function get if implements import in instanceof interface is let namespace new null number of override private protected public readonly require return set static string super switch this throw true try type typeof undefined var void while with yield ' +
    // Python
    'and assert def del elif except exec global lambda none nonlocal not pass print raise self ' +
    // Go / Rust
    'chan defer fallthrough func go map package range select struct impl mod pub trait use ' +
    // everyday English
    'all are but can has have its one the then there these they was were will you your about after also been before into just like more only other some such than that their them what when where which who ' +
    // code words
    'arg args array bool callback code config context count data debug dir env err error event fixme foo bar baz http id index info init input item items key list log main message name node obj object opts options output param params path prop props read ref req res response result results run state test tests text time tmp todo user util utils val value values warn write file files'
  )
    .split(/\s+/)
    .filter(Boolean),
);

/** Quote-aware split of a command into argv-like segments on | ; && || (and &). */
function splitCommands(text: string): { argv: string[]; piped: boolean }[] {
  const segments: { argv: string[]; piped: boolean }[] = [];
  let piped = false;
  let cur: string[] = [];
  let tok = '';
  let has = false;
  let quote: string | null = null;
  const endTok = () => {
    if (has) cur.push(tok);
    tok = '';
    has = false;
  };
  const endSeg = () => {
    endTok();
    if (cur.length) segments.push({ argv: cur, piped });
    cur = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < text.length) {
        // A shell keeps the backslash in double quotes unless it escapes $ ` " \ or newline.
        if ('$`"\\\n'.includes(text[i + 1])) tok += text[++i];
        else tok += c;
      }
      else tok += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < text.length) {
      tok += text[++i];
      has = true;
    } else if (c === '|' || c === ';' || c === '&' || c === '\n') {
      endSeg();
      // A single | feeds the next command's stdin; || ; && \n do not.
      piped = c === '|' && text[i + 1] !== '|' && text[i - 1] !== '|';
    } else if (/\s/.test(c)) {
      endTok();
    } else {
      tok += c;
      has = true;
    }
  }
  endSeg();
  return segments;
}

const FLAGS_WITH_VALUE = new Set(['-A', '-B', '-C', '-m', '-t', '-g', '-f', '--type', '--glob', '--include', '--exclude', '--max-count']);
const GREP_COMMANDS = new Set(['grep', 'egrep', 'rg', 'ag']);

function grepPattern(argv: string[]): { pattern: string; hasPath: boolean } | null {
  let i = 0;
  if (argv[0] === 'git' && argv[1] === 'grep') i = 2;
  else if (GREP_COMMANDS.has(argv[0])) i = 1;
  else return null;
  let viaE: string | null = null;
  const positional: string[] = [];
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-e' || a === '--regexp') {
      if (viaE === null) viaE = argv[i + 1] ?? null;
      i++;
      continue;
    }
    if (a.startsWith('--regexp=')) {
      if (viaE === null) viaE = a.slice('--regexp='.length);
      continue;
    }
    if (FLAGS_WITH_VALUE.has(a)) {
      i++;
      continue;
    }
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('-') && a.length > 1) continue;
    positional.push(a);
  }
  const pattern = viaE ?? positional[0] ?? null;
  if (pattern === null) return null;
  const paths = viaE !== null ? positional.length : positional.length - 1;
  return { pattern, hasPath: paths > 0 };
}

/** Code-shaped: camelCase, PascalCase after the first letter, snake/CONSTANT, a digit, or $. */
function isCodeShaped(name: string): boolean {
  return /[_$0-9]/.test(name) || /[A-Z]/.test(name.slice(1));
}

function namesFromPattern(pattern: string): string[] {
  const out: string[] = [];
  // Regex escapes (\b, \s, \w, \() are not part of a name.
  for (const w of pattern.replace(/\\./g, ' ').match(/[A-Za-z_$][\w$]{2,}/g) ?? []) {
    if (isCodeShaped(w) && !COMMON_WORDS.has(w.toLowerCase())) out.push(w);
  }
  return out;
}

function isNativeSearchTool(toolName: string): boolean {
  const n = toolName || '';
  return /grep/i.test(n) || (/search/i.test(n) && !/web|tool|history|mcp__/i.test(n));
}

/** At most 2 candidate symbol names an agent is searching for, in order of appearance. */
export function searchNamesFromTool(toolName: string, toolInput: unknown): string[] {
  try {
    const patterns: string[] = [];
    if (isShellTool(toolName)) {
      for (const { argv, piped } of splitCommands(shellCommandText(toolInput))) {
        const p = grepPattern(argv);
        if (!p) continue;
        // `x | grep pat` with no file argument reads stdin, not the code.
        if (piped && argv[0] !== 'git' && !p.hasPath) continue;
        patterns.push(p.pattern);
      }
    } else if (isNativeSearchTool(toolName) && toolInput && typeof toolInput === 'object') {
      const i = toolInput as Record<string, unknown>;
      const p = i.pattern ?? i.query ?? i.regex;
      if (typeof p === 'string') patterns.push(p);
    }
    const names: string[] = [];
    for (const p of patterns) {
      for (const n of namesFromPattern(p)) {
        if (!names.includes(n)) names.push(n);
        if (names.length >= MAX_NAMES) return names;
      }
    }
    return names;
  } catch {
    return [];
  }
}

export function formatNameHint(name: string, entry: NameEntry): string {
  const first = entry.defs[0];
  const where = (d: NameEntry['defs'][number]) => `${d.file}:${d.line} (${d.kind})`;
  const total = entry.defs.length + entry.more;
  const tail = `More: find_symbol ${name} / origin map show ${name}.`;
  if (total > 1) {
    const shown = entry.defs.length < total ? ` (first ${entry.defs.length})` : '';
    return `Code map: \`${name}\` is defined in ${total} places${shown}: ${entry.defs.map(where).join(', ')}. ${tail}`;
  }
  const calls =
    first.callerCount > 0
      ? `Called from ${first.callerCount} ${first.callerCount === 1 ? 'file' : 'files'}: ${first.callers.join(', ')}.`
      : 'No callers found in the map.';
  return `Code map: \`${name}\` is defined in ${where(first)}. ${calls} ${tail}`;
}

const MAX_TOTAL_DEFS = 5;

/** Look each name up in the checkout's name index. [] on any miss; never throws. */
export function lookupNameHints(cwd: string, names: string[]): { name: string; text: string }[] {
  try {
    const dirs = codemapDirsNoGit(cwd);
    if (!dirs) return [];
    const hits: { name: string; text: string }[] = [];
    for (const name of names) {
      const entry = readNameEntry(dirs.local, name);
      if (entry && entry.defs.length && entry.defs.length + entry.more <= MAX_TOTAL_DEFS) hits.push({ name, text: formatNameHint(name, entry) });
    }
    return hits;
  } catch {
    return [];
  }
}

/**
 * The answers to give for this search call: names it searches for that are not
 * in `answered` yet, stopping once `answered` plus these reaches `cap`. Names
 * with no answer are left out, so a miss never uses up the cap. Pure apart from
 * reading the name index; the caller records the returned names.
 */
export function newNameHints(
  answered: ReadonlySet<string>,
  cap: number,
  toolName: string,
  toolInput: unknown,
  cwd: string,
): { name: string; text: string }[] {
  if (answered.size >= cap) return [];
  const names = searchNamesFromTool(toolName, toolInput).filter((n) => !answered.has(n));
  if (!names.length) return [];
  return lookupNameHints(cwd, names).slice(0, cap - answered.size);
}
