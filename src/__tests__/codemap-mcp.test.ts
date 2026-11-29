import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildCodeMap } from '../codemap/build.js';
import { codemapDirs, writeSummary } from '../codemap/cache.js';
import { overview } from '../codemap/graph.js';
import type { CodeMap } from '../codemap/graph.js';
import { CODEMAP_SCHEMA_VERSION, type FileFacts } from '../codemap/types.js';
import { buildCodeMapContext, findSymbolTool, getCodeMapTool, getSymbolContextTool } from '../codemap/context.js';
import { NO_MAP_LINE } from '../commands/map.js';
import { assembleRepoContext } from '../context-injection.js';

let home: string;
let repo: string;
let prevHome: string | undefined;
let prevProfile: string | undefined;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}
function write(rel: string, content: string): void {
  const abs = path.join(repo, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

beforeEach(() => {
  prevHome = process.env.HOME;
  prevProfile = process.env.USERPROFILE;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cmmcp-home-')));
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cmmcp-repo-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  git('init', '-q');
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

describe('with no code map', () => {
  it('context is null and every tool returns the exact no-map error without throwing', () => {
    expect(buildCodeMapContext(repo)).toBeNull();
    const err = { error: 'No code map yet for this repo. Run: origin map build' };
    expect(NO_MAP_LINE).toBe(err.error);
    expect(getCodeMapTool(repo)).toEqual(err);
    expect(findSymbolTool(repo, 'x')).toEqual(err);
    expect(getSymbolContextTool(repo, { file: 'a.ts' })).toEqual(err);
  });
});

describe('buildCodeMapContext size cap', () => {
  it('stays within 2048 bytes and 40 lines for 5,000 files across 300 dirs', () => {
    const dir = codemapDirs(repo).local;
    const f: FileFacts = {
      v: CODEMAP_SCHEMA_VERSION, lang: 'typescript', partial: false, lineCount: 10,
      symbols: [{ name: 'x', kind: 'function', startLine: 1, endLine: 2, exported: true }], imports: [], calls: [],
    };
    const files: Record<string, FileFacts> = {};
    for (let i = 0; i < 5000; i++) files[`some/long/directory/name/number${i % 300}/with/deep/nesting/file${i}.ts`] = f;
    const hashes = Object.fromEntries(Object.keys(files).map((k) => [k, 'h']));
    const map: CodeMap = { snapshot: { v: CODEMAP_SCHEMA_VERSION, commitSha: null, branch: null, builtAt: '', files: hashes, notMapped: [] }, facts: files };
    writeSummary(dir, overview(map));
    const out = buildCodeMapContext(repo)!;
    expect(out).toContain('5000 files');
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(2048);
    expect(out.split('\n').length).toBeLessThanOrEqual(40);
    expect(out.trimEnd().endsWith('Where is X / who calls X: find_symbol X (MCP) or origin map find X — callers via get_symbol_context.')).toBe(true);
  });
});

describe('assembleRepoContext codemap block', () => {
  it('places the codemap right after brief', () => {
    const out = assembleRepoContext({ brief: 'BRIEF_TOKEN', codemap: 'CODEMAP_TOKEN', memory: 'MEMORY_TOKEN' })!;
    expect(out.indexOf('BRIEF_TOKEN')).toBeGreaterThanOrEqual(0);
    expect(out.indexOf('BRIEF_TOKEN')).toBeLessThan(out.indexOf('CODEMAP_TOKEN'));
    expect(out.indexOf('CODEMAP_TOKEN')).toBeLessThan(out.indexOf('MEMORY_TOKEN'));
    expect(assembleRepoContext({ codemap: null })).toBeNull();
  });
});

describe('tool handlers on a built repo', () => {
  beforeEach(async () => {
    write('src/a.ts', "import { b } from './b.js';\nexport function a() { return b(); }\n");
    write('src/b.ts', 'export function b() { return 2; }\n');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    await buildCodeMap(repo);
  });

  it('context summarizes the map', () => {
    const out = buildCodeMapContext(repo)!;
    expect(out).toContain('2 files');
    expect(out).toContain('src/b.ts');
  });
  it('context reads only the summary: works with every facts file deleted', () => {
    fs.rmSync(path.join(codemapDirs(repo).shared, 'facts'), { recursive: true, force: true });
    expect(buildCodeMapContext(repo)).toContain('2 files');
  });
  it('context is null when the summary is missing or from an older schema', () => {
    const f = path.join(codemapDirs(repo).local, 'summary.json');
    const cur = JSON.parse(fs.readFileSync(f, 'utf-8'));
    fs.writeFileSync(f, JSON.stringify({ ...cur, v: CODEMAP_SCHEMA_VERSION - 1 }));
    expect(buildCodeMapContext(repo)).toBeNull();
    fs.rmSync(f);
    expect(buildCodeMapContext(repo)).toBeNull();
  });
  it('get_code_map returns the overview', () => {
    const ov = getCodeMapTool(repo) as any;
    expect(ov.files).toBe(2);
    expect(ov.mostImported[0].file).toBe('src/b.ts');
  });
  it('find_symbol finds and clamps the limit', () => {
    const hits = findSymbolTool(repo, 'a') as any[];
    expect(hits.some((h) => h.name === 'a' && h.file === 'src/a.ts')).toBe(true);
    expect((findSymbolTool(repo, 'a', 0) as any[]).length).toBeGreaterThanOrEqual(1);
    expect((findSymbolTool(repo, 'a', 100000) as any[]).length).toBeLessThanOrEqual(100);
  });
  it('get_symbol_context returns edges, with history by default and without on request', () => {
    const r = getSymbolContextTool(repo, { file: 'src/b.ts', symbol: 'b' }) as any;
    expect(r.symbol.name).toBe('b');
    expect(r.importedBy).toEqual(['src/a.ts']);
    expect(r.history).toBeDefined();
    expect(r.history.writers).toBeDefined();
    const r2 = getSymbolContextTool(repo, { file: 'src/b.ts', includeHistory: false }) as any;
    expect(r2.history).toBeUndefined();
  });
  it('reports a missing symbol and a missing file', () => {
    expect(getSymbolContextTool(repo, { file: 'src/b.ts', symbol: 'nope' })).toEqual({ error: 'Symbol nope not found in src/b.ts' });
    expect(getSymbolContextTool(repo, { file: 'zzz.ts' })).toEqual({ error: 'zzz.ts is not in the code map' });
  });
});
