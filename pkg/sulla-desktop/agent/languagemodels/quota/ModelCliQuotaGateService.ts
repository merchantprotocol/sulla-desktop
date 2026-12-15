// SPDX-License-Identifier: GPL-2.0-or-later

import { ProviderQuotaGateHolder } from './ProviderQuotaGateHolder';
import { ModelCliQuotaAccountKeyResolver } from './ModelCliQuotaAccountKeyResolver';
import { ProviderQuotaWaitRefusalFactory } from './ProviderQuotaWaitActive';

import type { ProviderQuotaGate } from './ProviderQuotaGate';
import type { QuotaGateDecision, QuotaGateProbeLease } from './QuotaGateTypes';

export interface ProviderCandidateLike { provider: string }

export interface ProviderQuotaCandidateFilter<T> {
  candidates: T[];
  blocked: Array<Extract<QuotaGateDecision, { blocked: true }>>;
}

/** Shared run guard and routing filter, backed by the process-wide gate. */
export class ModelCliQuotaGateService {
  private readonly accountKeysByState = new WeakMap<object, Map<string, Promise<string | undefined>>>();
  private initFailureLogged = false;

  constructor(
    private readonly gateProvider: () => ProviderQuotaGate = () => ProviderQuotaGateHolder.shared(),
    private readonly accountKeys = new ModelCliQuotaAccountKeyResolver(),
    private readonly refusals = new ProviderQuotaWaitRefusalFactory(),
    private readonly now: () => number = () => Date.now(),
  ) {}

  async check(
    providerId: string,
    state?: unknown,
    probeLease?: QuotaGateProbeLease,
  ): Promise<{ accountKey?: string; decision: QuotaGateDecision }> {
    const gate = this.gateProvider();
    await this.initializeGate(gate);
    if (!gate.hasProviderState(providerId)) return { decision: { blocked: false } };
    const accountKey = await this.resolveAccountKey(providerId, state);
    return { accountKey, decision: gate.check(providerId, accountKey, probeLease) };
  }

  async resolveAccountKey(providerId: string, state?: unknown): Promise<string | undefined> {
    const gate = this.gateProvider();
    await this.initializeGate(gate);
    if (!gate.hasProviderState(providerId)) return undefined;

    const stateObject = state && typeof state === 'object' ? state as object : undefined;
    if (!stateObject) return this.resolveAccountKeyForProvider(providerId, state);
    let byProvider = this.accountKeysByState.get(stateObject);
    if (!byProvider) {
      byProvider = new Map<string, Promise<string | undefined>>();
      this.accountKeysByState.set(stateObject, byProvider);
    }
    const providerKey = providerId.trim().toLowerCase();
    let accountKey = byProvider.get(providerKey);
    if (!accountKey) {
      accountKey = this.resolveAccountKeyForProvider(providerId, state);
      byProvider.set(providerKey, accountKey);
    }
    return accountKey;
  }

  async checkAccount(providerId: string, accountKey?: string, probeLease?: QuotaGateProbeLease): Promise<QuotaGateDecision> {
    const gate = this.gateProvider();
    await this.initializeGate(gate);
    if (!gate.hasProviderState(providerId)) return { blocked: false };
    return gate.check(providerId, accountKey, probeLease);
  }

  async filterCandidates<T extends ProviderCandidateLike>(candidates: readonly T[], state?: unknown): Promise<ProviderQuotaCandidateFilter<T>> {
    const allowed: T[] = [];
    const blocked: Array<Extract<QuotaGateDecision, { blocked: true }>> = [];
    const gate = this.gateProvider();
    await this.initializeGate(gate);
    const accountKeys = new Map<string, Promise<string | undefined>>();
    for (const candidate of candidates) {
      const providerKey = candidate.provider.trim().toLowerCase();
      if (!gate.hasProviderState(candidate.provider)) {
        allowed.push(candidate);
        continue;
      }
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

  async acquireRun(
    providerId: string,
    state?: unknown,
    accountKeyPromise?: Promise<string | undefined>,
  ): Promise<{ accountKey?: string; decision: QuotaGateDecision; probeLease?: QuotaGateProbeLease }> {
    const gate = this.gateProvider();
    await this.initializeGate(gate);
    let accountKey: string | undefined;
    if (gate.hasProviderState(providerId)) {
      try { accountKey = accountKeyPromise ? await accountKeyPromise : undefined } catch { /* use the guarded resolver below */ }
      if (!accountKey) accountKey = await this.resolveAccountKey(providerId, state);
    }
    const admission = gate.acquireProbe(providerId, accountKey);
    return { accountKey, ...admission };
  }

  releaseProbe(probeLease: QuotaGateProbeLease): void {
    try {
      this.gateProvider().releaseProbe(probeLease);
    } catch (error) {
      console.warn('[ProviderQuotaGate] probe lease release failed', error instanceof Error ? error.name : 'unknown');
    }
  }

  refusal(decision: Extract<QuotaGateDecision, { blocked: true }>, nowMs = this.now(), accountKey?: string) {
    return this.refusals.create(decision, nowMs, accountKey);
  }

  recordFailure(providerId: string, accountKey: string | undefined, error: unknown): QuotaGateDecision {
    return this.gateProvider().recordFailure(providerId, accountKey, error);
  }

  recordSuccess(providerId: string, accountKey?: string, probeLease?: QuotaGateProbeLease): void {
    this.gateProvider().recordSuccess(providerId, accountKey, probeLease?.accountRef);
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

  private async resolveAccountKeyForProvider(providerId: string, state?: unknown): Promise<string | undefined> {
    try { return await this.accountKeys.resolve(providerId, state) } catch { return undefined }
  }

  private async initializeGate(gate: ProviderQuotaGate): Promise<void> {
    try {
      await gate.init();
    } catch (error) {
      if (this.initFailureLogged) return;
      this.initFailureLogged = true;
      console.warn('[ProviderQuotaGate] initialization failed; continuing with in-memory state', error instanceof Error ? error.name : 'unknown');
    }
  }
}
