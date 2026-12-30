// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Deterministic budgeting estimate, not a model tokenizer: one token per up to
 * four UTF-8 bytes. Cloud quotas and its 10,000-token recall budget use this
 * same estimator so both decisions have consistent accounting.
 */
export class MemoryTokenEstimator {
  private readonly encoder = new TextEncoder();
  private static readonly UTF8_BYTES_PER_TOKEN = 4;

  estimateTokens(value: string | Uint8Array): number {
    const bytes = typeof value === 'string' ? this.encoder.encode(value).byteLength : value.byteLength;
    return Math.ceil(bytes / MemoryTokenEstimator.UTF8_BYTES_PER_TOKEN);
  }
}
