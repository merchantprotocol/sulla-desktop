// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { WakeAdmissionCancelledError } from '@pkg/main/power/WakeAdmissionTypes';

export const STARTUP_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 4_000] as const;
export const MCP_PROBE_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 1_500, 2_000] as const;

/** Recognizes cancellation: an AbortError anywhere in the cause chain, or an aborted run signal. */
export class StartCancellationPolicy {
  private static readonly MAX_CAUSE_DEPTH = 8;

  isCancellation(error: unknown, signal?: AbortSignal): boolean {
    return Boolean(signal?.aborted) || this.findAbortError(error) !== undefined;
  }

  /** The original AbortError to rethrow, or a neutral one when only the signal says cancelled. */
  cancellationError(error: unknown): Error {
    const abort = this.findAbortError(error);
    if (abort) return abort;
    const cancelled = new Error('Start was cancelled.', { cause: error });
    cancelled.name = 'AbortError';
    return cancelled;
  }

  private findAbortError(error: unknown): Error | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < StartCancellationPolicy.MAX_CAUSE_DEPTH && current; depth++) {
      if (current instanceof Error && current.name === 'AbortError') return current;
      if (typeof current === 'object' && current !== null && (current as { name?: unknown }).name === 'AbortError') {
        return current as Error;
      }
      current = typeof current === 'object' && current !== null ? (current as { cause?: unknown }).cause : undefined;
    }
    return undefined;
  }
}

/**
 * Cancellation test for a whole chat turn. Narrower than StartCancellationPolicy: a
 * provider error that merely wraps some internal AbortError is a real failure and must
 * reach the chat. A turn counts as cancelled only when its run signal aborted, the
 * thrown error itself is an AbortError, or the wake gate cancelled the start.
 */
export class TurnCancellationPolicy {
  private static readonly MAX_CAUSE_DEPTH = 8;

  isCancellation(error: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    if (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'AbortError') return true;
    return this.hasWakeAdmissionCancellation(error);
  }

  private hasWakeAdmissionCancellation(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < TurnCancellationPolicy.MAX_CAUSE_DEPTH && current; depth++) {
      if (current instanceof WakeAdmissionCancelledError) return true;
      current = typeof current === 'object' && current !== null ? (current as { cause?: unknown }).cause : undefined;
    }
    return false;
  }
}

/**
 * Retries an idempotent startup step. A cancellation is never retried and never
 * wrapped: the original AbortError is rethrown at once so the run ends as
 * cancelled instead of "failed after N attempts".
 */
export class IdempotentRetry {
  constructor(
    private readonly cancellation: StartCancellationPolicy = new StartCancellationPolicy(),
    private readonly wait: (delayMs: number, signal?: AbortSignal) => Promise<void> = IdempotentRetry.sleep,
  ) {}

  async run<T>(
    operation: () => Promise<T>,
    delaysMs: readonly number[],
    label: string,
    onRetry?: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    let lastError: unknown;

    for (let attempt = 0; attempt < delaysMs.length; attempt++) {
      if (delaysMs[attempt] > 0) await this.wait(delaysMs[attempt], signal);
      if (signal?.aborted) throw this.cancellation.cancellationError(lastError ?? signal.reason);
      try {
        return await operation();
      } catch (error) {
        if (this.cancellation.isCancellation(error, signal)) throw this.cancellation.cancellationError(error);
        lastError = error;
        if (attempt + 1 < delaysMs.length) {
          onRetry?.(`${ label } attempt ${ attempt + 1 }/${ delaysMs.length } failed: ${ (error as Error).message }`);
        }
      }
    }

    throw new Error(`${ label } failed after ${ delaysMs.length } attempts: ${ (lastError as Error).message }`, { cause: lastError });
  }

  /** Probe twice only when a real curl failure suggests the relay itself needs repair. */
  async probeMcpHost(
    probe: () => Promise<void>,
    repairRelay: () => Promise<void>,
    delaysMs: readonly number[] = MCP_PROBE_RETRY_DELAYS_MS,
    onRetry?: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.run(probe, delaysMs, 'graph MCP probe', onRetry, signal);
    } catch (error) {
      if (this.cancellation.isCancellation(error, signal)) throw this.cancellation.cancellationError(error);
      const cause = (error as Error & { cause?: { stderr?: string } }).cause;
      if (!cause?.stderr) throw error;
      await repairRelay();
      await this.run(probe, delaysMs, 'graph MCP probe after relay repair', onRetry, signal);
    }
  }

  /** Resolves after the delay; an abort ends the wait early and run() then stops. */
  private static sleep(delayMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal?.aborted) {
        resolve();
        return;
      }
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
}

// Existing call sites and specs import these names; they delegate to the class.
export function retryIdempotent<T>(
  operation: () => Promise<T>,
  delaysMs: readonly number[],
  label: string,
  onRetry?: (message: string) => void,
  signal?: AbortSignal,
): Promise<T> {
  return new IdempotentRetry().run(operation, delaysMs, label, onRetry, signal);
}

export function probeAgentMcpHost(
  probe: () => Promise<void>,
  repairRelay: () => Promise<void>,
  delaysMs: readonly number[] = MCP_PROBE_RETRY_DELAYS_MS,
  onRetry?: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  return new IdempotentRetry().probeMcpHost(probe, repairRelay, delaysMs, onRetry, signal);
}
