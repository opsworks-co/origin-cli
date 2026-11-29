/**
 * Parse one source file into FileFacts (symbols, imports, calls) with
 * tree-sitter compiled to WASM — no native build, so it runs on Windows too.
 * Deterministic: no LLM, no I/O beyond loading the grammar bytes once.
 */
import fs from 'fs';
import { createRequire } from 'module';
import type { Language, Node, Parser as TSParser, Query } from '@vscode/tree-sitter-wasm';
import { QUERIES } from './languages.js';
import { parseMarkdown } from './markdown.js';
import {
  CODEMAP_SCHEMA_VERSION,
  type CodeCall,
  type CodeImport,
  type CodeSymbol,
  type FileFacts,
  type Lang,
  type SymbolKind,
} from './types.js';

const require = createRequire(import.meta.url);
type TSModule = typeof import('@vscode/tree-sitter-wasm');

const MAX_BYTES = 500 * 1024;
const MAX_LINE_CHARS = 2000;
const GENERATED_PATH = /(^|\/)(dist|build|vendor|node_modules)\//;
const MINIFIED_PATH = /\.min\.(js|css)$/;

const EXT_LANG: Record<string, Lang> = {
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'tsx',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.go': 'go',
  '.md': 'markdown',
  '.markdown': 'markdown',
};

/** Every extension the map reads, sorted. Part of the upload marker, so adding one re-sends an unchanged commit. */
export const MAPPED_EXTENSIONS: readonly string[] = Object.keys(EXT_LANG).sort();

export function langForPath(relPath: string): Lang | null {
  const base = relPath.slice(relPath.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot < 0) return null;
  return EXT_LANG[base.slice(dot).toLowerCase()] ?? null;
}

interface Loaded {
  parser: TSParser;
  language: Language;
  symbols: Query;
  imports: Query;
  calls: Query;
}

let initPromise: Promise<void> | null = null;
const loaded = new Map<Lang, Loaded>();
type GrammarLang = keyof typeof QUERIES;

/** Load the runtime and every grammar once. Idempotent; concurrent calls share one load. */
export function initParser(): Promise<void> {
  initPromise ??= doInit().catch((e) => {
    initPromise = null; // let a later call retry
    throw e;
  });
  return initPromise;
}

/** Drop the runtime and every loaded grammar so the next initParser() starts clean (a WASM trap can leave the module unusable). */
export function resetParser(): void {
  for (const l of loaded.values()) {
    try { l.parser.delete(); } catch { /* the module may already be broken */ }
  }
  loaded.clear();
  initPromise = null;
}

async function doInit(): Promise<void> {
  const mod = require('@vscode/tree-sitter-wasm') as TSModule;
  const runtimeWasm = require.resolve('@vscode/tree-sitter-wasm/wasm/tree-sitter.wasm');
  await mod.Parser.init({ locateFile: () => runtimeWasm });
  for (const lang of Object.keys(QUERIES) as GrammarLang[]) {
    const bytes = fs.readFileSync(require.resolve(`@vscode/tree-sitter-wasm/wasm/tree-sitter-${lang}.wasm`));
    const language = await mod.Language.load(bytes);
    const parser = new mod.Parser();
    parser.setLanguage(language);
    const q = QUERIES[lang];
    loaded.set(lang, {
      parser,
      language,
      symbols: new mod.Query(language, q.symbols),
      imports: new mod.Query(language, q.imports),
      calls: new mod.Query(language, q.calls),
    });
  }
}

/** Generated, vendored or minified path: never mapped, decided without reading the file. */
export function isExcludedPath(relPath: string): boolean {
  return GENERATED_PATH.test(relPath) || MINIFIED_PATH.test(relPath);
}

function shouldSkip(relPath: string, content: string, lang: Lang): boolean {
  if (isExcludedPath(relPath)) return true;
  if (Buffer.byteLength(content, 'utf8') > MAX_BYTES) return true;
  // Long lines mark minified code; in Markdown they are just unwrapped paragraphs and tables.
  if (lang === 'markdown') return false;
  let lineStart = 0;
  while (lineStart <= content.length) {
    let nl = content.indexOf('\n', lineStart);
    if (nl < 0) nl = content.length;
    if (nl - lineStart > MAX_LINE_CHARS) return true;
    lineStart = nl + 1;
  }
  return false;
}

/** Facts for one file, or null when the language is unmapped or the file is skipped. */
export async function parseFile(relPath: string, content: string): Promise<FileFacts | null> {
  const lang = langForPath(relPath);
  if (!lang || shouldSkip(relPath, content, lang)) return null;
  const lineCount = content === '' ? 0 : content.split('\n').length;
  if (lang === 'markdown') {
    const { symbols, imports } = parseMarkdown(content);
    return { v: CODEMAP_SCHEMA_VERSION, lang, symbols, imports, calls: [], partial: false, lineCount };
  }
  await initParser();
  const l = loaded.get(lang)!;
  const tree = l.parser.parse(content);
  if (!tree) return null;
  try {
    const root = tree.rootNode;
    const symbols = extractSymbols(lang, l, root);
    return {
      v: CODEMAP_SCHEMA_VERSION,
      lang,
      symbols: symbols.map((s) => s.symbol),
      imports: extractImports(lang, l, root),
      calls: extractCalls(l, root, symbols),
      partial: root.hasError,
      lineCount,
    };
  } finally {
    tree.delete();
  }
}

interface Found {
  symbol: CodeSymbol;
  start: number;
  end: number;
}

function line(n: Node): number {
  return n.startPosition.row + 1;
}

function unquote(text: string): string {
  return text.length >= 2 ? text.slice(1, -1) : text;
}

/** Climb out of wrappers that don't change what the definition is. */
function outer(node: Node, wrappers: string[]): Node {
  let n = node;
  while (n.parent && wrappers.includes(n.parent.type)) n = n.parent;
  return n;
}

function extractSymbols(lang: Lang, l: Loaded, root: Node): Found[] {
  const out: Found[] = [];
  for (const m of l.symbols.matches(root)) {
    const def = m.captures.find((c) => c.name.startsWith('def.'));
    const name = m.captures.find((c) => c.name === 'name');
    if (!def || !name) continue;
    const info =
      lang === 'python' ? pythonInfo(def.node, def.name)
      : lang === 'go' ? goInfo(def.node, def.name)
      : jsInfo(def.node, def.name);
    if (!info) continue;
    out.push({
      symbol: {
        name: name.node.text,
        kind: info.kind,
        startLine: line(def.node),
        endLine: def.node.endPosition.row + 1,
        exported: info.exported(name.node.text),
        ...(info.parent ? { parent: info.parent } : {}),
      },
      start: def.node.startIndex,
      end: def.node.endIndex,
    });
  }
  return out.sort((a, b) => a.start - b.start || b.end - a.end);
}

interface DefInfo {
  kind: SymbolKind;
  parent?: string;
  exported: (name: string) => boolean;
}

const no = () => false;

function jsInfo(def: Node, capture: string): DefInfo | null {
  const kind = capture.slice('def.'.length) as SymbolKind;
  if (kind === 'method') {
    // object-literal methods have no class_body parent — not a class member
    const body = def.parent;
    if (body?.type !== 'class_body') return null;
    const parent = body.parent?.childForFieldName('name')?.text;
    return { kind, ...(parent ? { parent } : {}), exported: no };
  }
  let top = def;
  if (kind === 'const') {
    // only module-level declarations: variable_declarator < lexical/variable_declaration < program|export_statement
    const decl = def.parent;
    if (!decl || (decl.type !== 'lexical_declaration' && decl.type !== 'variable_declaration')) return null;
    top = decl;
  }
  const holder = top.parent;
  if (!holder) return null;
  if (kind === 'const' && holder.type !== 'program' && holder.type !== 'export_statement') return null;
  const exported = holder.type === 'export_statement';
  return { kind, exported: () => exported };
}

function pythonInfo(def: Node, capture: string): DefInfo | null {
  const kind = capture.slice('def.'.length) as SymbolKind;
  const holder = outer(def, ['decorated_definition']).parent;
  const publicName = (n: string) => !n.startsWith('_');
  if (holder?.type === 'block' && holder.parent?.type === 'class_definition') {
    if (kind === 'class') return { kind, exported: () => false };
    const parent = holder.parent.childForFieldName('name')?.text;
    return { kind: 'method', ...(parent ? { parent } : {}), exported: no };
  }
  // module-level names are the public surface; nested ones are not
  return { kind, exported: holder?.type === 'module' ? publicName : no };
}

function goInfo(def: Node, capture: string): DefInfo | null {
  let kind = capture.slice('def.'.length) as SymbolKind;
  const upper = (n: string) => /^\p{Lu}/u.test(n);
  if (kind === 'const') {
    // module-level const/var only
    const decl = def.parent?.type === 'var_spec_list' ? def.parent.parent : def.parent;
    if (!decl || decl.parent?.type !== 'source_file') return null;
  }
  if (def.type === 'type_spec' && def.childForFieldName('type')?.type === 'interface_type') kind = 'interface';
  if (kind === 'method') {
    const recv = def.childForFieldName('receiver');
    const parent = recv?.descendantsOfType('type_identifier')[0]?.text;
    return { kind, ...(parent ? { parent } : {}), exported: upper };
  }
  return { kind, exported: upper };
}

function extractImports(lang: Lang, l: Loaded, root: Node): CodeImport[] {
  const out: CodeImport[] = [];
  for (const m of l.imports.matches(root)) {
    const node = m.captures.find((c) => c.name === 'import')?.node;
    if (!node) continue;
    const source = m.captures.find((c) => c.name === 'source')?.node;
    if (lang === 'python') out.push(...pythonImports(node));
    else if (lang === 'go') {
      if (source) out.push({ specifier: unquote(source.text), names: [], line: line(node) });
    } else if (source) {
      out.push({ specifier: unquote(source.text), names: jsImportNames(node), line: line(node) });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

function jsImportNames(stmt: Node): string[] {
  const names: string[] = [];
  for (const child of stmt.namedChildren) {
    if (!child) continue;
    if (child.type === 'import_clause') {
      for (const part of child.namedChildren) {
        if (!part) continue;
        if (part.type === 'identifier') names.push('default');
        else if (part.type === 'named_imports') names.push(...specifierNames(part, 'import_specifier'));
        // namespace_import: no names
      }
    } else if (child.type === 'export_clause') {
      names.push(...specifierNames(child, 'export_specifier'));
    }
  }
  return names;
}

function specifierNames(clause: Node, type: string): string[] {
  const names: string[] = [];
  for (const spec of clause.namedChildren) {
    const n = spec?.type === type ? spec.childForFieldName('name') : null;
    if (n) names.push(n.text);
  }
  return names;
}

function pythonImports(stmt: Node): CodeImport[] {
  const ln = line(stmt);
  const entries = stmt.childrenForFieldName('name').filter((n): n is Node => !!n);
  const entryName = (n: Node) => (n.type === 'aliased_import' ? n.childForFieldName('name')?.text : n.text) ?? n.text;
  if (stmt.type === 'import_from_statement') {
    const spec = stmt.childForFieldName('module_name')?.text;
    return spec ? [{ specifier: spec, names: entries.map(entryName), line: ln }] : [];
  }
  return entries.map((e) => ({ specifier: entryName(e), names: [], line: ln }));
}

function extractCalls(l: Loaded, root: Node, symbols: Found[]): CodeCall[] {
  const out: (CodeCall & { at: number })[] = [];
  for (const m of l.calls.matches(root)) {
    const callee = m.captures.find((c) => c.name === 'callee')?.node;
    if (!callee) continue;
    const at = callee.startIndex;
    let inner: Found | undefined;
    for (const s of symbols) {
      if (s.start <= at && at < s.end && (!inner || s.end - s.start <= inner.end - inner.start)) inner = s;
    }
    out.push({
      callee: callee.text,
      line: line(callee),
      ...(inner ? { inSymbol: inner.symbol.name } : {}),
      at,
    });
  }
  return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...call }) => call);
}
