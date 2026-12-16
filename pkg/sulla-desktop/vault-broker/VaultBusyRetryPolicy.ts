// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VaultBrokerError } from './VaultBrokerError';

export type VaultBusyRetryDelay = (milliseconds: number, signal?: AbortSignal) => Promise<void>;

/** Retries only the Vault's explicit, pre-dispatch admission refusal. */
export class VaultBusyRetryPolicy {
  private static readonly MAX_ATTEMPTS = 3;
  private static readonly INITIAL_DELAY_MS = 100;
  private static readonly MAX_DELAY_MS = 1_000;

  constructor(private readonly delay: VaultBusyRetryDelay = VaultBusyRetryPolicy.pause) {}

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 1; attempt <= VaultBusyRetryPolicy.MAX_ATTEMPTS; attempt++) {
      this.throwIfAborted(signal);
      try {
        return await operation();
      } catch (error) {
        this.throwIfAborted(signal);
        if (!this.isAdmissionBusy(error) || attempt === VaultBusyRetryPolicy.MAX_ATTEMPTS) throw error;
        await this.delay(this.delayMilliseconds(error, attempt), signal);
      }
    }

    throw new Error('Vault busy retry policy exited without a result');
  }

  private isAdmissionBusy(error: unknown): error is VaultBrokerError {
    return error instanceof VaultBrokerError && error.status === 503 && error.code === 'VAULT_BUSY';
  }

  private delayMilliseconds(error: VaultBrokerError, attempt: number): number {
    const retryAfterSeconds = Number(error.retryAfter);
    if (Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0) {
      return Math.min(retryAfterSeconds, VaultBusyRetryPolicy.MAX_DELAY_MS / 1_000) * 1_000;
    }

    return Math.min(
      VaultBusyRetryPolicy.INITIAL_DELAY_MS * 2 ** (attempt - 1),
      VaultBusyRetryPolicy.MAX_DELAY_MS,
    );
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw VaultBusyRetryPolicy.abortReason(signal);
  }

  private static pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(VaultBusyRetryPolicy.abortReason(signal));
        return;
      }

      let timer!: ReturnType<typeof setTimeout>;
      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(VaultBusyRetryPolicy.abortReason(signal));
      };

      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private static abortReason(signal?: AbortSignal): unknown {
    return signal?.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
}
