// SPDX-License-Identifier: GPL-2.0-or-later

import { ProviderQuotaGateHolder } from './ProviderQuotaGateHolder';
import { ModelCliQuotaAccountKeyResolver } from './ModelCliQuotaAccountKeyResolver';
import { ProviderQuotaWaitRefusalFactory } from './ProviderQuotaWaitActive';

import type { ProviderQuotaGate } from './ProviderQuotaGate';
import type { QuotaGateDecision } from './QuotaGateTypes';

export interface ProviderCandidateLike { provider: string }

export interface ProviderQuotaCandidateFilter<T> {
  candidates: T[];
  blocked: Array<Extract<QuotaGateDecision, { blocked: true }>>;
}

/** Shared run guard and routing filter, backed by the process-wide gate. */
export class ModelCliQuotaGateService {
  constructor(
    private readonly gateProvider: () => ProviderQuotaGate = () => ProviderQuotaGateHolder.shared(),
    private readonly accountKeys = new ModelCliQuotaAccountKeyResolver(),
    private readonly refusals = new ProviderQuotaWaitRefusalFactory(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async check(providerId: string, state?: unknown): Promise<{ accountKey?: string; decision: QuotaGateDecision }> {
    const gate = this.gateProvider();
    await gate.init();
    const accountKey = await this.resolveAccountKey(providerId, state);
    return { accountKey, decision: gate.check(providerId, accountKey) };
  }

  async resolveAccountKey(providerId: string, state?: unknown): Promise<string | undefined> {
    try { return await this.accountKeys.resolve(providerId, state) } catch { return undefined }
  }

  async checkAccount(providerId: string, accountKey?: string): Promise<QuotaGateDecision> {
    const gate = this.gateProvider();
    await gate.init();
    return gate.check(providerId, accountKey);
  }

  async filterCandidates<T extends ProviderCandidateLike>(candidates: readonly T[], state?: unknown): Promise<ProviderQuotaCandidateFilter<T>> {
    const allowed: T[] = [];
    const blocked: Array<Extract<QuotaGateDecision, { blocked: true }>> = [];
    const accountKeys = new Map<string, Promise<string | undefined>>();
    for (const candidate of candidates) {
      const providerKey = candidate.provider.trim().toLowerCase();
      let accountKey = accountKeys.get(providerKey);
      if (!accountKey) {
        accountKey = this.resolveAccountKey(candidate.provider, state);
        accountKeys.set(providerKey, accountKey);
      }
      const decision = await this.checkAccount(candidate.provider, await accountKey);
      if (decision.blocked) blocked.push(decision);
      else allowed.push(candidate);
    }
    return { candidates: allowed, blocked };
  }

  refusal(decision: Extract<QuotaGateDecision, { blocked: true }>, nowMs = this.now()) {
    return this.refusals.create(decision, nowMs);
  }

  recordFailure(providerId: string, accountKey: string | undefined, error: unknown): QuotaGateDecision {
    return this.gateProvider().recordFailure(providerId, accountKey, error);
  }

  recordSuccess(providerId: string, accountKey?: string): void {
    this.gateProvider().recordSuccess(providerId, accountKey);
  }

  logRefusal(
    decision: Extract<QuotaGateDecision, { blocked: true }>,
    source: string | undefined,
    write: (line: string) => void,
  ): void {
    if (!this.gateProvider().shouldLogRefusal(decision.providerId)) return;
    const safeSource = this.safeSource(source);
    try {
      write(`[ModelCliQuotaWait] ${ JSON.stringify({
        provider: decision.providerId,
        kind: decision.kind,
        untilMs: decision.untilMs,
        reason: decision.reason,
        ...(safeSource ? { source: safeSource } : {}),
      }) }`);
    } catch { /* refusal logging must never affect the blocked run */ }
  }

  private safeSource(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(value) ? value : undefined;
  }
}
