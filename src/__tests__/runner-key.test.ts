import { describe, it, expect, vi } from 'vitest';
import { useRunnerKey } from '../commands/runner-key.js';

// Built at run time so no secret scanner reads them as real keys.
const OLD = ['org', 'sk', 'personal'.padEnd(48, '0')].join('_');
const NEW = ['org', 'sk', 'runner'.padEnd(48, '1')].join('_');

describe('origin review runner use-runner-key', () => {
  const setup = (mint: () => Promise<any>) => {
    const saved: any[] = [];
    const lines: string[] = [];
    const deps = { machineId: 'origin-review-runners', load: () => ({ apiKey: OLD, apiUrl: 'https://getorigin.io' }), save: (c: any) => saved.push(c), mint: vi.fn(mint), log: (l: string) => lines.push(l) };
    return { deps, saved, lines };
  };

  it("swaps the box's personal key for the runner key and keeps the rest of its config", async () => {
    const { deps, saved, lines } = setup(async () => ({ apiKey: NEW, revoked: true }));
    expect(await useRunnerKey({ revokeOld: true }, deps)).toBe(0);
    expect(deps.mint).toHaveBeenCalledWith('origin-review-runners', true);
    expect(saved).toEqual([{ apiKey: NEW, apiUrl: 'https://getorigin.io' }]);
    expect(lines.join('\n')).toContain('personal key it had is deleted');
    expect(lines.join('\n')).not.toContain(NEW);
  });

  it('leaves the config alone when Origin refuses, and says why', async () => {
    const { deps, saved, lines } = setup(async () => ({ error: 'No runner of yours runs on this machine yet' }));
    expect(await useRunnerKey({}, deps)).toBe(1);
    expect(saved).toEqual([]);
    expect(lines.join('\n')).toContain('No runner of yours runs on this machine yet');
    const thrown = setup(async () => { throw new Error('This box already signs in with a runner key.'); });
    expect(await useRunnerKey({}, thrown.deps)).toBe(1);
    expect(thrown.saved).toEqual([]);
  });
});
