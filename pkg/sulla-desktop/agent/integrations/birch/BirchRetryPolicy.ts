// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

export interface BirchRetryPolicyOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  backoffMultiplier?: number;
  maxJitterMs?: number;
  maxRetryDelayMs?: number;
  minDispatchBudgetMs?: number;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface BirchRetryDecisionInput {
  retryable: boolean;
  status: number;
  attempt: number;
  retryAfterHeader?: string | null;
  remainingMs: number;
}

export interface BirchRetryDecision {
  shouldRetry: boolean;
  delayMs: number;
  reason: string;
}

/**
 * Bounded, deadline-aware retry policy for explicitly retryable Birch MCP HTTP requests
 * (429/502/503/504). Respects Retry-After headers without clamping long waits, applies
 * bounded exponential backoff with jitter, and aborts backoff cleanly on AbortSignal.
 */
export class BirchRetryPolicy {
  static readonly DEFAULT_MAX_RETRIES = 2;
  static readonly DEFAULT_BASE_DELAY_MS = 500;
  static readonly DEFAULT_BACKOFF_MULTIPLIER = 3;
  static readonly DEFAULT_MAX_JITTER_MS = 250;
  static readonly DEFAULT_MAX_RETRY_DELAY_MS = 15_000;
  static readonly DEFAULT_MIN_DISPATCH_BUDGET_MS = 250;
  static readonly RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

  private static readonly MAX_SAFE_RETRY_AFTER_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
  private static readonly DELTA_SECONDS_PATTERN = /^\d+$/;
  private static readonly INVALID_NUMERIC_TOKEN_PATTERN = /^[+-]?\d+(\.\d+)?$/;

  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly backoffMultiplier: number;
  private readonly maxJitterMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly minDispatchBudgetMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: BirchRetryPolicyOptions = {}) {
    this.maxRetries = this.normalizeNonNegativeInt(
      options.maxRetries,
      BirchRetryPolicy.DEFAULT_MAX_RETRIES,
    );
    this.baseDelayMs = this.normalizeNonNegativeInt(
      options.baseDelayMs,
      BirchRetryPolicy.DEFAULT_BASE_DELAY_MS,
    );
    this.backoffMultiplier =
      typeof options.backoffMultiplier === 'number' &&
      Number.isFinite(options.backoffMultiplier) &&
      options.backoffMultiplier >= 1
        ? options.backoffMultiplier
        : BirchRetryPolicy.DEFAULT_BACKOFF_MULTIPLIER;
    this.maxJitterMs = this.normalizeNonNegativeInt(
      options.maxJitterMs,
      BirchRetryPolicy.DEFAULT_MAX_JITTER_MS,
    );
    this.maxRetryDelayMs = this.normalizeNonNegativeInt(
      options.maxRetryDelayMs,
      BirchRetryPolicy.DEFAULT_MAX_RETRY_DELAY_MS,
    );
    this.minDispatchBudgetMs = this.normalizeNonNegativeInt(
      options.minDispatchBudgetMs,
      BirchRetryPolicy.DEFAULT_MIN_DISPATCH_BUDGET_MS,
    );
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.sleepFn = options.sleep;
  }

  /**
   * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into delay milliseconds.
   * Returns `null` when absent or malformed so callers fall back to exponential backoff.
   */
  parseRetryAfterMs(header: string | null | undefined): number | null {
    if (typeof header !== 'string') {
      return null;
    }

    const trimmed = header.trim();
    if (!trimmed) {
      return null;
    }

    // Test integer delta-seconds BEFORE Date.parse because V8 parses strings like "1" as a year.
    if (BirchRetryPolicy.DELTA_SECONDS_PATTERN.test(trimmed)) {
      const seconds = Number(trimmed);
      if (!Number.isFinite(seconds) || seconds > BirchRetryPolicy.MAX_SAFE_RETRY_AFTER_SECONDS) {
        return Number.POSITIVE_INFINITY;
      }
      return seconds * 1000;
    }

    // Reject negative numbers, floats, and signed numeric tokens instead of passing to Date.parse.
    if (BirchRetryPolicy.INVALID_NUMERIC_TOKEN_PATTERN.test(trimmed)) {
      return null;
    }

    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return Math.max(0, parsedMs - this.now());
    }

    return null;
  }

  /** Computes whether a failed response should be retried and how long to wait before dispatch. */
  decide(input: BirchRetryDecisionInput): BirchRetryDecision {
    if (!input.retryable) {
      return { shouldRetry: false, delayMs: 0, reason: 'not_retryable' };
    }

    if (!BirchRetryPolicy.RETRYABLE_STATUSES.has(input.status)) {
      return { shouldRetry: false, delayMs: 0, reason: 'status_not_retryable' };
    }

    if (!Number.isFinite(input.attempt) || input.attempt < 0 || input.attempt >= this.maxRetries) {
      return { shouldRetry: false, delayMs: 0, reason: 'max_retries_exceeded' };
    }

    const parsedRetryAfterMs = this.parseRetryAfterMs(input.retryAfterHeader);
    let delayMs: number;

    if (parsedRetryAfterMs !== null) {
      if (parsedRetryAfterMs > this.maxRetryDelayMs) {
        return { shouldRetry: false, delayMs: 0, reason: 'retry_after_exceeds_max' };
      }
      delayMs = parsedRetryAfterMs;
    } else {
      const rawRandom = this.random();
      const unit = Number.isFinite(rawRandom) ? Math.min(1, Math.max(0, rawRandom)) : 0;
      const base = this.baseDelayMs * Math.pow(this.backoffMultiplier, input.attempt);
      const jitter = Math.floor(unit * this.maxJitterMs);
      delayMs = Math.min(this.maxRetryDelayMs, Math.max(0, Math.floor(base) + jitter));
    }

    if (
      !Number.isFinite(input.remainingMs) ||
      input.remainingMs <= 0 ||
      delayMs >= input.remainingMs ||
      delayMs + this.minDispatchBudgetMs > input.remainingMs
    ) {
      return { shouldRetry: false, delayMs: 0, reason: 'insufficient_deadline_budget' };
    }

    return {
      shouldRetry: true,
      delayMs,
      reason:      parsedRetryAfterMs !== null ? 'retry_after' : 'exponential_backoff',
    };
  }

  /** Abort-aware backoff wait honoring injected sleep functions and unreffing timers. */
  async wait(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw this.getAbortReason(signal);
    }

    const boundedDelayMs = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;

    if (this.sleepFn) {
      await this.sleepFn(boundedDelayMs, signal);
      if (signal?.aborted) {
        throw this.getAbortReason(signal);
      }
      return;
    }

    if (boundedDelayMs <= 0) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(this.getAbortReason(signal!));
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, boundedDelayMs);

      if (typeof (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref === 'function') {
        (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref!();
      }

      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private normalizeNonNegativeInt(value: number | undefined, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.floor(value);
    }
    return fallback;
  }

  private getAbortReason(signal: AbortSignal): unknown {
    return (signal as AbortSignal & { reason?: unknown }).reason ?? new Error('Aborted');
  }
}
