// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { LocalVaultError } from './LocalVaultError.js';
import { ProviderCliLeasePolicy } from './ProviderCliLeasePolicy.js';

export type ProviderCliProvider = 'anthropic' | 'openai';
export type ProviderCliIntegration = 'anthropic' | 'claude-code' | 'openai' | 'codex';
export type ProviderCliAuthMode = 'api_key' | 'chatgpt_oauth';
export type ProviderCliOperation = 'anthropic.messages' | 'openai.responses' | 'openai.chat_completions';

export interface ProviderCliLeaseInput {
  agentId: string;
  jobId: string;
  containerId: string;
  provider: ProviderCliProvider;
  integrationId: ProviderCliIntegration;
  accountId: string;
  authMode: ProviderCliAuthMode;
  operations: ProviderCliOperation[];
}

/** Workload claims signed by Desktop; Vault owner/generation are optional at mint and required later. */
export interface ProviderCliWorkloadAssertionClaims extends ProviderCliLeaseInput {
  subjectId?: string;
  generation?: number;
}

/** Full Vault-derived owner and generation binding returned after mint for future lifecycle assertions. */
export interface ProviderCliWorkloadContext extends ProviderCliLeaseInput {
  subjectId: string;
  generation: number;
}

/** No raw capability or decrypted credential is represented in a lease record. */
export interface ProviderCliLeaseRecord extends ProviderCliLeaseInput {
  leaseId: string;
  tokenHash: string;
  subjectId: string;
  generation: number;
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
}

export type ProviderCliLeaseGrant = Omit<ProviderCliLeaseRecord, 'tokenHash' | 'revokedAt'>;

export type ProviderCliLeaseBinding = Pick<ProviderCliLeaseRecord,
  'leaseId' | 'subjectId' | 'generation' | 'agentId' | 'jobId' | 'containerId' | 'provider' | 'integrationId' | 'accountId' | 'authMode'>;

export interface ProviderCliLeaseRepository {
  create(record: ProviderCliLeaseRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<ProviderCliLeaseRecord | null>;
  renew(binding: ProviderCliLeaseBinding, renewedAt: number, expiresAt: number): Promise<ProviderCliLeaseRecord | null>;
  revoke(binding: ProviderCliLeaseBinding, revokedAt: number): Promise<boolean>;
}

export interface ProviderCliCapabilityAuthority {
  requireDesktopIdentity(serviceId: string, token: string | undefined): void;
  verifyDesktopWorkload(assertion: string | undefined): ProviderCliWorkloadAssertionClaims;
  currentVaultIdentity(): { subjectId: string; generation: number };
  requireGeneration(generation: number): void;
  assertProviderAccountBinding(binding: {
    subjectId: string;
    provider: ProviderCliProvider;
    integrationId: ProviderCliIntegration;
    accountId: string;
    authMode: ProviderCliAuthMode;
  }): Promise<void>;
}

export interface ProviderCliCapabilityClock { now(): number }

export interface ProviderCliCapabilityTokens {
  create(): string;
  hash(token: string): string;
}

/** System entropy and one-way hashing are isolated so the service can be tested without mutable globals. */
export class NodeProviderCliCapabilityTokens implements ProviderCliCapabilityTokens {
  create(): string { return randomBytes(32).toString('base64url'); }
  hash(token: string): string { return createHash('sha256').update(token, 'utf8').digest('hex'); }
}

export class SystemProviderCliCapabilityClock implements ProviderCliCapabilityClock {
  now(): number { return Date.now(); }
}

/**
 * Issues, validates, renews and revokes provider CLI capabilities. Cache entries contain the
 * hash-backed grant only; raw capabilities exist only in the mint return value and in the
 * client's request header. The cache and active-stream registry are process-local: deploy exactly
 * one service instance per lease database unless a cross-process revocation/invalidation channel
 * is added. Postgres is durable authority across restarts, but a cache hit on another instance
 * would not observe revocation immediately.
 */
export class ProviderCliCapabilityService {
  static readonly LEASE_TTL_MS = 15 * 60_000;

  private readonly leaseCache = new Map<string, ProviderCliLeaseRecord>();
  private readonly tokenHashByLeaseId = new Map<string, string>();
  private readonly activeStreams = new Map<string, Set<AbortController>>();
  private readonly revokedLeaseExpiries = new Map<string, number>();

  constructor(
    private readonly repository: ProviderCliLeaseRepository,
    private readonly authority: ProviderCliCapabilityAuthority,
    private readonly tokens: ProviderCliCapabilityTokens = new NodeProviderCliCapabilityTokens(),
    private readonly clock: ProviderCliCapabilityClock = new SystemProviderCliCapabilityClock(),
    private readonly leasePolicy: ProviderCliLeasePolicy = new ProviderCliLeasePolicy(),
  ) {}

  assertDesktopIdentity(serviceId: string, token: string | undefined): void {
    this.authority.requireDesktopIdentity(serviceId, token);
  }

  async mint(
    rawInput: unknown,
    serviceId: string,
    serviceToken: string | undefined,
    workloadAssertion: string | undefined,
  ): Promise<{ leaseId: string; capability: string; expiresAt: number; subjectId: string; generation: number }> {
    this.assertDesktopIdentity(serviceId, serviceToken);
    const workload = this.verifiedWorkload(workloadAssertion);
    const input = this.leasePolicy.parseInput(workload);
    this.leasePolicy.assertInputMatches(input, this.leasePolicy.parseInput(rawInput));
    const identity = this.currentIdentity();
    this.assertWorkloadVaultIdentity(workload, identity, false);
    await this.authority.assertProviderAccountBinding({
      subjectId: identity.subjectId,
      provider: input.provider,
      integrationId: input.integrationId,
      accountId: input.accountId,
      authMode: input.authMode,
    });
    this.authority.requireGeneration(identity.generation);

    const capability = this.tokens.create();
    if (!/^[A-Za-z0-9_-]{43}$/.test(capability)) {
      throw new LocalVaultError('vault_unavailable', 503, 'Provider capability generation failed');
    }
    const issuedAt = this.clock.now();
    const record: ProviderCliLeaseRecord = {
      ...input,
      leaseId: randomUUID(),
      tokenHash: this.tokens.hash(capability),
      subjectId: identity.subjectId,
      generation: identity.generation,
      issuedAt,
      expiresAt: issuedAt + ProviderCliCapabilityService.LEASE_TTL_MS,
      revokedAt: null,
    };

    await this.withStorage(() => this.repository.create(record));
    try {
      this.authority.requireGeneration(identity.generation);
    } catch (error) {
      await this.withStorage(() => this.repository.revoke(this.leasePolicy.bindingForRecord(record), this.clock.now()));
      throw error;
    }
    this.cacheRecord(record);
    // This is the sole return of the raw capability. Never attach it to a record or cache entry.
    return {
      leaseId: record.leaseId, capability, expiresAt: record.expiresAt,
      subjectId: record.subjectId, generation: record.generation,
    };
  }

  async renew(
    leaseId: string,
    serviceId: string,
    serviceToken: string | undefined,
    workloadAssertion: string | undefined,
  ): Promise<{ leaseId: string; expiresAt: number }> {
    this.assertDesktopIdentity(serviceId, serviceToken);
    if (!this.isLeaseId(leaseId)) throw this.invalidRequest();
    const workload = this.verifiedWorkload(workloadAssertion);
    const identity = this.currentIdentity();
    this.assertWorkloadVaultIdentity(workload, identity, true);
    const input = this.leasePolicy.parseInput(workload);
    const binding = this.leasePolicy.bindingForWorkload(leaseId, workload);
    await this.authority.assertProviderAccountBinding({
      subjectId: binding.subjectId,
      provider: input.provider,
      integrationId: input.integrationId,
      accountId: input.accountId,
      authMode: input.authMode,
    });
    this.authority.requireGeneration(binding.generation);
    const now = this.clock.now();
    const record = await this.withStorage(() => this.repository.renew(
      binding,
      now,
      now + ProviderCliCapabilityService.LEASE_TTL_MS,
    ));
    if (!record) throw this.denied();
    try {
      this.authority.requireGeneration(binding.generation);
    } catch (error) {
      await this.withStorage(() => this.repository.revoke(binding, this.clock.now()));
      throw error;
    }
    this.cacheRecord(record);
    return { leaseId, expiresAt: record.expiresAt };
  }

  async revoke(
    leaseId: string,
    serviceId: string,
    serviceToken: string | undefined,
    workloadAssertion: string | undefined,
  ): Promise<void> {
    this.assertDesktopIdentity(serviceId, serviceToken);
    if (!this.isLeaseId(leaseId)) throw this.invalidRequest();
    const workload = this.verifiedWorkload(workloadAssertion);
    const binding = this.leasePolicy.bindingForWorkload(leaseId, workload);
    // Commit durable revocation before returning; this endpoint intentionally works while locked.
    if (!await this.withStorage(() => this.repository.revoke(binding, this.clock.now()))) throw this.denied();
    const tokenHash = this.tokenHashByLeaseId.get(leaseId);
    if (tokenHash) {
      const cached = this.leaseCache.get(tokenHash);
      if (cached) this.revokedLeaseExpiries.set(leaseId, cached.expiresAt);
      this.removeCachedRecord(leaseId, tokenHash);
    }
    const streams = this.activeStreams.get(leaseId);
    if (streams) {
      for (const controller of streams) controller.abort(new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI lease is no longer active'));
      this.activeStreams.delete(leaseId);
    }
  }

  async authorizeCapability(
    capability: string | undefined,
    provider: ProviderCliProvider,
    operation: ProviderCliOperation,
  ): Promise<ProviderCliLeaseGrant> {
    if (!capability || !/^[A-Za-z0-9_-]{43}$/.test(capability)) {
      throw new LocalVaultError('invalid_provider_cli_capability', 401, 'Provider CLI capability is invalid');
    }
    const identity = this.currentIdentity();
    const tokenHash = this.tokens.hash(capability);
    let record = this.leaseCache.get(tokenHash);
    if (record && record.expiresAt <= this.clock.now()) {
      this.removeCachedRecord(record.leaseId, tokenHash);
      record = undefined;
    }
    if (!record) {
      record = await this.withStorage(() => this.repository.findByTokenHash(tokenHash)) ?? undefined;
    }
    if (!record) throw this.denied();
    this.assertGrant(record, identity, provider, operation);
    this.authority.requireGeneration(record.generation);
    this.cacheRecord(record);
    return this.toGrant(record);
  }

  /** Reject body-level account/provider selectors instead of silently allowing tenant confusion. */
  assertRequestBinding(grant: ProviderCliLeaseGrant, body: unknown): void {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw this.invalidRequest();
    const values = body as Record<string, unknown>;
    const claims: Array<[string, string]> = [
      ['provider', grant.provider],
      ['integrationId', grant.integrationId], ['integration_id', grant.integrationId],
      ['accountId', grant.accountId], ['account_id', grant.accountId],
      ['providerAccountId', grant.accountId], ['provider_account_id', grant.accountId],
    ];
    for (const [field, expected] of claims) {
      const value = values[field];
      if (value !== undefined && value !== expected) throw this.denied();
    }
  }

  /** Register a stream so a trusted Desktop revoke can abort its upstream request immediately. */
  registerActiveStream(grant: ProviderCliLeaseGrant, operation: ProviderCliOperation, controller: AbortController): void {
    const identity = this.currentIdentity();
    this.assertGrant({ ...grant, tokenHash: '', revokedAt: null }, identity, grant.provider, operation);
    const streams = this.activeStreams.get(grant.leaseId) ?? new Set<AbortController>();
    streams.add(controller);
    this.activeStreams.set(grant.leaseId, streams);
  }

  unregisterActiveStream(leaseId: string, controller: AbortController): void {
    const streams = this.activeStreams.get(leaseId);
    if (!streams) return;
    streams.delete(controller);
    if (streams.size === 0) this.activeStreams.delete(leaseId);
  }

  private verifiedWorkload(assertion: string | undefined): ProviderCliWorkloadAssertionClaims {
    const context = this.authority.verifyDesktopWorkload(assertion);
    return this.leasePolicy.parseWorkload(context);
  }

  private assertWorkloadVaultIdentity(
    workload: ProviderCliWorkloadAssertionClaims,
    identity: { subjectId: string; generation: number },
    requireCompleteBinding: boolean,
  ): void {
    const hasSubject = workload.subjectId !== undefined;
    const hasGeneration = workload.generation !== undefined;
    if (hasSubject !== hasGeneration || (requireCompleteBinding && !hasSubject)) throw this.denied();
    if (!hasSubject || workload.generation === undefined) return;
    if (workload.subjectId !== identity.subjectId) throw this.denied();
    this.authority.requireGeneration(workload.generation);
    if (workload.generation !== identity.generation) throw this.denied();
  }

  private assertGrant(
    record: ProviderCliLeaseRecord,
    identity: { subjectId: string; generation: number },
    provider: ProviderCliProvider,
    operation: ProviderCliOperation,
  ): void {
    const now = this.clock.now();
    for (const [leaseId, expiresAt] of this.revokedLeaseExpiries) {
      if (expiresAt <= now) this.revokedLeaseExpiries.delete(leaseId);
    }
    if (record.revokedAt !== null || this.revokedLeaseExpiries.has(record.leaseId) || record.expiresAt <= now || record.subjectId !== identity.subjectId ||
      record.provider !== provider || !record.operations.includes(operation)) throw this.denied();
    if (record.generation !== identity.generation) {
      throw new LocalVaultError('vault_locked', 423, 'Provider CLI lease belongs to an earlier vault generation');
    }
    if (!this.leasePolicy.validLane(record.provider, record.integrationId, record.authMode) ||
      !this.leasePolicy.allowedOperations(record.provider, record.integrationId).includes(operation)) throw this.denied();
  }

  private currentIdentity(): { subjectId: string; generation: number } {
    try {
      const identity = this.authority.currentVaultIdentity();
      if (!identity.subjectId || !Number.isSafeInteger(identity.generation) || identity.generation < 0) {
        throw new LocalVaultError('vault_locked', 423, 'Vault is locked');
      }
      return identity;
    } catch (error) {
      if (error instanceof LocalVaultError) throw error;
      throw new LocalVaultError('vault_unavailable', 503, 'Vault is unavailable');
    }
  }

  private async withStorage<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); } catch (error) {
      if (error instanceof LocalVaultError) throw error;
      throw new LocalVaultError('vault_unavailable', 503, 'Provider lease storage is unavailable');
    }
  }

  private cacheRecord(record: ProviderCliLeaseRecord): void {
    const cached = { ...record, operations: [...record.operations] };
    this.leaseCache.set(record.tokenHash, cached);
    this.tokenHashByLeaseId.set(record.leaseId, record.tokenHash);
  }

  private removeCachedRecord(leaseId: string, tokenHash: string): void {
    this.leaseCache.delete(tokenHash);
    this.tokenHashByLeaseId.delete(leaseId);
  }

  private toGrant(record: ProviderCliLeaseRecord): ProviderCliLeaseGrant {
    const { tokenHash: _tokenHash, revokedAt: _revokedAt, ...grant } = record;
    return { ...grant, operations: [...grant.operations] };
  }

  private isLeaseId(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
  private invalidRequest(): LocalVaultError { return new LocalVaultError('invalid_request', 400, 'Provider CLI lease request is invalid'); }
  private denied(): LocalVaultError { return new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI capability is not authorized'); }
}
