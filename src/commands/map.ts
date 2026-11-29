import chalk from 'chalk';
import { getWorkingGitRoot } from '../session-state.js';
import { buildCodeMap } from '../codemap/build.js';
import { overview, findSymbol, symbolContext, type CallEdge } from '../codemap/graph.js';
import { ensureDashboardMap, loadMapForAgent } from '../codemap/remote.js';
import { nodeHistory } from '../codemap/history.js';
import { uploadCodeMap, type UploadResult } from '../codemap/upload.js';
import { debugLog } from '../debug-log.js';

import { NO_MAP_LINE } from '../codemap/messages.js';
export { NO_MAP_LINE };
const LIST_CAP = 15;

/** The checkout the user is in (a linked worktree is its own root); the map is of what is on disk here. */
function repoRoot(): string | null {
  const root = getWorkingGitRoot(process.cwd());
  if (!root) console.error(chalk.red('  Not in a git repository.'));
  return root;
}

function list(label: string, items: string[]): void {
  if (items.length === 0) return;
  console.log(chalk.bold(`${label} (${items.length})`));
  for (const it of items.slice(0, LIST_CAP)) console.log(`  ${it}`);
  if (items.length > LIST_CAP) console.log(chalk.gray(`  +${items.length - LIST_CAP} more`));
}

const callOut = (e: CallEdge) => `${e.to}:${e.toSymbol}`;
const callIn = (e: CallEdge) => (e.fromSymbol ? `${e.from}:${e.fromSymbol}` : e.from);
const uniq = (xs: string[]) => [...new Set(xs)];
const oneLine = (s: string, max = 80) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function renderOverview(repoPath: string): void {
  const got = loadMapForAgent(repoPath);
  if (!got) { console.log(NO_MAP_LINE); return; }
  const map = got.map;
  if (got.source) console.log(chalk.gray(got.source.note));
  const o = overview(map, { repoPath });
  if (got.source) o.notMapped = map.snapshot.dashboard?.notMapped ?? o.notMapped;
  const langs = Object.entries(o.languages).filter(([, n]) => n > 0).map(([l, n]) => `${l} ${n}`).join(', ');
  console.log(`${o.files} files, ${o.symbols} symbols${langs ? ` (${langs})` : ''}${o.notMapped ? `, ${o.notMapped} not mapped` : ''}`);
  if (o.topDirs.length) {
    console.log(chalk.bold('\nTop directories'));
    for (const d of o.topDirs) console.log(`  ${d.dir}  ${d.files} files  ${d.symbols} symbols`);
  }
  if (o.mostImported.length) {
    console.log(chalk.bold('\nMost imported'));
    for (const m of o.mostImported) console.log(`  ${m.file}  ${m.importedBy}`);
  }
  if (o.entryPoints.length) {
    console.log(chalk.bold('\nEntry points'));
    for (const e of o.entryPoints) console.log(`  ${e}`);
  }
}

export function renderFind(repoPath: string, query: string): void {
  const got = loadMapForAgent(repoPath);
  if (!got) { console.log(NO_MAP_LINE); return; }
  const map = got.map;
  if (got.source) console.log(chalk.gray(got.source.note));
  for (const h of findSymbol(map, query)) console.log(`${h.file}:${h.startLine}  ${h.kind}  ${h.name}`);
}

/** `<file>` or `<file>:<symbol>`. A file path that itself holds a colon wins over the split. */
function parseTarget(target: string, has: (f: string) => boolean): { file: string; symbol?: string } {
  const t = target.replace(/\\/g, '/');
  if (has(t)) return { file: t };
  const i = t.lastIndexOf(':');
  if (i > 0) return { file: t.slice(0, i), symbol: t.slice(i + 1) };
  return { file: t };
}

export function renderShow(repoPath: string, target: string): void {
  const got = loadMapForAgent(repoPath);
  if (!got) { console.log(NO_MAP_LINE); return; }
  const map = got.map;
  if (got.source) console.log(chalk.gray(got.source.note));
  const parsed = parseTarget(target, (f) => !!map.facts[f]);
  const ctx = symbolContext(map, parsed);
  if (!ctx) { console.log(`Not in the code map: ${target}`); return; }
  console.log(chalk.bold(ctx.symbol ? `${ctx.file}:${ctx.symbol.name}  ${ctx.symbol.kind}  lines ${ctx.symbol.startLine}-${ctx.symbol.endLine}` : ctx.file));
  list('Imports', ctx.imports);
  list('Imported by', ctx.importedBy);
  list('Calls', uniq(ctx.calls.map(callOut)));
  list('Called by', uniq(ctx.calledBy.map(callIn)));

  const h = nodeHistory(
    repoPath,
    ctx.file,
    ctx.symbol ? { startLine: ctx.symbol.startLine, endLine: ctx.symbol.endLine } : undefined,
    ctx.symbol?.name,
  );
  console.log(chalk.bold('\nHistory'));
  if (h.writers.length === 0 && h.humanLines === 0 && h.decisions.length === 0 && h.openTodos.length === 0) {
    console.log(chalk.gray('  No recorded history.'));
    return;
  }
  for (const w of h.writers) {
    const who = `${w.agent ?? 'unknown'}${w.sessionId ? ` ${w.sessionId.slice(0, 8)}` : ''}`;
    console.log(`  ${who}  ${w.lines} lines${w.prompt ? `  ${oneLine(w.prompt)}` : ''}`);
  }
  if (h.humanLines > 0) console.log(`  human  ${h.humanLines} lines`);
  if (h.decisions.length) {
    console.log(chalk.bold('Decisions'));
    for (const d of h.decisions) console.log(`  ${oneLine(d, 160)}`);
  }
  if (h.openTodos.length) {
    console.log(chalk.bold('Open TODOs'));
    for (const t of h.openTodos) console.log(`  ${t.id}  ${oneLine(t.text, 160)}`);
  }
}

// With no local map, each first downloads the dashboard's map (cached; see codemap/remote.ts).
export async function mapOverviewCommand(): Promise<void> {
  const root = repoRoot();
  if (root) { await ensureDashboardMap(root); renderOverview(root); }
}

export async function mapFindCommand(query: string): Promise<void> {
  const root = repoRoot();
  if (root) { await ensureDashboardMap(root); renderFind(root, query); }
}

export async function mapShowCommand(target: string): Promise<void> {
  const root = repoRoot();
  if (root) { await ensureDashboardMap(root); renderShow(root, target); }
}

export async function mapBuildCommand(opts: { background?: boolean } = {}): Promise<void> {
  const root = getWorkingGitRoot(process.cwd());
  if (!root) {
    if (!opts.background) console.error(chalk.red('  Not in a git repository.'));
    return;
  }
  if (opts.background) {
    // Detached child: nothing reaches a terminal, so failures go to hooks.log (one line, no file contents).
    try {
      // Incremental: unchanged files are reused, so spawning on every hook is cheap and
      // this child is what decides whether anything actually changed.
      const built = await buildCodeMap(root);
      if (built.lockedOut) debugLog('codemap', 'build skipped: another build holds the lock');
      await uploadCodeMap(root, { onError: (e) => debugLog('codemap', `upload failed: ${(e as Error)?.message ?? String(e)}`) }); // best-effort: never throws
    } catch (e) {
      debugLog('codemap', `background build failed: ${(e as Error)?.message ?? String(e)}`);
    }
    return;
  }
  const r = await buildCodeMap(root, { log: (m) => console.log(chalk.gray(`  ${m}`)) });
  if (r.lockedOut) { console.log(chalk.yellow('  Another build is already running.')); return; }
  console.log(`parsed ${r.parsed} / reused ${r.reused} / skipped ${r.skipped}`);
  // The dashboard's Map tab shows only an uploaded map, and its empty state sends people here.
  let error: unknown = null;
  const up = await uploadCodeMap(root, { onError: (e) => { error = e; } });
  const line = buildUploadLine(up, error);
  if (line) console.log(error ? chalk.yellow(line) : line);
}

/** What `origin map build` says about the dashboard upload after a build; null when there is nothing worth saying. */
export function buildUploadLine(r: UploadResult, error: unknown): string | null {
  if (error) return `upload failed: ${(error as Error)?.message ?? String(error)}`;
  if (!r.skipped) return 'uploaded the default-branch map to Origin';
  if (r.skipped === 'unchanged') return 'Origin already has this map';
  if (r.skipped === 'not-connected') return 'not signed in, so the map stays on this machine (run: origin login)';
  return null;
}

export async function mapUploadCommand(): Promise<void> {
  const root = repoRoot();
  if (!root) return;
  let error: unknown = null;
  const r = await uploadCodeMap(root, { onError: (e) => { error = e; } });
  if (error) { console.error(chalk.red(`  Upload failed: ${(error as Error)?.message ?? error}`)); return; }
  if (r.skipped) {
    const why = { 'not-connected': 'not signed in (run: origin login)', ignored: 'this repo is ignored', 'no-default': 'no default-branch map yet (run: origin map build)', unchanged: 'already uploaded for this commit' }[r.skipped];
    console.log(`skipped: ${why}`);
    return;
  }
  console.log(`uploaded ${r.uploaded} files`);
}
