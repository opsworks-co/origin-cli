import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FileFacts, CodeSymbol, CodeImport, CodeCall, Lang } from '../codemap/types.js';
import { CODEMAP_SCHEMA_VERSION } from '../codemap/types.js';
import { codemapDirs, writeFacts, writeSnapshot } from '../codemap/cache.js';
import {
  loadCodeMap, resolveImportEdges, resolveCallEdges, overview, findSymbol, symbolContext,
  type CodeMap,
} from '../codemap/graph.js';

function sym(name: string, exported = true, over: Partial<CodeSymbol> = {}): CodeSymbol {
  return { name, kind: 'function', startLine: 1, endLine: 3, exported, ...over };
}
function facts(lang: Lang, o: { symbols?: CodeSymbol[]; imports?: CodeImport[]; calls?: CodeCall[] } = {}): FileFacts {
  return { v: CODEMAP_SCHEMA_VERSION, lang, symbols: o.symbols ?? [], imports: o.imports ?? [], calls: o.calls ?? [], partial: false, lineCount: 10 };
}
function mk(files: Record<string, FileFacts>, notMapped: string[] = [], goModules?: Record<string, string>): CodeMap {
  const hashes: Record<string, string> = {};
  for (const k of Object.keys(files)) hashes[k] = 'h' + k;
  return { snapshot: { v: CODEMAP_SCHEMA_VERSION, commitSha: null, branch: null, builtAt: '', files: hashes, notMapped }, facts: files, ...(goModules ? { goModules } : {}) };
}
const imp = (specifier: string, names: string[] = []): CodeImport => ({ specifier, names, line: 1 });

describe('resolveImportEdges', () => {
  it('maps ./z.js to z.ts and ./dir to dir/index.ts', () => {
    const m = mk({
      'src/a.ts': facts('typescript', { imports: [imp('./z.js'), imp('./dir')] }),
      'src/z.ts': facts('typescript'),
      'src/dir/index.ts': facts('typescript'),
    });
    expect(resolveImportEdges(m)).toEqual([
      { from: 'src/a.ts', to: 'src/z.ts' },
      { from: 'src/a.ts', to: 'src/dir/index.ts' },
    ]);
  });
  it('resolves parent-relative and extensionless specifiers', () => {
    const m = mk({
      'src/a/b.ts': facts('typescript', { imports: [imp('../c')] }),
      'src/c.tsx': facts('tsx'),
    });
    expect(resolveImportEdges(m)).toEqual([{ from: 'src/a/b.ts', to: 'src/c.tsx' }]);
  });
  it('resolves python relative and absolute modules', () => {
    const m = mk({
      'pkg/main.py': facts('python', { imports: [imp('.util', ['f']), imp('pkg.mod', ['g'])] }),
      'pkg/util.py': facts('python'),
      'pkg/mod/__init__.py': facts('python'),
    });
    expect(resolveImportEdges(m)).toEqual([
      { from: 'pkg/main.py', to: 'pkg/util.py' },
      { from: 'pkg/main.py', to: 'pkg/mod/__init__.py' },
    ]);
  });
  it('links a go import under the go.mod module to every .go file in the directory', () => {
    const m = mk({
      'cmd/main.go': facts('go', { imports: [imp('github.com/acme/app/internal/store')] }),
      'internal/store/a.go': facts('go'),
      'internal/store/b.go': facts('go'),
      'internal/store/b_test.go': facts('go'),
      'internal/other/c.go': facts('go'),
    }, [], { '': 'github.com/acme/app' });
    expect(resolveImportEdges(m)).toEqual([
      { from: 'cmd/main.go', to: 'internal/store/a.go' },
      { from: 'cmd/main.go', to: 'internal/store/b.go' },
    ]);
  });
  it('does not link stdlib, foreign modules with the same suffix, or anything without a go.mod', () => {
    const files = {
      'cmd/main.go': facts('go', { imports: [imp('net/http'), imp('github.com/foo/bar/utils')] }),
      'http/h.go': facts('go'),
      'utils/u.go': facts('go'),
    };
    expect(resolveImportEdges(mk(files, [], { '': 'github.com/acme/app' }))).toEqual([]);
    expect(resolveImportEdges(mk(files))).toEqual([]);
  });
  it('maps go imports relative to a nested go.mod directory', () => {
    const m = mk({
      'svc/main.go': facts('go', { imports: [imp('example.com/svc/pkg')] }),
      'svc/pkg/p.go': facts('go'),
    }, [], { svc: 'example.com/svc' });
    expect(resolveImportEdges(m)).toEqual([{ from: 'svc/main.go', to: 'svc/pkg/p.go' }]);
  });
  it('resolves python `from . import x`, several names, and absolute `from pkg import mod`', () => {
    const m = mk({
      'pkg/main.py': facts('python', { imports: [imp('.', ['util']), imp('.', ['a', 'b'])] }),
      'pkg/util.py': facts('python'),
      'pkg/a.py': facts('python'),
      'pkg/b/__init__.py': facts('python'),
      'app.py': facts('python', { imports: [imp('pkg', ['util'])] }),
    });
    expect(resolveImportEdges(m)).toEqual([
      { from: 'app.py', to: 'pkg/util.py' },
      { from: 'pkg/main.py', to: 'pkg/util.py' },
      { from: 'pkg/main.py', to: 'pkg/a.py' },
      { from: 'pkg/main.py', to: 'pkg/b/__init__.py' },
    ]);
  });
  it('gives no edge for bare packages', () => {
    const m = mk({ 'a.ts': facts('typescript', { imports: [imp('react'), imp('node:fs')] }), 'react.ts': facts('typescript') });
    expect(resolveImportEdges(m)).toEqual([]);
  });
});

describe('resolveCallEdges', () => {
  it('links a call to an imported name through its import edge', () => {
    const m = mk({
      'a.ts': facts('typescript', {
        symbols: [sym('run')],
        imports: [imp('./b', ['helper'])],
        calls: [{ callee: 'helper', line: 2, inSymbol: 'run' }],
      }),
      'b.ts': facts('typescript', { symbols: [sym('helper')] }),
      'c.ts': facts('typescript', { symbols: [sym('helper')] }),
    });
    expect(resolveCallEdges(m, resolveImportEdges(m))).toEqual([
      { from: 'a.ts', fromSymbol: 'run', to: 'b.ts', toSymbol: 'helper' },
    ]);
  });
  it('links to a same-file symbol first', () => {
    const m = mk({
      'a.ts': facts('typescript', { symbols: [sym('x'), sym('y')], calls: [{ callee: 'x', line: 5, inSymbol: 'y' }] }),
    });
    expect(resolveCallEdges(m, [])).toEqual([{ from: 'a.ts', fromSymbol: 'y', to: 'a.ts', toSymbol: 'x' }]);
  });
  it('makes no edge for a name defined only in two unimported files', () => {
    const m = mk({
      'a.ts': facts('typescript', { calls: [{ callee: 'dup', line: 1 }] }),
      'b.ts': facts('typescript', { symbols: [sym('dup')] }),
      'c.ts': facts('typescript', { symbols: [sym('dup')] }),
    });
    expect(resolveCallEdges(m, resolveImportEdges(m))).toEqual([]);
  });
  it('links go pkg.Func through the package import, and skips it when two packages define it', () => {
    const goMods = { '': 'ex.com/app' };
    const m = mk({
      'main.go': facts('go', { imports: [imp('ex.com/app/store')], calls: [{ callee: 'Get', line: 3, inSymbol: 'main' }] }),
      'store/s.go': facts('go', { symbols: [sym('Get')] }),
    }, [], goMods);
    expect(resolveCallEdges(m, resolveImportEdges(m))).toEqual([
      { from: 'main.go', fromSymbol: 'main', to: 'store/s.go', toSymbol: 'Get' },
    ]);
    const amb = mk({
      'main.go': facts('go', { imports: [imp('ex.com/app/a'), imp('ex.com/app/b')], calls: [{ callee: 'Get', line: 3 }] }),
      'a/a.go': facts('go', { symbols: [sym('Get')] }),
      'b/b.go': facts('go', { symbols: [sym('Get')] }),
    }, [], goMods);
    expect(resolveCallEdges(amb, resolveImportEdges(amb))).toEqual([]);
  });
  it('links python `import a.b` + `a.b.f()` to a/b.py', () => {
    const m = mk({
      'main.py': facts('python', { imports: [imp('a.b')], calls: [{ callee: 'f', line: 2 }] }),
      'a/b.py': facts('python', { symbols: [sym('f')] }),
    });
    expect(resolveCallEdges(m, resolveImportEdges(m))).toEqual([{ from: 'main.py', to: 'a/b.py', toSymbol: 'f' }]);
  });
  it('links a go call to the one sibling file in the same package', () => {
    const m = mk({
      'p/a.go': facts('go', { calls: [{ callee: 'helper', line: 1, inSymbol: 'Run' }, { callee: 'twice', line: 2 }] }),
      'p/b.go': facts('go', { symbols: [sym('helper', false), sym('twice', false)] }),
      'p/c.go': facts('go', { symbols: [sym('twice', false)] }),
      'q/d.go': facts('go', { symbols: [sym('helper', false)] }),
    });
    expect(resolveCallEdges(m, [])).toEqual([{ from: 'p/a.go', fromSymbol: 'Run', to: 'p/b.go', toSymbol: 'helper' }]);
  });
  it('makes no edge when the imported target does not define the name', () => {
    const m = mk({
      'a.ts': facts('typescript', { imports: [imp('./b', ['nope'])], calls: [{ callee: 'nope', line: 1 }] }),
      'b.ts': facts('typescript', { symbols: [sym('other')] }),
    });
    expect(resolveCallEdges(m, resolveImportEdges(m))).toEqual([]);
  });
});

describe('findSymbol', () => {
  it('puts the exact exported match first, then exported, then shorter path', () => {
    const m = mk({
      'z/long/path/a.ts': facts('typescript', { symbols: [sym('get', false)] }),
      'a.ts': facts('typescript', { symbols: [sym('getAll'), sym('get')] }),
      'b.ts': facts('typescript', { symbols: [sym('forget')] }),
    });
    const hits = findSymbol(m, 'GET');
    expect(hits.map((h) => `${h.file}:${h.name}`)).toEqual([
      'a.ts:get', 'z/long/path/a.ts:get', 'a.ts:getAll', 'b.ts:forget',
    ]);
    expect(findSymbol(m, 'get', 2)).toHaveLength(2);
  });
});

describe('overview', () => {
  it('excludes imported files from entry points and counts languages', () => {
    const m = mk({
      'src/main.ts': facts('typescript', { symbols: [sym('main')], imports: [imp('./lib')] }),
      'src/lib.ts': facts('typescript', { symbols: [sym('lib')] }),
      'src/empty.ts': facts('typescript'),
      'tool.py': facts('python', { symbols: [sym('go')] }),
    }, ['README.md']);
    const o = overview(m);
    expect(o.files).toBe(4);
    expect(o.symbols).toBe(3);
    expect(o.languages.typescript).toBe(3);
    expect(o.languages.python).toBe(1);
    expect(o.languages.go).toBe(0);
    expect(o.notMapped).toBe(1);
    expect(o.entryPoints).toEqual(['src/main.ts', 'tool.py']);
    expect(o.mostImported).toEqual([{ file: 'src/lib.ts', importedBy: 1 }]);
    expect(o.topDirs[0]).toEqual({ dir: 'src', files: 3, symbols: 2 });
  });
  it('adds package.json bin/main targets that map to a file', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-graph-pkg-'));
    try {
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ bin: { x: './dist/cli.js' }, main: 'src/index.ts' }));
      const m = mk({
        'src/cli.ts': facts('typescript', { symbols: [sym('c')] }),
        'src/index.ts': facts('typescript', { symbols: [sym('i')] }),
        'src/used.ts': facts('typescript', { symbols: [sym('u')] }),
        'src/user.ts': facts('typescript', { imports: [imp('./used'), imp('./cli'), imp('./index')] }),
      }, ['package.json']);
      expect(overview(m, { repoPath: repo }).entryPoints).toEqual(['src/index.ts', 'src/cli.ts']);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('symbolContext', () => {
  const m = mk({
    'a.ts': facts('typescript', {
      symbols: [sym('run'), sym('other')],
      imports: [imp('./b', ['helper'])],
      calls: [{ callee: 'helper', line: 2, inSymbol: 'run' }],
    }),
    'b.ts': facts('typescript', { symbols: [sym('helper')] }),
  });
  it('reports imports, importers, calls and callers', () => {
    const a = symbolContext(m, { file: 'a.ts' })!;
    expect(a.imports).toEqual(['b.ts']);
    expect(a.calls).toHaveLength(1);
    const b = symbolContext(m, { file: 'b.ts', symbol: 'helper' })!;
    expect(b.importedBy).toEqual(['a.ts']);
    expect(b.calledBy).toEqual([{ from: 'a.ts', fromSymbol: 'run', to: 'b.ts', toSymbol: 'helper' }]);
    expect(b.symbol?.name).toBe('helper');
    expect(symbolContext(m, { file: 'a.ts', symbol: 'other' })!.calls).toEqual([]);
  });
  it('returns null for an unknown file or symbol', () => {
    expect(symbolContext(m, { file: 'nope.ts' })).toBeNull();
    expect(symbolContext(m, { file: 'a.ts', symbol: 'nope' })).toBeNull();
  });
});

describe('loadCodeMap', () => {
  let home: string;
  let prevHome: string | undefined;
  let prevProfile: string | undefined;
  let repo: string;
  beforeEach(() => {
    prevHome = process.env.HOME;
    prevProfile = process.env.USERPROFILE;
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-graph-home-')));
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'origin-graph-repo-')));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  it('returns null without a snapshot and omits files whose facts are missing', () => {
    expect(loadCodeMap(repo, 'worktree')).toBeNull();
    const dirs = codemapDirs(repo);
    writeFacts(dirs.shared, 'h1', facts('typescript', { symbols: [sym('a')] }));
    writeSnapshot(dirs, 'worktree', {
      v: CODEMAP_SCHEMA_VERSION, commitSha: null, branch: null, builtAt: '',
      files: { 'a.ts': 'h1', 'big.ts': 'h2' }, notMapped: [],
    });
    const map = loadCodeMap(repo, 'worktree')!;
    expect(Object.keys(map.facts)).toEqual(['a.ts']);
    expect(loadCodeMap(repo, 'default')).toBeNull();
  });
});

describe('Markdown links', () => {
  const md = (...specs: string[]) => facts('markdown', { imports: specs.map((s) => imp(s)) });
  it('resolve relative, root-relative and folder links to mapped files; never outside the repo', () => {
    const m = mk({
      'README.md': md('docs/guide.md', '/src/a.ts', 'docs', '../elsewhere.md', 'img/x.png'),
      'docs/guide.md': md('../README.md', './'),
      'docs/README.md': facts('markdown'),
      'src/a.ts': facts('typescript'),
    });
    expect(resolveImportEdges(m)).toEqual([
      { from: 'README.md', to: 'docs/guide.md' },
      { from: 'README.md', to: 'src/a.ts' },
      { from: 'README.md', to: 'docs/README.md' },
      { from: 'docs/guide.md', to: 'README.md' },
      { from: 'docs/guide.md', to: 'docs/README.md' },
    ]);
  });

  it('the overview counts docs as files but not as symbols, top dirs or importers', () => {
    const heading = sym('Intro', false, { kind: 'heading' });
    const m = mk({
      'docs/a.md': facts('markdown', { symbols: [heading], imports: [imp('../src/b.ts')] }),
      'docs/c.md': facts('markdown', { symbols: [heading], imports: [imp('../src/b.ts')] }),
      'src/b.ts': facts('typescript', { symbols: [sym('b')] }),
    });
    const ov = overview(m);
    expect(ov.files).toBe(3);
    expect(ov.symbols).toBe(1);
    expect(ov.languages.markdown).toBe(2);
    expect(ov.topDirs.map((d) => d.dir)).toEqual(['src']);
    expect(ov.mostImported).toEqual([]);
    expect(ov.entryPoints).toEqual(['src/b.ts']);
  });
});
