// SPDX-License-Identifier: GPL-2.0-or-later

import { QuotaExceeded, RateLimited } from '../failures';

import type { QuotaGateDecision } from './QuotaGateTypes';

/** A provider/account wait refused a new CLI run before process creation. */
export class ProviderQuotaWaitActive extends QuotaExceeded {
  readonly providerQuotaWaitActive = true;
  readonly waitKind = 'quota' as const;
  readonly accountRef?: string;
  readonly probeInProgress?: true;

  constructor(
    providerId: string,
    accountKey: string | undefined,
    readonly untilMs: number,
    readonly reason: string,
    nowMs = Date.now(),
    accountRef?: string,
    probeInProgress?: true,
  ) {
    super(providerId, { retryAfterSeconds: ProviderQuotaWaitActive.secondsUntil(untilMs, nowMs) }, reason);
    this.accountRef = accountRef;
    this.probeInProgress = probeInProgress;
    this.hideAccountKey(accountKey);
  }

  static secondsUntil(untilMs: number, nowMs: number): number {
    const remaining = untilMs - nowMs;
    return Number.isFinite(remaining) && remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }

  protected hideAccountKey(accountKey: string | undefined): void {
    if (accountKey === undefined) return;
    Object.defineProperty(this, 'accountKey', { value: accountKey, enumerable: false, configurable: false });
  }
}

/** A short provider rate-limit wait; still a permanent refusal for this one attempted run. */
export class ProviderRateLimitWaitActive extends RateLimited {
  readonly providerQuotaWaitActive = true;
  readonly waitKind = 'rate_limit' as const;
  readonly accountRef?: string;
  readonly probeInProgress?: true;

  constructor(
    providerId: string,
    accountKey: string | undefined,
    readonly untilMs: number,
    readonly reason: string,
    nowMs = Date.now(),
    accountRef?: string,
    probeInProgress?: true,
  ) {
    super(providerId, { retryAfterSeconds: ProviderQuotaWaitActive.secondsUntil(untilMs, nowMs) });
    this.message = reason;
    Object.defineProperty(this, 'userMessage', { value: reason, enumerable: true, configurable: true });
    this.accountRef = accountRef;
    this.probeInProgress = probeInProgress;
    if (accountKey !== undefined) {
      Object.defineProperty(this, 'accountKey', { value: accountKey, enumerable: false, configurable: false });
    }
  }
}

/** Creates the classifier-compatible refusal corresponding to a gate decision. */
export class ProviderQuotaWaitRefusalFactory {
  create(
    decision: Extract<QuotaGateDecision, { blocked: true }>,
    nowMs = Date.now(),
    accountKey?: string,
  ): ProviderQuotaWaitActive | ProviderRateLimitWaitActive {
    if (decision.kind === 'rate_limit') {
      return new ProviderRateLimitWaitActive(
        decision.providerId, accountKey, decision.untilMs, decision.reason, nowMs, decision.accountRef, decision.probeInProgress,
      );
    }
    return new ProviderQuotaWaitActive(
      decision.providerId, accountKey, decision.untilMs, decision.reason, nowMs, decision.accountRef, decision.probeInProgress,
    );
  }
}
