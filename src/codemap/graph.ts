/**
 * Read model for the code map: cross-file import and call edges resolved at
 * read time from cached per-file facts, plus overview / find / context queries.
 * Deterministic, no LLM. An unresolved name never gets an edge (we do not
 * guess across the repo).
 */
import fs from 'fs';
import path from 'path';
import { codemapDirs, readFacts, readSnapshot, type Snapshot, type SnapshotName } from './cache.js';
import type { CodeSymbol, FileFacts, Lang, SymbolKind } from './types.js';

export interface CodeMap {
  snapshot: Snapshot;
  facts: Record<string, FileFacts>;
  /** go.mod directory (repo-relative, '' for the root) → module path. Without it Go has no cross-package edges. */
  goModules?: Record<string, string>;
}
export interface ImportEdge { from: string; to: string }
export interface CallEdge { from: string; fromSymbol?: string; to: string; toSymbol: string }

export interface CodeMapOverview {
  files: number;
  symbols: number;
  languages: Record<Lang, number>;
  notMapped: number;
  topDirs: { dir: string; files: number; symbols: number }[];
  mostImported: { file: string; importedBy: number }[];
  entryPoints: string[];
}
export interface SymbolHit {
  file: string; name: string; kind: SymbolKind; startLine: number; endLine: number; exported: boolean;
}
export interface SymbolContext {
  file: string;
  symbol?: CodeSymbol;
  imports: string[];
  importedBy: string[];
  calls: CallEdge[];
  calledBy: CallEdge[];
}

const posix = path.posix;
const JS_EXTS = ['.ts', '.tsx', '.js', '.jsx'];

export function loadCodeMap(repoPath: string, which: SnapshotName): CodeMap | null {
  const dirs = codemapDirs(repoPath);
  const dir = dirs.shared;
  const snapshot = readSnapshot(dirs, which);
  if (!snapshot) return null;
  const facts: Record<string, FileFacts> = {};
  for (const [rel, hash] of Object.entries(snapshot.files)) {
    const f = readFacts(dir, hash);
    if (f) facts[rel] = f;
  }
  return { snapshot, facts, goModules: readGoModules(repoPath, snapshot) };
}

/** Module paths from the go.mod files the snapshot lists (read from the checkout on disk). */
function readGoModules(repoPath: string, snapshot: Snapshot): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of snapshot.notMapped) {
    if (posix.basename(f) !== 'go.mod') continue;
    try {
      const text = fs.readFileSync(path.join(repoPath, ...f.split('/')), 'utf-8');
      const m = /^\s*module\s+("?)([^\s"]+)\1/m.exec(text);
      if (m) out[posix.dirname(f) === '.' ? '' : posix.dirname(f)] = m[2];
    } catch { /* go.mod not readable: no Go edges for it */ }
  }
  return out;
}

/** Candidate repo-relative paths for a TS/JS relative specifier, in priority order. */
function jsCandidates(from: string, spec: string): string[] {
  if (!spec.startsWith('.')) return [];
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const out = [base];
  const swap = /\.(m|c)?jsx?$/.exec(base);
  if (swap) {
    const stem = base.slice(0, -swap[0].length);
    out.push(`${stem}.ts`, `${stem}.tsx`);
  }
  for (const e of JS_EXTS) out.push(base + e);
  for (const e of JS_EXTS) out.push(`${base}/index${e}`);
  return out;
}

function pyCandidates(from: string, spec: string, names: string[]): string[] {
  const dots = /^\.*/.exec(spec)![0].length;
  const rest = spec.slice(dots).replace(/\./g, '/');
  let base: string;
  if (dots > 0) {
    let dir = posix.dirname(from);
    for (let i = 1; i < dots; i++) dir = posix.dirname(dir);
    base = rest ? posix.join(dir, rest) : dir;
  } else {
    base = rest;
  }
  if (base === '.') base = '';
  const out: string[] = [];
  if (base) out.push(`${base}.py`, `${base}/__init__.py`);
  else if (dots > 0) out.push('__init__.py');
  // `from X import n`: n may itself be a submodule or subpackage.
  for (const n of names) {
    if (n === 'default') continue;
    const sub = base ? `${base}/${n}` : n;
    out.push(`${sub}.py`, `${sub}/__init__.py`);
  }
  return out;
}

/** Candidate repo-relative paths for a Markdown link: the path itself, or a folder's README / index. */
function mdCandidates(from: string, spec: string): string[] {
  const joined = spec.startsWith('/') ? spec.replace(/^\/+/, '') : posix.join(posix.dirname(from), spec);
  const base = posix.normalize(joined || '.').replace(/\/+$/, '');
  if (base === '..' || base.startsWith('../')) return []; // outside the repo
  const dir = base === '.' || base === '' ? '' : `${base}/`;
  return [...(dir ? [base] : []), `${dir}README.md`, `${dir}readme.md`, `${dir}index.md`];
}

/** Index of directories that contain .go files → their files. */
function goDirs(files: string[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const f of files) {
    if (!f.endsWith('.go')) continue;
    const d = posix.dirname(f);
    (m.get(d) ?? m.set(d, []).get(d)!).push(f);
  }
  return m;
}

interface Resolver { goSiblings(from: string): string[]; resolve(from: string, spec: string, names: string[]): string[] }

function makeResolver(map: CodeMap): Resolver {
  const has = (p: string) => Object.prototype.hasOwnProperty.call(map.facts, p);
  const dirs = goDirs(Object.keys(map.facts).sort());
  const mods = Object.entries(map.goModules ?? {}).sort((a, b) => b[1].length - a[1].length);
  const isTest = (f: string) => f.endsWith('_test.go');
  /** Files of the repo package a Go import path names, or [] for stdlib / foreign modules. */
  const goTargets = (from: string, spec: string): string[] => {
    for (const [modDir, mod] of mods) {
      if (spec !== mod && !spec.startsWith(`${mod}/`)) continue;
      const sub = spec.slice(mod.length + 1);
      const dir = posix.normalize(posix.join(modDir || '.', sub || '.'));
      return (dirs.get(dir === '.' ? '.' : dir) ?? []).filter((f) => isTest(from) || !isTest(f));
    }
    return [];
  };
  return {
    goSiblings(from) {
      return (dirs.get(posix.dirname(from)) ?? []).filter((f) => f !== from && (isTest(from) || !isTest(f)));
    },
    resolve(from, spec, names) {
      const lang = map.facts[from]?.lang;
      if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
        const hit = jsCandidates(from, spec).find(has);
        return hit ? [hit] : [];
      }
      if (lang === 'python') {
        return [...new Set(pyCandidates(from, spec, names).filter(has))];
      }
      if (lang === 'go') {
        return goTargets(from, spec);
      }
      if (lang === 'markdown') {
        const hit = mdCandidates(from, spec).find(has);
        return hit ? [hit] : [];
      }
      return [];
    },
  };
}

export function resolveImportEdges(map: CodeMap): ImportEdge[] {
  const r = makeResolver(map);
  const edges: ImportEdge[] = [];
  const seen = new Set<string>();
  for (const from of Object.keys(map.facts).sort()) {
    for (const imp of map.facts[from].imports) {
      for (const to of r.resolve(from, imp.specifier, imp.names)) {
        if (to === from) continue;
        const key = `${from}\0${to}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ from, to });
      }
    }
  }
  return edges;
}

export function resolveCallEdges(map: CodeMap, imports: ImportEdge[]): CallEdge[] {
  const r = makeResolver(map);
  const allowed = new Set(imports.map((e) => `${e.from}\0${e.to}`));
  const defines = (file: string, name: string) => map.facts[file]?.symbols.some((s) => s.name === name) ?? false;
  const edges: CallEdge[] = [];
  const seen = new Set<string>();
  const push = (e: CallEdge) => {
    const key = `${e.from}\0${e.fromSymbol ?? ''}\0${e.to}\0${e.toSymbol}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push(e);
  };
  for (const from of Object.keys(map.facts).sort()) {
    const f = map.facts[from];
    for (const call of f.calls) {
      const base = { from, ...(call.inSymbol ? { fromSymbol: call.inSymbol } : {}) };
      if (defines(from, call.callee)) {
        push({ ...base, to: from, toSymbol: call.callee });
        continue;
      }
      if (f.lang === 'go') {
        // Same package = other .go files in the same directory; link only if exactly one defines it.
        const owners = r.goSiblings(from).filter((t) => defines(t, call.callee));
        if (owners.length === 1) {
          push({ ...base, to: owners[0], toSymbol: call.callee });
          continue;
        }
      }
      // Names the file imports explicitly; the target must define that name.
      let linked = false;
      for (const imp of f.imports) {
        if (!imp.names.includes(call.callee)) continue;
        for (const to of r.resolve(from, imp.specifier, imp.names)) {
          if (to === from || !allowed.has(`${from}\0${to}`) || !defines(to, call.callee)) continue;
          push({ ...base, to, toSymbol: call.callee });
          linked = true;
        }
      }
      if (linked) continue;
      // Namespace / package imports (names []): `pkg.F()` records callee `F`. Link only when
      // exactly one imported file defines it.
      const owners = new Set<string>();
      for (const imp of f.imports) {
        if (imp.names.length) continue;
        for (const to of r.resolve(from, imp.specifier, imp.names)) {
          if (to !== from && allowed.has(`${from}\0${to}`) && defines(to, call.callee)) owners.add(to);
        }
      }
      if (owners.size === 1) push({ ...base, to: [...owners][0], toSymbol: call.callee });
    }
  }
  return edges;
}

const LANGS: Lang[] = ['typescript', 'tsx', 'javascript', 'python', 'go', 'markdown'];

function packageEntryTargets(map: CodeMap, repoPath: string): string[] {
  const out: string[] = [];
  for (const pj of map.snapshot.notMapped) {
    if (posix.basename(pj) !== 'package.json') continue;
    let pkg: { bin?: unknown; main?: unknown };
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(repoPath, ...pj.split('/')), 'utf-8'));
    } catch {
      continue;
    }
    const raw: string[] = [];
    if (typeof pkg.main === 'string') raw.push(pkg.main);
    if (typeof pkg.bin === 'string') raw.push(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === 'object') {
      for (const v of Object.values(pkg.bin as Record<string, unknown>)) if (typeof v === 'string') raw.push(v);
    }
    for (const t of raw) {
      const rel = posix.normalize(posix.join(posix.dirname(pj), t.replace(/\\/g, '/')));
      const cands = new Set<string>([rel]);
      const stem = rel.replace(/\.(m|c)?jsx?$/, '');
      for (const base of [rel, stem]) {
        for (const e of ['', ...JS_EXTS]) cands.add(base + e);
      }
      for (const c of [...cands]) {
        const m = /(^|\/)(dist|build|lib)\//.exec(c);
        if (m) cands.add(c.replace(m[0], `${m[1]}src/`));
      }
      const hit = [...cands].find((c) => Object.prototype.hasOwnProperty.call(map.facts, c));
      if (hit) out.push(hit);
    }
  }
  return out;
}

export function overview(map: CodeMap, opts: { repoPath?: string } = {}): CodeMapOverview {
  const paths = Object.keys(map.facts).sort();
  const languages = Object.fromEntries(LANGS.map((l) => [l, 0])) as Record<Lang, number>;
  const dirs = new Map<string, { files: number; symbols: number }>();
  let symbols = 0;
  for (const p of paths) {
    const f = map.facts[p];
    languages[f.lang] = (languages[f.lang] ?? 0) + 1;
    // Docs count as files of their language, but headings are not symbols and a docs folder is not a top code dir.
    if (f.lang === 'markdown') continue;
    symbols += f.symbols.length;
    const dir = posix.dirname(p);
    const d = dirs.get(dir) ?? { files: 0, symbols: 0 };
    d.files++;
    d.symbols += f.symbols.length;
    dirs.set(dir, d);
  }
  const importedBy = new Map<string, number>();
  for (const e of resolveImportEdges(map)) {
    if (map.facts[e.from].lang === 'markdown') continue; // a doc linking to a file is not code depending on it
    importedBy.set(e.to, (importedBy.get(e.to) ?? 0) + 1);
  }
  const topDirs = [...dirs.entries()]
    .map(([dir, v]) => ({ dir, ...v }))
    .sort((a, b) => b.files - a.files || (a.dir < b.dir ? -1 : 1))
    .slice(0, 10);
  const mostImported = [...importedBy.entries()]
    .map(([file, n]) => ({ file, importedBy: n }))
    .sort((a, b) => b.importedBy - a.importedBy || (a.file < b.file ? -1 : 1))
    .slice(0, 10);
  const entryPoints = paths
    .filter((p) => !importedBy.has(p) && map.facts[p].symbols.some((s) => s.exported))
    .slice(0, 10);
  if (opts.repoPath) {
    for (const t of packageEntryTargets(map, opts.repoPath)) if (!entryPoints.includes(t)) entryPoints.push(t);
  }
  return { files: paths.length, symbols, languages, notMapped: map.snapshot.notMapped.length, topDirs, mostImported, entryPoints };
}

export function findSymbol(map: CodeMap, query: string, limit = 20): SymbolHit[] {
  const q = query.toLowerCase();
  if (!q) return [];
  const hits: SymbolHit[] = [];
  for (const [file, f] of Object.entries(map.facts)) {
    for (const s of f.symbols) {
      if (!s.name.toLowerCase().includes(q)) continue;
      hits.push({ file, name: s.name, kind: s.kind, startLine: s.startLine, endLine: s.endLine, exported: s.exported });
    }
  }
  const exact = (h: SymbolHit) => (h.name.toLowerCase() === q ? 0 : 1);
  hits.sort((a, b) =>
    exact(a) - exact(b) ||
    Number(b.exported) - Number(a.exported) ||
    a.file.length - b.file.length ||
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
    a.startLine - b.startLine);
  return hits.slice(0, limit);
}

export function symbolContext(map: CodeMap, target: { file: string; symbol?: string }): SymbolContext | null {
  const f = map.facts[target.file];
  if (!f) return null;
  let symbol: CodeSymbol | undefined;
  if (target.symbol !== undefined) {
    symbol = f.symbols.find((s) => s.name === target.symbol);
    if (!symbol) return null;
  }
  const importEdges = resolveImportEdges(map);
  const callEdges = resolveCallEdges(map, importEdges);
  return {
    file: target.file,
    ...(symbol ? { symbol } : {}),
    imports: importEdges.filter((e) => e.from === target.file).map((e) => e.to),
    importedBy: importEdges.filter((e) => e.to === target.file).map((e) => e.from),
    calls: callEdges.filter((e) => e.from === target.file && (!symbol || e.fromSymbol === symbol.name)),
    calledBy: callEdges.filter((e) => e.to === target.file && (!symbol || e.toSymbol === symbol.name)),
  };
}
