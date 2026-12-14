// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ProviderLimitSignal } from '../../../vault-broker/ProviderLimitSignal';
import {
  legacyProviderFailure, QuotaExceeded, RateLimited, UsageLimitReached,
} from '../failures';

import type { QuotaFailureClass } from './QuotaGateTypes';

/**
 * Decides whether a model-run failure is a provider quota (plan cap) or a
 * short rate limit, and pulls out the provider's reset / retry-after. Reuses
 * the existing typed failures and ProviderLimitSignal; anything else (auth,
 * network, crashes) is not the gate's business and classifies as undefined.
 *
 * Structured evidence wins over text, so a ModelCliError such as
 * `{ reason: 'quota_usage', status: 429, code: 'usage_limit_reached', resetAfterSeconds: 364001 }`
 * is read exactly.
 */
export class QuotaFailureClassifier {
  private static readonly MAX_DEPTH = 8;
  private static readonly RATE_CODES: readonly string[] = ['rate_limit_exceeded', 'rate_limit_error'];

  classify(providerId: string, error: unknown, nowMs: number): QuotaFailureClass | undefined {
    if (error === undefined || error === null) return undefined;
    const structured = this.fromChain(error, nowMs);
    if (structured?.kind === 'quota') return structured;
    // A bare 429 can still carry plan-cap wording ("You've hit your usage limit").
    const usage = UsageLimitReached.from(providerId, error, undefined, nowMs);
    if (usage) return this.quota(usage.limitCode, usage.notIncluded, usage.retryAfterSeconds);
    return structured ?? this.fromText(providerId, error);
  }

  /** Typed failures and structured fields anywhere in the cause chain. */
  private fromChain(error: unknown, nowMs: number): QuotaFailureClass | undefined {
    let rateLimit: QuotaFailureClass | undefined;
    let current: unknown = error;
    for (let depth = 0; current && depth < QuotaFailureClassifier.MAX_DEPTH; depth++) {
      if (typeof current !== 'object') break;
      const found = this.fromNode(current as Record<string, unknown>, nowMs);
      // A quota anywhere in the chain outranks a rate limit wrapper around it.
      if (found?.kind === 'quota') return found;
      rateLimit ??= found;
      current = (current as { cause?: unknown }).cause;
    }
    return rateLimit;
  }

  private fromNode(node: Record<string, unknown>, nowMs: number): QuotaFailureClass | undefined {
    if (node instanceof UsageLimitReached) {
      return this.quota(node.limitCode, node.notIncluded, node.retryAfterSeconds);
    }
    if (node instanceof QuotaExceeded) return this.quota(undefined, false, node.retryAfterSeconds);
    if (node instanceof RateLimited) return this.rateLimit(undefined, node.retryAfterSeconds);

    const nested = node.error && typeof node.error === 'object' ? node.error as Record<string, unknown> : undefined;
    const codes = [node.code, node.type, nested?.code, nested?.type]
      .map(value => ProviderLimitSignal.safeCode(value)?.toLowerCase())
      .filter((value): value is string => !!value);
    const reset = this.positive(
      node.resetAfterSeconds ?? node.resetsInSeconds ?? nested?.resets_in_seconds ?? node.resets_in_seconds,
    ) ?? this.positive(ProviderLimitSignal.resetsInSeconds(null, nested?.resets_at ?? node.resets_at ?? null, nowMs));
    const retryAfter = this.positive(node.retryAfterSeconds ?? node.retry_after ?? nested?.retry_after);

    if (codes.includes(ProviderLimitSignal.NOT_INCLUDED_CODE)) return this.quota(ProviderLimitSignal.NOT_INCLUDED_CODE, true);
    if (codes.includes(ProviderLimitSignal.USAGE_LIMIT_CODE) || node.reason === 'quota_usage') {
      return this.quota(codes.includes(ProviderLimitSignal.USAGE_LIMIT_CODE) ? ProviderLimitSignal.USAGE_LIMIT_CODE : codes[0], false, reset);
    }
    const rateCode = codes.find(code => QuotaFailureClassifier.RATE_CODES.includes(code));
    if (rateCode || node.reason === 'request_rate' || Number(node.status) === 429) {
      return this.rateLimit(rateCode, retryAfter);
    }
    return undefined;
  }

  /** Free text through the shared legacy classifier (quota / rate-limit wording). */
  private fromText(providerId: string, error: unknown): QuotaFailureClass | undefined {
    const failure = legacyProviderFailure(providerId, error);
    if (failure instanceof QuotaExceeded) return this.quota(undefined, false, failure.retryAfterSeconds);
    if (failure instanceof RateLimited) return this.rateLimit(undefined, failure.retryAfterSeconds);
    return undefined;
  }

  private quota(code: string | undefined, notIncluded: boolean, resetSeconds?: number): QuotaFailureClass {
    const reset = notIncluded ? undefined : this.positive(resetSeconds);
    return {
      kind: 'quota',
      ...(code ? { code } : {}),
      ...(reset !== undefined ? { resetSeconds: reset } : {}),
      notIncluded,
    };
  }

  private rateLimit(code: string | undefined, retryAfterSeconds?: number): QuotaFailureClass {
    const retryAfter = this.positive(retryAfterSeconds);
    return {
      kind: 'rate_limit',
      ...(code ? { code } : {}),
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
      notIncluded: false,
    };
  }

  /** A usable wait in seconds: finite and > 0, clamped to ProviderLimitSignal.MAX_SECONDS. 0, negative or junk mean "no wait named". */
  private positive(value: unknown): number | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const seconds = Number(value);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(Math.ceil(seconds), ProviderLimitSignal.MAX_SECONDS);
  }
}
