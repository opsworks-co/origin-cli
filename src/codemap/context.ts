/**
 * What agents get from the code map: a small cache-only summary for session
 * start, and the three MCP tool handlers as plain functions (server.ts only
 * dispatches). Nothing here parses or builds; with no snapshot the summary is
 * null and each tool returns the no-map error instead of throwing.
 */
import { NO_MAP_LINE } from './messages.js';
import { codemapDirsNoGit, readSnapshot, readSummary } from './cache.js';
import { findSymbol, overview, symbolContext, type CodeMapOverview, type SymbolContext, type SymbolHit } from './graph.js';
import { loadMapForAgent, type DashboardSource } from './remote.js';
import { nodeHistory, type NodeHistory } from './history.js';

const MAX_LINES = 40;
const MAX_BYTES = 2048;
const POINTER = 'Where is X / who calls X: find_symbol X (MCP) or origin map find X — callers via get_symbol_context.';

export type CodeMapToolResult<T> = T | { error: string };

function render(ov: CodeMapOverview, n: { dirs: number; imported: number; entries: number }): string {
  const langs = Object.entries(ov.languages)
    .filter(([, c]) => c > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([l, c]) => `${l} ${c}`)
    .join(', ');
  const lines = [
    'Code map (worktree snapshot, local):',
    `${ov.files} files, ${ov.symbols} symbols; languages: ${langs || 'none'}`,
  ];
  const dirs = ov.topDirs.slice(0, n.dirs);
  if (dirs.length) {
    lines.push('Top dirs:');
    for (const d of dirs) lines.push(`  ${d.dir} (${d.files} files)`);
  }
  const imported = ov.mostImported.slice(0, n.imported);
  if (imported.length) {
    lines.push('Most imported:');
    for (const m of imported) lines.push(`  ${m.file} (${m.importedBy})`);
  }
  const entries = ov.entryPoints.slice(0, n.entries);
  if (entries.length) lines.push(`Entry points: ${entries.join(', ')}`);
  lines.push(POINTER);
  return lines.join('\n');
}

const fits = (s: string) => s.split('\n').length <= MAX_LINES && Buffer.byteLength(s) <= MAX_BYTES;

/** Cache-only: reads the worktree snapshot and facts, never builds. Null when there is no map. */
export function buildCodeMapContext(repoPath: string): string | null {
  // One file read: the overview precomputed at build time. Never loads facts.
  const dirs = codemapDirsNoGit(repoPath); // session start: no git
  if (!dirs) return null;
  const ov = readSummary<CodeMapOverview>(dirs.local)?.overview;
  if (!ov) {
    // No local map yet, but an earlier tool call downloaded the dashboard's: say the tools still answer.
    const remote = readSnapshot(dirs, 'remote');
    if (!remote) return null;
    const at = remote.commitSha ? ` @ ${remote.commitSha.slice(0, 7)}` : '';
    return `Code map: none built in this checkout yet; the tools answer from the dashboard's map of ${remote.branch ?? 'the default branch'}${at}.\n${POINTER}`;
  }
  const n = { dirs: ov.topDirs.length, imported: ov.mostImported.length, entries: ov.entryPoints.length };
  let out = render(ov, n);
  // Shed topDirs first, then mostImported, then entry points.
  while (!fits(out) && n.dirs > 0) { n.dirs--; out = render(ov, n); }
  while (!fits(out) && n.imported > 0) { n.imported--; out = render(ov, n); }
  while (!fits(out) && n.entries > 0) { n.entries--; out = render(ov, n); }
  return out;
}

/** Set when the answer comes from the dashboard's map because this checkout has none (see remote.ts). */
type Sourced = { source?: DashboardSource };

export function getCodeMapTool(repoPath: string): CodeMapToolResult<CodeMapOverview & Sourced> {
  const got = loadMapForAgent(repoPath);
  if (!got) return { error: NO_MAP_LINE };
  const ov = overview(got.map, { repoPath });
  if (!got.source) return ov;
  return { ...ov, notMapped: got.map.snapshot.dashboard?.notMapped ?? ov.notMapped, source: got.source };
}

/** An array from this checkout's map; `{ source, matches }` from the dashboard's. */
export function findSymbolTool(repoPath: string, query: string, limit?: number): CodeMapToolResult<SymbolHit[] | { source: DashboardSource; matches: SymbolHit[] }> {
  const got = loadMapForAgent(repoPath);
  if (!got) return { error: NO_MAP_LINE };
  const n = Math.min(Math.max(Math.floor(Number(limit)) || 20, 1), 100);
  const hits = findSymbol(got.map, query, n);
  return got.source ? { source: got.source, matches: hits } : hits;
}

export function getSymbolContextTool(
  repoPath: string,
  args: { file: string; symbol?: string; includeHistory?: boolean },
): CodeMapToolResult<SymbolContext & { history?: NodeHistory } & Sourced> {
  const got = loadMapForAgent(repoPath);
  if (!got) return { error: NO_MAP_LINE };
  const { map, source } = got;
  const withSource = <T extends object>(r: T) => (source ? { ...r, source } : r);
  const ctx = symbolContext(map, { file: args.file, symbol: args.symbol });
  if (!ctx) {
    return map.facts[args.file] && args.symbol !== undefined
      ? { error: `Symbol ${args.symbol} not found in ${args.file}` }
      : { error: `${args.file} is not in the code map` };
  }
  if (args.includeHistory === false) return withSource(ctx);
  const range = ctx.symbol ? { startLine: ctx.symbol.startLine, endLine: ctx.symbol.endLine } : undefined;
  return withSource({ ...ctx, history: nodeHistory(repoPath, args.file, range, ctx.symbol?.name) });
}
