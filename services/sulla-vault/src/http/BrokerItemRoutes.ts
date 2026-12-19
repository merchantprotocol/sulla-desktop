// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type express from 'express';

import type { BrokerClaims } from '../contracts.js';
import type { LocalVaultAuthority } from '../localAuthority.js';
import { LocalVaultError } from '../localAuthority/LocalVaultError.js';
import { SealedIntegrationPolicy } from '../localAuthority/SealedIntegrationPolicy.js';
import type { VaultRequestInput } from './VaultRequestInput.js';

/** Service-authenticated broker routes: approvals, status, agent vault items and integration accounts. */
export class BrokerItemRoutes {
  constructor(
    private readonly localAuthority: LocalVaultAuthority,
    private readonly input: VaultRequestInput,
  ) {}

  register(app: express.Express): void {
    const { localAuthority } = this;
    const { requiredString, requiredObject, serviceIdentity } = this.input;

    app.post('/v1/broker/approve', (request, response) => {
      const identity = serviceIdentity(request);
      response.json(localAuthority.approve(identity.serviceId, identity.token, requiredString(request.body.operationId, 'operationId')));
    });
    app.get('/v1/broker/status', (request, response) => {
      const identity = serviceIdentity(request);
      response.json(localAuthority.brokerStatus(identity.serviceId, identity.token));
    });
    app.post('/v1/broker/items', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.listBrokerItems(request.body.claims, identity.serviceId, identity.token));
    });
    app.post('/v1/broker/items/create', async(request, response) => {
      const identity = serviceIdentity(request);
      response.status(201).json(await localAuthority.createAgentVaultItem(identity.serviceId, identity.token, request.body));
    });
    app.patch('/v1/broker/items/:itemId', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.updateAgentVaultItem(identity.serviceId, identity.token, { ...request.body, itemId: requiredString(request.params.itemId, 'itemId') }));
    });
    app.put('/v1/broker/integrations/:integrationId/credential', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.setAgentIntegrationCredential(identity.serviceId, identity.token, { ...request.body, integrationId: requiredString(request.params.integrationId, 'integrationId') }));
    });
    app.get('/v1/broker/integrations/:integrationId/metadata', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.integrationMetadata(
        identity.serviceId, identity.token, requiredString(request.params.integrationId, 'integrationId'),
        typeof request.query.accountId === 'string' ? request.query.accountId : undefined,
      ));
    });
    app.post('/v1/broker/integrations/:integrationId/agent-metadata', async(request, response) => {
      const identity = serviceIdentity(request);
      const body = requiredObject(request.body, 'body');
      response.json(await localAuthority.integrationMetadataForAgent(
        identity.serviceId,
        identity.token,
        body.claims && typeof body.claims === 'object' && !Array.isArray(body.claims)
          ? body.claims as BrokerClaims
          : undefined,
        requiredString(request.params.integrationId, 'integrationId'),
        body.accountId === undefined ? undefined : requiredString(body.accountId, 'accountId'),
      ));
    });
    app.post('/v1/broker/integrations/:integrationId/presence', async(request, response) => {
      const identity = serviceIdentity(request);
      const body = requiredObject(request.body, 'body');
      const claims = requiredObject(body.claims, 'claims') as unknown as BrokerClaims;
      const excludedPropertyNames = this.parseExcludedPropertyNames(body.excludedPropertyNames);
      const integrationId = this.rawPresenceIntegrationSegment(request) ?? requiredString(request.params.integrationId, 'integrationId');
      response.json(await localAuthority.integrationPresenceForAgent(
        identity.serviceId,
        identity.token,
        claims,
        integrationId,
        requiredString(body.accountId, 'accountId'),
        excludedPropertyNames,
      ));
    });
    app.post('/v1/broker/website-login/fill-action', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.prepareWebsiteLoginFill(identity.serviceId, identity.token, {
        accountId: requiredString(request.body.accountId, 'accountId'),
        publicKey: requiredObject(request.body.publicKey, 'publicKey'),
        tabOrigin: requiredString(request.body.tabOrigin, 'tabOrigin'),
        displayNameCandidate: typeof request.body.displayNameCandidate === 'string' ? request.body.displayNameCandidate : undefined,
        agentId: typeof request.body.agentId === 'string' ? request.body.agentId : undefined,
        humanItem: request.body.humanItem,
      }));
    });
    app.put('/v1/broker/integrations/:integrationId/active-account', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.setActiveIntegrationAccount(
        identity.serviceId, identity.token, requiredString(request.params.integrationId, 'integrationId'),
        requiredString(request.body.accountId, 'accountId'),
      ));
    });
    app.put('/v1/broker/integrations/:integrationId/oauth-account', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.ensureOAuthAccount(
        identity.serviceId, identity.token, requiredString(request.params.integrationId, 'integrationId'), request.body,
      ));
    });
    app.put('/v1/broker/integrations/:integrationId/desktop-account', async(request, response) => {
      const identity = serviceIdentity(request);
      response.json(await localAuthority.importDesktopIntegrationAccount(
        identity.serviceId, identity.token, requiredString(request.params.integrationId, 'integrationId'), request.body,
      ));
    });
  }

  private rawPresenceIntegrationSegment(request: express.Request): string | undefined {
    const rawPath = typeof request.originalUrl === 'string' && request.originalUrl
      ? request.originalUrl.split('?')[0]
      : typeof request.url === 'string' ? request.url.split('?')[0] : '';
    const match = /^\/v1\/broker\/integrations\/([^/]+)\/presence\/?$/.exec(rawPath);
    return match?.[1];
  }

  private parseExcludedPropertyNames(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.length > 512 ||
        raw.some(name => typeof name !== 'string' || !SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(name))) {
      throw new LocalVaultError('invalid_operation', 400, 'Excluded property names are invalid.');
    }
    return raw as string[];
  }
}
