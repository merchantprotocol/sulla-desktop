// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCodexPendingMemoryBridge } from '../../../languagemodels/codexPendingMemoryBridge';
import type { ProviderCliBridgeLease } from '../../../../vault-broker/providerCliBridge';

vi.mock('@pkg/main/MCPServerHost', () => ({
  getMCPServerHost: () => ({ getVmReachableUrl: () => 'http://127.0.0.1' }),
}));
vi.mock('@pkg/main/deviceIdentity', () => ({ getDesktopDeviceId: async() => 'synthetic-device' }));

class LoopbackClient {
  post(url: string, token: string, body: string): Promise<Response> {
    return new Promise((resolve, reject) => {
      const request = httpRequest(url, {
        method:  'POST',
        agent:   false,
        headers: {
          authorization: `Bearer ${ token }`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      }, incoming => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value === undefined) continue;
          for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
        }
        const status = incoming.statusCode ?? 0;
        const stream = [204, 205, 304].includes(status) ? null : Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        resolve(new Response(stream, { status, headers }));
      });
      request.once('error', reject);
      request.end(body);
    });
  }
}

const leases: ProviderCliBridgeLease[] = [];
const loopback = new LoopbackClient();

afterEach(async() => {
  await Promise.all(leases.splice(0).map(lease => lease.close()));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Codex first-run pending-memory provider transport', () => {
  it('keeps pending credentials in memory while preserving provider and bridge correlation', async() => {
    // risk: credential custody and account routing — the guest gets only a bridge capability, while the in-memory token reaches only ChatGPT.
    const accessToken = 'synthetic-pending-codex-access-token';
    const chatgptAccountId = 'synthetic-chatgpt-account-123';
    const logs: string[] = [];
    const providerFetch = vi.fn(async(_url: RequestInfo | URL, _init?: RequestInit) => {
      await new Promise(resolve => setTimeout(resolve, 2));
      return new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', providerFetch);

    const lease = await createCodexPendingMemoryBridge(
      { accessToken, chatgptAccountId },
      {
        conversationId: 'synthetic-thread',
        state: { metadata: { agentId: 'synthetic-agent', orgId: 'synthetic-org' } } as any,
        logTiming: message => logs.push(message),
      },
    );
    leases.push(lease);

    expect(JSON.stringify(lease.config)).not.toContain(accessToken);
    expect(JSON.stringify(lease.config)).not.toContain(chatgptAccountId);
    expect(lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN).toBeTruthy();

    const response = await loopback.post(
      `${ lease.config.baseUrl }/responses`,
      lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN,
      JSON.stringify({ model: 'gpt-5', input: 'synthetic first-run request' }),
    );
    expect(response.status).toBe(200);
    await response.text();

    expect(providerFetch).toHaveBeenCalledTimes(1);
    const [url, init] = providerFetch.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(url).toBe('https://chatgpt.com/backend-api/codex/responses');
    expect(headers.get('authorization')).toBe(`Bearer ${ accessToken }`);
    expect(headers.get('chatgpt-account-id')).toBe(chatgptAccountId);
    expect(headers.has('x-sulla-call-id')).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'gpt-5', input: 'synthetic first-run request' });
    expect(logs.join('\n')).toMatch(/callId=[\w-]+/);
    expect(logs.join('\n')).toMatch(/vaultHeadersMs=(?!0\.0)/);
  });
});
