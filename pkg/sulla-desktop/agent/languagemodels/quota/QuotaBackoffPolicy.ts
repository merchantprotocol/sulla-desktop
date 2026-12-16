// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ProviderLimitSignal } from '../../../vault-broker/ProviderLimitSignal';

import type { QuotaFailureClass } from './QuotaGateTypes';

export interface QuotaBackoffOptions {
  /** First wait for a quota with no named reset. */
  quotaBaseMs?:      number;
  /** Longest wait for a quota with no named reset. */
  quotaCapMs?:       number;
  /** First wait for a plain rate limit with no retry-after. */
  rateBaseMs?:       number;
  /** Longest wait for a plain rate limit, even when the provider asks for more. */
  rateCapMs?:        number;
  /** How long a "plan doesn't include this provider" refusal blocks. */
  notIncludedMs?:    number;
}

/**
 * How long one provider/account waits after a limit failure.
 * - Quota with a provider-named reset: exactly that long (clamped to ProviderLimitSignal.MAX_SECONDS).
 * - Quota without a reset: 60 s, doubling per failed probe, capped at 30 min.
 * - Plain rate limit: retry-after when named, else 20 s doubling; capped at 5 min. Never a multi-day park.
 * - usage_not_included: 24 h.
 */
export class QuotaBackoffPolicy {
  static readonly QUOTA_BASE_MS = 60_000;
  static readonly QUOTA_CAP_MS = 30 * 60_000;
  static readonly RATE_BASE_MS = 20_000;
  static readonly RATE_CAP_MS = 5 * 60_000;
  static readonly NOT_INCLUDED_MS = 24 * 60 * 60_000;
  private static readonly MAX_DOUBLINGS = 30;

  private readonly quotaBaseMs: number;
  private readonly quotaCapMs: number;
  private readonly rateBaseMs: number;
  private readonly rateCapMs: number;
  private readonly notIncludedMs: number;

  constructor(options: QuotaBackoffOptions = {}) {
    this.quotaBaseMs = options.quotaBaseMs ?? QuotaBackoffPolicy.QUOTA_BASE_MS;
    this.quotaCapMs = Math.max(options.quotaCapMs ?? QuotaBackoffPolicy.QUOTA_CAP_MS, this.quotaBaseMs);
    this.rateBaseMs = options.rateBaseMs ?? QuotaBackoffPolicy.RATE_BASE_MS;
    this.rateCapMs = Math.max(options.rateCapMs ?? QuotaBackoffPolicy.RATE_CAP_MS, this.rateBaseMs);
    this.notIncludedMs = options.notIncludedMs ?? QuotaBackoffPolicy.NOT_INCLUDED_MS;
  }

  /** The wait in ms for this failure, given how many probes have failed in a row (1 = first). */
  waitMs(failure: QuotaFailureClass, attempts: number): number {
    if (failure.kind === 'quota') {
      if (failure.notIncluded) return this.notIncludedMs;
      if (failure.resetSeconds !== undefined) return Math.min(failure.resetSeconds, ProviderLimitSignal.MAX_SECONDS) * 1000;
      return this.exponential(this.quotaBaseMs, this.quotaCapMs, attempts);
    }
    if (failure.retryAfterSeconds !== undefined) return Math.min(failure.retryAfterSeconds * 1000, this.rateCapMs);
    return this.exponential(this.rateBaseMs, this.rateCapMs, attempts);
  }

  private exponential(baseMs: number, capMs: number, attempts: number): number {
    const doublings = Math.min(Math.max(Math.floor(attempts) - 1, 0), QuotaBackoffPolicy.MAX_DOUBLINGS);
    return Math.min(baseMs * 2 ** doublings, capMs);
  }
}
