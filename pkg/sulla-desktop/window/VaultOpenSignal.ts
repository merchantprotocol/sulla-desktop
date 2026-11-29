// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Rejection used when a superseded or hidden vault open stops waiting. */
export class VaultOpenAbortedError extends Error {
  constructor() { super('Vault view open was aborted') }
}

/**
 * Races each awaited step of one vault open against that open's abort signal, so
 * hide or Retry settles the open at once even when a native step never settles.
 * Without a signal every step runs to completion as before.
 */
export class VaultOpenSignal {
  constructor(private readonly signal?: AbortSignal) {}

  get aborted(): boolean { return this.signal?.aborted === true }

  /** Settles with `work`, or rejects with VaultOpenAbortedError as soon as the open is aborted. */
  whileActive<T>(work: Promise<T>): Promise<T> {
    const signal = this.signal;
    if (!signal) return work;
    if (signal.aborted) {
      // The step keeps running in the background; never let its late failure go unhandled.
      work.catch(() => undefined);
      return Promise.reject(new VaultOpenAbortedError());
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new VaultOpenAbortedError());
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
}
