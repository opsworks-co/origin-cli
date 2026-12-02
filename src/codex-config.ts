/**
 * Surgical helpers for Codex's `~/.codex/config.toml` trust state.
 *
 * `origin enable` pre-approves the hooks it installs by writing
 * `[hooks.state."<source>:<event>:<group>:<handler>"]` tables (each with a
 * `trusted_hash`) so Codex 0.130+ doesn't gate them behind the interactive
 * `/hooks` review. `<source>` is the absolute path of the file that declared
 * the hook — the standalone `.codex/hooks.json`, or (on Windows single-source)
 * `config.toml` itself.
 *
 * These helpers edit config.toml as TEXT rather than parse → re-serialize,
 * because a round-trip through a TOML serializer would drop the user's comments
 * and reformat unrelated tables (arrays, single-quoted strings, ordering). The
 * user's config.toml holds hand-tuned Codex state (marketplaces, plugins,
 * mcp_servers) we must not touch. The caller VERIFIES the result with a real
 * parser and restores a backup on failure.
 *
 * Why manage by KEY, not by comment-span: Codex re-serializes config.toml and
 * parks its OWN tables between Origin's last entry and the trailing
 * `# origin-trusted-hooks-end` marker. A begin→end span strip then deletes that
 * user content. And a user-trusted table OUTSIDE the block sharing a key Origin
 * writes INSIDE it is a duplicate table → "Error loading config.toml: duplicate
 * key". Removing the marker comments + the managed `hooks.state` tables by key,
 * wherever they sit, fixes both.
 */

export const TRUST_BEGIN = '# origin-trusted-hooks-begin';
export const TRUST_END = '# origin-trusted-hooks-end';
export const INLINE_BEGIN = '# origin-codex-inline-hooks-begin';
export const INLINE_END = '# origin-codex-inline-hooks-end';

/** Escape a raw key for use inside a TOML quoted key: `"..."`. */
export function escapeTomlKey(key: string): string {
  return key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const HOOK_STATE_HEADER = /^\s*\[hooks\.state\."(.*)"\]\s*$/;

/**
 * Remove a pair of Origin marker comment lines (the begin marker plus its
 * contiguous `#` comment header, and the end marker) wherever they sit, and
 * every `[hooks.state."K"]` table for which `shouldRemove(K)` is true — `K`
 * being the raw key text between the quotes as it appears in the file.
 *
 * Interleave-safe: unrelated tables, comments and other hooks.state entries are
 * preserved, and nothing is removed as a span, so content a TOML serializer
 * parked between the markers survives.
 */
function stripManaged(
  text: string,
  beginMarker: string,
  endMarker: string,
  shouldRemove: (capturedKey: string) => boolean,
): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === beginMarker) {
      i++;
      while (i < lines.length && /^\s*#/.test(lines[i])) i++;
      continue;
    }
    if (line.trim() === endMarker) {
      i++;
      continue;
    }

    const m = HOOK_STATE_HEADER.exec(line);
    if (m && shouldRemove(m[1])) {
      i++; // drop header
      while (i < lines.length) {
        const body = lines[i];
        if (body.trim() === '') break;
        if (/^\s*\[/.test(body)) break;
        if (/^\s*#/.test(body)) break;
        if (/^\s*[^=\s]+\s*=/.test(body)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }

    out.push(line);
    i++;
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * Remove Origin's trusted-hooks block: the markers plus the `hooks.state`
 * tables whose key `shouldRemove` matches. Replaces the fragile begin→end span
 * strip (which deleted Codex tables parked between the markers) and the
 * separate orphan-table strip (which only caught exact-path matches).
 */
export function stripOriginTrustTables(
  text: string,
  shouldRemove: (capturedKey: string) => boolean,
): string {
  return stripManaged(text, TRUST_BEGIN, TRUST_END, shouldRemove);
}

/**
 * Ensure the canonical `[features] hooks = true` flag is set. When BOTH the
 * canonical `hooks = true` and the legacy `codex_hooks = true` are present,
 * the legacy line is dropped — renaming it would create a second `hooks = true`
 * and brick the parse with a duplicate key.
 */
export function ensureHooksFeatureFlag(text: string): string {
  const hasLegacy = /^[ \t]*codex_hooks\s*=\s*true/im.test(text);
  const hasCanonical = /^[ \t]*hooks\s*=\s*true/im.test(text);

  let next = text;
  if (hasLegacy && hasCanonical) {
    next = next.replace(/^[ \t]*codex_hooks\s*=\s*true[^\n]*\n?/gim, '');
  } else if (hasLegacy) {
    // Rewrite `codex_hooks = true` → `hooks = true` in place (preserves
    // surrounding whitespace and any inline comment).
    next = next.replace(/^([ \t]*)codex_hooks(\s*=\s*true)/gim, '$1hooks$2');
  }
  if (!hasCanonical && !hasLegacy) {
    if (/^\[features\]\s*$/im.test(next)) {
      next = next.replace(/(^\[features\]\s*\n)/im, '$1hooks = true\n');
    } else {
      next = next.trimEnd() + (next.trim() ? '\n\n' : '') + '[features]\nhooks = true\n';
    }
  }
  return next;
}

/**
 * Remove ALL of Origin's config.toml additions, for `origin disable`: the
 * trusted-hooks markers plus every `hooks.state` table that trusts a Codex
 * `.codex/hooks.json` hook or the `config.toml` inline source, and the inline
 * `[[hooks.*]]` block. Matching by the source kind (not one absolute path)
 * means the block is cleaned regardless of whether it was installed globally,
 * per-repo, or inline — so markers are never stripped while their tables are
 * left orphaned. Unrelated hooks.state entries and all other content stay put.
 */
export function removeCodexConfigTrust(text: string): string {
  let next = stripOriginTrustTables(
    text,
    (k) => /\.codex[\\/]+hooks\.json:/.test(k) || /config\.toml:/.test(k),
  );
  // The inline block carries no stable per-table key, so remove it by markers.
  // (Windows single-source only; absent on macOS/Linux.)
  next = next.replace(
    new RegExp(`\\n?${escapeRegex(INLINE_BEGIN)}[\\s\\S]*?${escapeRegex(INLINE_END)}\\n?`, 'g'),
    '\n',
  );
  return next.replace(/\n{3,}/g, '\n\n').replace(/\s*$/, '\n');
}
