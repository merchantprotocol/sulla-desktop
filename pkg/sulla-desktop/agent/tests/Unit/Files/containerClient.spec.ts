// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';

import { describe, expect, it, vi } from 'vitest';

vi.mock('undici', () => ({ Agent: class {}, fetch: vi.fn() }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { getServicePassword: vi.fn() } }));

import { FilesContainerClient, FilesHttpError } from '../../../files/containerClient';
import { DesktopFilesTransportRegistry, SullaFilesUnreachableError } from '../../../files/desktopFilesTransport';
import { FilesTransportConcurrencyMeter } from '../../../files/FilesTransportConcurrencyMeter';

const testApi = ():URL => new URL('https://127.0.0.1:30124/');
const servicePassword = async():Promise<string> => 'synthetic-files-service-secret';
const context = { sub: 'untrusted-caller' };

function identityResponse(principalId = 'principal-1'):Response {
  return Response.json({ principalId });
}

describe('FilesContainerClient local-principal transport', () => {
  it('single-flights a principal within the TTL and refreshes it at expiry', async() => {
    // risk: availability — files/open and publish must not make an identity round-trip for every call.
    let now = 1_000;
    let identityCalls = 0;
    const client = new FilesContainerClient({
      resolveApi: () => ({
        api: testApi(),
        request: async(input) => {
          if (new URL(input).pathname === '/v1/local/identity') {
            identityCalls += 1;
            return identityResponse();
          }
          return Response.json({ ok: true });
        },
      }),
      getServicePassword: servicePassword,
      subscribeTransportReset: () => () => undefined,
      now: () => now,
    });

    try {
      await Promise.all([client.request('/v1/files', context), client.request('/v1/files', context)]);
      now += 59_999;
      await client.request('/v1/files', context);
      expect(identityCalls).toBe(1);

      now += 1;
      await client.request('/v1/files', context);
      expect(identityCalls).toBe(2);
    } finally {
      client.dispose();
    }
  });

  it('invalidates the cached principal after an API 401 and after a transport reset', async() => {
    // risk: authorization — stale caller identity must not survive a rejected token or a reset session.
    let identityCalls = 0;
    let apiCalls = 0;
    const registry = new DesktopFilesTransportRegistry();
    const client = new FilesContainerClient({
      resolveApi: () => ({
        api: testApi(),
        request: async(input) => {
          if (new URL(input).pathname === '/v1/local/identity') {
            identityCalls += 1;
            return identityResponse(`principal-${ identityCalls }`);
          }
          apiCalls += 1;
          return apiCalls === 1 ? Response.json({ error: 'unauthorized' }, { status: 401 }) : Response.json({ ok: true });
        },
      }),
      getServicePassword: servicePassword,
      subscribeTransportReset: listener => registry.onReset(listener),
    });

    try {
      await expect(client.request('/v1/files', context)).rejects.toThrow('unauthorized');
      await client.request('/v1/files', context);
      expect(identityCalls).toBe(2);

      registry.notifyReset();
      await client.request('/v1/files', context);
      expect(identityCalls).toBe(3);
    } finally {
      client.dispose();
    }
  });

  it('returns a typed, actionable error quickly when identity cannot be reached', async() => {
    // risk: availability — callers must get a bounded actionable failure instead of a bare five-second timeout.
    const client = new FilesContainerClient({
      resolveApi: () => ({
        api: testApi(),
        request: (_input, init) => new Promise((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) return reject(new Error('identity request had no timeout'));
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      }),
      getServicePassword: servicePassword,
      subscribeTransportReset: () => () => undefined,
      identityTimeoutMs: 75,
    });
    const startedAt = performance.now();

    try {
      await expect(client.request('/v1/files', context)).rejects.toBeInstanceOf(SullaFilesUnreachableError);
      expect(performance.now() - startedAt).toBeLessThan(500);
      await expect(client.request('/v1/files', context)).rejects.toThrow('Sulla Files is not reachable from Desktop (request timed out); retry or restart Files');
    } finally {
      client.dispose();
    }
  });

  // Story: FilesContainerClient never leaks open response bodies on non-OK HTTP responses (404/423/503/500), identity errors, or 204 responses
  // Asked: 2026-12-17 · Source: Epic A live-build fix & Opus plan review (AC6, MF-1)
  // Catches: response.clone() or uncancelled error/204 bodies leaking FilesTransportConcurrencyMeter.bodyOpen or losing FilesHttpError status/message
  it('throws FilesHttpError with exact status/message and leaves bodyOpen === 0 on 404/423/503/500, resolveLocalPrincipal non-OK, and 204 json()', async() => {
    const meter = new FilesTransportConcurrencyMeter(() => 10, () => undefined);
    const totalBodyOpen = () => Object.values(meter.snapshot()).reduce((sum, stats) => sum + stats.bodyOpen, 0);

    // 1. API non-OK responses (JSON error, non-JSON error text, empty body) across 404, 423, 503, 500.
    const nonOkCases: Array<{ status: number; body: string; expectedMessage: string }> = [
      { status: 404, body: JSON.stringify({ error: 'Memory/MEMORY.md not found' }), expectedMessage: 'Memory/MEMORY.md not found' },
      { status: 423, body: JSON.stringify({ error: 'Files vault is locked' }), expectedMessage: 'Files vault is locked' },
      { status: 503, body: 'not valid json error page', expectedMessage: 'Sulla Files returned 503' },
      { status: 500, body: '', expectedMessage: 'Sulla Files returned 500' },
    ];

    for (const testCase of nonOkCases) {
      const client = new FilesContainerClient({
        resolveApi: () => ({
          api: testApi(),
          request: (input, init) => {
            const pathname = new URL(input).pathname;
            return meter.run({ transport: 'node', method: init?.method ?? 'GET', pathname }, async() => {
              if (pathname === '/v1/local/identity') return identityResponse();
              return new Response(new ReadableStream<Uint8Array>({
                start(controller) {
                  if (testCase.body) controller.enqueue(new TextEncoder().encode(testCase.body));
                  controller.close();
                },
              }), { status: testCase.status, headers: { 'content-type': 'application/json' } });
            }, init?.signal);
          },
        }),
        getServicePassword: servicePassword,
        subscribeTransportReset: () => () => undefined,
      });

      try {
        let caught: unknown;
        try {
          await client.request('/v1/files/resolve?path=%2Fmnt%2Fsulla-files%2FMemory%2FMEMORY.md', context);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(FilesHttpError);
        expect((caught as FilesHttpError).status).toBe(testCase.status);
        expect((caught as FilesHttpError).message).toBe(testCase.expectedMessage);
        expect(totalBodyOpen()).toBe(0);
      } finally {
        client.dispose();
      }
    }

    // 2. resolveLocalPrincipal() non-OK response cancels error body and leaves bodyOpen === 0.
    let identityErrorBodyCancelled = false;
    const identityFailClient = new FilesContainerClient({
      resolveApi: () => ({
        api: testApi(),
        request: (input, init) => {
          const pathname = new URL(input).pathname;
          return meter.run({ transport: 'node', method: init?.method ?? 'GET', pathname }, async() => new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('vault unavailable'));
            },
            cancel() {
              identityErrorBodyCancelled = true;
            },
          }), { status: 503 }), init?.signal);
        },
      }),
      getServicePassword: servicePassword,
      subscribeTransportReset: () => () => undefined,
    });

    try {
      await expect(identityFailClient.request('/v1/files', context)).rejects.toThrow('Sulla Files could not resolve the local principal');
      expect(identityErrorBodyCancelled).toBe(true);
      expect(totalBodyOpen()).toBe(0);
    } finally {
      identityFailClient.dispose();
    }

    // 3. json() on 204 cancels any attached response body, returns undefined, and leaves bodyOpen === 0.
    let noContentBodyCancelled = false;
    const noContentClient = new FilesContainerClient({
      resolveApi: () => ({
        api: testApi(),
        request: (input, init) => {
          const pathname = new URL(input).pathname;
          return meter.run({ transport: 'node', method: init?.method ?? 'GET', pathname }, async() => {
            if (pathname === '/v1/local/identity') return identityResponse();
            return {
              status: 204,
              ok: true,
              body: new ReadableStream<Uint8Array>({
                start() {},
                cancel() {
                  noContentBodyCancelled = true;
                },
              }),
            } as unknown as Response;
          }, init?.signal);
        },
      }),
      getServicePassword: servicePassword,
      subscribeTransportReset: () => () => undefined,
    });

    try {
      await expect(noContentClient.json('/v1/files/empty', context)).resolves.toBeUndefined();
      expect(noContentBodyCancelled).toBe(true);
      expect(totalBodyOpen()).toBe(0);
    } finally {
      noContentClient.dispose();
    }
  });
});
