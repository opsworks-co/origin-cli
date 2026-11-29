/**
 * Name index: for each symbol name, where it is defined and which files call it.
 * Sharded by first character so a hook can answer "where is X" by reading one
 * small file, with no git and no full-map load.
 */
import fs from 'fs';
import path from 'path';
import { writeAtomic } from './cache.js';
import { resolveCallEdges, resolveImportEdges, type CodeMap } from './graph.js';
import { CODEMAP_SCHEMA_VERSION, type SymbolKind } from './types.js';

export interface NameDef {
  file: string;
  line: number;
  kind: SymbolKind;
  exported: boolean;
  /** At most 3 calling files, shortest path first, never the defining file. */
  callers: string[];
  callerCount: number;
}
export interface NameEntry {
  /** At most 3, ordered like findSymbol: exported first, then shorter path, path, line. */
  defs: NameDef[];
  /** Definitions dropped from `defs`. */
  more: number;
}

const MAX_DEFS = 3;
const MAX_CALLERS = 3;

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function nameShard(name: string): string {
  const c = name[0]?.toLowerCase() ?? '';
  return /^[a-z0-9]$/.test(c) ? c : '_';
}

const TEST_PATH = /(__tests__|\.test\.|\.spec\.|\/test\/|\/tests\/)/;
const isTestPath = (f: string): boolean => TEST_PATH.test(f);

export function buildNameIndex(map: CodeMap): Map<string, Record<string, NameEntry>> {
  // "<file>\0<symbol>" → files calling it
  const callersOf = new Map<string, Set<string>>();
  for (const e of resolveCallEdges(map, resolveImportEdges(map))) {
    const key = `${e.to}\0${e.toSymbol}`;
    let set = callersOf.get(key);
    if (!set) callersOf.set(key, (set = new Set()));
    set.add(e.from);
  }

  const byName = new Map<string, NameDef[]>();
  for (const [file, f] of Object.entries(map.facts)) {
    for (const s of f.symbols) {
      if (s.kind === 'heading') continue;
      const all = [...(callersOf.get(`${file}\0${s.name}`) ?? [])].filter((c) => c !== file);
      all.sort((a, b) => a.length - b.length || cmp(a, b));
      const def: NameDef = { file, line: s.startLine, kind: s.kind, exported: s.exported, callers: all.slice(0, MAX_CALLERS), callerCount: all.length };
      const list = byName.get(s.name);
      if (list) list.push(def); else byName.set(s.name, [def]);
    }
  }

  const index = new Map<string, Record<string, NameEntry>>();
  for (const [name, defs] of byName) {
    defs.sort((a, b) =>
      Number(b.exported) - Number(a.exported) ||
      Number(isTestPath(a.file)) - Number(isTestPath(b.file)) ||
      a.file.length - b.file.length ||
      cmp(a.file, b.file) ||
      a.line - b.line);
    const shard = nameShard(name);
    let names = index.get(shard);
    if (!names) index.set(shard, (names = Object.create(null) as Record<string, NameEntry>));
    names[name] = { defs: defs.slice(0, MAX_DEFS), more: Math.max(0, defs.length - MAX_DEFS) };
  }
  return index;
}

export function writeNameIndex(localDir: string, index: Map<string, Record<string, NameEntry>>): void {
  const dir = path.join(localDir, 'names');
  for (const [shard, names] of index) {
    writeAtomic(path.join(dir, `${shard}.json`), JSON.stringify({ v: CODEMAP_SCHEMA_VERSION, names }));
  }
  let existing: string[] = [];
  try { existing = fs.readdirSync(dir); } catch { /* nothing yet */ }
  for (const f of existing) {
    if (!f.endsWith('.json') || index.has(f.slice(0, -'.json'.length))) continue;
    try { fs.unlinkSync(path.join(dir, f)); } catch { /* already gone */ }
  }
}

export function readNameEntry(localDir: string, name: string): NameEntry | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(localDir, 'names', `${nameShard(name)}.json`), 'utf-8')) as { v?: number; names?: Record<string, NameEntry> };
    if (raw?.v !== CODEMAP_SCHEMA_VERSION || !raw.names || !Object.hasOwn(raw.names, name)) return null;
    return raw.names[name];
  } catch {
    return null;
  }
}
