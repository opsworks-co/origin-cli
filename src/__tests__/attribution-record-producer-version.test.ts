/**
 * OR-57 D1: the note already records which CLI wrote it — the canonical
 * record's `producer: { name: 'origin-cli', version }`. Readers (the API,
 * the RhodeCode integration) use that version to tell a commit-level note
 * from an old CLI apart from one a current CLI could not prove ranges for.
 *
 * Pins both writer paths — the session-capture record (commit- and
 * line-level) and the inferred backfill record — and that every place that
 * builds one passes this package's own version, not a constant.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildAttributionRecordForCommit, buildInferredAttributionRecord } from '../attribution-note.js';
import { validateFull } from '../attribution-record.js';
import { cliVersion } from '../cli-version.js';

const srcDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgVersion = JSON.parse(fs.readFileSync(path.join(srcDir, '..', 'package.json'), 'utf-8')).version;
const OPTS = { recordedAt: new Date('2026-11-18T12:00:00Z'), producerVersion: cliVersion() };
const sha = 'a'.repeat(40);
const source = (over: Record<string, unknown> = {}) => ({ sessionId: 'sess-1', agentId: 'claude-code', ...over }) as any;

describe('producer.version is the CLI that wrote the note', () => {
  it('cliVersion() is the package version', () => {
    expect(cliVersion()).toBe(pkgVersion);
  });

  it('a commit-level session record', () => {
    const built = buildAttributionRecordForCommit(sha, source(), OPTS);
    expect(built.record?.attribution_level).toBe('commit');
    expect(built.record?.producer).toEqual({ name: 'origin-cli', version: pkgVersion });
    expect(validateFull(built.record).ok).toBe(true);
  });

  it('a line-level session record', () => {
    const built = buildAttributionRecordForCommit(sha, source({
      lineClaims: { [sha]: { status: 'proven', files: [{ path: 'a.ts', ranges: [{ start_line: 1, end_line: 2 }] }] } },
    }), OPTS);
    expect(built.record?.attribution_level).toBe('line');
    expect(built.record?.producer).toEqual({ name: 'origin-cli', version: pkgVersion });
  });

  it('an inferred (backfill) record', () => {
    const built = buildInferredAttributionRecord(sha, 'claude-code', OPTS);
    expect(built.record?.producer).toEqual({ name: 'origin-cli', version: pkgVersion });
    expect(validateFull(built.record).ok).toBe(true);
  });

  it('every caller that sets producerVersion takes it from cliVersion()', () => {
    // The places a producer version originates; a forwarder (`opts.producerVersion`,
    // `input.producerVersion`) only passes one of these along.
    const origins: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '__tests__') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts')) {
          for (const line of fs.readFileSync(p, 'utf-8').split('\n')) {
            const m = /producerVersion(?:\s*:|\s*=)\s*([^,}\n;]+)/.exec(line);
            if (!m || /^\s*string\b/.test(m[1]) || /^\s*(opts|input)\.producerVersion\b/.test(m[1])) continue;
            origins.push(`${path.relative(srcDir, p)}: ${m[1].trim()}`);
          }
        }
      }
    };
    walk(srcDir);
    expect(origins.length).toBeGreaterThan(0);
    for (const o of origins) expect(o).toMatch(/cliVersion\(\)/);
  });
});
