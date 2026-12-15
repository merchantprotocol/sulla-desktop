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
import { ModelCredentialCacheEligibility } from './ModelCredentialCacheEligibility.js';
import { ModelCredentialCacheMaterial } from './ModelCredentialCacheMaterial.js';
import type {
  CredentialReadCacheManagedHotPathPort,
  CredentialReadCacheManagedValueOwner,
} from './CredentialReadCache.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

interface ModelCredentialCacheItem {
  readonly id: ItemRow['id'];
  readonly owner_user_id: ItemRow['owner_user_id'];
  readonly collection_id: ItemRow['collection_id'];
  readonly agent_policy: ItemRow['agent_policy'];
}

interface ModelCredentialCacheProjection {
  readonly agentPolicy: VaultItemPlaintext['agentPolicy'];
  readonly integrationId: string | null;
  readonly credentialValues: Record<string, string | null>;
}

interface ManagedModelCredentialCacheValue {
  readonly item: ModelCredentialCacheItem;
  readonly material: ModelCredentialCacheMaterial;
}

interface ModelCredentialCacheCallerCopy {
  readonly item: ModelCredentialCacheItem;
  readonly payload: Buffer;
}

interface PreparedModelCredentialCacheContext {
  readonly cache: CredentialReadCacheManagedHotPathPort;
  readonly cacheGeneration: number;
  readonly authorityGeneration: number;
  readonly profileId: string;
  readonly profileGeneration: LocalAuthorityHost['profileContext']['generation'];
}

interface LoadedModelCredentialProjection extends PreparedModelCredentialCacheContext {
  readonly item: ItemRow;
  readonly projection: ModelCredentialCacheProjection;
}

/**
 * Turns an internal broker request into an upstream call: unlocked-item lookup, item access
 * policy, ask-first approvals, and credential injection with secret tracking.
 * Moved verbatim from LocalVaultAuthority (E9); vault state lives on the host.
 */
export class BrokerRequestPreparer {
  private readonly modelCredentialCacheEligibility = new ModelCredentialCacheEligibility();
  private readonly preparedModelCredentialCacheContexts = new WeakMap<PreparedBrokerRequest, PreparedModelCredentialCacheContext>();
  private readonly modelCredentialCacheOwner: CredentialReadCacheManagedValueOwner<ManagedModelCredentialCacheValue, ModelCredentialCacheCallerCopy> = {
    copyForCaller: value => ({ item: structuredClone(value.item), payload: value.material.copyUtf8Payload() }),
    dispose: value => value.material.dispose(),
    disposeCallerCopy: value => value.payload.fill(0),
  };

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
    const profile = this.host.profileContext;
    signal?.throwIfAborted();
    const target = await this.host.parts.upstream.validateTarget(input.url, timeline, signal);
    signal?.throwIfAborted();
    const managedProjection = this.shouldUseModelCredentialCache(input, target)
      ? await this.loadManagedModelCredentialProjection(input, target, profile, generation, timeline, signal)
      : undefined;
    const item = managedProjection?.item ?? await this.loadBrokerItem(input, input.operation.startsWith('oauth.') ? null : target.hostname, false, timeline);
    signal?.throwIfAborted();
    let plaintext: VaultItemPlaintext;
    let cachedCredentialValues: Record<string, string | null> | undefined;
    if (managedProjection) {
      cachedCredentialValues = managedProjection.projection.credentialValues;
      plaintext = {
        agentPolicy: managedProjection.projection.agentPolicy,
        integration: managedProjection.projection.integrationId
          ? { integrationId: managedProjection.projection.integrationId }
          : undefined,
      } as VaultItemPlaintext;
    } else {
      const encryptedItem = { version: 1 as const, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key };
      timeline?.recordDecryptAttempt();
      const plaintextText = timeline
        ? await timeline.measureAsync('decryptMs', () => this.host.openItemText(
          encryptedItem, keys.userKey, { itemId: item.id, ownerId: item.collection_id ?? item.owner_user_id ?? keys.userId },
        ))
        : await this.host.openItemText(encryptedItem, keys.userKey, { itemId: item.id, ownerId: item.collection_id ?? item.owner_user_id ?? keys.userId });
      const parsed = JSON.parse(plaintextText) as VaultItemPlaintext;
      plaintext = parsed;
    }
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
      const prepared = { target, headers, body: input.body, generation, maxRequestBytes: Number.MAX_SAFE_INTEGER, item, plaintext };
      this.rememberManagedProjection(prepared, managedProjection);
      this.assertPreparedCredentialContextCurrent(prepared);
      return prepared;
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

    if (!managedProjection) {
      if (timeline) timeline.measureSync('policyMs', () => BrokerCredentialFields.deriveChatgptAccountRoutingForRequest(input, plaintext));
      else BrokerCredentialFields.deriveChatgptAccountRoutingForRequest(input, plaintext);
    }

    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    let body: unknown = input.bodyEncoding === 'base64' && typeof input.body === 'string'
      ? Buffer.from(input.body, 'base64')
      : input.body;
    for (const injection of input.injections) {
      const value = cachedCredentialValues
        ? cachedCredentialValues[injection.field]
        : BrokerCredentialFields.credentialField(plaintext, injection.field) ??
          (input.operation.startsWith('sulla-cloud.') && injection.field === 'api_token'
            ? BrokerCredentialFields.credentialField(plaintext, 'access_token')
            : undefined);
      if (typeof value !== 'string') throw new LocalVaultError('credential_field_missing', 404, 'Requested credential field is unavailable');
      const basicClientId = injection.scheme === 'BasicClient'
        ? cachedCredentialValues ? cachedCredentialValues.client_id : BrokerCredentialFields.credentialField(plaintext, 'client_id')
        : undefined;
      if (injection.scheme === 'BasicClient' && typeof basicClientId !== 'string') {
        throw new LocalVaultError('credential_field_missing', 404, 'OAuth client identity is unavailable');
      }
      const injected = injection.scheme === 'GitHubBasic'
        ? `Basic ${ Buffer.from(`x-access-token:${ value }`).toString('base64') }`
        : injection.scheme === 'BasicClient'
          ? `Basic ${ Buffer.from(`${ basicClientId }:${ value }`).toString('base64') }`
        : injection.scheme && injection.scheme !== 'raw' ? `${ injection.scheme } ${ value }` : value;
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
    const prepared = {
      target,
      headers,
      body,
      generation,
      maxRequestBytes: Number.MAX_SAFE_INTEGER,
      item,
      plaintext,
    };
    this.rememberManagedProjection(prepared, managedProjection);
    this.assertPreparedCredentialContextCurrent(prepared);
    return prepared;
  }

  /** Revalidate managed-cache, authority, and profile generations before any upstream attempt. */
  assertPreparedCredentialContextCurrent(prepared: PreparedBrokerRequest): void {
    const context = this.preparedModelCredentialCacheContexts.get(prepared);
    if (!context) return;
    try {
      this.assertPreparedCredentialAuthorityAndProfile(context);
      if (!context.cache.isGenerationCurrent(context.cacheGeneration)) {
        throw new LocalVaultError('stale_credential_cache', 409, 'Credential state changed before broker dispatch; retry the request');
      }
    } catch (error) {
      this.clearPreparedCredentialProjection(prepared);
      throw error;
    }
  }

  /** Revalidate only vault/profile custody after an upstream request has already been dispatched. */
  assertPreparedCredentialAuthorityAndProfileCurrent(prepared: PreparedBrokerRequest): void {
    const context = this.preparedModelCredentialCacheContexts.get(prepared);
    if (!context) return;
    try {
      this.assertPreparedCredentialAuthorityAndProfile(context);
    } catch (error) {
      this.clearPreparedCredentialProjection(prepared);
      throw error;
    }
  }

  private shouldUseModelCredentialCache(input: BrokerExecuteRequest, target: URL): boolean {
    const cache = this.host.credentialReadCache;
    if (cache.isEnabled?.() !== true || typeof cache.getOrLoadManaged !== 'function' || typeof cache.isGenerationCurrent !== 'function') {
      return false;
    }
    if (input.operation === 'item.http' || input.operation.startsWith('oauth.')) return false;
    const routeIdentity = `${input.operation} ${input.ref?.integrationId ?? ''} ${target.hostname}`;
    // ChatGPT account routing reads additional plaintext fields; keep it on the legacy path.
    if (/chatgpt|openai/i.test(routeIdentity)) return false;
    return this.modelCredentialCacheEligibility.isEligible(input, target);
  }

  private async loadManagedModelCredentialProjection(
    input: BrokerExecuteRequest,
    target: URL,
    profile: LocalAuthorityHost['profileContext'],
    authorityGeneration: number,
    timeline?: CallTimeline,
    signal?: AbortSignal,
  ): Promise<LoadedModelCredentialProjection | undefined> {
    const cache = this.host.credentialReadCache;
    if (typeof cache.getOrLoadManaged !== 'function' || typeof cache.isGenerationCurrent !== 'function') return undefined;
    const keys = this.host.requireKeys();
    const userId = keys.userId;
    const agentId = input.claims?.agent_id || 'sulla-internal';
    const ref = input.ref ?? {};
    const integrationRef = ref.integrationId ? `${ref.integrationId}/${ref.accountId ?? 'default'}` : null;
    const injections = input.injections.map(({ field, scheme }) => ({ field, scheme: scheme ?? null }))
      .sort((left, right) => `${left.field}/${left.scheme ?? ''}`.localeCompare(`${right.field}/${right.scheme ?? ''}`));
    const cacheKey = JSON.stringify({
      kind: 'model-credential-projection-v1',
      profileId: profile.profileId,
      profileGeneration: profile.generation.value,
      principalId: userId,
      agentId,
      operation: input.operation,
      itemId: ref.itemId ?? null,
      integrationRef,
      host: target.hostname.toLowerCase(),
      repository: null,
      policyBypass: isTrustedFilesCloudCall(input),
      injections,
    });
    const load = async(): Promise<ManagedModelCredentialCacheValue> => {
      this.assertModelCredentialContextCurrent(profile, authorityGeneration);
      const values = [userId, ref.itemId ?? null, integrationRef];
      const result = this.host.db.withPoolQuery
        ? await this.host.db.withPoolQuery(client => this.host.itemRepository.findBrokerCredential<ItemRow>(values, client), {
          onPoolWait: elapsedMs => timeline?.recordDuration('credentialLookupPoolWaitMs', elapsedMs),
          onQuery: elapsedMs => timeline?.recordDuration('credentialLookupQueryMs', elapsedMs),
        })
        : await this.host.itemRepository.findBrokerCredential<ItemRow>(values);
      this.assertModelCredentialContextCurrent(profile, authorityGeneration);
      const item = result.rows[0];
      const validateItem = () => this.validateBrokerItemRow(item, input, target.hostname, userId, false);
      const validatedItem = timeline ? timeline.measureSync('policyMs', validateItem) : validateItem();
      const encryptedItem = { version: 1 as const, ciphertext: validatedItem.ciphertext, encryptedItemKey: validatedItem.encrypted_item_key };
      timeline?.recordDecryptAttempt();
      const plaintextText = timeline
        ? await timeline.measureAsync('decryptMs', () => this.host.openItemText(
          encryptedItem, keys.userKey, { itemId: validatedItem.id, ownerId: validatedItem.collection_id ?? validatedItem.owner_user_id ?? userId },
        ))
        : await this.host.openItemText(encryptedItem, keys.userKey, { itemId: validatedItem.id, ownerId: validatedItem.collection_id ?? validatedItem.owner_user_id ?? userId });
      this.assertModelCredentialContextCurrent(profile, authorityGeneration);
      const plaintext = JSON.parse(plaintextText) as VaultItemPlaintext;
      const projection = this.projectModelCredentials(input, plaintext);
      const payload = Buffer.from(JSON.stringify(projection), 'utf8');
      let material: ModelCredentialCacheMaterial;
      try {
        material = new ModelCredentialCacheMaterial(payload);
      } finally {
        payload.fill(0);
      }
      const itemProjection: ModelCredentialCacheItem = {
        id: validatedItem.id,
        owner_user_id: validatedItem.owner_user_id,
        collection_id: validatedItem.collection_id,
        agent_policy: validatedItem.agent_policy,
      };
      return { item: itemProjection, material };
    };
    signal?.throwIfAborted();
    const read = () => cache.getOrLoadManaged!(cacheKey, load, this.modelCredentialCacheOwner);
    const result = timeline ? await timeline.measureAsync('credentialLookupMs', read) : await read();
    if (result.status === 'stale') {
      signal?.throwIfAborted();
      throw new LocalVaultError('stale_credential_cache', 409, 'Credential state changed while preparing the request; retry it');
    }
    timeline?.recordCredentialCacheOutcome(result.joinedFill ? 'joined' : result.cacheHit ? 'hit' : 'miss');
    const callerCopy = result.value;
    try {
      signal?.throwIfAborted();
      this.assertModelCredentialContextCurrent(profile, authorityGeneration);
      if (!cache.isGenerationCurrent!(result.generation)) {
        throw new LocalVaultError('stale_credential_cache', 409, 'Credential state changed while preparing the request; retry it');
      }
      signal?.throwIfAborted();
      const item = callerCopy.item as ItemRow;
      const validateItem = () => this.validateBrokerItemRow(item, input, target.hostname, userId, false);
      if (timeline) timeline.measureSync('policyMs', validateItem);
      else validateItem();
      const projection = JSON.parse(callerCopy.payload.toString('utf8')) as ModelCredentialCacheProjection;
      this.assertModelCredentialContextCurrent(profile, authorityGeneration);
      if (!cache.isGenerationCurrent!(result.generation)) {
        throw new LocalVaultError('stale_credential_cache', 409, 'Credential state changed while preparing the request; retry it');
      }
      return {
        item,
        projection,
        cache: cache as CredentialReadCacheManagedHotPathPort,
        cacheGeneration: result.generation,
        authorityGeneration,
        profileId: profile.profileId,
        profileGeneration: profile.generation,
      };
    } finally {
      this.modelCredentialCacheOwner.disposeCallerCopy(callerCopy);
    }
  }

  private projectModelCredentials(input: BrokerExecuteRequest, plaintext: VaultItemPlaintext): ModelCredentialCacheProjection {
    const required = new Set(input.injections.map(injection => injection.field));
    if (input.operation.startsWith('sulla-cloud.') && required.has('api_token')) required.add('access_token');
    if (input.injections.some(injection => injection.scheme === 'BasicClient')) required.add('client_id');
    const credentialValues: Record<string, string | null> = Object.create(null) as Record<string, string | null>;
    for (const field of required) {
      const primary = BrokerCredentialFields.credentialField(plaintext, field);
      const value = primary ?? (input.operation.startsWith('sulla-cloud.') && field === 'api_token'
        ? BrokerCredentialFields.credentialField(plaintext, 'access_token')
        : undefined);
      credentialValues[field] = typeof value === 'string' ? value : null;
    }
    return {
      agentPolicy: plaintext.agentPolicy,
      integrationId: typeof plaintext.integration?.integrationId === 'string' ? plaintext.integration.integrationId : null,
      credentialValues,
    };
  }

  private validateBrokerItemRow(
    item: ItemRow | undefined,
    input: BrokerExecuteRequest,
    host: string | null,
    userId: string,
    bypassAgentPolicy: boolean,
  ): ItemRow {
    const personal = item?.owner_user_id === userId;
    // Local authority has only the personal user key in memory. It must never
    // attempt to decrypt a collection item with that key; collection-key
    // custody remains a separate server-mode path until explicitly supported.
    if (!item || !personal || item.collection_id) {
      throw new LocalVaultError('policy_denied', 403, 'Credential is unavailable to this caller');
    }
    const agentId = input.claims?.agent_id || 'sulla-internal';
    const trustedFirstParty = bypassAgentPolicy || isTrustedFilesCloudCall(input);
    if (host && input.operation !== 'item.http' && !trustedFirstParty) {
      const siteDecision = AgentPolicyGate.shared().allows(item.agent_policy, { agentId, level: 'autofill', host, onServer: false });
      if (!siteDecision.allowed) {
        throw new LocalVaultError('policy_denied', 403, siteDecision.reason ?? 'Credential policy denied the destination');
      }
    }
    return item;
  }

  private assertModelCredentialContextCurrent(
    profile: LocalAuthorityHost['profileContext'],
    authorityGeneration: number,
  ): void {
    this.host.requireGeneration(authorityGeneration);
    this.host.assertProfileCurrent(profile.profileId, profile.generation);
  }

  private assertPreparedCredentialAuthorityAndProfile(context: PreparedModelCredentialCacheContext): void {
    this.host.requireGeneration(context.authorityGeneration);
    this.host.assertProfileCurrent(context.profileId, context.profileGeneration);
  }

  private clearPreparedCredentialProjection(prepared: PreparedBrokerRequest): void {
    for (const name of Object.keys(prepared.headers)) delete prepared.headers[name];
    prepared.target.search = '';
    prepared.body = undefined;
  }

  private rememberManagedProjection(
    prepared: PreparedBrokerRequest,
    projection: LoadedModelCredentialProjection | undefined,
  ): void {
    if (!projection) return;
    this.preparedModelCredentialCacheContexts.set(prepared, {
      cache: projection.cache,
      cacheGeneration: projection.cacheGeneration,
      authorityGeneration: projection.authorityGeneration,
      profileId: projection.profileId,
      profileGeneration: projection.profileGeneration,
    });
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
    const validateItem = () => this.validateBrokerItemRow(item, input, host, userId, bypassAgentPolicy);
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
