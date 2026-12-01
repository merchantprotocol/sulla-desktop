// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { Agent, fetch as undiciFetch, type Response } from 'undici';

import type { SyntheticServiceIdentities } from './TestVaultInstance.js';

export interface ProbeResult { elapsedMs: number; status: number; failed: boolean }
export interface ObservedProbeResult {
  requestId: string;
  startedAtNs: string;
  completedAtNs: string;
  elapsedMs: number;
  status: number | null;
  failed: boolean;
  retryAfter: string | null;
  errorCode: string | null;
}

/** Short health, integration-credential metadata and buffered broker/execute probes. */
export class VaultProbeClient {
  private readonly agent: Agent;

  constructor(
    private readonly origin: string,
    private readonly syntheticUpstreamOrigin: string,
    private readonly principalId: string,
    private readonly identities: SyntheticServiceIdentities,
    vaultCertificate: Buffer,
  ) {
    if (new URL(origin).port === '30135') throw new Error('Refusing to probe the real vault port');
    this.agent = new Agent({ connect: { ca: vaultCertificate }, connections: 64 });
  }

  async runGroup(kind: 'credentialLookup' | 'brokerExecute' | 'health', count: number): Promise<ProbeResult[]> {
    return Promise.all(Array.from({ length: count }, () => this.runOne(kind)));
  }

  async runObservedGroup(kind: 'brokerExecute' | 'status' | 'vaultList', count: number): Promise<ObservedProbeResult[]> {
    return Promise.all(Array.from({ length: count }, () => kind === 'vaultList' ? this.runVaultList() : this.runObserved(kind)));
  }

  async runMalformedBody(): Promise<ObservedProbeResult> {
    return this.runRawBody('{');
  }

  async runOversizedBody(sizeBytes = 36 * 1024 * 1024 + 1): Promise<ObservedProbeResult> {
    const overhead = Buffer.byteLength('{"filler":""}');
    const body = `{"filler":"${ 'x'.repeat(Math.max(1, sizeBytes - overhead)) }"}`;
    return this.runRawBody(body);
  }

  async close(): Promise<void> { await this.agent.close(); }

  private async runOne(kind: 'credentialLookup' | 'brokerExecute' | 'health'): Promise<ProbeResult> {
    const startedAt = process.hrtime.bigint();
    let status = 0;
    let failed = false;
    const id = randomUUID();
    try {
      const commonHeaders = {
        'x-sulla-service-id': 'sulla-tools',
        authorization: `Bearer ${ this.identities.broker }`,
      };
      let path = '/healthz';
      let method = 'GET';
      let headers: Record<string, string> = {};
      let body: string | undefined;
      if (kind === 'credentialLookup') {
        path = '/v1/broker/integrations/openai/metadata?accountId=synthetic-load';
        headers = commonHeaders;
      } else if (kind === 'brokerExecute') {
        path = '/v1/broker/execute';
        method = 'POST';
        headers = { ...commonHeaders, 'content-type': 'application/json' };
        body = JSON.stringify({
          claims: {
            sub: this.principalId,
            agent_id: 'load-harness-agent',
            pod_id: 'load-harness-pod',
            credential_scope: { integration_id: 'openai', account_id: 'synthetic-load' },
          },
          operation: 'provider.discovery',
          ref: { integrationId: 'openai', accountId: 'synthetic-load' },
          url: `${ this.syntheticUpstreamOrigin }/v1/models`,
          method: 'GET',
          headers: { 'x-sulla-load-id': id, 'x-synthetic-load-mode': 'short' },
          injections: [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }],
          responseType: 'json',
        });
      }
      const response = await undiciFetch(`${ this.origin }${ path }`, {
        method,
        headers,
        ...(body ? { body } : {}),
        dispatcher: this.agent as never,
      });
      status = response.status;
      failed = !response.ok;
      await response.arrayBuffer();
    } catch {
      failed = true;
    }
    return { elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000, status, failed };
  }

  private async runObserved(kind: 'brokerExecute' | 'status'): Promise<ObservedProbeResult> {
    const requestId = randomUUID();
    const startedAt = process.hrtime.bigint();
    const commonHeaders = {
      'x-sulla-service-id': kind === 'status' ? 'sulla-desktop-control' : 'sulla-tools',
      authorization: `Bearer ${ kind === 'status' ? this.identities.control : this.identities.broker }`,
      'x-sulla-load-id': requestId,
    };
    let status: number | null = null;
    let retryAfter: string | null = null;
    let errorCode: string | null = null;
    let failed = false;
    let elapsedMs = 0;
    try {
      const response = kind === 'status'
        ? await undiciFetch(`${ this.origin }/v1/desktop/status`, { headers: commonHeaders, dispatcher: this.agent as never, signal: AbortSignal.timeout(30_000) })
        : await undiciFetch(`${ this.origin }/v1/broker/execute`, {
          method: 'POST',
          headers: { ...commonHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            claims: {
              sub: this.principalId,
              agent_id: 'load-harness-agent',
              pod_id: 'load-harness-pod',
              credential_scope: { integration_id: 'openai', account_id: 'synthetic-load' },
            },
            operation: 'provider.discovery',
            ref: { integrationId: 'openai', accountId: 'synthetic-load' },
            url: `${ this.syntheticUpstreamOrigin }/v1/models`,
            method: 'GET',
            headers: { 'x-sulla-load-id': requestId, 'x-synthetic-load-mode': 'short' },
            injections: [{ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' }],
            responseType: 'json',
          }),
          dispatcher: this.agent as never,
          signal: AbortSignal.timeout(30_000),
        });
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      errorCode = this.safeErrorCode(response.headers.get('x-sulla-vault-error'));
      failed = !response.ok;
      if (!response.ok) errorCode ??= await this.readErrorCode(response);
      await response.arrayBuffer();
    } catch (error) {
      failed = true;
      errorCode = this.safeTransportErrorCode(error);
    }
    elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const completedAtNs = process.hrtime.bigint().toString();
    return { requestId, startedAtNs: startedAt.toString(), completedAtNs, elapsedMs, status, failed, retryAfter, errorCode };
  }

  private async runVaultList(): Promise<ObservedProbeResult> {
    const requestId = randomUUID();
    const startedAt = process.hrtime.bigint();
    let status: number | null = null;
    let retryAfter: string | null = null;
    let errorCode: string | null = null;
    let failed = false;
    try {
      const response = await this.fetchWebsiteMetadata(requestId);
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      failed = !response.ok;
      if (!response.ok) {
        errorCode = this.safeErrorCode(response.headers.get('x-sulla-vault-error')) ?? await this.readErrorCode(response);
        await response.arrayBuffer();
      } else {
        const metadata = await response.json() as { accounts?: unknown };
        const accounts = Array.isArray(metadata.accounts) ? metadata.accounts as Array<{ accountId?: unknown }> : [];
        for (const account of accounts) {
          if (typeof account.accountId !== 'string' || !account.accountId) continue;
          const detail = await this.fetchWebsiteMetadata(requestId, account.accountId);
          status = detail.status;
          retryAfter = detail.headers.get('retry-after');
          if (!detail.ok) {
            failed = true;
            errorCode = this.safeErrorCode(detail.headers.get('x-sulla-vault-error')) ?? await this.readErrorCode(detail);
            await detail.arrayBuffer();
            break;
          }
          await detail.arrayBuffer();
        }
      }
    } catch (error) {
      failed = true;
      errorCode = this.safeTransportErrorCode(error);
    }
    const completedAtNs = process.hrtime.bigint();
    return {
      requestId,
      startedAtNs: startedAt.toString(),
      completedAtNs: completedAtNs.toString(),
      elapsedMs: Number(completedAtNs - startedAt) / 1_000_000,
      status,
      failed,
      retryAfter,
      errorCode,
    };
  }

  private fetchWebsiteMetadata(requestId: string, accountId?: string): Promise<Response> {
    const query = accountId ? `?accountId=${ encodeURIComponent(accountId) }` : '';
    return undiciFetch(`${ this.origin }/v1/broker/integrations/website/metadata${ query }`, {
      headers: {
        'x-sulla-service-id': 'sulla-tools',
        authorization: `Bearer ${ this.identities.broker }`,
        'x-sulla-load-id': requestId,
      },
      dispatcher: this.agent as never,
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async runRawBody(body: string): Promise<ObservedProbeResult> {
    const requestId = randomUUID();
    const startedAt = process.hrtime.bigint();
    let status: number | null = null;
    let retryAfter: string | null = null;
    let errorCode: string | null = null;
    let failed = false;
    let elapsedMs = 0;
    try {
      const response = await undiciFetch(`${ this.origin }/v1/broker/execute-stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sulla-load-id': requestId,
          'x-sulla-service-id': 'sulla-tools',
          authorization: `Bearer ${ this.identities.broker }`,
        },
        body,
        dispatcher: this.agent as never,
        signal: AbortSignal.timeout(60_000),
      });
      status = response.status;
      retryAfter = response.headers.get('retry-after');
      errorCode = this.safeErrorCode(response.headers.get('x-sulla-vault-error'));
      elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      failed = !response.ok;
      if (!response.ok) errorCode ??= await this.readErrorCode(response);
      await response.arrayBuffer();
    } catch (error) {
      failed = true;
      elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      errorCode = this.safeTransportErrorCode(error);
    }
    return { requestId, startedAtNs: startedAt.toString(), completedAtNs: process.hrtime.bigint().toString(), elapsedMs, status, failed, retryAfter, errorCode };
  }

  private safeErrorCode(raw: string | null): string | null {
    return raw && /^[a-z][a-z0-9_:-]{0,80}$/i.test(raw) ? raw : null;
  }

  private safeTransportErrorCode(error: unknown): string {
    const value = error as Error & { code?: unknown; cause?: { code?: unknown } };
    const candidate = value?.cause?.code ?? value?.code ?? value?.name;
    return this.safeErrorCode(typeof candidate === 'string' ? candidate : null) ?? 'request_failed';
  }

  private async readErrorCode(response: Response): Promise<string | null> {
    if (!response.headers.get('content-type')?.includes('json')) return null;
    try {
      const body = await response.clone().json() as Record<string, unknown>;
      return this.safeErrorCode(typeof body.error === 'string' ? body.error : typeof body.code === 'string' ? body.code : null);
    } catch { return null; }
  }
}
