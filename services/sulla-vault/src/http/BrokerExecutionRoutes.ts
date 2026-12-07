// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type express from 'express';

import { BufferedGitHubAdmission } from './BufferedGitHubAdmission.js';
import type { LocalVaultAuthority } from '../localAuthority.js';
import type { VaultRequestInput } from './VaultRequestInput.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import type { VaultCallInstrumentation } from '../observability/VaultCallInstrumentation.js';
import type { BrokerStreamRequestContext } from './AdmissionController.js';

const RESERVED_UPSTREAM_RESPONSE_HEADERS = Object.freeze([
  'x-sulla-call-id',
  'x-sulla-bridge-call-id',
  'x-sulla-git-request-id',
  'x-sulla-vault-error',
  'x-sulla-vault-error-reason',
  'x-should-retry',
]);

/** Brokered execution: buffered and streamed requests, and relay sessions (create, NDJSON events, send, close). */
export class BrokerExecutionRoutes {
  constructor(
    private readonly localAuthority: LocalVaultAuthority,
    private readonly input: VaultRequestInput,
    private readonly calls: VaultCallInstrumentation,
    private readonly githubAdmission = new BufferedGitHubAdmission(),
  ) {}

  register(app: express.Express): void {
    const { localAuthority } = this;
    const { requiredString, serviceIdentity } = this.input;

    app.post('/v1/broker/execute', async(request, response) => {
      const timeline = this.timeline(request);
      let githubLease: ReturnType<BufferedGitHubAdmission['enter']> | undefined;
      try {
        const identity = timeline
          ? timeline.measureSync('callerIdentityMs', () => serviceIdentity(request))
          : serviceIdentity(request);
        if (timeline) timeline.measureSync('callerIdentityMs', () => localAuthority.requireBrokerIdentity(identity.serviceId, identity.token));
        else localAuthority.requireBrokerIdentity(identity.serviceId, identity.token);
        this.calls.trustAuthenticatedCorrelation(request, response);
        if (this.githubAdmission.handles(request.body)) {
          const lease = this.githubAdmission.enter(response);
          githubLease = lease;
          await lease.run(async() => {
            const result = await localAuthority.execute(request.body, identity.serviceId, identity.token, timeline, lease.signal);
            lease.requireActive();
            const payload = Buffer.from(JSON.stringify(result));
            lease.requireActive();
            response.setHeader('content-type', 'application/json; charset=utf-8');
            response.setHeader('content-length', payload.byteLength);
            response.end(payload);
          });
          return;
        }
        const controller = request.body?.operation === 'clerk.backend' ? new AbortController() : undefined;
        if (controller) response.once('close', () => {
          if (!response.writableFinished) controller.abort();
        });
        response.json(await localAuthority.execute(
          request.body, identity.serviceId, identity.token, timeline, controller?.signal,
        ));
      } catch (error) {
        timeline?.fail(error);
        if (githubLease && response.destroyed) return;
        throw error;
      }
    });
    app.post('/v1/broker/execute-stream', async(request, response) => {
      const timeline = this.timeline(request);
      const controller = new AbortController();
      let clientAborted = false;
      let serverTerminating = false;
      const abort = () => {
        if (clientAborted || serverTerminating || response.writableFinished) return;
        clientAborted = true;
        timeline?.markClientAbort();
        controller.abort();
      };
      request.once('aborted', abort);
      response.once('close', abort);
      if (request.aborted || response.destroyed) abort();
      try {
        const identity = timeline
          ? timeline.measureSync('callerIdentityMs', () => serviceIdentity(request))
          : serviceIdentity(request);
        if (timeline) timeline.measureSync('callerIdentityMs', () => localAuthority.requireBrokerIdentity(identity.serviceId, identity.token));
        else localAuthority.requireBrokerIdentity(identity.serviceId, identity.token);
        this.calls.trustAuthenticatedCorrelation(request, response);
        const streamedRequest = response.locals.brokerStreamRequest as BrokerStreamRequestContext | undefined;
        await localAuthority.executeStream(streamedRequest?.input ?? request.body, identity.serviceId, identity.token, {
          start: (status, headers) => {
            timeline?.setStatus(status);
            response.status(status);
            for (const [name, value] of Object.entries(headers)) {
              if (RESERVED_UPSTREAM_RESPONSE_HEADERS.includes(name.toLowerCase())) continue;
              response.setHeader(name, value);
            }
            response.flushHeaders();
          },
          write: chunk => response.write(chunk),
          onceDrain: callback => {
            response.once('drain', callback);
            return () => response.removeListener('drain', callback);
          },
          reserveResponseBytes: bytes => {
            const reserve = response.locals.reserveBrokerResponseBytes as ((bytes: number) => boolean) | undefined;
            return reserve?.(bytes) ?? false;
          },
          end: () => response.end(),
          destroy: error => { serverTerminating = true; timeline?.fail(error); response.destroy(error); },
          onAbort: callback => {
            let aborted = false;
            const cancel = () => {
              if (aborted || response.writableFinished) return;
              aborted = true;
              callback();
            };
            if (request.aborted || response.destroyed || response.socket?.destroyed) cancel();
            else {
              request.once('aborted', cancel);
              response.once('close', cancel);
            }
          },
        }, timeline, streamedRequest?.bodyStream, controller.signal);
      } catch (error) {
        timeline?.fail(error);
        throw error;
      }
    });
    app.post('/v1/broker/relay/session', async(request, response) => {
      const identity = serviceIdentity(request);
      response.status(201).json(await localAuthority.createRelay(request.body, identity.serviceId, identity.token));
    });
    app.get('/v1/broker/relay/:relayId/events', async(request, response) => {
      const identity = serviceIdentity(request);
      const controller = new AbortController();
      request.once('close', () => controller.abort());
      response.status(200);
      response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      response.flushHeaders();
      for await (const event of localAuthority.relayEvents(
        requiredString(request.params.relayId, 'relayId'), identity.serviceId, identity.token, controller.signal,
      )) {
        if (controller.signal.aborted) break;
        if (!response.write(`${ JSON.stringify(event) }\n`)) {
          await new Promise<void>(resolve => response.once('drain', resolve));
        }
      }
      response.end();
    });
    app.post('/v1/broker/relay/:relayId/send', async(request, response) => {
      const identity = serviceIdentity(request);
      await localAuthority.sendRelay(
        requiredString(request.params.relayId, 'relayId'), request.body, identity.serviceId, identity.token,
      );
      response.status(204).end();
    });
    app.delete('/v1/broker/relay/:relayId', (request, response) => {
      const identity = serviceIdentity(request);
      localAuthority.closeRelay(requiredString(request.params.relayId, 'relayId'), identity.serviceId, identity.token);
      response.status(204).end();
    });
  }

  private timeline(request: express.Request): CallTimeline | undefined {
    return this.calls.timelineFor(request);
  }
}
