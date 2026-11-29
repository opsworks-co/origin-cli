import { describe, it, expect, beforeAll } from 'vitest';
import { initParser, parseFile, langForPath } from '../codemap/parse.js';

beforeAll(async () => {
  await initParser();
});

describe('langForPath', () => {
  it('maps extensions and rejects others', () => {
    expect(langForPath('src/a.ts')).toBe('typescript');
    expect(langForPath('src/a.tsx')).toBe('tsx');
    expect(langForPath('src/a.jsx')).toBe('javascript');
    expect(langForPath('src/a.mjs')).toBe('javascript');
    expect(langForPath('a/b.py')).toBe('python');
    expect(langForPath('a/b.go')).toBe('go');
    expect(langForPath('a.rb')).toBeNull();
    expect(langForPath('Makefile')).toBeNull();
  });
});

describe('parseFile', () => {
  it('extracts TypeScript symbols, imports and calls', async () => {
    const facts = await parseFile(
      'a.ts',
      "export function a() { b(); }\nclass C { m() {} }\nimport { x, y } from './z';",
    );
    expect(facts).not.toBeNull();
    expect(facts!.lang).toBe('typescript');
    expect(facts!.partial).toBe(false);
    expect(facts!.lineCount).toBe(3);
    expect(facts!.symbols).toEqual([
      { name: 'a', kind: 'function', startLine: 1, endLine: 1, exported: true },
      { name: 'C', kind: 'class', startLine: 2, endLine: 2, exported: false },
      { name: 'm', kind: 'method', startLine: 2, endLine: 2, exported: false, parent: 'C' },
    ]);
    expect(facts!.imports).toEqual([{ specifier: './z', names: ['x', 'y'], line: 3 }]);
    expect(facts!.calls).toEqual([{ callee: 'b', line: 1, inSymbol: 'a' }]);
  });

  it('handles other TS declaration kinds, member calls and import shapes', async () => {
    const facts = await parseFile(
      'k.ts',
      [
        "import * as ns from 'ns';",
        "import dflt from 'dflt';",
        "import './side';",
        "export { q as r } from './re';",
        'export interface I {}',
        'type T = number;',
        'enum E { A }',
        'export const f = () => obj.go();',
      ].join('\n'),
    );
    const byName = Object.fromEntries(facts!.symbols.map((s) => [s.name, s]));
    expect(byName.I).toMatchObject({ kind: 'interface', exported: true });
    expect(byName.T).toMatchObject({ kind: 'type', exported: false });
    expect(byName.E).toMatchObject({ kind: 'enum', exported: false });
    expect(byName.f).toMatchObject({ kind: 'const', exported: true });
    expect(facts!.imports).toEqual([
      { specifier: 'ns', names: [], line: 1 },
      { specifier: 'dflt', names: ['default'], line: 2 },
      { specifier: './side', names: [], line: 3 },
      { specifier: './re', names: ['q'], line: 4 },
    ]);
    expect(facts!.calls).toEqual([{ callee: 'go', line: 8, inSymbol: 'f' }]);
  });

  it('extracts a TSX component', async () => {
    const facts = await parseFile('App.tsx', 'export const App = () => <div/>;');
    expect(facts!.lang).toBe('tsx');
    expect(facts!.symbols).toEqual([
      { name: 'App', kind: 'const', startLine: 1, endLine: 1, exported: true },
    ]);
  });

  it('extracts JavaScript (with JSX) symbols', async () => {
    const facts = await parseFile('a.js', 'export class K { go() { run(); } }\nfunction run() {}');
    expect(facts!.lang).toBe('javascript');
    expect(facts!.symbols.map((s) => [s.name, s.kind, s.exported, s.parent])).toEqual([
      ['K', 'class', true, undefined],
      ['go', 'method', false, 'K'],
      ['run', 'function', false, undefined],
    ]);
    expect(facts!.calls).toEqual([{ callee: 'run', line: 1, inSymbol: 'go' }]);
  });

  it('extracts Python symbols, imports and calls', async () => {
    const facts = await parseFile(
      'a.py',
      'from .util import load\ndef run():\n  load()\nclass K:\n  def go(self): pass',
    );
    expect(facts!.lang).toBe('python');
    expect(facts!.symbols).toEqual([
      { name: 'run', kind: 'function', startLine: 2, endLine: 3, exported: true },
      { name: 'K', kind: 'class', startLine: 4, endLine: 5, exported: true },
      { name: 'go', kind: 'method', startLine: 5, endLine: 5, exported: false, parent: 'K' },
    ]);
    expect(facts!.imports).toEqual([{ specifier: '.util', names: ['load'], line: 1 }]);
    expect(facts!.calls).toEqual([{ callee: 'load', line: 3, inSymbol: 'run' }]);
  });

  it('marks Python underscore names as not exported', async () => {
    const facts = await parseFile('b.py', 'import os.path\ndef _hidden(): pass');
    expect(facts!.symbols[0]).toMatchObject({ name: '_hidden', exported: false });
    expect(facts!.imports).toEqual([{ specifier: 'os.path', names: [], line: 1 }]);
  });

  it('extracts Go symbols, imports and calls', async () => {
    const facts = await parseFile(
      'a.go',
      'package p\nimport "fmt"\nfunc Run() { fmt.Println() }\nfunc helper() {}',
    );
    expect(facts!.lang).toBe('go');
    expect(facts!.symbols).toEqual([
      { name: 'Run', kind: 'function', startLine: 3, endLine: 3, exported: true },
      { name: 'helper', kind: 'function', startLine: 4, endLine: 4, exported: false },
    ]);
    expect(facts!.imports).toEqual([{ specifier: 'fmt', names: [], line: 2 }]);
    expect(facts!.calls).toEqual([{ callee: 'Println', line: 3, inSymbol: 'Run' }]);
  });

  it('extracts Go methods, types and grouped imports', async () => {
    const facts = await parseFile(
      'b.go',
      'package p\nimport (\n  a "x/y"\n  "z"\n)\ntype S struct{}\ntype I interface{}\nfunc (s *S) M() {}\nconst C = 1',
    );
    const byName = Object.fromEntries(facts!.symbols.map((s) => [s.name, s]));
    expect(byName.S).toMatchObject({ kind: 'type', exported: true });
    expect(byName.I).toMatchObject({ kind: 'interface', exported: true });
    expect(byName.M).toMatchObject({ kind: 'method', parent: 'S', exported: true });
    expect(byName.C).toMatchObject({ kind: 'const', exported: true });
    expect(facts!.imports.map((i) => i.specifier)).toEqual(['x/y', 'z']);
  });

  it('returns null for unmapped languages', async () => {
    expect(await parseFile('a.rb', 'puts 1')).toBeNull();
  });

  it('skips files over 500 KB', async () => {
    const big = 'const a = 1;\n'.repeat(Math.ceil((600 * 1024) / 13));
    expect(await parseFile('big.js', big)).toBeNull();
  });

  it('skips minified files (a line over 2000 chars) and generated paths', async () => {
    expect(await parseFile('m.js', 'var a=' + '1+'.repeat(1500) + '1;')).toBeNull();
    expect(await parseFile('dist/a.js', 'function a() {}')).toBeNull();
    expect(await parseFile('pkg/node_modules/x/a.js', 'function a() {}')).toBeNull();
    expect(await parseFile('a.min.js', 'function a() {}')).toBeNull();
    expect(await parseFile('src/build/a.ts', 'function a() {}')).toBeNull();
  });

  it('flags a file with syntax errors partial and still extracts what parsed', async () => {
    const facts = await parseFile('p.ts', 'export function ok() {}\nfunction broken( {');
    expect(facts!.partial).toBe(true);
    expect(facts!.symbols.find((s) => s.name === 'ok')).toMatchObject({ kind: 'function', exported: true });
  });

  it('parses an empty file', async () => {
    const facts = await parseFile('e.ts', '');
    expect(facts).toMatchObject({ symbols: [], imports: [], calls: [], partial: false });
  });
});

describe('Markdown', () => {
  it('maps .md and .markdown', () => {
    expect(langForPath('README.md')).toBe('markdown');
    expect(langForPath('docs/Guide.MARKDOWN')).toBe('markdown');
    expect(langForPath('docs/page.mdx')).toBeNull();
  });

  it('headings are symbols spanning their section; links to repo paths are imports', async () => {
    const facts = await parseFile('docs/guide.md', [
      '---',            // 1 front matter: not read
      'title: # not a heading',
      '---',
      '# Guide',        // 4
      '',
      'See [setup](./setup.md#install) and ![shot](img/a.png "Shot").',
      '',
      '## Install `origin`', // 8
      'Run it. [site](https://example.com) [top](#guide) [mail](mailto:a@b.c)',
      '```sh',
      '# not a heading [nor](a/link.md)',
      '```',
      '',
      'Usage',          // 14 setext h2
      '-----',
      'Code span `[x](skip.md)` and [ref][r] <a href="../src/index.ts">src</a>',
      '',
      '[r]: <docs dir/>',
      '',
    ].join('\n'));
    expect(facts).not.toBeNull();
    expect(facts!.lang).toBe('markdown');
    expect(facts!.calls).toEqual([]);
    expect(facts!.lineCount).toBe(19);
    expect(facts!.symbols).toEqual([
      { name: 'Guide', kind: 'heading', startLine: 4, endLine: 18, exported: false },
      { name: 'Install origin', kind: 'heading', startLine: 8, endLine: 12, exported: false },
      { name: 'Usage', kind: 'heading', startLine: 14, endLine: 18, exported: false },
    ]);
    expect(facts!.imports).toEqual([
      { specifier: './setup.md', names: [], line: 6 },
      { specifier: 'img/a.png', names: [], line: 6 },
      { specifier: '../src/index.ts', names: [], line: 16 },
      { specifier: 'docs dir/', names: [], line: 18 },
    ]);
  });

  it('a list item or rule after a blank line is not a setext heading; closing #s and emphasis are dropped', async () => {
    const facts = await parseFile('a.md', ['- item', '---', '', '---', '### **Bold** title ##', 'text'].join('\n'));
    expect(facts!.symbols).toEqual([{ name: 'Bold title', kind: 'heading', startLine: 5, endLine: 6, exported: false }]);
  });

  it('keeps a Markdown file with long lines (unwrapped paragraphs are not minified code)', async () => {
    const facts = await parseFile('long.md', `# T\n${'word '.repeat(1000)}`);
    expect(facts!.symbols.map((s) => s.name)).toEqual(['T']);
  });
});
