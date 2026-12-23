// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';

import { redactLLMFailureMessage } from '../languagemodels/providerRecovery';
import { ProviderResolutionStepTimer, type ProviderResolutionStepTiming } from '../services/ProviderResolutionStepTimer';

export interface LoopProviderResolutionOptions {
  /** Maximum active time spent resolving the provider, including retries. */
  timeoutMs?: number;
  /** Bound one attempt so transient failures still leave time for retries. */
  attemptTimeoutMs?: number;
  maxAttempts?: number;
  retryBackoffMs?: number[];
}

export interface LoopProviderResolutionAttempt {
  signal: AbortSignal;
  timer: ProviderResolutionStepTimer;
  stage<T>(name: string, work: () => Promise<T>): Promise<T>;
}

class LoopProviderStageTimeoutError extends Error {
  constructor(readonly stage: string) {
    super(`Loop provider resolution timed out at ${ stage }.`);
    this.name = 'LoopProviderStageTimeoutError';
  }
}

export class LoopProviderResolutionError extends Error {
  /** Redacted, bounded text of the last underlying failure, so the error names its real cause. */
  readonly reason?: string;

  constructor(
    readonly stage: string,
    readonly attempts: number,
    readonly timeoutMs: number,
    readonly timedOut: boolean,
    cause?: unknown,
    readonly slowestStep?: ProviderResolutionStepTiming,
  ) {
    const reason = LoopProviderResolutionError.describe(cause);
    const slowest = slowestStep ? ` (slowest step: ${ slowestStep.step } ${ slowestStep.durationMs } ms)` : '';
    super(`Loop provider resolution ${ timedOut ? 'timed out' : 'failed' } at ${ stage }${ slowest } after ${ attempts } attempt(s) (budget ${ timeoutMs } ms)${ reason ? `: ${ reason }` : '.' }`, cause === undefined ? undefined : { cause });
    this.name = 'LoopProviderResolutionError';
    this.reason = reason;
  }

  private static describe(cause: unknown): string | undefined {
    if (cause === undefined || cause instanceof LoopProviderStageTimeoutError) return undefined;
    const text = redactLLMFailureMessage(cause)
      .replace(/\b(bearer|authorization|token|password|secret|api[_-]?key)(\s*[=:]\s*|\s+)\S+/gi, '$1=[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
    return text ? text.slice(0, 500) : undefined;
  }
}

const DEFAULT_OPTIONS: Required<LoopProviderResolutionOptions> = {
  timeoutMs: 91_000,
  attemptTimeoutMs: 30_001,
  maxAttempts: 3,
  retryBackoffMs: [250, 500],
};

/** Applies one shared deadline and bounded retries to provider selection and persistence stages. */
export class LoopProviderResolution {
  private readonly options: Required<LoopProviderResolutionOptions>;

  constructor(
    options: LoopProviderResolutionOptions = {},
    private readonly monotonicNow: () => number = () => performance.now(),
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options, retryBackoffMs: [...(options.retryBackoffMs ?? DEFAULT_OPTIONS.retryBackoffMs)] };
  }

  async run<T>(
    resolve: (attempt: LoopProviderResolutionAttempt) => Promise<T>,
    externalSignal?: AbortSignal,
    timer?: ProviderResolutionStepTimer,
  ): Promise<T> {
    if (externalSignal?.aborted) throw externalSignal.reason ?? new DOMException('Aborted', 'AbortError');

    const stepTimer = timer ?? new ProviderResolutionStepTimer('unknown');
    const deadline = this.monotonicNow() + this.options.timeoutMs;
    let activeStage = 'provider selection';
    let currentAttempt = 0;
    let activeController: AbortController | undefined;
    let expired = false;
    let rejectAbort: ((reason: unknown) => void) | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const deadlineFailure = new Promise<never>((_resolve, reject) => {
      const enforceDeadline = () => {
        const remaining = deadline - this.monotonicNow();
        if (remaining > 0) {
          timeoutTimer = setTimeout(enforceDeadline, remaining);
          return;
        }
        expired = true;
        activeController?.abort();
        reject(new LoopProviderResolutionError(activeStage, Math.max(currentAttempt, 1), this.options.timeoutMs, true, undefined, stepTimer?.slowest()));
      };
      timeoutTimer = setTimeout(enforceDeadline, this.options.timeoutMs);
    });
    const abortFailure = new Promise<never>((_resolve, reject) => { rejectAbort = reject });
    const abort = () => {
      activeController?.abort(externalSignal?.reason);
      rejectAbort?.(externalSignal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    externalSignal?.addEventListener('abort', abort, { once: true });

    const attempts = this.runAttempts(resolve, deadline, externalSignal, (controller, attempt, stage) => {
      activeController = controller;
      currentAttempt = attempt;
      activeStage = stage;
    }, () => expired, stepTimer);

    try {
      return await Promise.race([attempts, deadlineFailure, abortFailure]);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      externalSignal?.removeEventListener('abort', abort);
      activeController?.abort();
    }
  }

  private async runAttempts<T>(
    resolve: (attempt: LoopProviderResolutionAttempt) => Promise<T>,
    deadline: number,
    externalSignal: AbortSignal | undefined,
    setActive: (controller: AbortController, attempt: number, stage: string) => void,
    isExpired: () => boolean,
    timer: ProviderResolutionStepTimer,
  ): Promise<T> {
    let lastStage = 'provider selection';
    let lastTimedOut = false;
    let lastError: unknown;
    let attemptsUsed = 0;

    for (let attempt = 1; attempt <= this.options.maxAttempts; attempt++) {
      if (isExpired()) break;
      if (externalSignal?.aborted) throw externalSignal.reason ?? new DOMException('Aborted', 'AbortError');

      attemptsUsed = attempt;
      const attemptStarted = this.monotonicNow();
      const attemptDeadline = Math.min(deadline, attemptStarted + this.options.attemptTimeoutMs);
      const controller = new AbortController();
      const forwardAbort = () => controller.abort(externalSignal?.reason);
      externalSignal?.addEventListener('abort', forwardAbort, { once: true });
      let currentStage = 'provider selection';
      setActive(controller, attempt, currentStage);

      try {
        return await this.withTimeout(
          () => resolve({
            signal: controller.signal,
            timer,
            stage: <T>(name: string, work: () => Promise<T>) => {
              if (controller.signal.aborted) return Promise.reject(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
              currentStage = name;
              lastStage = name;
              setActive(controller, attempt, name);
              timer.reset();
              const stop = timer.start(name, controller.signal, 0);
              return this.withTimeout(() => {
                if (controller.signal.aborted) throw controller.signal.reason ?? new DOMException('Aborted', 'AbortError');
                return work();
              }, name, Math.min(deadline, attemptDeadline) - this.monotonicNow(), () => {
                controller.abort(new LoopProviderStageTimeoutError(name));
              }).finally(() => stop?.());
            },
          }),
          () => currentStage,
          attemptDeadline - this.monotonicNow(),
          () => controller.abort(new LoopProviderStageTimeoutError(currentStage)),
        );
      } catch (error) {
        if (error && typeof error === 'object' && (error as { providerQuotaWaitActive?: unknown }).providerQuotaWaitActive === true) throw error;
        if (isExpired() || externalSignal?.aborted) throw error;
        const delegatedTimeoutStage = error instanceof Error
          && (error as Error & { timedOut?: boolean; stage?: unknown }).timedOut === true
          && typeof (error as Error & { stage?: unknown }).stage === 'string'
          ? (error as Error & { stage: string }).stage
          : undefined;
        lastStage = error instanceof LoopProviderStageTimeoutError ? error.stage : delegatedTimeoutStage ?? currentStage;
        lastTimedOut = error instanceof LoopProviderStageTimeoutError || delegatedTimeoutStage !== undefined;
        lastError = error;
        controller.abort();

        const remaining = deadline - this.monotonicNow();
        if (attempt >= this.options.maxAttempts || remaining <= 0) break;
        const backoffMs = Math.min(this.options.retryBackoffMs[attempt - 1] ?? 0, remaining);
        console.warn(`[LoopProviderResolution] retry stage=${ lastStage } attempt=${ attempt }/${ this.options.maxAttempts } elapsedMs=${ Math.round(this.monotonicNow() - attemptStarted) }`);
        if (backoffMs > 0) await new Promise<void>(resolveDelay => setTimeout(resolveDelay, backoffMs));
      } finally {
        externalSignal?.removeEventListener('abort', forwardAbort);
      }
    }

    const failure = new LoopProviderResolutionError(lastStage, attemptsUsed, this.options.timeoutMs, lastTimedOut, lastError, timer?.slowest());
    console.warn(`[LoopProviderResolution] ${ failure.message }`);
    throw failure;
  }

  private async withTimeout<T>(work: () => Promise<T>, stage: string | (() => string), timeoutMs: number, onTimeout?: () => void): Promise<T> {
    const stageName = typeof stage === 'function' ? stage() : stage;
    if (timeoutMs <= 0) throw new LoopProviderStageTimeoutError(stageName);
    const deadline = this.monotonicNow() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(work),
        new Promise<never>((_resolve, reject) => {
          const enforceDeadline = () => {
            const remaining = deadline - this.monotonicNow();
            if (remaining > 0) {
              timer = setTimeout(enforceDeadline, remaining);
              return;
            }
            const failure = new LoopProviderStageTimeoutError(typeof stage === 'function' ? stage() : stage);
            onTimeout?.();
            reject(failure);
          };
          timer = setTimeout(enforceDeadline, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
