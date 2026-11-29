/** Build-lock liveness checks, shared by the builder and by cache eviction. */
import fs from 'fs';

const LOCK_MAX_AGE_MS = 10 * 60_000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface LockBody { pid?: number; time?: number; token?: string }

export function readLock(file: string): LockBody | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as LockBody;
  } catch {
    return null;
  }
}

/** Stale = owner is dead (or the lock is unreadable), or it is old and its pid is not this process. */
export function lockIsStale(held: LockBody | null): boolean {
  if (!held || typeof held.pid !== 'number' || typeof held.time !== 'number') return true;
  if (!pidAlive(held.pid)) return true;
  return Date.now() - held.time >= LOCK_MAX_AGE_MS && held.pid !== process.pid;
}

