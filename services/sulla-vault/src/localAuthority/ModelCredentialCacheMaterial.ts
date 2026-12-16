// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Owns one copied UTF-8 payload containing only a model-credential projection.
 *
 * Callers may create and use this material only inside the unlocked local Vault
 * authority, after the required per-read policy check. This class owns bytes;
 * it does not own authorization, cache policy, or lifecycle decisions.
 *
 * The constructor copies its byte input, which remains caller-owned. Each call
 * to copyUtf8Payload() returns another caller-owned copy; callers must zero
 * that copy when finished. dispose() synchronously zeroes only this instance's
 * bytes. It cannot erase other copies or V8-managed strings, nor guarantee
 * removal from OS crash dumps or swap.
 */
export class ModelCredentialCacheMaterial {
  #payload: Buffer | undefined;

  constructor(modelCredentialProjection: Uint8Array) {
    if (!(modelCredentialProjection instanceof Uint8Array)) {
      throw new TypeError('Model credential projection must be bytes');
    }
    this.#payload = Buffer.from(modelCredentialProjection);
  }

  /** Return a defensive byte copy; the caller must zero it after use. */
  copyUtf8Payload(): Buffer {
    const payload = this.#payload;
    if (!payload) {
      throw new Error('Model credential cache material has been disposed');
    }
    return Buffer.from(payload);
  }

  /** Synchronously zero owned bytes; repeated disposal is safe. */
  dispose(): void {
    const payload = this.#payload;
    if (!payload) return;
    payload.fill(0);
    this.#payload = undefined;
  }
}
