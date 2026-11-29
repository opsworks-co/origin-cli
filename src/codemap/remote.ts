/**
 * The dashboard's map, for a checkout that has no local one (a fresh clone, another machine, a
 * sandbox before its first build). The default-branch map a teammate's CLI uploaded is downloaded
 * once into the local cache as the `remote` snapshot (facts land in the shared facts/ dir, keyed by
 * blob sha like every other fact, so only blobs this machine lacks are fetched) and refreshed at most
 * once an hour. The MCP tools and `origin map` read it only while there is no worktree map; a local
 * build always wins. Never runs in a hook: it is network.
 */
import { isRepoIgnored } from '../ignore-repos.js';
import { isBakeoffRepo } from '../memory.js';
import { codemapDirs, isSkipped, readFacts, readSnapshot, writeFacts, writeSnapshot, type Snapshot } from './cache.js';
import { loadCodeMap, type CodeMap } from './graph.js';
import { resolveDefaultBranch } from './git-files.js';
import { CODEMAP_SCHEMA_VERSION, type FileFacts } from './types.js';
import { defaultSignedIn, repoIdentity } from './upload.js';
import type { api as realApi } from '../api.js';

/** A downloaded map younger than this is used as is. */
export const REFRESH_MS = 60 * 60_000;
/** After a failed or empty download, this process waits this long before asking again. */
export const RETRY_MS = 5 * 60_000;
const SHAS_PER_REQUEST = 1000;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface DashboardSource {
  kind: 'dashboard';
  branch: string | null;
  commitSha: string | null;
  uploadedAt: string;
  note: string;
}

export interface RemoteDeps {
  api?: Pick<typeof realApi, 'codemapSnapshot' | 'codemapFacts'>;
  isSignedIn?: () => boolean;
  now?: () => number;
  onError?: (e: unknown) => void;
}

const lastMiss = new Map<string, number>();

/** Test hook: forget failed attempts. */
export function resetRemoteBackoff(): void {
  lastMiss.clear();
}

function hasLocalMap(repoPath: string): boolean {
  return !!readSnapshot(codemapDirs(repoPath), 'worktree');
}

/**
 * Make sure a checkout with no local map has the dashboard's map cached, downloading it when absent
 * or older than REFRESH_MS. A no-op when a local map exists. Never throws; a failure keeps any older
 * download in place. Returns whether a usable dashboard map is cached afterwards.
 */
export async function ensureDashboardMap(repoPath: string, deps: RemoteDeps = {}): Promise<boolean> {
  try {
    if (hasLocalMap(repoPath)) return false;
    const now = (deps.now ?? Date.now)();
    const dirs = codemapDirs(repoPath);
    const cached = readSnapshot(dirs, 'remote');
    if (cached?.dashboard && now - cached.dashboard.fetchedAt < REFRESH_MS) return true;
    const missAt = lastMiss.get(dirs.shared);
    if (missAt !== undefined && now - missAt < RETRY_MS) return !!cached;

    const signedIn = deps.isSignedIn ? deps.isSignedIn() : await defaultSignedIn();
    if (!signedIn || isRepoIgnored(repoPath) || isBakeoffRepo(repoPath)) return !!cached;
    const ok = await download(repoPath, deps, now);
    if (!ok) lastMiss.set(dirs.shared, now);
    return ok || !!cached;
  } catch (e) {
    try { deps.onError?.(e); } catch { /* ignore */ }
    try { lastMiss.set(codemapDirs(repoPath).shared, (deps.now ?? Date.now)()); } catch { /* ignore */ }
    try { return !!readSnapshot(codemapDirs(repoPath), 'remote'); } catch { return false; }
  }
}

async function download(repoPath: string, deps: RemoteDeps, now: number): Promise<boolean> {
  const api = deps.api ?? (await import('../api.js')).api;
  const { remote, root } = repoIdentity(repoPath);
  const branch = resolveDefaultBranch(repoPath)?.name;
  const r = await api.codemapSnapshot({ remote, path: root, ...(branch ? { branch } : {}) });
  const snap = r?.snapshot;
  if (!snap || !snap.files || typeof snap.files !== 'object') return false;

  // Server data names cache files: keep only well-formed blob shas.
  const files: Record<string, string> = {};
  for (const [rel, sha] of Object.entries(snap.files)) {
    if (typeof sha === 'string' && SHA_RE.test(sha) && rel && !rel.startsWith('/') && !rel.split('/').includes('..')) files[rel] = sha;
  }
  const dirs = codemapDirs(repoPath);
  const need = [...new Set(Object.values(files))].filter((sha) => !readFacts(dirs.shared, sha) && !isSkipped(dirs.shared, sha));
  for (let i = 0; i < need.length; i += SHAS_PER_REQUEST) {
    const res = await api.codemapFacts({ remote, path: root, blobShas: need.slice(i, i + SHAS_PER_REQUEST) });
    for (const f of res?.facts ?? []) {
      if (!f || typeof f.blobSha !== 'string' || !SHA_RE.test(f.blobSha) || f.schemaVersion !== CODEMAP_SCHEMA_VERSION) continue;
      try {
        const facts = JSON.parse(f.payload) as FileFacts;
        if (facts && facts.v === CODEMAP_SCHEMA_VERSION && Array.isArray(facts.symbols)) writeFacts(dirs.shared, f.blobSha, facts);
      } catch { /* unreadable: that file stays unmapped */ }
    }
  }
  const out: Snapshot = {
    v: CODEMAP_SCHEMA_VERSION,
    commitSha: snap.commitSha ?? null,
    branch: snap.branch ?? null,
    builtAt: String(snap.createdAt ?? new Date(now).toISOString()),
    files,
    notMapped: [],
    dashboard: { snapshotId: String(snap.id), uploadedAt: String(snap.createdAt ?? ''), fetchedAt: now, notMapped: Number(snap.notMapped) || 0 },
  };
  writeSnapshot(dirs, 'remote', out);
  return true;
}

/**
 * The map the agent tools answer from: this checkout's own map, else the cached dashboard map (with
 * where it came from). Cache only: call ensureDashboardMap first to download.
 */
export function loadMapForAgent(repoPath: string): { map: CodeMap; source: DashboardSource | null } | null {
  const local = loadCodeMap(repoPath, 'worktree');
  if (local) return { map: local, source: null };
  const map = loadCodeMap(repoPath, 'remote');
  if (!map) return null;
  const s = map.snapshot;
  const at = s.commitSha ? ` @ ${s.commitSha.slice(0, 7)}` : '';
  return {
    map,
    source: {
      kind: 'dashboard',
      branch: s.branch,
      commitSha: s.commitSha,
      uploadedAt: s.dashboard?.uploadedAt ?? s.builtAt,
      note: `No local code map in this checkout yet, so this answer comes from the dashboard's map of ${s.branch ?? 'the default branch'}${at}. Files you changed or added since then are not in it. Run origin map build for a map of your checkout.`,
    },
  };
}
