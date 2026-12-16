// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import http from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { configuredVaultBrokerProvider } from '../../../vault-broker';
import { VaultBusyRetryPolicy } from '../../../vault-broker/VaultBusyRetryPolicy';
import Logging from '@pkg/utils/logging';
import { getIntegrationService } from '../../services/IntegrationService';

import type { ToolExecutionContext } from '../executionContext';

const logger = Logging.background;
const MAX_GIT_REQUEST_BYTES = 128 * 1024 * 1024;
const HOP_BY_HOP_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

class GitBrokerHeaderAdapter {
  toRecord(headers: http.IncomingHttpHeaders | Headers, bodyWasDecoded = false): Record<string, string> {
    return Object.fromEntries(this.entries(headers).flatMap(([name, value]) => {
      const normalizedName = name.toLowerCase();
      // Fetch decodes response bodies before exposing Response.body; forwarding this
      // stale label would make Git (or another downstream client) decode the bytes twice.
      if (HOP_BY_HOP_HEADERS.has(normalizedName) || (bodyWasDecoded && normalizedName === 'content-encoding') || typeof value !== 'string') return [];
      return [[name, value]];
    }));
  }

  names(headers: http.IncomingHttpHeaders | Headers): string[] {
    return this.entries(headers).map(([name]) => name.toLowerCase());
  }

  private entries(headers: http.IncomingHttpHeaders | Headers): Array<[string, unknown]> {
    const fetchHeaders = headers as Headers & { forEach?: (callback: (value: string, name: string) => void) => void };
    if (typeof fetchHeaders.entries === 'function') return [...fetchHeaders.entries()];
    if (typeof fetchHeaders.forEach === 'function') {
      const entries: Array<[string, unknown]> = [];
      fetchHeaders.forEach((value, name) => entries.push([name, value]));
      return entries;
    }
    return Object.entries(headers);
  }
}

function githubRepositoryPath(remoteUrl: string): string {
  const normalized = remoteUrl.startsWith('git@github.com:')
    ? `https://github.com/${ remoteUrl.slice('git@github.com:'.length) }`
    : remoteUrl;
  const url = new URL(normalized);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') {
    throw new Error('github.git broker transport only supports https://github.com repositories');
  }
  const path = url.pathname.replace(/\/$/, '');
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(path)) {
    throw new Error('GitHub remote must identify exactly one owner/repository');
  }
  return path.endsWith('.git') ? path : `${ path }.git`;
}

/** Narrow a verified GitHub caller context to the repository resolved by git. */
export function scopeGitHubRepositoryContext(
  ctx: ToolExecutionContext,
  accountId: string,
  repository: string,
): ToolExecutionContext {
  const scope = ctx.credential_scope;
  if (scope && (
    scope.integration_id !== 'github' ||
    scope.account_id !== accountId ||
    (scope.repository !== undefined && scope.repository !== repository)
  )) {
    throw new Error('github.git requires a signed credential scope for the active account and repository');
  }
  return {
    ...ctx,
    credential_scope: { integration_id: 'github', account_id: accountId, repository },
  };
}

async function readBody(request: http.IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.byteLength;
    if (total > MAX_GIT_REQUEST_BYTES) throw new Error('github.git request exceeds local broker bound');
    chunks.push(buffer);
  }
  if (!chunks.length) return undefined;
  return Buffer.concat(chunks, total).toString('base64');
}

export async function withGitHubBrokerRemote<T>(
  ctx: ToolExecutionContext | undefined,
  remoteUrl: string,
  run: (proxyUrl: string) => Promise<T>,
): Promise<T> {
  if (!ctx) throw new Error('github.git requires a verified tool execution context');
  const repositoryPath = githubRepositoryPath(remoteUrl);
  const repository = repositoryPath.slice(1).replace(/\.git$/, '');
  const transportToken = crypto.randomBytes(24).toString('base64url');
  const scopedPath = `/${ transportToken }${ repositoryPath }`;
  const accountId = await getIntegrationService().getActiveAccountId('github');
  // For agent-local Git the tools service cannot inspect absolutePath because
  // that path exists only in the worker. The canonical Git worker resolves the
  // remote first; narrow the already-verified caller context here from that URL.
  const brokerContext = scopeGitHubRepositoryContext(ctx, accountId, repository);
  const broker = configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
  const headerAdapter = new GitBrokerHeaderAdapter();
  const vaultBusyRetry = new VaultBusyRetryPolicy();

  const server = http.createServer(async(request, response) => {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    let forwardedBytes = 0;
    let logged = false;
    const service = (request.url ?? '').includes('git-receive-pack') ? 'receive-pack' : 'upload-pack';
    const logEnd = (endedBy: string, reason?: unknown) => {
      if (logged) return;
      logged = true;
      const error = reason instanceof Error ? { name: reason.name, code: (reason as NodeJS.ErrnoException).code, message: reason.message.split(transportToken).join('[broker token redacted]') } : reason;
      logger.info(JSON.stringify({ component: 'github.git.broker', requestId, repository, service, startedAt: new Date(startedAt).toISOString(), bytesForwarded: forwardedBytes, durationMs: Date.now() - startedAt, endedBy, ...(error ? { reason: error } : {}) }));
    };
    const abort = new AbortController();
    request.once('aborted', () => { abort.abort(new Error('downstream request aborted')); logEnd('downstream-abort', 'request aborted'); });
    request.once('close', () => {
      if (!request.complete) { abort.abort(new Error('downstream request closed before completion')); logEnd('downstream-close', 'request closed before completion'); }
    });
    response.once('close', () => {
      if (!response.writableEnded) { abort.abort(new Error('downstream response closed')); logEnd('downstream-close', 'response closed before end'); }
    });
    try {
      const incoming = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (!incoming.pathname.startsWith(`${ scopedPath }/`)) {
        response.writeHead(404).end();
        return;
      }
      const headers = headerAdapter.toRecord(request.headers);
      const body = await readBody(request);
      const brokerRequest = broker.requestFor(brokerContext, {
        operation:    'github.git',
        ref:          { integrationId: 'github', accountId },
        url:          `https://github.com${ incoming.pathname.slice(transportToken.length + 1) }${ incoming.search }`,
        method:       request.method ?? 'GET',
        headers: { ...headers, 'x-sulla-git-request-id': requestId },
        ...(body === undefined ? {} : { body, bodyEncoding: 'base64' as const }),
        injections:   [{ field: 'token', target: 'header', name: 'authorization', scheme: 'GitHubBasic' }],
        responseType: 'binary-stream',
      });
      const upstream = incoming.pathname.endsWith('/git-upload-pack')
        ? await vaultBusyRetry.run(() => broker.executeStream(brokerRequest, abort.signal), abort.signal)
        // receive-pack can mutate a repository; never replay it after a request may have started.
        : await broker.executeStream(brokerRequest, abort.signal);
      logger.debug(JSON.stringify({
        component: 'github.git.broker',
        requestId,
        status: upstream.status,
        responseHeaderNames: headerAdapter.names(upstream.headers),
      }));
      response.writeHead(upstream.status, headerAdapter.toRecord(upstream.headers, true));
      if (upstream.body) {
        const counter = new Transform({ transform(chunk, _encoding, callback) { forwardedBytes += chunk.length; callback(null, chunk); } });
        await pipeline(Readable.fromWeb(upstream.body as any), counter, response);
      } else response.end();
      logEnd('upstream-end');
    } catch (error) {
      logEnd(abort.signal.aborted ? 'abort-signal' : response.headersSent ? 'pipeline-error' : 'upstream-error', error);
      abort.abort();
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' });
      response.end('github.git broker failed');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Git commands always run in the Sulla VM (or an agent container inside the Sulla VM), so
    // host loopback is unreachable even when there is no container binding.
    server.listen(0, '0.0.0.0', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('github.git broker did not bind a TCP port');
  try {
    // The callback always runs through runCommand's guest shell, regardless of
    // whether the caller itself has a pod id.  Container callers reach the tool
    // over MCP, but git still runs in the Sulla VM, where the Desktop broker is exposed
    // through host.sulla.internal rather than the container-only named relay.
    return await run(`http://host.sulla.internal:${ address.port }${ scopedPath }`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

