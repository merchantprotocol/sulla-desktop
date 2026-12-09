// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

let Client: typeof import('../../../../../../services/sulla-workflows/src/toolClient.js').WorkflowToolClient;
beforeAll(async() => {
  vi.stubEnv('SULLA_WORKFLOW_ROLE', 'runner');
  Client = (await import('../../../../../../services/sulla-workflows/src/toolClient.js')).WorkflowToolClient;
});
afterEach(() => vi.unstubAllGlobals());
afterAll(() => vi.unstubAllEnvs());

describe('workflow tool category routing', () => {
  it('routes bare Dreamer names to the memory tool category', async() => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: { outcome: 'completed' } }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(new Client('test-only-capability').call('dream_recent_memories', {})).resolves.toEqual({ outcome: 'completed' });
    expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/internal/tools/memory/dream_recent_memories');
  });
  it('preserves qualified names, explicit categories and the unknown-tool default', async() => {
    const paths: string[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string) => { paths.push(new URL(url).pathname); return Promise.resolve(new Response('{}')) }));
    const client = new Client('test-only-capability');
    await client.call('observation/write_file', {});
    await client.call('check_agent_jobs', {}, 'agents');
    await client.call('dream_recent_memories', {}, 'meta');
    await client.call('unknown_tool', {});
    expect(paths).toEqual(['/internal/tools/observation/write_file', '/internal/tools/agents/check_agent_jobs', '/internal/tools/meta/dream_recent_memories', '/internal/tools/meta/unknown_tool']);
  });
  it('surfaces the validation message from a structured HTTP 400 rejection', async() => {
    const message = 'Input validation failed: missing workflow argument';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 'invalid_tool_input', message } }, { status: 400 })));
    await expect(new Client('test-only-capability').call('agents/report_progress', {})).rejects.toThrow(message);
  });

  it('forwards a requested tool to the workflow manager without a client-side declared-tool check', async() => {
    // risk: permissions — the workflow tool client must not reject a valid tool call based on node declarations.
    const fetch = vi.fn().mockResolvedValue(Response.json({ result: { outcome: 'completed' } }, { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await expect(new Client('test-only-capability').call('dream_recent_memories', {}, 'memory')).resolves.toEqual({ outcome: 'completed' });
    expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/internal/tools/memory/dream_recent_memories');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
