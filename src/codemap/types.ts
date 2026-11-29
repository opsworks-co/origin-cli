/**
 * Code map fact types. `FileFacts` is what the parser produces for one file;
 * the cache, cross-file graph, MCP tools and dashboard are all built on it.
 */

/** Bump when the shape or extraction rules change so cached facts are rebuilt. */
export const CODEMAP_SCHEMA_VERSION = 1;

export type Lang = 'typescript' | 'tsx' | 'javascript' | 'python' | 'go' | 'markdown';

/** `heading`: a Markdown heading; its lines are the whole section under it. */
export type SymbolKind = 'function' | 'class' | 'method' | 'interface' | 'type' | 'enum' | 'const' | 'heading';

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  exported: boolean;
  /** Enclosing class (or Go receiver type) for a method. */
  parent?: string;
}

export interface CodeImport {
  /** The module as written: './z', 'fmt', '.util'; for Markdown, the linked path ('docs/a.md', '/src'). */
  specifier: string;
  /** Imported names ('default' for a default import). [] = side-effect or namespace import. */
  names: string[];
  line: number;
}

export interface CodeCall {
  /** Bare name, or the last segment of `obj.name`. */
  callee: string;
  line: number;
  /** Innermost symbol that contains the call; absent at file top level. */
  inSymbol?: string;
}

export interface FileFacts {
  v: number;
  lang: Lang;
  symbols: CodeSymbol[];
  imports: CodeImport[];
  calls: CodeCall[];
  /** The syntax tree had errors; facts are best-effort. */
  partial: boolean;
  lineCount: number;
}
