// SPDX-License-Identifier: GPL-2.0-or-later

import { QuotaExceeded, RateLimited } from '../failures';

import type { QuotaGateDecision } from './QuotaGateTypes';

/** A provider/account wait refused a new CLI run before process creation. */
export class ProviderQuotaWaitActive extends QuotaExceeded {
  readonly providerQuotaWaitActive = true;
  readonly waitKind = 'quota' as const;

  constructor(
    providerId: string,
    readonly accountKey: string | undefined,
    readonly untilMs: number,
    readonly reason: string,
    nowMs = Date.now(),
  ) {
    super(providerId, { retryAfterSeconds: ProviderQuotaWaitActive.secondsUntil(untilMs, nowMs) }, reason);
  }

  static secondsUntil(untilMs: number, nowMs: number): number {
    const remaining = untilMs - nowMs;
    return Number.isFinite(remaining) && remaining > 0 ? Math.ceil(remaining / 1000) : 0;
  }
}

/** A short provider rate-limit wait; still a permanent refusal for this one attempted run. */
export class ProviderRateLimitWaitActive extends RateLimited {
  readonly providerQuotaWaitActive = true;
  readonly waitKind = 'rate_limit' as const;

  constructor(
    providerId: string,
    readonly accountKey: string | undefined,
    readonly untilMs: number,
    readonly reason: string,
    nowMs = Date.now(),
  ) {
    super(providerId, { retryAfterSeconds: ProviderQuotaWaitActive.secondsUntil(untilMs, nowMs) });
    this.message = reason;
    Object.defineProperty(this, 'userMessage', { value: reason, enumerable: true, configurable: true });
  }
}

/** Creates the classifier-compatible refusal corresponding to a gate decision. */
export class ProviderQuotaWaitRefusalFactory {
  create(decision: Extract<QuotaGateDecision, { blocked: true }>, nowMs = Date.now()): ProviderQuotaWaitActive | ProviderRateLimitWaitActive {
    if (decision.kind === 'rate_limit') {
      return new ProviderRateLimitWaitActive(decision.providerId, decision.accountKey, decision.untilMs, decision.reason, nowMs);
    }
    return new ProviderQuotaWaitActive(decision.providerId, decision.accountKey, decision.untilMs, decision.reason, nowMs);
  }
}
