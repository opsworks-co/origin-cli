// MCP end_session → POST /api/mcp/session/end. The tool's `filesChanged` is a
// JSON string for agents; it used to be forwarded verbatim and the API stored
// it as [] (live session 73131932). It must reach the wire as an array, and a
// bad value must fail the call without ending the session.
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { runEndSessionTool, parseEndSessionFilesChanged } from '../mcp/session-end.js';

const { request } = vi.hoisted(() => ({
  request: vi.fn(async (_path: string, _opts?: RequestInit): Promise<unknown> => ({ ok: true })),
}));
vi.mock('../api.js', () => ({ request }));

function sentBody(): any {
  expect(request).toHaveBeenCalledTimes(1);
  const [path, opts] = request.mock.calls[0];
  expect(path).toBe('/api/mcp/session/end');
  expect(opts?.method).toBe('POST');
  return JSON.parse(String(opts?.body));
}

beforeEach(() => request.mockClear());

describe('MCP end_session filesChanged', () => {
  it('sends the JSON-string argument as an array of paths', async () => {
    const files = ['integrations/rhodecode/tests/test_prompt_web.py', 'apps/api/src/routes/mcp.ts'];
    const result = await runEndSessionTool({ sessionId: 's1', summary: 'Did the thing', filesChanged: JSON.stringify(files) });
    expect(result).toEqual({ success: true });
    const body = sentBody();
    expect(body.filesChanged).toEqual(files);
    expect(body.summary).toBe('Did the thing');
    expect(body.sessionId).toBe('s1');
  });

  it('passes an array argument through unchanged', async () => {
    await runEndSessionTool({ sessionId: 's1', summary: 'x', filesChanged: ['a.py'] });
    expect(sentBody().filesChanged).toEqual(['a.py']);
  });

  it('omits filesChanged when the agent left it out, so the server keeps its list', async () => {
    await runEndSessionTool({ sessionId: 's1', summary: 'x' });
    expect('filesChanged' in sentBody()).toBe(false);
  });

  it.each([
    ['empty string', ''],
    ['invalid JSON', '["a.py",'],
    ['JSON object', '{"a":1}'],
    ['JSON string', '"a.py"'],
    ['JSON null', 'null'],
    ['non-string entries', '["a.py", 3]'],
    ['a number', 42],
  ])('rejects %s without calling the API', async (_label, value) => {
    const result = await runEndSessionTool({ sessionId: 's1', summary: 'x', filesChanged: value });
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toMatch(/filesChanged must be a JSON array/);
    expect(request).not.toHaveBeenCalled();
  });

  it('parser: undefined and null mean "not sent"', () => {
    expect(parseEndSessionFilesChanged(undefined)).toBeUndefined();
    expect(parseEndSessionFilesChanged(null)).toBeUndefined();
    expect(parseEndSessionFilesChanged('[]')).toEqual([]);
  });
});
