// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';

import { AntigravityGuestTokenSource, AntigravityProviderBridge, type AntigravityTokenProvider } from '../../../languagemodels/AntigravityProviderBridge';

function requestBridge(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: options.method ?? 'POST', headers: options.headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({
        status:  res.statusCode ?? 0,
        headers: res.headers,
        body:    Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

describe('AntigravityProviderBridge', () => {
  it('enforces capability auth and /v1internal:* route scope, swaps the real token, and streams SSE', async() => {
    const seen: Array<{ url: string; auth: string | null; body: string }> = [];
    const fetchImpl = vi.fn(async(input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      const body = init?.body ? Buffer.from(init.body as Uint8Array).toString('utf8') : '';
      seen.push({ url, auth: headers.get('authorization'), body });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"ok":true}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status:  200,
        headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
      });
    }) as unknown as typeof fetch;

    const tokenProvider: AntigravityTokenProvider = {
      getAccessToken: vi.fn(async() => 'real-google-token'),
    };
    const lease = await new AntigravityProviderBridge().create({
      upstreamOrigin: 'https://daily-cloudcode-pa.googleapis.com',
      tokenProvider,
      fetchImpl,
    });

    try {
      const cap = lease.config.environment.SULLA_ANTIGRAVITY_CAPABILITY;
      expect(cap).toBeTruthy();

      const unauth = await requestBridge(`${ lease.config.baseUrl }/v1internal:loadCodeAssist`, {
        headers: { authorization: 'Bearer wrong-cap' },
        body:    '{}',
      });
      expect(unauth.status).toBe(401);

      const badRoute = await requestBridge(`${ lease.config.baseUrl }/v1/other`, {
        headers: { authorization: `Bearer ${ cap }` },
        body:    '{}',
      });
      expect(badRoute.status).toBe(404);

      const ok = await requestBridge(`${ lease.config.baseUrl }/v1internal:streamGenerateContent?alt=sse`, {
        headers: { authorization: `Bearer ${ cap }`, 'content-type': 'application/json' },
        body:    '{"hello":"world"}',
      });
      expect(ok.status).toBe(200);
      expect(ok.headers['content-encoding']).toBeUndefined();
      expect(ok.body).toContain('data: {"ok":true}');
      expect(seen).toEqual([{
        url:  'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
        auth: 'Bearer real-google-token',
        body: '{"hello":"world"}',
      }]);
    } finally {
      await lease.close();
    }
  });

  it('refreshes the guest token once and retries after an upstream 401', async() => {
    let calls = 0;
    const fetchImpl = vi.fn(async(_input: string | URL | Request, init?: RequestInit) => {
      calls++;
      const auth = new Headers(init?.headers).get('authorization');
      if (calls === 1) {
        expect(auth).toBe('Bearer stale-token');
        return new Response('{"error":"expired"}', { status: 401, headers: { 'content-type': 'application/json' } });
      }
      expect(auth).toBe('Bearer fresh-token');
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    const tokenProvider: AntigravityTokenProvider = {
      getAccessToken: vi.fn(async(forceRefresh?: boolean) => (forceRefresh ? 'fresh-token' : 'stale-token')),
    };
    const lease = await new AntigravityProviderBridge().create({ tokenProvider, fetchImpl });

    try {
      const cap = lease.config.environment.SULLA_ANTIGRAVITY_CAPABILITY;
      const res = await requestBridge(`${ lease.config.baseUrl }/v1internal:loadCodeAssist`, {
        headers: { authorization: `Bearer ${ cap }` },
        body:    '{}',
      });
      expect(res.status).toBe(200);
      expect(res.body).toBe('{"ok":true}');
      expect(tokenProvider.getAccessToken).toHaveBeenNthCalledWith(1, false);
      expect(tokenProvider.getAccessToken).toHaveBeenNthCalledWith(2, true);
    } finally {
      await lease.close();
    }
  });

  it('builds a container token payload containing only the opaque capability and no refresh token', () => {
    const parsed = JSON.parse(AntigravityProviderBridge.buildContainerTokenPayload('opaque-cap-123', 1_700_000_000_000));
    expect(parsed.token.access_token).toBe('opaque-cap-123');
    expect(parsed.token.refresh_token).toBe('');
    expect(parsed.token.token_type).toBe('Bearer');
    expect(parsed.auth_method).toBe('consumer');
  });

  it('returns 503 immediately once the bridge lease is revoked', async() => {
    const tokenProvider: AntigravityTokenProvider = { getAccessToken: vi.fn(async() => 'real-google-token') };
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const lease = await new AntigravityProviderBridge().create({ tokenProvider, fetchImpl });
    try {
      const cap = lease.config.environment.SULLA_ANTIGRAVITY_CAPABILITY;
      lease.revoke();
      const res = await requestBridge(`${ lease.config.baseUrl }/v1internal:loadCodeAssist`, {
        headers: { authorization: `Bearer ${ cap }` },
        body:    '{}',
      });
      expect(res.status).toBe(503);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await lease.close();
    }
  });

  it('does not coalesce a forced token refresh onto an in-flight non-force read', async() => {
    let releaseRead!: (value: string) => void;
    let calls = 0;
    const execGuest = vi.fn((script: string) => {
      calls++;
      if (calls === 1) {
        return new Promise<string>(resolve => { releaseRead = resolve });
      }
      if (script.includes('models')) return Promise.resolve('');
      return Promise.resolve(JSON.stringify({
        token: { access_token: 'fresh-token', expiry: new Date(Date.now() + 3600_000).toISOString() },
      }));
    });
    const source = new AntigravityGuestTokenSource(execGuest);
    const readPromise = source.getAccessToken(false);
    const forcePromise = source.getAccessToken(true);
    releaseRead(JSON.stringify({
      token: { access_token: 'stale-token', expiry: new Date(Date.now() + 3600_000).toISOString() },
    }));
    const [readToken, freshToken] = await Promise.all([readPromise, forcePromise]);
    expect(readToken).toBe('stale-token');
    expect(freshToken).toBe('fresh-token');
  });
});
