// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let Client: typeof import('../../../../../../services/sulla-workflows/src/toolClient.js').WorkflowToolClient;
beforeAll(async() => {
  vi.stubEnv('SULLA_WORKFLOW_ROLE', 'runner');
  Client = (await import('../../../../../../services/sulla-workflows/src/toolClient.js')).WorkflowToolClient;
});
afterAll(() => vi.unstubAllEnvs());

describe('workflow tool category routing', () => {
  it('routes bare memory tool names to the memory tool category', async() => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: { outcome: 'completed' } }), { status: 200 }));
    await expect(new Client('test-only-capability', fetch as unknown as typeof globalThis.fetch).call('recall_index_lookup', {})).resolves.toEqual({ outcome: 'completed' });
    expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/internal/tools/memory/recall_index_lookup');
  });
  it('routes bare notify_user to its registered notify category', async() => {
    // regression: bare notify_user went to meta/notify_user, so the gateway minted a meta/notify_user
    // capability that Desktop rejected against the registered notify/notify_user (HTTP 403).
    const paths: string[] = [];
    const request = vi.fn((url: string) => { paths.push(new URL(url).pathname); return Promise.resolve(new Response('{}')) });
    const client = new Client('test-only-capability', request as unknown as typeof globalThis.fetch);
    await client.call('notify_user', {});
    await client.call('spawn_agent', {});
    expect(paths).toEqual(['/internal/tools/notify/notify_user', '/internal/tools/meta/spawn_agent']);
  });
  // S2/S3b (#4681, #4688): the catalog's category wins over a stale explicit one (recall_index_lookup is memory/*),
  // and an unknown tool is refused before any request instead of defaulting to meta/<name>.
  it('preserves qualified names and explicit categories and refuses an unknown tool without a request', async() => {
    const paths: string[] = [];
    const request = vi.fn((url: string) => { paths.push(new URL(url).pathname); return Promise.resolve(new Response('{}')) });
    const client = new Client('test-only-capability', request as unknown as typeof globalThis.fetch);
    await client.call('observation/write_file', {});
    await client.call('check_agent_jobs', {}, 'agents');
    await client.call('recall_index_lookup', {}, 'meta');
    await expect(client.call('unknown_tool', {})).rejects.toThrow(/Unknown tool "unknown_tool"/);
    expect(paths).toEqual(['/internal/tools/observation/write_file', '/internal/tools/agents/check_agent_jobs', '/internal/tools/memory/recall_index_lookup']);
  });
  it('surfaces the validation message from a structured HTTP 400 rejection', async() => {
    const message = 'Input validation failed: missing workflow argument';
    const request = vi.fn().mockResolvedValue(Response.json({ error: { code: 'invalid_tool_input', message } }, { status: 400 }));
    await expect(new Client('test-only-capability', request as unknown as typeof globalThis.fetch).call('agents/report_progress', {})).rejects.toThrow(message);
  });

  it('forwards a requested tool to the workflow manager without a client-side declared-tool check', async() => {
    // risk: permissions — the workflow tool client must not reject a valid tool call based on node declarations.
    const fetch = vi.fn().mockResolvedValue(Response.json({ result: { outcome: 'completed' } }, { status: 200 }));
    await expect(new Client('test-only-capability', fetch as unknown as typeof globalThis.fetch).call('recall_index_lookup', {}, 'memory')).resolves.toEqual({ outcome: 'completed' });
    expect(new URL(fetch.mock.calls[0][0]).pathname).toBe('/internal/tools/memory/recall_index_lookup');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
