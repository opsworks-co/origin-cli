/**
 * Markdown facts without a grammar (the tree-sitter WASM package ships none):
 * headings are symbols spanning their section, links to repo paths are imports.
 * Line-based and deterministic. Fenced code blocks and front matter are skipped,
 * so a `# comment` or a link inside an example is never read.
 */
import type { CodeImport, CodeSymbol } from './types.js';

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
/** A line that cannot be a setext heading's text: blank, indented code, or another block's marker. */
const NOT_PARAGRAPH = /^(\s*$| {4}|\t| {0,3}([#>|]|[-*+][ \t]|\d+[.)][ \t]|<!--|`{3}|~{3}))/;
const INLINE_TARGET = /\]\(\s*(<[^>\n]*>|[^\s)]+)/g;
const REF_DEF = /^ {0,3}\[[^\]]+\]:\s*(<[^>\n]*>|\S+)/;
const HTML_TARGET = /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi;
const CODE_SPAN = /(`+)[^`]*?\1/g;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The repo path a link points at, or null for a URL, an anchor or an empty target. */
export function linkTarget(raw: string): string | null {
  let t = raw.trim();
  if (t.startsWith('<') && t.endsWith('>')) t = t.slice(1, -1).trim();
  if (!t || t.startsWith('#') || t.startsWith('//') || SCHEME.test(t)) return null;
  t = t.replace(/[?#].*$/, '');
  try { t = decodeURIComponent(t); } catch { /* keep it as written */ }
  return t || null;
}

/** Heading text as a reader sees it: links reduced to their text, code and emphasis marks gone. */
function headingName(text: string): string {
  return text
    .replace(/[ \t]+#+[ \t]*$/, '')
    .replace(/^#+$/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseMarkdown(content: string): { symbols: CodeSymbol[]; imports: CodeImport[] } {
  const lines = content.split('\n').map((l) => l.replace(/\r$/, ''));
  // A trailing newline is not a line of its own.
  let last = lines.length;
  if (last > 0 && lines[last - 1] === '') last--;

  const heads: { name: string; level: number; line: number }[] = [];
  const imports: CodeImport[] = [];
  const seen = new Set<string>();
  const addImport = (raw: string, line: number) => {
    const spec = linkTarget(raw);
    if (!spec || seen.has(spec)) return;
    seen.add(spec);
    imports.push({ specifier: spec, names: [], line });
  };

  let i = 0;
  // Front matter: `---` on the first line up to the next `---` or `...`.
  if (lines[0] === '---') {
    const end = lines.findIndex((l, n) => n > 0 && (l === '---' || l === '...'));
    if (end > 0) i = end + 1;
  }
  let fence: { ch: string; len: number } | null = null;
  for (; i < last; i++) {
    const text = lines[i];
    const ln = i + 1;
    const f = FENCE.exec(text);
    if (fence) {
      if (f && f[1][0] === fence.ch && f[1].length >= fence.len && text.trim() === f[1]) fence = null;
      continue;
    }
    if (f) { fence = { ch: f[1][0], len: f[1].length }; continue; }

    const atx = ATX.exec(text);
    if (atx) {
      const name = headingName(atx[2] ?? '');
      if (name) heads.push({ name, level: atx[1].length, line: ln });
    } else {
      const next = i + 1 < last ? SETEXT.exec(lines[i + 1]) : null;
      if (next && !NOT_PARAGRAPH.test(text) && (i === 0 || NOT_PARAGRAPH.test(lines[i - 1]) || ATX.test(lines[i - 1]))) {
        const name = headingName(text);
        if (name) heads.push({ name, level: next[1][0] === '=' ? 1 : 2, line: ln });
      }
    }

    const scan = text.replace(CODE_SPAN, '');
    const def = REF_DEF.exec(scan);
    if (def) addImport(def[1], ln);
    for (const m of scan.matchAll(INLINE_TARGET)) addImport(m[1], ln);
    for (const m of scan.matchAll(HTML_TARGET)) addImport(m[1], ln);
  }

  // A heading's section runs to the line before the next heading at its level or above.
  const symbols: CodeSymbol[] = heads.map((h, n) => {
    let end = last;
    for (let k = n + 1; k < heads.length; k++) {
      if (heads[k].level <= h.level) { end = heads[k].line - 1; break; }
    }
    while (end > h.line && lines[end - 1].trim() === '') end--;
    return { name: h.name, kind: 'heading', startLine: h.line, endLine: end, exported: false };
  });
  return { symbols, imports };
}
