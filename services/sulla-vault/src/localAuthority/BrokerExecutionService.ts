// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { validateVaultItemProxy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import { AgentPolicyGate } from './AgentPolicyGate.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { ClerkAuthority } from './ClerkAuthority.js';
import { LocalAuthorityCrypto } from './LocalAuthorityCrypto.js';
import { APPROVAL_TTL_MS, BROKER_IDENTIFIER_PATTERN, UUID_PATTERN } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';
import { AgentMailboxCloudLane } from '../sullaCloudSession/AgentMailboxCloudLane.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

import type { BrokerCredentialRef, BrokerExecuteRequest, BrokerExecuteResponse, BrokerItemListResponse } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import type { BrokerStreamSink, ItemRow } from './LocalAuthorityTypes.js';

/**
 * The broker's HTTP entry points: one-shot and streamed execution, OAuth token mutations
 * serialized per account, agent-usable item listing and ask-first approvals.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class BrokerExecutionService {
  private readonly staleRefreshWarnings = new Set<string>();
  constructor(private readonly host: LocalAuthorityHost, private readonly now: () => number = Date.now) {}

  approve(callerId: string, token: string | undefined, operationId: string): { approvalId: string; expiresAt: number } {
    if (callerId !== this.host.config.approvalServiceId || !LocalAuthorityCrypto.constantEqual(token, this.host.config.approvalServiceToken)) {
      throw new LocalVaultError('invalid_service_identity', 401, 'Approval service identity is invalid');
    }
    const pendingExpiry = this.host.pendingApprovals.get(operationId);
    this.host.pendingApprovals.delete(operationId);
    if (!pendingExpiry || pendingExpiry <= this.now()) throw new LocalVaultError('approval_not_pending', 404, 'Approval request is not pending');
    const approvalId = randomBytes(32).toString('base64url');
    const expiresAt = this.now() + APPROVAL_TTL_MS;
    this.host.approvals.set(approvalId, { digest: operationId, expiresAt });
    return { approvalId, expiresAt };
  }

  async execute(
    input: BrokerExecuteRequest, serviceId: string, token: string | undefined, timeline?: CallTimeline, signal?: AbortSignal,
  ): Promise<BrokerExecuteResponse> {
    if (timeline) timeline.measureSync('callerIdentityMs', () => this.host.parts.brokerRequests.validateBrokerRequestIdentity(input, serviceId, token));
    else this.host.parts.brokerRequests.validateBrokerRequestIdentity(input, serviceId, token);
    if (input.operation !== 'clerk.backend') input = this.withUnlockedPrincipal(input, serviceId);
    try {
      if (input.operation === 'clerk.backend') return await new ClerkAuthority(this.host).execute(input, signal);
      if (input.responseType === 'stream' || input.responseType === 'binary-stream') {
        throw new LocalVaultError('invalid_operation', 400, 'Use execute-stream for streaming operations');
      }
      if (['oauth.exchange', 'oauth.adopt', 'oauth.refresh', 'oauth.revoke', 'oauth.register'].includes(input.operation)) {
        return await this.executeOAuthMutation(input, serviceId, token, timeline);
      }
      if (AgentMailboxCloudLane.handles(input.operation)) return await this.host.parts.sullaCloud.agentMailboxes().execute(input);
      const prepared = await this.host.parts.brokerRequests.prepareBrokerRequest(input, serviceId, token, timeline, signal);
      signal?.throwIfAborted();
      const result = await this.host.parts.upstream.send(
        prepared.target, input.method, prepared.headers, prepared.body,
        input.responseType ?? 'json', prepared.generation, prepared.maxRequestBytes, timeline, signal,
      );
      signal?.throwIfAborted();
      const safeResult = this.redactInjectedCredentialEcho(input, prepared, result);
      if (prepared.item) await this.host.parts.brokerAudit.audit(input, prepared.item, false, null);
      signal?.throwIfAborted();
      return safeResult;
    } catch (error) {
      timeline?.fail(error);
      if (error instanceof LocalVaultError && error !== signal?.reason) await this.host.parts.brokerAudit.auditBrokerDenial(input, error.code);
      throw error;
    }
  }

  async listBrokerItems(
    claims: BrokerExecuteRequest['claims'], serviceId: string, token: string | undefined,
  ): Promise<BrokerItemListResponse> {
    this.host.requireBrokerIdentity(serviceId, token);
    const validIdentifier = (value: unknown) => typeof value === 'string' && BROKER_IDENTIFIER_PATTERN.test(value);
    if (!claims || !UUID_PATTERN.test(claims.sub) || !validIdentifier(claims.agent_id) || !validIdentifier(claims.pod_id)) {
      throw new LocalVaultError('invalid_caller_identity', 400, 'Broker caller identity is invalid');
    }
    const keys = this.host.requireKeys();
    const generation = this.host.generation;
    if (claims.sub !== keys.userId) throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
    const result = await this.host.itemRepository.listAgentAccessiblePersonal<ItemRow>([keys.userId]);
    const items: BrokerItemListResponse['items'] = [];
    for (const row of result.rows) {
      const plaintext = JSON.parse(await this.host.openItemText(
        { version: 1, ciphertext: row.ciphertext, encryptedItemKey: row.encrypted_item_key }, keys.userKey,
        { itemId: row.id, ownerId: keys.userId },
      )) as VaultItemPlaintext;
      const checked = validateVaultItemProxy(plaintext);
      if (!checked.ok) continue;
      const policy = row.agent_policy ?? plaintext.agentPolicy;
      if (!Array.isArray(policy?.sites)) continue;
      const usable = AgentPolicyGate.shared().allows({ ...policy, sites: [] }, {
        agentId: claims.agent_id, level: 'autofill', onServer: false,
      }).allowed;
      if (!usable) continue;
      items.push({
        id: row.id, name: plaintext.name, type: plaintext.type, hosts: checked.proxy.hosts,
        rules: checked.proxy.rules.map(({ target, name, scheme }) => ({ target, name, scheme })),
      });
    }
    this.host.requireGeneration(generation);
    return { items };
  }

  async executeStream(
    input: BrokerExecuteRequest,
    serviceId: string,
    token: string | undefined,
    sink: BrokerStreamSink,
    timeline?: CallTimeline,
    requestBody?: IncomingMessage,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    if (timeline) timeline.measureSync('callerIdentityMs', () => this.host.parts.brokerRequests.validateBrokerRequestIdentity(input, serviceId, token));
    else this.host.parts.brokerRequests.validateBrokerRequestIdentity(input, serviceId, token);
    const streamInput = {
      ...input,
      responseType: input.responseType === 'binary-stream' ? 'binary-stream' as const : 'stream' as const,
    };
    try {
      if (requestBody && input.injections.some(injection => injection.target === 'json' || injection.target === 'form')) {
        throw new LocalVaultError('invalid_operation', 400, 'A streamed request body cannot use JSON or form credential injection');
      }
      const prepared = await this.host.parts.brokerRequests.prepareBrokerRequest(streamInput, serviceId, token, timeline);
      if (signal?.aborted) return;
      if (requestBody && prepared.body !== undefined) {
        throw new LocalVaultError('invalid_operation', 400, 'A streamed request body cannot be rewritten by this operation');
      }
      await this.host.parts.streams.sendStream(prepared, streamInput, sink, timeline, requestBody, signal);
      if (prepared.item) await this.host.parts.brokerAudit.audit(streamInput, prepared.item, false, null);
    } catch (error) {
      timeline?.fail(error);
      if (error instanceof LocalVaultError) {
        await this.host.parts.brokerAudit.auditBrokerDenial(streamInput, error.code);
      }
      throw error;
    }
  }

  private async executeOAuthMutation(
    input: BrokerExecuteRequest, serviceId: string, token: string | undefined, timeline?: CallTimeline,
  ): Promise<BrokerExecuteResponse> {
    return this.withCredentialQueue(input.ref, async() => {
      const prepared = await this.host.parts.brokerRequests.prepareBrokerRequest(input, serviceId, token, timeline);
      const result = await this.host.parts.upstream.send(
        prepared.target, input.method, prepared.headers, prepared.body,
        input.responseType === 'text' ? 'text' : 'json', prepared.generation, prepared.maxRequestBytes, timeline,
      );
      if (result.status < 200 || result.status >= 300) {
        // Status and the standard OAuth error code (e.g. invalid_grant) only, so the audit says why without copying response text.
        const oauthError = (result.body as { error?: unknown } | null)?.error;
        const code = typeof oauthError === 'string' && /^[a-z_]{1,64}$/.test(oauthError) ? ` ${ oauthError }` : '';
        throw new LocalVaultError('invalid_upstream_response', 502, `OAuth upstream rejected the request (HTTP ${ result.status }${ code })`);
      }
      return await this.host.runSecurityOperation(() => this.host.runTransaction(async(client) => {
        this.host.requireGeneration(prepared.generation);
        if (input.operation === 'oauth.revoke') {
          await this.host.parts.oauthTokens.clearOAuthTokens(prepared, client);
          await this.host.parts.brokerAudit.audit(input, prepared.item!, false, null, client);
          this.host.requireGeneration(prepared.generation);
          return { ...result, body: { revoked: true } };
        }
        if (input.operation === 'oauth.register') {
          const clientId = await this.host.parts.oauthTokens.storeOAuthRegistration(prepared, result.body, client);
          await this.host.parts.brokerAudit.audit(input, prepared.item!, false, null, client);
          this.host.requireGeneration(prepared.generation);
          return { ...result, body: { updated: true, operation: 'oauth.register', client_id: clientId } };
        }
        await this.host.parts.oauthTokens.storeOAuthTokens(prepared, result.body, client);
        await this.host.parts.brokerAudit.audit(input, prepared.item!, false, null, client);
        this.host.requireGeneration(prepared.generation);
        return { ...result, body: this.host.parts.oauthTokens.sanitizeOAuthResult(input.operation, result.body) };
      }));
    }, timeline);
  }

  private withUnlockedPrincipal(input: BrokerExecuteRequest, serviceId: string): BrokerExecuteRequest {
    const userId = this.host.requireKeys().userId;
    return {
      ...input,
      claims: {
        ...(input.claims ?? {}),
        sub: userId,
        agent_id: input.claims?.agent_id || 'sulla-internal',
        pod_id: input.claims?.pod_id || serviceId || 'desktop-main',
      },
    };
  }

  /**
   * Scrub only buffered generic responses that used Vault credentials. Clerk, OAuth mutations,
   * cloud lanes, and streaming calls return through separate paths and are intentionally untouched.
   */
  private redactInjectedCredentialEcho(
    input: BrokerExecuteRequest,
    prepared: { plaintext?: VaultItemPlaintext },
    response: BrokerExecuteResponse,
  ): BrokerExecuteResponse {
    if (input.operation !== 'item.http' && input.injections.length === 0) return response;

    try {
      const plaintext = prepared.plaintext;
      if (!plaintext) throw new Error();
      const secrets = new Set<string>();
      const remember = (value: unknown) => { if (typeof value === 'string' && value) secrets.add(value); };

      if (input.operation === 'item.http') {
        const checked = validateVaultItemProxy(plaintext);
        if (!checked.ok) throw new Error();
        for (const rule of checked.proxy.rules) {
          if (rule.scheme === 'Basic') {
            if (typeof plaintext.username !== 'string' || typeof plaintext.password !== 'string') throw new Error();
            const encoded = Buffer.from(`${ plaintext.username }:${ plaintext.password }`).toString('base64');
            remember(plaintext.username);
            remember(plaintext.password);
            remember(encoded);
            remember(`Basic ${ encoded }`);
            continue;
          }
          const source = BrokerCredentialFields.proxySource(plaintext, rule.source);
          if (typeof source !== 'string') throw new Error();
          remember(source);
          remember(rule.scheme === 'raw' ? source : `${ rule.scheme } ${ source }`);
        }
      }

      for (const injection of input.injections) {
        const value = BrokerCredentialFields.credentialField(plaintext, injection.field) ??
          (input.operation.startsWith('sulla-cloud.') && injection.field === 'api_token'
            ? BrokerCredentialFields.credentialField(plaintext, 'access_token')
            : undefined);
        if (typeof value !== 'string') throw new Error();
        remember(value);
        const basicClientId = injection.scheme === 'BasicClient'
          ? BrokerCredentialFields.credentialField(plaintext, 'client_id')
          : undefined;
        if (injection.scheme === 'BasicClient' && typeof basicClientId !== 'string') throw new Error();
        remember(basicClientId);
        const injected = injection.scheme === 'GitHubBasic'
          ? `Basic ${ Buffer.from(`x-access-token:${ value }`).toString('base64') }`
          : injection.scheme === 'BasicClient'
            ? `Basic ${ Buffer.from(`${ basicClientId }:${ value }`).toString('base64') }`
            : injection.scheme && injection.scheme !== 'raw' ? `${ injection.scheme } ${ value }` : value;
        remember(injected);
        if (injection.scheme === 'GitHubBasic' || injection.scheme === 'BasicClient') {
          remember(injected.slice('Basic '.length));
        }
      }

      if (secrets.size === 0) return response;
      return { ...response, body: this.redactBufferedBody(response.body, input.responseType ?? 'json', [...secrets]) };
    } catch {
      // Never attach upstream or credential values to the error or logs.
      throw new LocalVaultError('invalid_upstream_response', 502, 'Broker response could not be safely redacted');
    }
  }

  private redactBufferedBody(
    body: unknown,
    responseType: NonNullable<BrokerExecuteRequest['responseType']>,
    secrets: string[],
  ): unknown {
    if (responseType === 'base64') {
      if (body === '') return body;
      // Opaque bytes cannot be safely rewritten without changing their meaning.
      throw new Error();
    }
    if (responseType === 'text') {
      if (typeof body !== 'string') throw new Error();
      return BrokerCredentialFields.redactText(body, secrets);
    }
    if (responseType !== 'json') throw new Error();
    if (typeof body === 'string') return BrokerCredentialFields.redactText(body, secrets);

    const serialized = JSON.stringify(body);
    if (typeof serialized !== 'string') throw new Error();
    return JSON.parse(BrokerCredentialFields.redactText(serialized, secrets)) as unknown;
  }

  /** Serialize token mutations per integration account (refresh tokens rotate). */
  async withCredentialQueue<T>(ref: BrokerCredentialRef, operation: () => Promise<T>, timeline?: CallTimeline): Promise<T> {
    const profile = this.host.profileContext;
    const authorityGeneration = this.host.generation;
    const queueKey = `${ profile.profileId }/${ ref.integrationId ?? '' }/${ ref.accountId ?? '' }`;
    const previous = this.host.oauthRefreshQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.host.oauthRefreshQueues.set(queueKey, queued);
    await previous;
    try {
      try {
        this.host.assertProfileCurrent(profile.profileId, profile.generation);
        this.host.requireGeneration(authorityGeneration);
      } catch (error) {
        const warningKey = `${ profile.profileId }/${ profile.generation.value }`;
        if (!this.staleRefreshWarnings.has(warningKey)) {
          this.staleRefreshWarnings.add(warningKey);
          if (timeline) console.warn(`[VaultCallWarning] ${ JSON.stringify({ callId: timeline.callId, status: 409 }) }`);
          else console.warn('Dropped stale vault OAuth refresh work');
        }
        throw error;
      }
      return await operation();
    } finally {
      release();
      if (this.host.oauthRefreshQueues.get(queueKey) === queued) this.host.oauthRefreshQueues.delete(queueKey);
    }
  }
}
