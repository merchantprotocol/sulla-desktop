// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { Agent, fetch as undiciFetch } from 'undici';

export interface StreamRequestOptions {
  id?: string;
  holdSeconds: number;
  body: Record<string, unknown>;
  cancelAfterHeaders?: boolean;
}

export interface StreamHeaderResult {
  id: string;
  elapsedMs: number | null;
  status: number | null;
  canceled: boolean;
  failed: boolean;
  failureKind?: string;
  failureDetail?: string;
}

export interface StreamCallOutcome extends StreamHeaderResult { receivedBytes: number }

/** Direct synthetic CLI client; it never routes through the Desktop app or broker service identity. */
export class ProviderCliStreamClient {
  private readonly agent: Agent;

  constructor(
    private readonly vaultOrigin: string,
    private readonly capability: string,
    vaultCertificatePem: Buffer,
  ) {
    const vault = new URL(vaultOrigin);
    if (vault.protocol !== 'https:' || vault.hostname !== '127.0.0.1' || vault.port === '30135') {
      throw new Error('Provider CLI load harness must target its isolated loopback TLS vault');
    }
    this.agent = new Agent({ connect: { ca: vaultCertificatePem }, connections: 1_000 });
  }

  open(options: StreamRequestOptions): ProviderCliStreamCall {
    return new ProviderCliStreamCall(this.vaultOrigin, this.capability, this.agent, options);
  }

  async close(): Promise<void> { await this.agent.close(); }
}

/** One independently abortable capability-authenticated stream to the direct provider-shaped API. */
export class ProviderCliStreamCall {
  readonly id: string;
  readonly headers: Promise<StreamHeaderResult>;
  readonly done: Promise<StreamCallOutcome>;
  private readonly controller = new AbortController();
  private resolveHeaders!: (value: StreamHeaderResult) => void;

  constructor(
    private readonly vaultOrigin: string,
    private readonly capability: string,
    private readonly agent: Agent,
    private readonly options: StreamRequestOptions,
  ) {
    this.id = options.id ?? randomUUID();
    this.headers = new Promise(resolve => { this.resolveHeaders = resolve; });
    this.done = this.run();
  }

  abort(): void { this.controller.abort(); }

  private async run(): Promise<StreamCallOutcome> {
    const startedAt = process.hrtime.bigint();
    let headerResult: StreamHeaderResult = { id: this.id, elapsedMs: null, status: null, canceled: false, failed: false };
    let receivedBytes = 0;
    try {
      const body = JSON.stringify({ ...this.options.body, sullaSyntheticHoldSeconds: this.options.holdSeconds });
      const response = await undiciFetch(`${ this.vaultOrigin }/v1/provider-cli/openai/v1/responses`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ this.capability }`,
          'content-type': 'application/json',
          'x-sulla-call-id': this.id,
        },
        body,
        dispatcher: this.agent as never,
        signal: this.controller.signal,
      });
      headerResult = {
        id: this.id,
        elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
        status: response.status,
        canceled: false,
        failed: !response.ok,
      };
      if (!response.ok) {
        let failureKind: string | undefined;
        let failureDetail: string | undefined;
        try {
          const body = await response.clone().json() as { error?: unknown; message?: unknown };
          if (typeof body.error === 'string') failureKind = body.error;
          if (typeof body.message === 'string') failureDetail = body.message.slice(0, 300);
        } catch { /* response body is not safe JSON */ }
        if (failureKind) headerResult.failureKind = failureKind;
        if (failureDetail) headerResult.failureDetail = failureDetail.replaceAll(this.capability, '[synthetic capability]');
      }
      this.resolveHeaders(headerResult);
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return { ...headerResult, receivedBytes };
      }
      if (this.options.cancelAfterHeaders) {
        await response.body.cancel().catch(() => undefined);
        return { ...headerResult, receivedBytes };
      }
      const reader = response.body.getReader();
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          receivedBytes += next.value.byteLength;
        }
      } finally { reader.releaseLock(); }
      return { ...headerResult, receivedBytes };
    } catch (error) {
      const canceled = this.controller.signal.aborted;
      const failure = error as Error & { code?: unknown; cause?: { code?: unknown; message?: unknown } };
      const failureKind = canceled ? undefined : String(failure.cause?.code ?? failure.code ?? failure.name ?? 'UnknownError');
      const failureDetail = canceled ? undefined : `${ failure.message ?? 'Unknown error' }${ failure.cause?.message ? `; cause=${ String(failure.cause.message) }` : '' }`
        .replaceAll(this.capability, '[synthetic capability]');
      headerResult = {
        ...headerResult,
        canceled,
        failed: !canceled,
        ...(failureKind ? { failureKind } : {}),
        ...(failureDetail ? { failureDetail: failureDetail.slice(0, 300) } : {}),
      };
      this.resolveHeaders(headerResult);
      return { ...headerResult, receivedBytes };
    }
  }
}
