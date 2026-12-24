// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { validateVaultItemProxy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import { AgentPolicyGate } from './AgentPolicyGate.js';
import { BrokerResponseRedactor } from './BrokerResponseRedactor.js';
import { ClerkAuthority } from './ClerkAuthority.js';
import { TwilioAuthority } from './TwilioAuthority.js';
import { LocalAuthorityCrypto } from './LocalAuthorityCrypto.js';
import { APPROVAL_TTL_MS, BROKER_IDENTIFIER_PATTERN, UUID_PATTERN } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerPreDispatchStaleRecovery } from './BrokerPreDispatchStaleRecovery.js';
import { AgentMailboxCloudLane } from '../sullaCloudSession/AgentMailboxCloudLane.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

import type { BrokerCredentialRef, BrokerExecuteRequest, BrokerExecuteResponse, BrokerItemListResponse } from '../contracts.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import type { BrokerStreamSink, ItemRow, PreparedBrokerRequest } from './LocalAuthorityTypes.js';

/**
 * The broker's HTTP entry points: one-shot and streamed execution, OAuth token mutations
 * serialized per account, agent-usable item listing and ask-first approvals.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class BrokerExecutionService {
  private static readonly BEST_EFFORT_REVOKE_UPSTREAM_ERRORS: ReadonlySet<string> = new Set([
    'upstream_failed',
    'invalid_upstream_response',
    'upstream_timeout',
    'upstream_unavailable',
  ]);
  private readonly staleRefreshWarnings = new Set<string>();
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly now: () => number = Date.now,
    private readonly responseRedactor: BrokerResponseRedactor = new BrokerResponseRedactor(),
  ) {}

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
    if (input.operation !== 'clerk.backend' && input.operation !== 'twilio.api') input = this.withUnlockedPrincipal(input, serviceId);
    let upstreamCompleted = false;
    try {
      if (input.operation === 'clerk.backend') return await new ClerkAuthority(this.host).execute(input, signal);
      if (input.operation === 'twilio.api') return await new TwilioAuthority(this.host).execute(input, signal);
      if (input.responseType === 'stream' || input.responseType === 'binary-stream') {
        throw new LocalVaultError('invalid_operation', 400, 'Use execute-stream for streaming operations');
      }
      // Captured outside the stale-recovery closure so the non-stream narrowing survives.
      const responseType = input.responseType ?? 'json';
      if (['oauth.exchange', 'oauth.adopt', 'oauth.refresh', 'oauth.revoke', 'oauth.register'].includes(input.operation)) {
        return await this.executeOAuthMutation(input, serviceId, token, timeline);
      }
      if (AgentMailboxCloudLane.handles(input.operation)) return await this.host.parts.sullaCloud.agentMailboxes().execute(input);
      const brokerInput = input;
      // An unrelated Vault transaction can make the prepared credential
      // generation-stale before dispatch; re-prepare once, never after dispatch.
      let preparedForCleanup: PreparedBrokerRequest | undefined;
      try {
        const { prepared, result } = await new BrokerPreDispatchStaleRecovery(this.host).run(async attempt => {
          const prepared = await this.host.parts.brokerRequests.prepareBrokerRequest(brokerInput, serviceId, token, timeline, signal);
          preparedForCleanup = prepared;
          try {
            this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared);
            signal?.throwIfAborted();
            attempt.markSending();
            const result = await this.host.parts.upstream.send(
              prepared.target, brokerInput.method, prepared.headers, prepared.body,
              responseType, prepared.generation, prepared.maxRequestBytes, timeline, signal, true,
              attempt.guardBeforeAttempt(() => this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared)),
            );
            return { prepared, result };
          } catch (error) {
            const scrubbedError = this.scrubErrorForGenericProxy(brokerInput, prepared, error, signal);
            this.clearInjectedCredentials(prepared);
            throw scrubbedError;
          }
        }, signal);
        upstreamCompleted = true;
        // The credential has been used upstream: record that use before any
        // post-dispatch custody check can throw, so every sent credential is audited.
        if (prepared.item) await this.host.parts.brokerAudit.audit(input, prepared.item, false, null);
        this.host.parts.brokerRequests.assertPreparedCredentialAuthorityAndProfileCurrent(prepared);
        signal?.throwIfAborted();
        return this.redactInjectedCredentialEcho(input, prepared, result);
      } finally {
        if (preparedForCleanup) this.clearInjectedCredentials(preparedForCleanup);
      }
    } catch (error) {
      timeline?.fail(error);
      if (!upstreamCompleted && error instanceof LocalVaultError && error !== signal?.reason) {
        await this.host.parts.brokerAudit.auditBrokerDenial(input, error.code);
      }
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
    let streamCompleted = false;
    try {
      if (input.authenticatedRoute === 'generic-integration-proxy') {
        throw new LocalVaultError('invalid_operation', 400, 'Generic integration proxy requests do not support streaming execution.');
      }
      if (input.operation === 'twilio.api') {
        throw new LocalVaultError('invalid_operation', 400, 'Twilio operations do not support streaming execution.');
      }
      if (requestBody && input.injections.some(injection => injection.target === 'json' || injection.target === 'form')) {
        throw new LocalVaultError('invalid_operation', 400, 'A streamed request body cannot use JSON or form credential injection');
      }
      // Same bounded pre-dispatch re-prepare as execute(). A streamed request
      // body is only consumed once the first upstream request exists, and the
      // upstream client never retries an attempt that has a request body.
      const prepared = await new BrokerPreDispatchStaleRecovery(this.host).run(async attempt => {
        const prepared = await this.host.parts.brokerRequests.prepareBrokerRequest(streamInput, serviceId, token, timeline, signal);
        this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared);
        if (signal?.aborted) return undefined;
        this.host.requireGeneration(prepared.generation);
        if (requestBody && prepared.body !== undefined) {
          throw new LocalVaultError('invalid_operation', 400, 'A streamed request body cannot be rewritten by this operation');
        }
        attempt.markSending();
        await this.host.parts.streams.sendStream(prepared, streamInput, sink, timeline, requestBody, signal, attempt);
        return prepared;
      }, signal);
      if (!prepared) return;
      streamCompleted = true;
      // Audit the upstream use before the post-dispatch custody check can throw.
      if (prepared.item) await this.host.parts.brokerAudit.audit(streamInput, prepared.item, false, null);
      this.host.parts.brokerRequests.assertPreparedCredentialAuthorityAndProfileCurrent(prepared);
    } catch (error) {
      timeline?.fail(error);
      if (!streamCompleted && error instanceof LocalVaultError) {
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
      this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared);
      if (input.operation === 'oauth.revoke') {
        return await this.executeOAuthRevoke(input, prepared, timeline);
      }
      const result = await this.host.parts.upstream.send(
        prepared.target, input.method, prepared.headers, prepared.body,
        input.responseType === 'text' ? 'text' : 'json', prepared.generation, prepared.maxRequestBytes, timeline,
        undefined, true, () => this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared),
      );
      this.host.parts.brokerRequests.assertPreparedCredentialAuthorityAndProfileCurrent(prepared);
      if (result.status < 200 || result.status >= 300) {
        // Status and the standard OAuth error code (e.g. invalid_grant) only, so the audit says why without copying response text.
        const oauthError = (result.body as { error?: unknown } | null)?.error;
        const code = typeof oauthError === 'string' && /^[a-z_]{1,64}$/.test(oauthError) ? ` ${ oauthError }` : '';
        throw new LocalVaultError('invalid_upstream_response', 502, `OAuth upstream rejected the request (HTTP ${ result.status }${ code })`);
      }
      return await this.host.runSecurityOperation(() => this.host.runTransaction(async(client) => {
        this.host.requireGeneration(prepared.generation);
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

  private async executeOAuthRevoke(
    input: BrokerExecuteRequest,
    prepared: PreparedBrokerRequest,
    timeline?: CallTimeline,
  ): Promise<BrokerExecuteResponse> {
    let result: BrokerExecuteResponse | null = null;
    try {
      result = await this.host.parts.upstream.send(
        prepared.target, input.method, prepared.headers, prepared.body,
        input.responseType === 'text' ? 'text' : 'json', prepared.generation, prepared.maxRequestBytes, timeline,
        undefined, true, () => this.host.parts.brokerRequests.assertPreparedCredentialContextCurrent(prepared),
      );
    } catch (error) {
      if (error instanceof LocalVaultError && !BrokerExecutionService.BEST_EFFORT_REVOKE_UPSTREAM_ERRORS.has(error.code)) {
        throw error;
      }
      // Best-effort RFC 7009 upstream revocation: upstream/network failures must not block local disconnect.
    }
    this.host.parts.brokerRequests.assertPreparedCredentialAuthorityAndProfileCurrent(prepared);
    const upstreamSucceeded = result !== null && result.status >= 200 && result.status < 300;
    return await this.host.runSecurityOperation(() => this.host.runTransaction(async(client) => {
      this.host.requireGeneration(prepared.generation);
      await this.host.parts.oauthTokens.clearOAuthTokens(prepared, client);
      await this.host.parts.brokerAudit.audit(input, prepared.item!, false, null, client);
      this.host.requireGeneration(prepared.generation);
      if (upstreamSucceeded) {
        return { ...result!, body: { revoked: true } };
      }
      return {
        status:  200,
        headers: result?.headers ?? {},
        body:    {
          revoked:         true,
          upstreamRevoked: false,
          ...(result ? { upstreamStatus: result.status } : {}),
        },
      };
    }));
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
   * Scrubs only buffered responses explicitly marked by the authenticated generic integration-proxy
   * route (both 2xx and non-2xx bodies plus headers). Other operations keep their existing behavior.
   */
  private redactInjectedCredentialEcho(
    input: BrokerExecuteRequest,
    prepared: Pick<PreparedBrokerRequest, 'injectedCredentialValues'>,
    response: BrokerExecuteResponse,
  ): BrokerExecuteResponse {
    if (input.authenticatedRoute !== 'generic-integration-proxy' || input.injections.length === 0) return response;

    try {
      const secrets = prepared.injectedCredentialValues;
      if (!Array.isArray(secrets)) throw new Error('Injected credentials were not recorded for redaction');
      return this.responseRedactor.redactResponse(response, input.responseType ?? 'json', secrets);
    } catch {
      // Never attach upstream or credential values to the error or logs.
      throw new LocalVaultError('invalid_upstream_response', 502, 'Broker response could not be safely redacted');
    }
  }

  private scrubErrorForGenericProxy(
    input: BrokerExecuteRequest,
    prepared: Pick<PreparedBrokerRequest, 'injectedCredentialValues'>,
    error: unknown,
    signal?: AbortSignal,
  ): unknown {
    if (input.authenticatedRoute !== 'generic-integration-proxy' || input.injections.length === 0) return error;
    if (error === signal?.reason) return error;
    const secrets = prepared.injectedCredentialValues;
    if (!Array.isArray(secrets) || secrets.length === 0) return error;
    try {
      return this.responseRedactor.redactError(error, secrets);
    } catch {
      return new LocalVaultError('invalid_upstream_response', 502, 'Broker upstream error could not be safely redacted');
    }
  }

  private clearInjectedCredentials(prepared: PreparedBrokerRequest): void {
    if (Array.isArray(prepared.injectedCredentialValues)) {
      prepared.injectedCredentialValues.fill('');
      prepared.injectedCredentialValues.length = 0;
    }
    prepared.injectedCredentialValues = undefined;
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
