// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalVaultError } from './LocalVaultError.js';

import type { BrokerExecuteResponse } from '../contracts.js';

const MIN_RETRY_DELAY_MS = 250;
const RETRYABLE_GET_STATUSES: readonly number[] = Object.freeze([429, 502, 503, 504]);
const EXTENDED_DEADLINE_ACTIONS: readonly string[] = Object.freeze([
  'list_usage',
  'download_recording',
]);

/**
 * Retry policy for Twilio REST calls: GET retries up to 3 attempts on 429/502/503/504
 * or pre-response connection failures bounded by the request deadline; writes never retry.
 */
export class TwilioRetryPolicy {
  static readonly MAX_GET_ATTEMPTS = 3;
  static readonly DEFAULT_DEADLINE_MS = 30_000;
  static readonly EXTENDED_DEADLINE_MS = 60_000;
  static readonly REQUEST_RETRY_BUDGET_MS = 30_000;
  static readonly RETRY_SAFETY_MARGIN_MS = 1_000;

  constructor(private readonly now: () => number = Date.now) {}

  budgetForAction(action?: string): number {
    if (typeof action === 'string' && EXTENDED_DEADLINE_ACTIONS.includes(action)) {
      return TwilioRetryPolicy.EXTENDED_DEADLINE_MS;
    }
    return TwilioRetryPolicy.DEFAULT_DEADLINE_MS;
  }

  retryDelay(value: string | undefined, attempt: number): { ms: number; seconds: number } {
    const parsed = this.parseRetryAfterMs(value);
    const ms = Number.isFinite(parsed) ? Math.max(MIN_RETRY_DELAY_MS, parsed) : 1_000 * (attempt + 1);
    return { ms, seconds: Math.max(1, Math.ceil(ms / 1_000)) };
  }

  shouldRetryStatus(method: string, status: number, attempt: number): boolean {
    return method === 'GET' && attempt < TwilioRetryPolicy.MAX_GET_ATTEMPTS - 1 && RETRYABLE_GET_STATUSES.includes(status);
  }

  shouldRetryTransportError(method: string, attempt: number, error: unknown): boolean {
    if (method !== 'GET' || attempt >= TwilioRetryPolicy.MAX_GET_ATTEMPTS - 1) return false;
    if (error instanceof LocalVaultError) {
      return (error.code === 'upstream_failed' || error.code === 'upstream_unavailable') && error.status === 502;
    }
    return true;
  }

  canRetryWithinBudget(delayMs: number, deadlineAt: number): boolean {
    return delayMs + TwilioRetryPolicy.RETRY_SAFETY_MARGIN_MS <= deadlineAt - this.now();
  }

  withRetryAfter(result: BrokerExecuteResponse, seconds: number): BrokerExecuteResponse {
    return { ...result, headers: { ...result.headers, 'retry-after': String(seconds) } };
  }

  /** Always returns a sanitized integer-seconds string (used for 429 responses). */
  safeRetryAfter(value: string | undefined): string {
    return String(this.retryDelay(value, 0).seconds);
  }

  /** Returns sanitized integer seconds when a valid Retry-After hint was sent, otherwise undefined. */
  sanitizeRetryAfter(value: string | undefined): string | undefined {
    const parsed = this.parseRetryAfterMs(value);
    if (!Number.isFinite(parsed)) return undefined;
    const ms = Math.max(MIN_RETRY_DELAY_MS, parsed);
    return String(Math.max(1, Math.ceil(ms / 1_000)));
  }

  private parseRetryAfterMs(value: string | undefined): number {
    if (!value) return NaN;
    const trimmed = value.trim();
    if (!trimmed) return NaN;
    if (/^\d+$/.test(trimmed)) {
      const maximumSeconds = BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1_000));
      const seconds = trimmed.length > 16 ? maximumSeconds + 1n : BigInt(trimmed);
      return seconds > maximumSeconds ? Number.MAX_SAFE_INTEGER : Number(seconds) * 1_000;
    }
    return Date.parse(trimmed) - this.now();
  }
}
