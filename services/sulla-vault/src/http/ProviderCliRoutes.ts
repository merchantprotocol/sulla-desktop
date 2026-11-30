// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import type { ProviderCliLeaseGrant, ProviderCliOperation, ProviderCliProvider, ProviderCliCapabilityService } from '../localAuthority/ProviderCliCapabilityService.js';
import type { ProviderCliExecutionPort } from '../localAuthority/ProviderCliExecution.js';
import type { VaultCallInstrumentation } from '../observability/VaultCallInstrumentation.js';
import { LocalVaultError } from '../localAuthority/LocalVaultError.js';
import type { BrokerStreamSink } from '../localAuthority/LocalAuthorityTypes.js';
import type { VaultRequestInput } from './VaultRequestInput.js';

interface ProviderCliRequestContext {
  grant: ProviderCliLeaseGrant;
  operation: ProviderCliOperation;
  provider: ProviderCliProvider;
  callId: string;
  body?: Record<string, unknown>;
}

/**
 * Provider-shaped CLI endpoints and the Desktop-only lease lifecycle API. Register before the
 * app-wide JSON parser so capability authentication and the 32 MiB route parser run first.
 */
export class ProviderCliRoutes {
  static readonly MAX_BODY_BYTES = 32 * 1024 * 1024;
  static readonly leasePath = '/v1/desktop/provider-cli/leases';

  private readonly requestContexts = new WeakMap<Request, ProviderCliRequestContext>();

  constructor(
    private readonly capabilities: ProviderCliCapabilityService,
    private readonly executor: ProviderCliExecutionPort,
    private readonly input: VaultRequestInput,
    private readonly calls?: VaultCallInstrumentation,
  ) {}

  register(app: express.Express): void {
    this.registerLifecycle(app);
    this.registerProviderRoute(app, '/v1/provider-cli/anthropic/v1/messages', 'anthropic', 'anthropic.messages', 'x-api-key');
    this.registerProviderRoute(app, '/v1/provider-cli/openai/v1/responses', 'openai', 'openai.responses', 'authorization');
    this.registerProviderRoute(app, '/v1/provider-cli/openai/v1/chat/completions', 'openai', 'openai.chat_completions', 'authorization');
  }

  private registerLifecycle(app: express.Express): void {
    const authorize = (request: Request, _response: Response, next: NextFunction): void => {
      try {
        const identity = this.input.serviceIdentity(request);
        this.capabilities.assertDesktopIdentity(identity.serviceId, identity.token);
        next();
      } catch (error) { next(error); }
    };

    app.post(ProviderCliRoutes.leasePath, authorize, express.json({ limit: '64kb' }), async(request, response) => {
      const identity = this.input.serviceIdentity(request);
      const lease = await this.capabilities.mint(
        request.body, identity.serviceId, identity.token, request.header('x-sulla-workload-assertion'),
      );
      response.setHeader('Cache-Control', 'no-store');
      response.status(201).json({
        leaseId: lease.leaseId,
        capability: lease.capability,
        expiresAt: new Date(lease.expiresAt).toISOString(),
        // The later Desktop issuer signs these Vault-derived owner/generation claims with the workload tuple.
        subjectId: lease.subjectId,
        generation: lease.generation,
      });
    });
    app.post(`${ ProviderCliRoutes.leasePath }/:leaseId/renew`, authorize, async(request, response) => {
      const identity = this.input.serviceIdentity(request);
      const lease = await this.capabilities.renew(
        this.pathLeaseId(request), identity.serviceId, identity.token, request.header('x-sulla-workload-assertion'),
      );
      response.setHeader('Cache-Control', 'no-store');
      response.json({ leaseId: lease.leaseId, expiresAt: new Date(lease.expiresAt).toISOString() });
    });
    app.delete(`${ ProviderCliRoutes.leasePath }/:leaseId`, authorize, async(request, response) => {
      const identity = this.input.serviceIdentity(request);
      await this.capabilities.revoke(
        this.pathLeaseId(request), identity.serviceId, identity.token, request.header('x-sulla-workload-assertion'),
      );
      response.status(204).end();
    });
  }

  private registerProviderRoute(
    app: express.Express,
    path: string,
    provider: ProviderCliProvider,
    operation: ProviderCliOperation,
    authHeader: 'x-api-key' | 'authorization',
  ): void {
    app.post(path,
      async(request, response, next) => {
        try {
          response.setHeader('Cache-Control', 'no-store');
          const timeline = this.calls?.timelineFor(request);
          const grant = timeline
            ? await timeline.measureAsync('callerIdentityMs', () => this.capabilities.authorizeCapability(this.extractCapability(request, authHeader), provider, operation))
            : await this.capabilities.authorizeCapability(this.extractCapability(request, authHeader), provider, operation);
          const callId = timeline?.callId ?? this.callId(request.header('x-sulla-call-id'));
          response.setHeader('x-sulla-call-id', callId);
          this.requestContexts.set(request, { grant, operation, provider, callId });
          next();
        } catch (error) { next(error); }
      },
      (request, response, next) => this.parseProviderBody(request, response, next),
      async(request, response) => {
        const context = this.requestContexts.get(request);
        if (!context?.body) throw new LocalVaultError('invalid_request', 400, 'Provider request body is invalid');
        const abort = new AbortController();
        this.capabilities.registerActiveStream(context.grant, context.operation, abort);
        response.once('close', () => {
          if (!response.writableEnded) abort.abort(new LocalVaultError('upstream_failed', 499, 'Provider CLI client disconnected'));
        });
        const sink: BrokerStreamSink = {
          start: (status, headers) => {
            this.calls?.timelineFor(request)?.setStatus(status);
            response.status(status);
            for (const [name, value] of Object.entries(this.safeResponseHeaders(headers))) response.setHeader(name, value);
            response.setHeader('x-sulla-call-id', context.callId);
            response.setHeader('Cache-Control', 'no-store');
            response.flushHeaders();
          },
          write: chunk => {
            this.calls?.timelineFor(request)?.addResponseBytes(chunk.byteLength);
            return response.write(chunk);
          },
          onceDrain: callback => { response.once('drain', callback); },
          end: () => response.end(),
          destroy: error => response.destroy(error),
          onAbort: callback => {
            const invoke = () => callback();
            abort.signal.addEventListener('abort', invoke, { once: true });
            if (abort.signal.aborted) invoke();
          },
        };
        try {
          await this.executor.executeProviderCli({
            grant: context.grant,
            operation: context.operation,
            body: context.body,
            headers: this.providerHeaders(request, context.provider),
            callId: context.callId,
            signal: abort.signal,
          }, sink, this.calls?.timelineFor(request));
        } finally {
          this.capabilities.unregisterActiveStream(context.grant.leaseId, abort);
          this.requestContexts.delete(request);
        }
      },
    );
  }

  private parseProviderBody(request: Request, response: Response, next: NextFunction): void {
    const context = this.requestContexts.get(request);
    if (!context) { next(new LocalVaultError('invalid_provider_cli_capability', 401, 'Provider CLI capability is invalid')); return; }
    const announcedBytes = Number(request.header('content-length'));
    if (Number.isFinite(announcedBytes) && announcedBytes > ProviderCliRoutes.MAX_BODY_BYTES) {
      request.resume();
      next(new LocalVaultError('request_too_large', 413, 'Provider request body is too large'));
      return;
    }
    if (!request.is('application/json')) {
      request.resume();
      next(new LocalVaultError('invalid_request', 400, 'Provider request must use application/json'));
      return;
    }

    express.raw({ type: 'application/json', limit: ProviderCliRoutes.MAX_BODY_BYTES })(request, response, error => {
      if (error) {
        const status = typeof error === 'object' && error !== null && 'status' in error && error.status === 413 ? 413 : 400;
        next(new LocalVaultError(status === 413 ? 'request_too_large' : 'invalid_request', status, status === 413 ? 'Provider request body is too large' : 'Provider request body is invalid'));
        return;
      }
      try {
        if (!Buffer.isBuffer(request.body)) throw new Error('no-json-body');
        this.calls?.recordRequestBytes(request, request.body.byteLength);
        const body = JSON.parse(request.body.toString('utf8')) as unknown;
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not-an-object');
        this.capabilities.assertRequestBinding(context.grant, body);
        context.body = body as Record<string, unknown>;
        next();
      } catch (parseError) {
        if (parseError instanceof LocalVaultError) next(parseError);
        else next(new LocalVaultError('invalid_request', 400, 'Provider request body is invalid JSON'));
      }
    });
  }

  private extractCapability(request: Request, authHeader: 'x-api-key' | 'authorization'): string | undefined {
    const apiKey = request.header('x-api-key');
    const authorization = request.header('authorization');
    if (authHeader === 'x-api-key') {
      if (authorization !== undefined) throw new LocalVaultError('invalid_provider_cli_capability', 401, 'Provider CLI capability is invalid');
      return apiKey;
    }
    if (apiKey !== undefined) throw new LocalVaultError('invalid_provider_cli_capability', 401, 'Provider CLI capability is invalid');
    return /^Bearer[ \t]+(\S+)$/i.exec(authorization?.trim() ?? '')?.[1];
  }

  private providerHeaders(request: Request, provider: ProviderCliProvider): Record<string, string> {
    const names = provider === 'anthropic'
      ? ['accept', 'content-type', 'anthropic-version', 'anthropic-beta']
      : ['accept', 'content-type', 'openai-beta'];
    const headers: Record<string, string> = {};
    for (const name of names) {
      const value = request.header(name);
      if (value) headers[name] = value;
    }
    return headers;
  }

  private safeResponseHeaders(headers: Record<string, string>): Record<string, string> {
    const allowed = /^(content-type|cache-control|retry-after|x-request-id|request-id|openai-processing-ms|openai-version|anthropic-ratelimit-[a-z-]+)$/i;
    return Object.fromEntries(Object.entries(headers).filter(([name]) => allowed.test(name)));
  }

  private callId(value: string | undefined): string {
    return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
      ? value : randomUUID();
  }

  private pathLeaseId(request: Request): string {
    const leaseId = request.params.leaseId;
    return typeof leaseId === 'string' ? leaseId : '';
  }
}
