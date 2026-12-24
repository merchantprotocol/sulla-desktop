// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Injectable entropy boundary; tests can supply deterministic bytes. */
export interface MemoryRandomSource {
  fill(target: Uint8Array): void;
}

/** Default random source for browser and Cloud Worker runtimes. */
export class WebCryptoMemoryRandomSource implements MemoryRandomSource {
  fill(target: Uint8Array): void {
    globalThis.crypto.getRandomValues(target);
  }
}
