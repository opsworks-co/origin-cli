/**
 * Uploads the DEFAULT-branch code map so the dashboard can show it. Runs only in the
 * detached `map build --background` child or the manual `origin map upload`, never in a
 * hook. The server stores per-blob facts (we send only the ones it lacks) and then the
 * snapshot, which rides the last request (`final`).
 */
import fs from 'fs';
import path from 'path';
import { gitOrNull } from '../utils/exec.js';
import { isRepoIgnored } from '../ignore-repos.js';
import { isBakeoffRepo } from '../memory.js';
import { getCanonicalRepoPath, getWorkingGitRoot } from '../session-state.js';
import { codemapDirs, readFacts, readSnapshot } from './cache.js';
import { loadCodeMap, resolveImportEdges } from './graph.js';
import { MAPPED_EXTENSIONS } from './parse.js';
import { CODEMAP_SCHEMA_VERSION } from './types.js';
import type { api as realApi } from '../api.js';

const FACTS_PER_REQUEST = 2000;
/** Payload bytes per request: keeps one POST well under the server's body cap and a slow link's patience. */
export const MAX_REQUEST_FACT_BYTES = 5 * 1024 * 1024;
const SHAS_PER_MISSING = 20000;

export type UploadSkip = 'not-connected' | 'ignored' | 'no-default' | 'unchanged';
export interface UploadResult { uploaded: number; skipped: UploadSkip | null }
export interface UploadDeps {
  api?: Pick<typeof realApi, 'codemapMissing' | 'codemapUpload'>;
  isSignedIn?: () => boolean;
  /** Receives the error of a failed upload; the function itself never throws. */
  onError?: (e: unknown) => void;
}

export async function defaultSignedIn(): Promise<boolean> {
  // isConnectedMode(): a key AND not `mode: 'standalone'`. A standalone user never sends code structure anywhere.
  const { isConnectedMode } = await import('../config.js');
  const { readAuthStatus } = await import('../api.js');
  return isConnectedMode() && readAuthStatus()?.state !== 'unauthorized';
}

function uploadedPath(dir: string): string {
  return path.join(dir, 'uploaded.json');
}

const EXTS = MAPPED_EXTENSIONS.join(',');

/**
 * Already uploaded only for this commit, schema version AND set of mapped extensions: a schema bump
 * re-uploads everything, a new language re-uploads once (the server reports only the new files' facts missing).
 */
function alreadyUploaded(dir: string, commitSha: string): boolean {
  try {
    const u = JSON.parse(fs.readFileSync(uploadedPath(dir), 'utf-8'));
    return u?.commitSha === commitSha && u?.schemaVersion === CODEMAP_SCHEMA_VERSION && u?.exts === EXTS;
  } catch { return false; }
}

/** Split into requests of at most `maxCount` facts and `maxBytes` of payload (one oversized fact goes alone). Always at least one (empty) chunk. */
export function chunkFacts<T extends { payload: string }>(facts: T[], maxCount = FACTS_PER_REQUEST, maxBytes = MAX_REQUEST_FACT_BYTES): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const f of facts) {
    const n = Buffer.byteLength(f.payload);
    if (cur.length > 0 && (cur.length >= maxCount || bytes + n > maxBytes)) { out.push(cur); cur = []; bytes = 0; }
    cur.push(f);
    bytes += n;
  }
  out.push(cur);
  return out;
}

/** How the server finds the repo, as Origin Why does it: the remote plus the canonical (main-checkout) root. */
export function repoIdentity(repoPath: string): { remote: string; root: string } {
  const work = getWorkingGitRoot(repoPath) ?? repoPath;
  const root = getCanonicalRepoPath(work);
  return { remote: gitOrNull(['remote', 'get-url', 'origin'], { cwd: root }) || '', root };
}

export async function uploadCodeMap(repoPath: string, deps: UploadDeps = {}): Promise<UploadResult> {
  try {
    const signedIn = deps.isSignedIn ? deps.isSignedIn() : await defaultSignedIn();
    if (!signedIn) return { uploaded: 0, skipped: 'not-connected' };
    if (isRepoIgnored(repoPath) || isBakeoffRepo(repoPath)) return { uploaded: 0, skipped: 'ignored' };

    const dirs = codemapDirs(repoPath);
    const dir = dirs.shared;
    const snap = readSnapshot(dirs, 'default');
    if (!snap || !snap.commitSha || !snap.branch) return { uploaded: 0, skipped: 'no-default' };
    if (alreadyUploaded(dir, snap.commitSha)) return { uploaded: 0, skipped: 'unchanged' };
    const map = loadCodeMap(repoPath, 'default');
    if (!map) return { uploaded: 0, skipped: 'no-default' };

    const api = deps.api ?? (await import('../api.js')).api;
    const { remote, root } = repoIdentity(repoPath);

    const blobs = [...new Set(Object.values(snap.files))];
    const missing: string[] = [];
    for (let i = 0; i < blobs.length; i += SHAS_PER_MISSING) {
      const r = await api.codemapMissing({ remote, path: root, blobShas: blobs.slice(i, i + SHAS_PER_MISSING), schemaVersion: CODEMAP_SCHEMA_VERSION });
      missing.push(...(r?.missing ?? []));
    }

    // Imports only: the dashboard draws nothing from call edges, and they were most of the payload.
    const edges = { imports: resolveImportEdges(map) };
    const toSend: { blobSha: string; schemaVersion: number; payload: string }[] = [];
    for (const blobSha of new Set(missing)) {
      const f = readFacts(dir, blobSha);
      if (f) toSend.push({ blobSha, schemaVersion: CODEMAP_SCHEMA_VERSION, payload: JSON.stringify(f) });
    }

    // Never point the server's snapshot at a blob it has no facts for: keep a path only when its blob is
    // already there (not missing) or was read and is sent now; unreadable ones count as not mapped.
    const missingSet = new Set(missing);
    const sentSet = new Set(toSend.map((f) => f.blobSha));
    const files: Record<string, string> = {};
    let dropped = 0;
    for (const [rel, blob] of Object.entries(snap.files)) {
      if (!missingSet.has(blob) || sentSet.has(blob)) files[rel] = blob;
      else dropped++;
    }
    const base = { remote, path: root, branch: snap.branch, commitSha: snap.commitSha, files, notMapped: snap.notMapped.length + dropped };
    const chunks = chunkFacts(toSend);
    for (let c = 0; c < chunks.length; c++) {
      const last = c === chunks.length - 1;
      await api.codemapUpload({ ...base, facts: chunks[c], ...(last ? { edges, final: true } : {}) });
    }
    // Only now: a failure above leaves this unwritten, so the next run retries (cheap, `missing` skips what landed).
    try {
      fs.writeFileSync(uploadedPath(dir), JSON.stringify({ commitSha: snap.commitSha, schemaVersion: CODEMAP_SCHEMA_VERSION, exts: EXTS, at: Date.now() }), { mode: 0o600 });
    } catch { /* best effort */ }
    return { uploaded: toSend.length, skipped: null };
  } catch (e) {
    try { deps.onError?.(e); } catch { /* ignore */ }
    return { uploaded: 0, skipped: null };
  }
}
