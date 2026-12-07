// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';

import type { BrokerExecuteRequest } from '../../src/contracts.js';
import { BrokerStreamSender } from '../../src/localAuthority/BrokerStreamSender.js';
import type { LocalAuthorityHost } from '../../src/localAuthority/LocalAuthorityHost.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../../src/localAuthority/UpstreamHttpClient.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../../src/localAuthority/LocalAuthorityTypes.js';

/** A real loopback HTTP server standing in for a provider (the only faked edge). */
export class LocalUpstream {
  private constructor(readonly port: number, private readonly server: Server) {}

  static async listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<LocalUpstream> {
    const server = createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Synthetic upstream did not bind');
    return new LocalUpstream(address.port, server);
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

/** Adapts the loopback HTTP server to the production client's HTTPS request seam. */
class LocalHttpUpstreamRequestFactory implements UpstreamHttpRequestFactory {
  constructor(private readonly port: number) {}

  request(options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    const request = httpRequest({
      hostname: '127.0.0.1', port: this.port, path: options.path, method: options.method, headers: options.headers, timeout: options.timeout,
    }, callback);
    request.once('socket', socket => socket.once('connect', () => setImmediate(() => socket.emit('secureConnect'))));
    return request;
  }
}

export class RecordingSink implements BrokerStreamSink {
  readonly statuses: number[] = [];
  readonly headers: Record<string, string>[] = [];
  readonly chunks: Buffer[] = [];
  ended = false;
  destroyedWith?: Error;
  private abortCallback?: () => void;

  start(status: number, headers: Record<string, string> = {}): void { this.statuses.push(status); this.headers.push(headers); }
  write(chunk: Buffer): boolean { this.chunks.push(Buffer.from(chunk)); return true; }
  onceDrain(): () => void { return () => {}; }
  reserveResponseBytes(): boolean { return true; }
  end(): void { this.ended = true; }
  destroy(error: Error): void { this.destroyedWith = error; }
  onAbort(callback: () => void): void { this.abortCallback = callback; }
  get body(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}

/** Wires the real BrokerStreamSender to the real UpstreamHttpClient against a loopback upstream. */
export function credentialStreamSender(port: number, secret: string, path = '/v1/messages'): {
  sender: BrokerStreamSender; prepared: PreparedBrokerRequest; input: BrokerExecuteRequest;
} {
  const target = Object.assign(new URL(`https://synthetic.example:${ port }${ path }`), { pinnedAddress: '127.0.0.1', pinnedFamily: 4 as const });
  const host = {
    generation: 1,
    inFlight: new Set<ClientRequest>(),
    requireGeneration: () => {},
    brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
  } as unknown as LocalAuthorityHost;
  Object.assign(host, { parts: { upstream: new UpstreamHttpClient(host, undefined, undefined, new LocalHttpUpstreamRequestFactory(port)) } });
  return {
    sender: new BrokerStreamSender(host),
    prepared: {
      target,
      headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
      body: { model: 'synthetic', stream: true },
      secrets: [secret],
      generation: 1,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest,
    input: {
      operation: 'provider.cli',
      ref: { integrationId: 'anthropic', accountId: 'synthetic-account' },
      url: target.toString(),
      method: 'POST',
      injections: [],
      responseType: 'stream',
    } as BrokerExecuteRequest,
  };
}
