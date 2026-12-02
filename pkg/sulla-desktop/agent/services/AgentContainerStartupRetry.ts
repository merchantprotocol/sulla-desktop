// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const STARTUP_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 2_000, 4_000] as const;
export const MCP_PROBE_RETRY_DELAYS_MS = [0, 250, 500, 1_000, 1_500, 2_000] as const;

const createAbortError = (): Error => Object.assign(new Error('Agent container startup was aborted'), { name: 'AbortError' });

const isAbortError = (error: unknown): boolean => error instanceof Error && error.name === 'AbortError';

const sleep = (delayMs: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(createAbortError());
    return;
  }
  const finish = () => {
    signal?.removeEventListener('abort', onAbort);
    resolve();
  };
  const onAbort = () => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    reject(createAbortError());
  };
  const timer = setTimeout(finish, delayMs);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
});

export interface RetryIdempotentOptions {
  signal?: AbortSignal;
  /** Total wall-clock deadline across delays and attempts. */
  timeoutMs?: number;
  /** A typed deferral is handled by admission, never wrapped or retried as an idempotent side effect. */
  shouldRetry?: (error: unknown) => boolean;
}

export async function retryIdempotent<T>(
  operation: (remainingMs?: number) => Promise<T>,
  delaysMs: readonly number[],
  label: string,
  onRetry?: (message: string) => void,
  options: RetryIdempotentOptions = {},
): Promise<T> {
  let lastError: unknown;
  const deadlineAt = options.timeoutMs && options.timeoutMs > 0 ? Date.now() + options.timeoutMs : Infinity;

  for (let attempt = 0; attempt < delaysMs.length; attempt++) {
    if (options.signal?.aborted) throw createAbortError();
    const remainingBeforeDelay = deadlineAt - Date.now();
    if (remainingBeforeDelay <= 0) break;
    if (delaysMs[attempt] > 0) {
      await sleep(Math.min(delaysMs[attempt], remainingBeforeDelay), options.signal);
      if (Date.now() >= deadlineAt) break;
    }
    try {
      return await operation(Number.isFinite(deadlineAt) ? Math.max(1, deadlineAt - Date.now()) : undefined);
    } catch (error) {
      if (isAbortError(error)) throw error;
      if (options.shouldRetry?.(error) === false) throw error;
      lastError = error;
      if (attempt + 1 < delaysMs.length && Date.now() < deadlineAt) {
        onRetry?.(`${ label } attempt ${ attempt + 1 }/${ delaysMs.length } failed: ${ (error as Error).message }`);
      }
    }
  }

  if (options.signal?.aborted) throw createAbortError();
  if (options.timeoutMs && Date.now() >= deadlineAt) {
    throw new Error(`${ label } timed out after ${ options.timeoutMs }ms`, { cause: lastError });
  }
  throw new Error(`${ label } failed after ${ delaysMs.length } attempts: ${ (lastError as Error).message }`, { cause: lastError });
}

/** Probe twice only when a real curl failure suggests the relay itself needs repair. */
export async function probeAgentMcpHost(
  probe: () => Promise<void>,
  repairRelay: () => Promise<void>,
  delaysMs: readonly number[] = MCP_PROBE_RETRY_DELAYS_MS,
  onRetry?: (message: string) => void,
): Promise<void> {
  try {
    await retryIdempotent(probe, delaysMs, 'graph MCP probe', onRetry);
  } catch (error) {
    const cause = (error as Error & { cause?: { stderr?: string } }).cause;
    if (!cause?.stderr) throw error;
    await repairRelay();
    await retryIdempotent(probe, delaysMs, 'graph MCP probe after relay repair', onRetry);
  }
}
