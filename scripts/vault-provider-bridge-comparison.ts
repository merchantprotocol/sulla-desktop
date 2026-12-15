// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Story: Jonathon can compare the actual Codex bridge with direct Desktop Vault streaming so bridge overhead and Vault time are not conflated.
 * Asked: 2026-12-15 · Source: delegated diagnostic brief for draft #3928.
 * Catches: route, size, identity, count, or timing comparisons that stop measuring identical synthetic traffic.
 *
 * Synthetic diagnostic requested 2026-12-15: compare the real Codex provider
 * bridge with the identical Desktop Vault stream transport. No live identity,
 * credential, route, provider, or Vault endpoint is reachable from this file.
 */
import { request as httpRequest } from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';

import { LocalVaultBrokerClient } from '../pkg/sulla-desktop/vault-broker';
import { ProviderCliBridgeService } from '../pkg/sulla-desktop/vault-broker/providerCliBridge';

const REQUESTS = 30;
const BODY_BYTES = 2_097_152;
// Validator-approved loopback origin. The injected transport below is the only adapter and never opens a socket.
const VAULT_ENDPOINT = 'https://127.0.0.1:30135';
const VAULT_ROUTE = '/v1/broker/execute-stream';
const PROVIDER_URL = 'https://chatgpt.com/backend-api/codex/responses';
const SERVICE_ID = 'synthetic-bridge-comparison';
const SERVICE_TOKEN = 'synthetic-never-live';
const ACCOUNT_ID = 'synthetic-account';
const now = Math.floor(Date.now() / 1000);
const context = {
  v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'synthetic-user', org_id: 'synthetic-org',
  agent_id: 'synthetic-agent', pod_id: 'synthetic-pod', thread_id: 'synthetic-thread', job_id: 'synthetic-job',
  device_id: 'synthetic-device', credential_scope: { integration_id: 'codex', account_id: ACCOUNT_ID },
  scopes: [], iat: now, exp: now + 3600, jti: 'synthetic-jti',
} as any;

function exactCodexBody(): string {
  const body: Record<string, unknown> = {
    model: 'gpt-5-codex', stream: true, store: false,
    instructions: 'Synthetic diagnostic payload. Never send to a provider.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: '' }] }],
  };
  const encode = () => JSON.stringify(body);
  const empty = Buffer.byteLength(encode());
  (body.input as any[])[0].content[0].text = 'x'.repeat(BODY_BYTES - empty);
  const result = encode();
  if (Buffer.byteLength(result) !== BODY_BYTES) throw new Error(`payload size mismatch: ${Buffer.byteLength(result)}`);
  return result;
}

const body = exactCodexBody();
type Mode = 'bridge' | 'direct';
type Observation = { mode: Mode; route: string; providerUrl: string; requestBytes: number; responseBytes: number; transportMs: number; bodyKind: 'string' | 'object'; bodyParity: boolean };

// Match LocalVaultBrokerClient's sender: string bodies pass through, structured bodies are JSON-serialized.
function serializeVaultBody(value: unknown): string {
  if (typeof value === 'string') return value;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('UPSTREAM_BODY_NOT_SERIALIZABLE');
  return serialized;
}
const observations: Observation[] = [];

const pinnedSyntheticTransport = async(input: string, init?: RequestInit): Promise<Response> => {
  const started = performance.now();
  const url = new URL(input);
  if (url.origin !== VAULT_ENDPOINT || url.pathname !== VAULT_ROUTE) throw new Error(`NON_SYNTHETIC_ROUTE:${url.origin}${url.pathname}`);
  if (new Headers(init?.headers).get('x-sulla-service-id') !== SERVICE_ID || new Headers(init?.headers).get('authorization') !== `Bearer ${SERVICE_TOKEN}`) {
    throw new Error('NON_SYNTHETIC_IDENTITY');
  }
  const envelope = JSON.parse(String(init?.body)) as { url?: string; body?: unknown; operation?: string; ref?: { integrationId?: string; accountId?: string } };
  if (envelope.url !== PROVIDER_URL || envelope.operation !== 'provider.cli' || envelope.ref?.integrationId !== 'codex' || envelope.ref?.accountId !== ACCOUNT_ID) {
    throw new Error(`NON_SYNTHETIC_UPSTREAM:${JSON.stringify({ url: envelope.url, operation: envelope.operation, ref: envelope.ref })}`);
  }
  const serializedBody = serializeVaultBody(envelope.body);
  const mode = new Headers(init?.headers).has('x-sulla-bridge-call-id') ? 'bridge' : 'direct';
  if (Buffer.byteLength(serializedBody) !== BODY_BYTES) throw new Error(`UPSTREAM_SIZE_MISMATCH:${mode}:${Buffer.byteLength(serializedBody)}`);
  // Exact string equality checks both property order and content after the real sender's serialization step.
  if (serializedBody !== body) throw new Error(`UPSTREAM_BODY_PARITY_MISMATCH:${mode}`);
  const responseBody = 'data: {"type":"response.completed","response":{"id":"synthetic"}}\n\ndata: [DONE]\n\n';
  observations.push({ mode, route: url.pathname, providerUrl: envelope.url, requestBytes: Buffer.byteLength(serializedBody), responseBytes: Buffer.byteLength(responseBody), transportMs: performance.now() - started, bodyKind: typeof envelope.body === 'string' ? 'string' : 'object', bodyParity: serializedBody === body });
  return new Response(responseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

const broker = new LocalVaultBrokerClient(
  VAULT_ENDPOINT,
  { serviceId: SERVICE_ID, serviceToken: SERVICE_TOKEN },
  pinnedSyntheticTransport,
  pinnedSyntheticTransport,
);

// Preflight the production constructor plus its real streaming request path before
// starting the comparison. The pinned adapter rejects every origin/path/identity
// except this synthetic fixture and returns without ever delegating to network I/O.
const preflightRequest = broker.requestFor(context, {
  operation: 'provider.cli', ref: { integrationId: 'codex', accountId: ACCOUNT_ID },
  url: PROVIDER_URL, method: 'POST', headers: { 'content-type': 'application/json', originator: 'codex_cli_rs' },
  body, injections: [], responseType: 'stream',
});
const preflightResponse = await broker.executeStream(preflightRequest);
const preflightBody = await preflightResponse.text();
if (preflightResponse.status !== 200 || !preflightBody.includes('response.completed') ||
    observations.length !== 1 || observations[0].mode !== 'direct' ||
    observations[0].route !== VAULT_ROUTE || observations[0].providerUrl !== PROVIDER_URL ||
    observations[0].requestBytes !== BODY_BYTES) {
  throw new Error(`SYNTHETIC_STREAM_PREFLIGHT_FAILED:${JSON.stringify({ status: preflightResponse.status, observations })}`);
}
observations.length = 0;

const timings: string[] = [];
const lease = await new ProviderCliBridgeService(() => { throw new Error('synthetic broker must be injected') }).create({
  context, provider: 'codex', accountId: ACCOUNT_ID, broker, logTiming: line => timings.push(line),
});

async function bridgeRequest(): Promise<number> {
  const started = performance.now();
  const response = await new Promise<Response>((resolve, reject) => {
    const request = httpRequest(`${lease.config.baseUrl}/responses`, {
      method: 'POST', agent: false,
      headers: { authorization: `Bearer ${lease.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN}`, 'content-type': 'application/json', 'content-length': String(BODY_BYTES) },
    }, incoming => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) for (const item of value === undefined ? [] : Array.isArray(value) ? value : [value]) headers.append(name, item);
      resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status: incoming.statusCode ?? 0, headers }));
    });
    request.once('error', reject); request.end(body);
  });
  if (response.status !== 200) throw new Error(`bridge status ${response.status}`);
  await response.arrayBuffer();
  return performance.now() - started;
}

async function directRequest(): Promise<number> {
  const started = performance.now();
  const request = broker.requestFor(context, { operation: 'provider.cli', ref: { integrationId: 'codex', accountId: ACCOUNT_ID }, url: PROVIDER_URL, method: 'POST', headers: { 'content-type': 'application/json', originator: 'codex_cli_rs' }, body, injections: [], responseType: 'stream' });
  const response = await broker.executeStream(request);
  if (response.status !== 200) throw new Error(`direct status ${response.status}`);
  await response.arrayBuffer();
  return performance.now() - started;
}

// Preflight the actual HTTP bridge and synthetic SSE roundtrip before any measured wave.
const bridgePreflightBefore = observations.length;
await bridgeRequest();
const bridgePreflight = observations.slice(bridgePreflightBefore);
if (bridgePreflight.length !== 1 || bridgePreflight[0].mode !== 'bridge' ||
    bridgePreflight[0].bodyKind !== 'object' || !bridgePreflight[0].bodyParity ||
    bridgePreflight[0].requestBytes !== BODY_BYTES || bridgePreflight[0].responseBytes === 0) {
  throw new Error(`ACTUAL_BRIDGE_STREAM_PREFLIGHT_FAILED:${JSON.stringify(bridgePreflight)}`);
}
// Exclude both direct and bridge preflights from every measured counter/timing.
observations.length = 0;
timings.length = 0;

const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
const phases: Array<{ pair: number; order: number; mode: Mode; wallMs: number[] }> = [];
const lag = monitorEventLoopDelay({ resolution: 10 }); lag.enable();
for (const [pairIndex, order] of ([['bridge', 'direct'], ['direct', 'bridge']] as Mode[][]).entries()) {
  for (const [orderIndex, mode] of order.entries()) {
    const before = observations.length;
    const wallMs = await Promise.all(Array.from({ length: REQUESTS }, () => mode === 'bridge' ? bridgeRequest() : directRequest()));
    const phaseObservations = observations.slice(before);
    if (phaseObservations.length !== REQUESTS || phaseObservations.some(item => item.mode !== mode)) throw new Error(`HTTP_COUNT_OR_MODE_MISMATCH:${mode}:${phaseObservations.length}`);
    phases.push({ pair: pairIndex + 1, order: orderIndex + 1, mode, wallMs });
  }
}
lag.disable();
await lease.close();

const expectedPerMode = REQUESTS * 2;
for (const mode of ['bridge', 'direct'] as Mode[]) {
  const matching = observations.filter(item => item.mode === mode);
  if (matching.length !== expectedPerMode) throw new Error(`HTTP_COUNT_MISMATCH:${mode}:${matching.length}`);
  const expectedBodyKind = mode === 'bridge' ? 'object' : 'string';
  if (matching.some(item => item.requestBytes !== BODY_BYTES || item.route !== VAULT_ROUTE || item.providerUrl !== PROVIDER_URL || !item.bodyParity || item.bodyKind !== expectedBodyKind)) throw new Error(`PARITY_MISMATCH:${mode}`);
}
if (timings.length !== expectedPerMode) throw new Error(`BRIDGE_TIMING_COUNT_MISMATCH:${timings.length}`);
const bridgeVaultMs = timings.map(line => Number(line.match(/\bvaultHeadersMs=([0-9.]+)/)?.[1])).filter(Number.isFinite);
const bridgeToVaultMs = timings.map(line => Number(line.match(/\btimeToVaultMs=([0-9.]+)/)?.[1])).filter(Number.isFinite);
if (bridgeVaultMs.length !== expectedPerMode || bridgeToVaultMs.length !== expectedPerMode) throw new Error('BRIDGE_TIMING_PARSE_FAILED');

const compactPhases = phases.map(phase => ({
  pair: phase.pair, order: phase.order, mode: phase.mode, requests: phase.wallMs.length,
  p50WallMs: percentile(phase.wallMs, .50), p95WallMs: percentile(phase.wallMs, .95), maxWallMs: Math.max(...phase.wallMs),
}));
const eventLoopLagP99Ms = lag.percentile(99) / 1e6;
const result = {
  format: 'sulla-desktop-provider-bridge-comparison/v1', syntheticOnly: true,
  limits: { counterbalancedPairs: 2, requestsPerPhase: REQUESTS, exactBodyBytes: BODY_BYTES, totalRequests: observations.length, admissionBudgetBytes: 640 * 1024 * 1024 },
  parity: { vaultRoute: VAULT_ROUTE, providerUrl: PROVIDER_URL, bridgeHttpRequests: observations.filter(o => o.mode === 'bridge').length, directHttpRequests: observations.filter(o => o.mode === 'direct').length, syntheticUpstreamRequests: observations.length, requestBytesAllExact: observations.every(o => o.requestBytes === BODY_BYTES), bodyOrderAndContentExact: observations.every(o => o.bodyParity), bodyKinds: [...new Set(observations.map(o => `${o.mode}:${o.bodyKind}`))], responseBytes: [...new Set(observations.map(o => o.responseBytes))] },
  phases: compactPhases,
  bridgeTiming: { samples: timings.length, timeToVaultP50Ms: percentile(bridgeToVaultMs, .5), timeToVaultP95Ms: percentile(bridgeToVaultMs, .95), vaultHeadersP50Ms: percentile(bridgeVaultMs, .5), vaultHeadersP95Ms: percentile(bridgeVaultMs, .95) },
  vaultTransportTiming: { samples: observations.length, p50Ms: percentile(observations.map(o => o.transportMs), .5), p95Ms: percentile(observations.map(o => o.transportMs), .95) },
  process: { eventLoopLagP99Ms, rssObservedMiB: process.memoryUsage().rss / 1024 / 1024 },
  reproduction: eventLoopLagP99Ms >= 200 ? { reproduced: true, threshold: 'eventLoopLagP99Ms >= 200' } : { reproduced: false, threshold: 'eventLoopLagP99Ms >= 200', exactLimit: '2 counterbalanced pairs; 30 concurrent requests per phase; 2,097,152 serialized bytes each; synthetic in-memory SSE upstream' },
};
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
