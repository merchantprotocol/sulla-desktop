// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import http from 'node:http';

import { ProviderBridgeIdentityError, ProviderBridgeRequestError } from './ProviderBridgeErrors';
import type { BrokerInjection, ToolExecutionContext } from './index';
import type { LocalVaultBrokerClient } from './index';
import type { TurnTimingProviderRequestSink } from '../agent/services/TurnTiming';

// This module is also loaded by the minimal sulla-tools image, which deliberately
// does not ship Desktop's Electron-backed logging stack. Keep bridge diagnostics on
// the process console so both runtimes can load the same module.
const console = globalThis.console;

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const SAFE_LOCAL_VAULT_REJECTION_REASONS = Object.freeze([
  'response_uninspectable',
  'upstream_echoed_credential',
  'upstream_compressed',
  'upstream_charset_unsupported',
  'upstream_media_type_unsupported',
  'upstream_not_json',
]);

function safeVaultRejectionReason(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_LOCAL_VAULT_REJECTION_REASONS.includes(value) ? value : undefined;
}

const SAFE_REQUEST_HEADERS = Object.freeze([
  'accept',
  'anthropic-beta',
  'anthropic-version',
  'content-type',
  'openai-beta',
  'x-client-request-id',
]);
const BLOCKED_RESPONSE_HEADERS = Object.freeze([
  'authorization',
  'connection',
  'x-sulla-vault-error',
  'x-sulla-vault-error-reason',
  'x-sulla-call-id',
  'x-sulla-bridge-call-id',
  'x-should-retry',
  // Node fetch transparently decompresses the broker response body but keeps
  // the upstream content-encoding header. Forwarding it makes provider CLIs
  // try to decompress plain SSE bytes and terminate the stream.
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

export type ProviderCliName = 'claude-code' | 'codex';
export type ProviderCliIntegration = 'anthropic' | 'claude-code' | 'codex' | 'openai';
export type ProviderCliAuthMode = 'api-key' | 'oauth';

interface ProviderDefinition {
  cli:         ProviderCliName;
  integration: ProviderCliIntegration;
  origin:      string;
  routes:      Readonly<Record<string, string>>;
  injections:  readonly BrokerInjection[];
  authMode?:   ProviderCliAuthMode;
}

const PROVIDERS: readonly ProviderDefinition[] = [
  {
    cli:         'codex',
    integration: 'openai',
    origin:      'https://api.openai.com',
    routes:      Object.freeze({ '/v1/responses': '/v1/responses', '/v1/responses/compact': '/v1/responses/compact' }),
    injections: [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }],
  },
  {
    cli:         'codex',
    integration: 'codex',
    origin:      'https://chatgpt.com',
    routes:      Object.freeze({ '/v1/responses': '/backend-api/codex/responses', '/v1/responses/compact': '/backend-api/codex/responses/compact' }),
    injections: [
      { field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' },
      { field: 'chatgpt_account_id', target: 'header', name: 'chatgpt-account-id', scheme: 'raw' },
    ],
  },
  {
    cli:         'claude-code',
    integration: 'anthropic',
    origin:      'https://api.anthropic.com',
    routes:      Object.freeze({ '/v1/messages': '/v1/messages', '/v1/messages/count_tokens': '/v1/messages/count_tokens' }),
    injections: [{ field: 'api_key', target: 'header', name: 'x-api-key', scheme: 'raw' }],
    authMode:   'api-key',
  },
  {
    cli:         'claude-code',
    integration: 'claude-code',
    origin:      'https://api.anthropic.com',
    routes:      Object.freeze({ '/v1/messages': '/v1/messages', '/v1/messages/count_tokens': '/v1/messages/count_tokens' }),
    injections: [{ field: 'api_key', target: 'header', name: 'x-api-key', scheme: 'raw' }],
    authMode:   'api-key',
  },
  {
    cli:         'claude-code',
    integration: 'claude-code',
    origin:      'https://api.anthropic.com',
    routes:      Object.freeze({ '/v1/messages': '/v1/messages', '/v1/messages/count_tokens': '/v1/messages/count_tokens' }),
    injections: [{ field: 'oauth_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
    authMode:   'oauth',
  },
] as const;

export interface ProviderCliBridgeIdentity {
  context:   ToolExecutionContext;
  provider:  ProviderCliName;
  accountId: string;
  /** Required for Claude Code because API-key and subscription OAuth accounts share one integration. */
  authMode?: ProviderCliAuthMode;
}

export interface ProviderCliBridgeOptions extends ProviderCliBridgeIdentity {
  /** Opaque correlation id for the accepted agent turn that owns this lease. */
  runId?: string;
  /** Runtime-only per-turn sink; never serialized into CLI configuration or graph state. */
  turnTiming?: TurnTimingProviderRequestSink;
  /** Refresh correlation for leases that outlive one turn in a reusable container. */
  getTimingContext?: () => { runId: string; turnTiming?: TurnTimingProviderRequestSink } | undefined;
  /** Non-secret Anthropic account metadata, used only for API-key requests. */
  workspaceId?: string;
  /**
   * Optional credential upkeep run once per request before the upstream call
   * (e.g. refreshing an expiring OAuth session inside the vault). It must not
   * return or expose credential material; failures should be handled inside.
   */
  beforeUpstream?(identity: Readonly<ProviderCliBridgeIdentity>): Promise<void>;
  /** Emit one credential-free timing record into Desktop's perf log. */
  logTiming?(message: string): void;
  /** Abort owned by the job/process lifecycle. Aborting it revokes the lease and active stream. */
  signal?:           AbortSignal;
  broker?:           Pick<LocalVaultBrokerClient, 'executeProviderStream' | 'requestFor'>;
  listenHost?:       string;
  /** Optional service hostname visible from the provider container. */
  advertisedHost?:   string;
  /** Map the ephemeral listen port to a caller-reachable HTTP origin. */
  advertisedOrigin?: (port: number) => string;
}

export interface ProviderCliOpaqueConfig {
  opaqueConfigRef:       string;
  baseUrl:               string;
  environment:           Readonly<Record<string, string>>;
  codexConfigOverrides?: readonly string[];
}

export interface ProviderCliBridgeLease {
  readonly config: ProviderCliOpaqueConfig;
  readonly signal: AbortSignal;
  readonly runId?: string;
  /** Pod id the bridge records provider activity under (liveness, retry status). */
  readonly podId?: string;
  revoke(): void;
  close(): Promise<void>;
}

export class ProviderCliBridgeTools {
  static assertIdentity(input: ProviderCliBridgeIdentity): ProviderDefinition {
  const ctx = input.context;
  const authMode = input.authMode ?? (input.provider === 'claude-code' ? 'api-key' : undefined);
  if (!ctx.sub || !ctx.agent_id || !ctx.pod_id || !ctx.device_id || !ctx.thread_id || !ctx.job_id) {
    throw new ProviderBridgeIdentityError('Provider CLI bridge requires subject, agent, device, thread, and job identity claims', 'identity_incomplete');
  }
  const definition = PROVIDERS.find(candidate => candidate.cli === input.provider &&
    candidate.integration === ctx.credential_scope?.integration_id && candidate.authMode === authMode);
  if (!definition || !input.accountId || ctx.credential_scope?.account_id !== input.accountId) {
    throw new ProviderBridgeIdentityError('Provider CLI bridge identity is outside the exact provider account scope', 'account_scope_mismatch');
  }
  if (!Number.isFinite(ctx.exp) || ctx.exp * 1000 <= Date.now()) {
    throw new ProviderBridgeIdentityError('Provider CLI bridge identity has expired', 'identity_expired');
  }
  return definition;
}

static safeEqual(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.byteLength === expectedBytes.byteLength && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

static requestCapability(request: http.IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (authorization?.startsWith('Bearer ')) return authorization.slice('Bearer '.length);
  const apiKey = request.headers['x-api-key'];
  return Array.isArray(apiKey) ? undefined : apiKey;
}

static requestHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).flatMap(([name, value]) => {
    const normalized = name.toLowerCase();
    if (!SAFE_REQUEST_HEADERS.includes(normalized) || typeof value !== 'string') return [];
    return [[normalized, value]];
  }));
}

static responseHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries([...headers.entries()].filter(([name]) => !BLOCKED_RESPONSE_HEADERS.includes(name.toLowerCase())));
}

static async readJsonBody(request: http.IncomingMessage, signal: AbortSignal): Promise<{ body: unknown; bytes: number }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    if (signal.aborted) throw new Error('Provider CLI request was aborted');
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_REQUEST_BYTES) throw new ProviderBridgeRequestError('Provider CLI request exceeds the broker bound', 413, 'body_too_large');
    chunks.push(buffer);
  }
  if (signal.aborted) throw new Error('Provider CLI request was aborted');
  if (!chunks.length) throw new ProviderBridgeRequestError('Provider CLI request body is required', 400, 'body_required');
  try {
    return { body: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown, bytes: total };
  } catch {
    throw new ProviderBridgeRequestError('Provider CLI request body is not JSON', 400, 'invalid_json');
  }
}

static assertAdvertisedHost(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/.test(host)) {
    throw new Error('Provider CLI bridge advertised host must be a hostname without scheme, port, path, or credentials');
  }
  return host;
}

}

/**
 * The bridge's owning lifecycle (job, container or CLI process) already ended.
 * Sulla-side and permanent for that lifecycle: retrying the call or failing
 * over to another model cannot help, so it carries the SULLA_INFRA code the
 * model router treats as "stop here".
 */
export class ProviderBridgeRevokedError extends Error {
  readonly code = 'SULLA_INFRA';
  readonly providerBridgeRevoked = true;

  constructor() {
    super('Provider CLI bridge lifecycle is already revoked');
    this.name = 'ProviderBridgeRevokedError';
  }
}

export class ProviderCliBridgeResponsePolicy {
  static sendError(
  response: http.ServerResponse,
  status: number,
  code: string,
  extra: { message?: string; reason?: string; headers?: Record<string, string> } = {},
): void {
  const reason = code === 'invalid_request_error' ? safeVaultRejectionReason(extra.reason) : extra.reason;
  console.warn(`[ProviderCliBridge] denied ${ status } ${ code }${ reason ? ` reason=${ reason }` : '' }`);
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const nonRetryableResponse = code === 'invalid_request_error';
  response.writeHead(status, {
    'content-type': 'application/json',
    ...extra.headers,
    ...(nonRetryableResponse ? { 'x-should-retry': 'false' } : {}),
  });
  const error = {
    type: code,
    message: nonRetryableResponse
      ? 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.'
      : extra.message ?? `Provider bridge request denied (${ code }${ reason ? `: ${ reason }` : '' })`,
    ...(reason ? { reason } : {}),
  };
  response.end(JSON.stringify(nonRetryableResponse
    ? { type: 'error', error, retryable: false }
    : { error }));
  }
}


const TRANSIENT_BROKER_CODES = Object.freeze(['upstream_failed', 'upstream_timeout', 'vault_unavailable', 'database_unavailable']);
const TRANSIENT_NETWORK_CODES = Object.freeze([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNABORTED',
]);

export interface ProviderBridgeFailure {
  /** HTTP status returned to the provider CLI. */
  status:     number;
  /** Bridge error type returned to the CLI and written to the perf log. */
  type:       'provider_bridge_unavailable' | 'provider_bridge_failed' | 'invalid_request_error';
  /** Error name and code (no message text, which could echo caller data). */
  errorName:  string;
  errorCode?: string;
  /** Non-secret reason code, e.g. `connect_ECONNREFUSED` from the vault or `vault_unreachable_ECONNREFUSED`. */
  reason?:    string;
  transient:  boolean;
}

export class ProviderCliBridgeFailurePolicy {
  static safeToken(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

/**
 * Classify a request failure. Vault egress outages (network change, DNS, VPN)
 * and a briefly unreachable vault are Sulla-side and transient: the CLI gets
 * 503 + Retry-After so it backs off instead of hammering a terminal-looking
 * 502. Anything else stays `provider_bridge_failed`, but always with a reason
 * (`<stage>_<ErrorName>`) so the log says where it broke.
 */
  static classifyProviderBridgeFailure(error: unknown, stage = 'bridge'): ProviderBridgeFailure {
  const value = error as { name?: unknown; code?: unknown; status?: unknown; reason?: unknown; retryable?: unknown; guardRejection?: unknown; message?: unknown; cause?: unknown } | undefined;
  const errorName = ProviderCliBridgeFailurePolicy.safeToken(value?.name) ?? (error instanceof Error ? 'Error' : typeof error);
  const errorCode = ProviderCliBridgeFailurePolicy.safeToken(value?.code);
  const failure = (transient: boolean, reason?: string, type?: ProviderBridgeFailure['type']): ProviderBridgeFailure => ({
    status: transient ? 503 : 502,
    type:   type ?? (transient ? 'provider_bridge_unavailable' : 'provider_bridge_failed'),
    errorName,
    errorCode,
    reason,
    transient,
  });

  if (value?.name === 'VaultBrokerError') {
    const status = typeof value.status === 'number' ? value.status : 0;
    const transient = value.retryable === true || TRANSIENT_BROKER_CODES.includes(String(value.code)) || status === 503 || status === 504;
    if (value.code === 'invalid_upstream_response' && value.guardRejection === true) {
      return failure(false, safeVaultRejectionReason(value.reason), 'invalid_request_error');
    }
    return failure(transient, ProviderCliBridgeFailurePolicy.safeToken(value.reason) ?? errorCode);
  }
  // Desktop could not reach the vault container at all (Node fetch or Electron net).
  const cause = value?.cause as { code?: unknown } | undefined;
  const networkCode = ProviderCliBridgeFailurePolicy.safeToken(cause?.code) ?? errorCode;
  if (networkCode && TRANSIENT_NETWORK_CODES.includes(networkCode)) return failure(true, `vault_unreachable_${ networkCode }`);
  const message = typeof value?.message === 'string' ? value.message : '';
  const chromium = /\bnet::(ERR_[A-Z_]+)\b/.exec(message)?.[1];
  if (chromium) return failure(true, `vault_unreachable_${ chromium }`);
  if (/still starting its password vault/i.test(message)) return failure(true, 'vault_starting');
  // Node's fetch rejects every connection-level failure as `TypeError: fetch failed`.
  if (errorName === 'TypeError' && message === 'fetch failed') return failure(true, 'vault_unreachable_fetch_failed');
  return failure(false, ProviderCliBridgeFailurePolicy.safeToken(`${ stage }_${ errorName }`) ?? stage);
}
}


export { ProviderCliBridgeService } from './ProviderCliBridgeService';
export { PROVIDER_BRIDGE_RETRY_AFTER_SECONDS, ProviderBridgeIdentityError, ProviderBridgeRequestError } from './ProviderBridgeErrors';
