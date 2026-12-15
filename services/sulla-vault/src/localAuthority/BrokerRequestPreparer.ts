// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { validateVaultItemProxy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest } from '../contracts.js';
import { isTrustedFilesCloudCall } from '../operationPolicy.js';
import { buildTranscriptionProviderRequest } from '../transcriptionPolicy.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { APPROVAL_TTL_MS } from './LocalAuthorityLimits.js';
import type { ItemRow, PreparedBrokerRequest } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { LocalAuthorityCrypto } from './LocalAuthorityCrypto.js';
import { AgentPolicyGate } from './AgentPolicyGate.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

/**
 * Turns an internal broker request into an upstream call: unlocked-item lookup, item access
 * policy, ask-first approvals, and credential injection with secret tracking.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class BrokerRequestPreparer {
  constructor(private readonly host: LocalAuthorityHost) {}

  validateBrokerRequestIdentity(input: BrokerExecuteRequest, callerId: string, token: string | undefined): void {
    this.host.requireBrokerIdentity(callerId, token);
    if (!input || typeof input.operation !== 'string' || !input.ref || typeof input.ref !== 'object' || !Array.isArray(input.injections)) {
      throw new LocalVaultError('invalid_operation', 400, 'Broker request is invalid');
    }
  }

  async prepareBrokerRequest(
    input: BrokerExecuteRequest,
    serviceId: string,
    token: string | undefined,
    timeline?: CallTimeline, signal?: AbortSignal,
  ): Promise<PreparedBrokerRequest> {
    if (timeline) timeline.measureSync('callerIdentityMs', () => this.validateBrokerRequestIdentity(input, serviceId, token));
    else this.validateBrokerRequestIdentity(input, serviceId, token);
    const keys = this.host.requireKeys();
    input = this.withUnlockedPrincipal(input, keys.userId, serviceId);
    const generation = this.host.generation;
    signal?.throwIfAborted();
    const target = await this.host.parts.upstream.validateTarget(input.url, timeline, signal);
    signal?.throwIfAborted();
    const item = await this.loadBrokerItem(input, input.operation.startsWith('oauth.') ? null : target.hostname, false, timeline);
    signal?.throwIfAborted();
    const encryptedItem = { version: 1 as const, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key };
    const plaintextText = timeline
      ? await timeline.measureAsync('decryptMs', () => this.host.openItemText(
        encryptedItem, keys.userKey, { itemId: item.id, ownerId: item.collection_id ?? item.owner_user_id ?? keys.userId },
      ))
      : await this.host.openItemText(encryptedItem, keys.userKey, { itemId: item.id, ownerId: item.collection_id ?? item.owner_user_id ?? keys.userId });
    const plaintext = JSON.parse(plaintextText) as VaultItemPlaintext;
    const itemPolicy = item.agent_policy ?? plaintext.agentPolicy;
    if (input.operation === 'item.http') {
      const checked = timeline
        ? timeline.measureSync('policyMs', () => validateVaultItemProxy(plaintext))
        : validateVaultItemProxy(plaintext);
      if (!checked.ok) throw new LocalVaultError('policy_denied', 403, 'Vault item has no valid agent usage rules');
      if (!checked.proxy.hosts.some(host => BrokerCredentialFields.proxyHostMatches(target.hostname.toLowerCase(), host))) {
        throw new LocalVaultError('destination_denied', 403, `Vault item is not allowed on ${ target.hostname }`);
      }
      const decide = () => AgentPolicyGate.shared().allows(itemPolicy, {
        agentId: input.claims.agent_id, level: 'autofill', host: target.hostname, onServer: false,
      });
      const decision = timeline ? timeline.measureSync('policyMs', decide) : decide();
      if (!decision.allowed) throw new LocalVaultError('policy_denied', 403, decision.reason ?? 'Credential policy denied the operation');
      const digest = LocalAuthorityCrypto.operationDigest(input);
      if (itemPolicy.askFirst && plaintext.integration?.integrationId !== 'clerk') {
        const approval = input.approvalId ? this.host.approvals.get(input.approvalId) : undefined;
        if (!approval || approval.expiresAt <= Date.now() || approval.digest !== digest) {
          if (input.approvalId) this.host.approvals.delete(input.approvalId);
          this.host.pendingApprovals.set(digest, Date.now() + APPROVAL_TTL_MS);
          throw new LocalVaultError('approval_required', 428, digest);
        }
        this.host.approvals.delete(input.approvalId!);
      }
      const ruleHeaderNames = new Set(checked.proxy.rules.map(rule => rule.name.toLowerCase()));
      ruleHeaderNames.add('authorization');
      const headers = Object.fromEntries(Object.entries(input.headers ?? {}).filter(([name]) => !ruleHeaderNames.has(name.toLowerCase())));
      for (const rule of checked.proxy.rules) {
        let value: string | undefined;
        if (rule.scheme === 'Basic') {
          if (typeof plaintext.username !== 'string' || typeof plaintext.password !== 'string') {
            throw new LocalVaultError('credential_field_missing', 404, 'Basic auth requires username and password');
          }
          value = `Basic ${ Buffer.from(`${ plaintext.username }:${ plaintext.password }`).toString('base64') }`;
        } else {
          const source = BrokerCredentialFields.proxySource(plaintext, rule.source);
          if (typeof source !== 'string') throw new LocalVaultError('credential_field_missing', 404, 'Agent usage source is unavailable');
          value = rule.scheme === 'raw' ? source : `${ rule.scheme } ${ source }`;
        }
        if (rule.target === 'header' && /[^\t\x20-\x7e\x80-\xff]/.test(value)) throw new LocalVaultError('policy_denied', 403, 'Agent usage value is not a valid HTTP header');
        if (rule.target === 'header') headers[rule.name] = value;
        else target.searchParams.set(rule.name, value);
      }
      this.host.requireGeneration(generation);
      return { target, headers, body: input.body, generation, maxRequestBytes: Number.MAX_SAFE_INTEGER, item, plaintext };
    }
    const decide = (): { allowed: boolean; reason?: string } => isTrustedFilesCloudCall(input) ? { allowed: true } : AgentPolicyGate.shared().allows(itemPolicy, {
      agentId: input.claims.agent_id,
      level: 'autofill',
      host: target.hostname,
      onServer: false,
    });
    const decision = timeline ? timeline.measureSync('policyMs', decide) : decide();
    if (!decision.allowed) throw new LocalVaultError('policy_denied', 403, decision.reason ?? 'Credential policy denied the operation');

    const digest = LocalAuthorityCrypto.operationDigest(input);
    if (plaintext.integration?.integrationId !== 'clerk' && (item.agent_policy ?? plaintext.agentPolicy).askFirst) {
      const approval = input.approvalId ? this.host.approvals.get(input.approvalId) : undefined;
      if (!approval || approval.expiresAt <= Date.now() || approval.digest !== digest) {
        if (input.approvalId) this.host.approvals.delete(input.approvalId);
        this.host.pendingApprovals.set(digest, Date.now() + APPROVAL_TTL_MS);
        throw new LocalVaultError('approval_required', 428, digest);
      }
      this.host.approvals.delete(input.approvalId!);
    }

    if (timeline) timeline.measureSync('policyMs', () => BrokerCredentialFields.deriveChatgptAccountRoutingForRequest(input, plaintext));
    else BrokerCredentialFields.deriveChatgptAccountRoutingForRequest(input, plaintext);

    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    let body: unknown = input.bodyEncoding === 'base64' && typeof input.body === 'string'
      ? Buffer.from(input.body, 'base64')
      : input.body;
    const injectedCredentialValues: string[] | undefined = input.authenticatedRoute === 'generic-integration-proxy' ? [] : undefined;
    for (const injection of input.injections) {
      const value = BrokerCredentialFields.credentialField(plaintext, injection.field) ??
        (input.operation.startsWith('sulla-cloud.') && injection.field === 'api_token'
          ? BrokerCredentialFields.credentialField(plaintext, 'access_token')
          : undefined);
      if (typeof value !== 'string') throw new LocalVaultError('credential_field_missing', 404, 'Requested credential field is unavailable');
      const basicClientId = injection.scheme === 'BasicClient' ? BrokerCredentialFields.credentialField(plaintext, 'client_id') : undefined;
      if (injection.scheme === 'BasicClient' && typeof basicClientId !== 'string') {
        throw new LocalVaultError('credential_field_missing', 404, 'OAuth client identity is unavailable');
      }
      const injected = injection.scheme === 'GitHubBasic'
        ? `Basic ${ Buffer.from(`x-access-token:${ value }`).toString('base64') }`
        : injection.scheme === 'BasicClient'
          ? `Basic ${ Buffer.from(`${ basicClientId }:${ value }`).toString('base64') }`
        : injection.scheme && injection.scheme !== 'raw' ? `${ injection.scheme } ${ value }` : value;
      if (injectedCredentialValues) {
        injectedCredentialValues.push(value);
        if (typeof basicClientId === 'string') injectedCredentialValues.push(basicClientId);
        injectedCredentialValues.push(injected);
        if (injected.startsWith('Basic ')) injectedCredentialValues.push(injected.slice('Basic '.length));
      }
      if (injection.target === 'header') {
        if (!/^[A-Za-z0-9-]+$/.test(injection.name)) throw new LocalVaultError('invalid_injection', 400, 'Invalid header injection name');
        for (const name of Object.keys(headers)) if (name.toLowerCase() === injection.name.toLowerCase()) delete headers[name];
        headers[injection.name] = injected;
      } else if (injection.target === 'query') {
        target.searchParams.set(injection.name, injected);
      } else if (injection.target === 'form') {
        const form = body instanceof URLSearchParams
          ? body
          : typeof body === 'string' ? new URLSearchParams(body) : BrokerHttpBody.formFromObject(body);
        form.set(injection.name, injected);
        body = form;
        BrokerHttpBody.setContentType(headers, 'application/x-www-form-urlencoded');
      } else {
        body = BrokerHttpBody.applyJsonPath(body, injection.name, injected);
      }
    }
    // Public OAuth clients (PKCE, no secret) get no form injection, so an object body declared as a
    // form would otherwise go out as JSON; token endpoints like auth.x.ai reject that with a 415.
    const declaredType = BrokerHttpBody.headerValue(headers, 'content-type');
    if (declaredType && /^application\/x-www-form-urlencoded\b/i.test(declaredType) &&
        body && typeof body === 'object' && !Array.isArray(body) && !Buffer.isBuffer(body) && !(body instanceof URLSearchParams)) {
      body = BrokerHttpBody.formFromObject(body);
      BrokerHttpBody.setContentType(headers, 'application/x-www-form-urlencoded');
    }
    if (input.operation === 'provider.transcription') {
      try {
        const transformed = buildTranscriptionProviderRequest(body, headers);
        body = transformed.body;
        for (const name of Object.keys(headers)) delete headers[name];
        Object.assign(headers, transformed.headers);
      } catch {
        throw new LocalVaultError('invalid_operation', 400, 'Transcription request is invalid');
      }
    }
    if (input.operation === 'oauth.register') BrokerHttpBody.setContentType(headers, 'application/json');
    this.host.requireGeneration(generation);
    return {
      target,
      headers,
      body,
      generation,
      maxRequestBytes: Number.MAX_SAFE_INTEGER,
      item,
      plaintext,
      ...(injectedCredentialValues ? { injectedCredentialValues } : {}),
    };
  }

  async loadBrokerItem(input: BrokerExecuteRequest, host: string | null, bypassAgentPolicy = false, timeline?: CallTimeline): Promise<ItemRow> {
    const keys = this.host.requireKeys();
    const vaultGeneration = this.host.generation;
    const ref = input.ref ?? {};
    const userId = keys.userId;
    const agentId = input.claims?.agent_id || 'sulla-internal';
    const integrationRef = ref.integrationId ? `${ ref.integrationId }/${ ref.accountId ?? 'default' }` : null;
    const values = [userId, ref.itemId ?? null, integrationRef];
    const profile = this.host.profileContext;
    const cacheKey = JSON.stringify({
      profileId: profile.profileId,
      profileGeneration: profile.generation.value,
      principalId: userId,
      agentId,
      operation: input.operation,
      itemId: ref.itemId ?? null,
      integrationRef,
      host: host?.toLowerCase() ?? null,
      repository: null,
      policyBypass: bypassAgentPolicy || isTrustedFilesCloudCall(input),
    });
    const load = async(): Promise<ItemRow | undefined> => {
      this.host.requireGeneration(vaultGeneration);
      const result = this.host.db.withPoolQuery
        ? await this.host.db.withPoolQuery(client => this.host.itemRepository.findBrokerCredential<ItemRow>(values, client), {
          onPoolWait: elapsedMs => timeline?.recordDuration('credentialLookupPoolWaitMs', elapsedMs),
          onQuery: elapsedMs => timeline?.recordDuration('credentialLookupQueryMs', elapsedMs),
        })
        : await this.host.itemRepository.findBrokerCredential<ItemRow>(values);
      return result.rows[0];
    };
    const read = () => this.host.credentialReadCache.getOrLoad(cacheKey, load);
    const cached = timeline ? await timeline.measureAsync('credentialLookupMs', read) : await read();
    timeline?.recordCredentialCacheOutcome(cached.cacheHit);
    this.host.requireGeneration(vaultGeneration);
    const item = cached.value;
    const validateItem = () => {
      const personal = item?.owner_user_id === userId;
      // Local authority has only the personal user key in memory. It must never
      // attempt to decrypt a collection item with that key; collection-key
      // custody remains a separate server-mode path until explicitly supported.
      if (!item || !personal || item.collection_id) {
        throw new LocalVaultError('policy_denied', 403, 'Credential is unavailable to this caller');
      }
      const trustedFirstParty = bypassAgentPolicy || isTrustedFilesCloudCall(input);
      if (host && input.operation !== 'item.http' && !trustedFirstParty) {
        const siteDecision = AgentPolicyGate.shared().allows(item.agent_policy, { agentId, level: 'autofill', host, onServer: false });
        if (!siteDecision.allowed) {
          throw new LocalVaultError('policy_denied', 403, siteDecision.reason ?? 'Credential policy denied the destination');
        }
      }
      return item;
    };
    return timeline ? timeline.measureSync('policyMs', validateItem) : validateItem();
  }

  private withUnlockedPrincipal(input: BrokerExecuteRequest, userId: string, serviceId: string): BrokerExecuteRequest {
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
}
