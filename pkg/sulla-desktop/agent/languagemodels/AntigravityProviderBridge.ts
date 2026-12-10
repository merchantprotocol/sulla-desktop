// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { Readable } from 'node:stream';

import { ANTIGRAVITY_GUEST_BIN } from './antigravityCliConfig';

import type { ProviderCliBridgeLease } from '../../vault-broker';
import paths from '@pkg/utils/paths';
import { sullaRuntimeDirectory } from '@pkg/backend/sullaRuntime/artifacts';

const UPSTREAM_ORIGIN = 'https://daily-cloudcode-pa.googleapis.com';
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const REFRESH_MARGIN_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 20_000;
const UPSTREAM_TIMEOUT_MS = 10 * 60_000;
const VALID_INTERNAL_PATH = /^\/v1internal:[A-Za-z0-9_]+$/;
const SAFE_REQUEST_HEADERS = Object.freeze([
  'accept',
  'content-type',
  'user-agent',
  'x-goog-api-client',
  'x-goog-user-project',
  'x-client-request-id',
]);
const BLOCKED_RESPONSE_HEADERS = Object.freeze([
  'authorization',
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

interface CachedGuestToken {
  accessToken: string;
  expiresAtMs: number;
}

export interface AntigravityTokenProvider {
  getAccessToken(forceRefresh?: boolean): Promise<string>;
}

export interface AntigravityProviderBridgeOptions {
  advertisedHost?:   string;
  advertisedOrigin?: (port: number) => string;
  listenHost?:       string;
  signal?:           AbortSignal;
  upstreamOrigin?:   string;
  tokenProvider?:    AntigravityTokenProvider;
  fetchImpl?:        typeof fetch;
  logTiming?:        (message: string) => void;
}

function timingSafeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Reads and refreshes the Google OAuth access token owned by the root guest VM
 * profile without ever placing the real token or refresh token inside an agent container.
 */
export class AntigravityGuestTokenSource implements AntigravityTokenProvider {
  private cached: CachedGuestToken | null = null;
  private inflight: Promise<string> | null = null;
  private inflightForce = false;

  constructor(private readonly execGuest: (script: string, timeoutMs: number) => Promise<string> = AntigravityGuestTokenSource.defaultExecGuest) {}

  private static defaultExecGuest(script: string, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', script], {
        env: { ...process.env, TERM: 'dumb', SULLA_RUNTIME_DIR: sullaRuntimeDirectory() },
      });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL') } catch { /* already exited */ }
        reject(new Error('Timed out reading Antigravity token from guest runtime.'));
      }, timeoutMs);
      timer.unref?.();
      proc.stdout.on('data', chunk => { stdout += chunk.toString('utf8') });
      proc.stderr.on('data', chunk => { stderr += chunk.toString('utf8') });
      proc.on('error', err => { clearTimeout(timer); reject(err) });
      proc.on('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr.trim() || `Guest token command exited with code ${ code }`));
      });
    });
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.cached && this.cached.expiresAtMs - now > REFRESH_MARGIN_MS) {
      return this.cached.accessToken;
    }
    if (!this.inflight || (forceRefresh && !this.inflightForce)) {
      const request = this.loadOrRefresh(forceRefresh).finally(() => {
        if (this.inflight === request) {
          this.inflight = null;
          this.inflightForce = false;
        }
      });
      this.inflight = request;
      this.inflightForce = forceRefresh;
    }
    return this.inflight;
  }

  private async loadOrRefresh(forceRefresh: boolean): Promise<string> {
    if (!forceRefresh) {
      const stored = await this.readStoredToken();
      if (stored && stored.expiresAtMs - Date.now() > REFRESH_MARGIN_MS) {
        this.cached = stored;
        return stored.accessToken;
      }
    }
    // Ask the VM-side CLI to refresh its own OAuth token so Sulla never holds
    // or hardcodes Google's OAuth client credentials.
    await this.execGuest(
      `env -u GEMINI_API_KEY -u GOOGLE_API_KEY sh -c 'exec "${ ANTIGRAVITY_GUEST_BIN }" models >/dev/null 2>&1'`,
      REFRESH_TIMEOUT_MS,
    ).catch(() => { /* fall through to check whether a usable token exists */ });
    const refreshed = await this.readStoredToken();
    if (!refreshed) {
      throw new Error('Google Antigravity is not connected. Open the Google Antigravity integration in Sulla and sign in.');
    }
    this.cached = refreshed;
    return refreshed.accessToken;
  }

  private async readStoredToken(): Promise<CachedGuestToken | null> {
    const raw = await this.execGuest(
      'f="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"; [ -r "$f" ] && cat "$f"',
      5_000,
    ).catch(() => '');
    if (!raw.trim()) return null;
    try {
      const parsed = JSON.parse(raw) as { token?: { access_token?: unknown; expiry?: unknown } };
      const accessToken = typeof parsed?.token?.access_token === 'string' ? parsed.token.access_token.trim() : '';
      if (!accessToken) return null;
      const expiryMs = typeof parsed?.token?.expiry === 'string' ? Date.parse(parsed.token.expiry) : Number.NaN;
      return {
        accessToken,
        expiresAtMs: Number.isFinite(expiryMs) ? expiryMs : Date.now() + 10 * 60_000,
      };
    } catch {
      return null;
    }
  }
}

/**
 * Container-facing opaque HTTP bridge for Antigravity (`agy acp --cloud_code_endpoint`),
 * modeled on ProviderCliBridgeService for Claude Code and Codex.
 */
export class AntigravityProviderBridge {
  static buildContainerTokenPayload(capability: string, nowMs = Date.now()): string {
    const expiry = new Date(nowMs + 24 * 60 * 60_000).toISOString();
    return JSON.stringify({
      token: {
        access_token:  capability,
        token_type:    'Bearer',
        refresh_token: '',
        expiry,
        expires_in:    86_400,
      },
      auth_method:    'consumer',
      id_token_email: 'sulla-brokered@sulla.local',
    });
  }

  async create(options: AntigravityProviderBridgeOptions = {}): Promise<ProviderCliBridgeLease> {
    if (options.signal?.aborted) throw new Error('Antigravity provider bridge aborted before start');
    const listenHost = options.listenHost ?? (options.advertisedHost ? '0.0.0.0' : '127.0.0.1');
    const upstreamOrigin = (options.upstreamOrigin ?? UPSTREAM_ORIGIN).replace(/\/+$/, '');
    const tokenProvider = options.tokenProvider ?? new AntigravityGuestTokenSource();
    const fetchImpl = options.fetchImpl ?? fetch;

    const capability = crypto.randomBytes(32).toString('base64url');
    const opaqueConfigRef = crypto.randomUUID();
    const scopedPrefix = `/${ crypto.randomBytes(24).toString('base64url') }`;
    const lifetime = new AbortController();
    const onAbort = () => lifetime.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const server = http.createServer(async(request, response) => {
      const startedAt = performance.now();
      try {
        if (lifetime.signal.aborted) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'Antigravity bridge closed' }));
          return;
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'Method not allowed' }));
          return;
        }
        const authHeader = String(request.headers.authorization ?? '');
        if (!timingSafeEquals(authHeader, `Bearer ${ capability }`)) {
          response.writeHead(401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'Unauthorized bridge capability' }));
          return;
        }
        const incoming = new URL(request.url ?? '/', 'http://bridge.local');
        if (!incoming.pathname.startsWith(`${ scopedPrefix }/`)) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'Unknown bridge scope' }));
          return;
        }
        const upstreamPath = incoming.pathname.slice(scopedPrefix.length);
        if (!VALID_INTERNAL_PATH.test(upstreamPath)) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'Unsupported Antigravity route' }));
          return;
        }
        const body = await this.readBody(request);
        const forwardHeaders: Record<string, string> = {};
        for (const name of SAFE_REQUEST_HEADERS) {
          const value = request.headers[name];
          if (typeof value === 'string' && value.trim()) forwardHeaders[name] = value;
        }
        if (!forwardHeaders['content-type']) forwardHeaders['content-type'] = 'application/json';

        const upstreamUrl = `${ upstreamOrigin }${ upstreamPath }${ incoming.search }`;
        const callAbort = new AbortController();
        const abortCall = () => callAbort.abort();
        lifetime.signal.addEventListener('abort', abortCall, { once: true });
        response.once('close', () => { if (!response.writableEnded) callAbort.abort() });
        const timeout = setTimeout(() => callAbort.abort(), UPSTREAM_TIMEOUT_MS);
        timeout.unref?.();

        try {
          let upstream = await this.forward(fetchImpl, upstreamUrl, forwardHeaders, body, await tokenProvider.getAccessToken(false), callAbort.signal);
          if (upstream.status === 401 && !callAbort.signal.aborted) {
            await upstream.body?.cancel().catch(() => {});
            upstream = await this.forward(fetchImpl, upstreamUrl, forwardHeaders, body, await tokenProvider.getAccessToken(true), callAbort.signal);
          }
          const outHeaders: Record<string, string> = {};
          upstream.headers.forEach((value, key) => {
            if (!BLOCKED_RESPONSE_HEADERS.includes(key.toLowerCase())) outHeaders[key] = value;
          });
          response.writeHead(upstream.status, outHeaders);
          options.logTiming?.(`[AntigravityBridge] path=${ upstreamPath } status=${ upstream.status } firstByteMs=${ (performance.now() - startedAt).toFixed(1) }`);
          if (!upstream.body) {
            response.end();
            return;
          }
          const readable = Readable.fromWeb(upstream.body as any);
          readable.on('error', () => { if (!response.writableEnded) response.destroy() });
          readable.pipe(response);
          await new Promise<void>(resolve => {
            response.once('finish', resolve);
            response.once('close', resolve);
          });
        } finally {
          clearTimeout(timeout);
          lifetime.signal.removeEventListener('abort', abortCall);
        }
      } catch (error) {
        if (response.headersSent) {
          if (!response.writableEnded) response.destroy();
          return;
        }
        const status = (error as { status?: number })?.status ?? 502;
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: (error as Error)?.message ?? 'Antigravity bridge request failed' }));
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Antigravity provider bridge failed to bind a TCP port');
    }
    const origin = options.advertisedOrigin
      ? options.advertisedOrigin(address.port)
      : `http://${ options.advertisedHost ?? '127.0.0.1' }:${ address.port }`;
    const baseUrl = `${ origin.replace(/\/+$/, '') }${ scopedPrefix }`;

    let closed = false;
    const close = async(): Promise<void> => {
      if (closed) return;
      closed = true;
      lifetime.abort();
      options.signal?.removeEventListener('abort', onAbort);
      const closing = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections?.();
      await closing;
    };

    return {
      config: {
        opaqueConfigRef,
        baseUrl,
        environment: Object.freeze({ SULLA_ANTIGRAVITY_CAPABILITY: capability }),
      },
      signal: lifetime.signal,
      revoke: () => lifetime.abort(),
      close,
    };
  }

  private readBody(request: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      request.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_REQUEST_BYTES) {
          const err = new Error('Request body exceeds 32 MiB limit') as Error & { status?: number };
          err.status = 413;
          reject(err);
          request.destroy();
          return;
        }
        chunks.push(buf);
      });
      request.on('end', () => resolve(Buffer.concat(chunks, total)));
      request.on('error', reject);
    });
  }

  private forward(
    fetchImpl: typeof fetch,
    url: string,
    headers: Record<string, string>,
    body: Buffer,
    accessToken: string,
    signal: AbortSignal,
  ): Promise<Response> {
    return fetchImpl(url, {
      method:  'POST',
      headers: { ...headers, authorization: `Bearer ${ accessToken }` },
      body:    body.length > 0 ? new Uint8Array(body) : undefined,
      signal,
    });
  }
}
