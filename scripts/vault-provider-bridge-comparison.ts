// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Story: Jonathon can compare the actual Codex bridge with direct Desktop Vault streaming so bridge overhead and Vault time are not conflated.
 * Asked: 2026-12-15 · Source: delegated diagnostic brief for draft #3928.
 * Catches: a comparison that stops at an in-memory adapter instead of traversing the pinned Desktop transport, isolated Vault child, and HTTPS synthetic upstream.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import os from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';

import { ProviderCliBridgeService } from '../pkg/sulla-desktop/vault-broker/providerCliBridge';
import { DesktopStreamClient } from '../services/sulla-vault/scripts/load/DesktopStreamClient.js';
import { SyntheticUpstream } from '../services/sulla-vault/scripts/load/SyntheticUpstream.js';
import { CertificateFactory } from '../services/sulla-vault/scripts/load/TestAssets.js';
import { TestVaultInstance, type SyntheticServiceIdentities } from '../services/sulla-vault/scripts/load/TestVaultInstance.js';

const REQUESTS = 30;
const BODY_BYTES = 2_097_152;
const ACCOUNT_ID = 'synthetic-load';
const PROVIDER_URL = 'https://api.openai.com/v1/responses';
type Mode = 'bridge' | 'direct';

function exactCodexBody(): string {
  const value: Record<string, unknown> = {
    model: 'gpt-5-codex', stream: true, store: false,
    instructions: 'Synthetic diagnostic payload. Never send to a provider.',
    input: [{ role: 'user', content: [{ type: 'input_text', text: '' }] }],
  };
  const empty = Buffer.byteLength(JSON.stringify(value));
  (value.input as any[])[0].content[0].text = 'x'.repeat(BODY_BYTES - empty);
  const result = JSON.stringify(value);
  if (Buffer.byteLength(result) !== BODY_BYTES) throw new Error(`payload size mismatch: ${ Buffer.byteLength(result) }`);
  return result;
}

const body = exactCodexBody();
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)];
const latency = (values: number[]) => ({ samples: values.length, p50Ms: percentile(values, .5), p95Ms: percentile(values, .95), maxMs: Math.max(...values) });
const secret = () => randomBytes(48).toString('base64url');
const identities = (): SyntheticServiceIdentities => ({ broker: secret(), control: secret(), approval: secret(), files: secret(), bootstrap: secret() });
const now = Math.floor(Date.now() / 1000);
const context = {
  v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: '', org_id: 'synthetic-org',
  agent_id: 'load-harness-agent', pod_id: 'load-harness-pod', thread_id: 'synthetic-thread', job_id: 'synthetic-job',
  device_id: 'synthetic-device', credential_scope: { integration_id: 'openai', account_id: ACCOUNT_ID },
  scopes: [], iat: now, exp: now + 3600, jti: 'synthetic-jti',
} as any;

interface PhaseResult {
  pair: number; order: number; mode: Mode; requests: number;
  wall: ReturnType<typeof latency>;
  childReceivedToUpstream: ReturnType<typeof latency>;
  upstreamRequests: number; upstreamBodyBytes: number;
}

async function runPair(pair: number, order: readonly Mode[]) {
  const tempDirectory = await mkdtemp(join(os.tmpdir(), `sulla-vault-bridge-pair-${ pair }-`));
  const pairIdentities = identities();
  const certificates = await new CertificateFactory().create(tempDirectory);
  const upstream = new SyntheticUpstream(certificates.upstreamCertificatePem, await readFile(certificates.upstreamPrivateKeyPath));
  let vault: TestVaultInstance | undefined;
  let desktop: DesktopStreamClient | undefined;
  let lease: Awaited<ReturnType<ProviderCliBridgeService['create']>> | undefined;
  try {
    const upstreamAddress = await upstream.start();
    const databaseUrl = process.env[`SULLA_LOAD_DATABASE_URL_PAIR_${ pair }`]?.trim();
    if (!databaseUrl) throw new Error(`Missing isolated external PostgreSQL URL for pair ${ pair }`);
    process.env.SULLA_LOAD_DATABASE_URL = databaseUrl;
    vault = new TestVaultInstance({
      tempDir: tempDirectory,
      vaultCertificatePath: certificates.vaultCertificatePath,
      vaultPrivateKeyPath: certificates.vaultPrivateKeyPath,
      vaultCertificatePem: certificates.vaultCertificatePem,
      upstreamCertificatePath: certificates.upstreamCertificatePath,
      upstreamOrigin: upstreamAddress.origin,
      identities: pairIdentities,
      memoryBudgetBytes: 640 * 1024 * 1024,
    });
    await vault.start();
    const childPid = vault.pid;
    if (!childPid || childPid === process.pid) throw new Error('REAL_VAULT_CHILD_EVIDENCE_MISSING');
    const { principalId } = await vault.provisionSyntheticCredential();
    context.sub = principalId;
    process.env.XDG_DATA_HOME = join(tempDirectory, 'xdg-data');
    desktop = new DesktopStreamClient(vault.origin, upstreamAddress.origin, principalId, pairIdentities);
    await desktop.create();
    const broker = desktop.brokerClient();
    const timingLines: string[] = [];
    lease = await new ProviderCliBridgeService(() => { throw new Error('fixture broker must be injected'); }).create({
      context, provider: 'codex', accountId: ACCOUNT_ID, broker, logTiming: line => timingLines.push(line),
    });

    const directRequest = async(id: string): Promise<number> => {
      const started = performance.now();
      const request = broker.requestFor(context, {
        operation: 'provider.cli', ref: { integrationId: 'openai', accountId: ACCOUNT_ID }, url: PROVIDER_URL, method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-sulla-load-id': id, 'x-synthetic-load-mode': 'stream', 'x-synthetic-hold-seconds': '1' },
        body, injections: [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }], responseType: 'stream',
      });
      const response = await broker.executeStream(request);
      if (response.status !== 200) throw new Error(`direct status ${ response.status }`);
      await response.arrayBuffer();
      return performance.now() - started;
    };

    const bridgeRequest = async(id: string): Promise<number> => {
      const started = performance.now();
      const response = await new Promise<Response>((resolve, reject) => {
        const request = httpRequest(`${ lease!.config.baseUrl }/responses`, {
          method: 'POST', agent: false,
          headers: {
            authorization: `Bearer ${ lease!.config.environment.SULLA_PROVIDER_BRIDGE_TOKEN }`,
            'content-type': 'application/json', 'content-length': String(BODY_BYTES),
            'x-sulla-load-id': id, 'x-synthetic-load-mode': 'stream', 'x-synthetic-hold-seconds': '1',
          },
        }, incoming => {
          const headers = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) for (const item of value === undefined ? [] : Array.isArray(value) ? value : [value]) headers.append(name, item);
          resolve(new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status: incoming.statusCode ?? 0, headers }));
        });
        request.once('error', reject);
        request.end(body);
      });
      if (response.status !== 200) throw new Error(`bridge status ${ response.status }`);
      await response.arrayBuffer();
      return performance.now() - started;
    };

    // Real direct and actual bridge paths must each reach this pair's same HTTPS upstream before measurement.
    upstream.reset();
    await directRequest(`pair-${ pair }-preflight-direct`);
    const afterDirect = upstream.snapshot();
    await bridgeRequest(`pair-${ pair }-preflight-bridge`);
    const afterBridge = upstream.snapshot();
    if (afterDirect.totalStreamRequests !== 1 || afterDirect.requestBodyBytes !== BODY_BYTES ||
        afterBridge.totalStreamRequests !== 2 || afterBridge.requestBodyBytes !== BODY_BYTES * 2 || timingLines.length !== 1) {
      throw new Error(`REAL_UPSTREAM_PREFLIGHT_FAILED:${ JSON.stringify({ afterDirect, afterBridge, bridgeTimings: timingLines.length }) }`);
    }
    const preflight = { directUpstreamCount: 1, bridgeUpstreamCount: 1, bytesEach: BODY_BYTES, bridgeTimingSamples: timingLines.length };
    upstream.reset();
    timingLines.length = 0;

    const phases: PhaseResult[] = [];
    for (const [orderIndex, mode] of order.entries()) {
      const ids = Array.from({ length: REQUESTS }, () => `pair-${ pair }-${ mode }-${ randomUUID() }`);
      const before = upstream.snapshot();
      const wallMs = await Promise.all(ids.map(id => mode === 'bridge' ? bridgeRequest(id) : directRequest(id)));
      const after = upstream.snapshot();
      const received = await vault.readRequestTimings();
      const childMs = ids.map(id => {
        const atVault = received[id];
        const atUpstream = after.upstreamRequestAtNs[id];
        if (!atVault || !atUpstream) throw new Error(`CHILD_TIMING_EVIDENCE_MISSING:${ id }`);
        return Math.max(0, Number(BigInt(atUpstream) - BigInt(atVault)) / 1_000_000);
      });
      const upstreamRequests = after.totalStreamRequests - before.totalStreamRequests;
      const upstreamBodyBytes = after.requestBodyBytes - before.requestBodyBytes;
      if (upstreamRequests !== REQUESTS || upstreamBodyBytes !== REQUESTS * BODY_BYTES || after.maxRequestBodyBytes !== BODY_BYTES) {
        throw new Error(`MEASURED_UPSTREAM_PARITY_FAILED:${ JSON.stringify({ pair, mode, upstreamRequests, upstreamBodyBytes, max: after.maxRequestBodyBytes }) }`);
      }
      phases.push({ pair, order: orderIndex + 1, mode, requests: wallMs.length, wall: latency(wallMs), childReceivedToUpstream: latency(childMs), upstreamRequests, upstreamBodyBytes });
    }
    const expectedBridgeSamples = order.filter(mode => mode === 'bridge').length * REQUESTS;
    const bridgeVaultMs = timingLines.map(line => Number(line.match(/\bvaultHeadersMs=([0-9.]+)/)?.[1])).filter(Number.isFinite);
    const bridgeToVaultMs = timingLines.map(line => Number(line.match(/\btimeToVaultMs=([0-9.]+)/)?.[1])).filter(Number.isFinite);
    if (timingLines.length !== expectedBridgeSamples || bridgeVaultMs.length !== expectedBridgeSamples || bridgeToVaultMs.length !== expectedBridgeSamples) {
      throw new Error(`BRIDGE_TIMING_COUNT_MISMATCH:${ timingLines.length }:${ expectedBridgeSamples }`);
    }
    const status = await vault.status();
    if (status.pid !== childPid || status.exitCode !== null || status.signal !== null) throw new Error(`VAULT_CHILD_STATUS_FAILED:${ JSON.stringify(status) }`);
    return {
      phases,
      bridgeTiming: { samples: timingLines.length, timeToVault: latency(bridgeToVaultMs), vaultHeaders: latency(bridgeVaultMs) },
      child: { pid: childPid, parentPid: process.pid, distinctProcess: childPid !== process.pid, aliveAfterMeasurement: true, status },
      preflight,
    };
  } finally {
    await lease?.close().catch(() => undefined);
    await desktop?.close().catch(() => undefined);
    await vault?.stop().catch(() => undefined);
    await upstream.stop().catch(() => undefined);
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

const pairOrders: readonly (readonly Mode[])[] = [['bridge', 'direct'], ['direct', 'bridge']];
const pairs = [];
for (const [index, order] of pairOrders.entries()) pairs.push(await runPair(index + 1, order));
const phases = pairs.flatMap(pair => pair.phases);
const totalPerMode = (mode: Mode) => phases.filter(phase => phase.mode === mode).reduce((sum, phase) => sum + phase.requests, 0);
if (totalPerMode('bridge') !== REQUESTS * 2 || totalPerMode('direct') !== REQUESTS * 2) throw new Error('COUNTERBALANCED_TOTAL_MISMATCH');

const result = {
  format: 'sulla-desktop-provider-bridge-comparison/v2', syntheticOnly: true,
  topology: { transport: 'DesktopVaultTransport node-pinned', vaultChildren: pairs.map(pair => pair.child), externalDatabase: 'synthetic PostgreSQL service; isolated database per pair', upstream: 'local HTTPS SyntheticUpstream per pair', inMemorySseStub: false },
  limits: { counterbalancedPairs: 2, requestsPerPhase: REQUESTS, exactBodyBytes: BODY_BYTES, measuredBridgeRequests: totalPerMode('bridge'), measuredDirectRequests: totalPerMode('direct') },
  preflights: pairs.map(pair => pair.preflight), phases,
  bridgeTimingByPair: pairs.map(pair => pair.bridgeTiming),
  childTimingByPhase: phases.map(({ pair, order, mode, childReceivedToUpstream }) => ({ pair, order, mode, ...childReceivedToUpstream })),
  resetWindows: 'Each pair uses a new Vault child, PostgreSQL database, TLS certificates, and HTTPS upstream; counters reset after both preflights and never between the two measured phases.',
};
process.stdout.write(`${ JSON.stringify(result, null, 2) }\n`);
