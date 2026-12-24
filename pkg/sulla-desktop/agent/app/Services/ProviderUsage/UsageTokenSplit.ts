// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { CliUsageRecord } from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';

/** The four T3 token columns; identical meaning for every provider. */
export interface UsageTokenColumns {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/**
 * Maps a provider's raw usage fields to the shared T3 columns.
 * Providers in `cacheInclusiveProviders` (Codex) report input INCLUDING cached input,
 * so uncached = input - cached. Every other provider (Claude, Antigravity, OpenCode,
 * meterable APIs) reports input EXCLUDING cache, so uncached = input. When a record
 * only carries a total, the total is counted as uncached input so it is not lost.
 */
export class UsageTokenSplit {
  private readonly cacheInclusive: ReadonlySet<string>;

  constructor(
    private readonly codec: UsageRecordCodec,
    cacheInclusiveProviders: readonly string[] = ['codex'],
  ) {
    this.cacheInclusive = new Set(cacheInclusiveProviders);
  }

  split(providerId: string, record: CliUsageRecord): UsageTokenColumns {
    const input = this.count(record.input_tokens);
    const output = this.count(record.output_tokens);
    const rawCacheRead = this.count(record.cache_read_input_tokens ?? record.cached_input_tokens);
    const cacheWrite = this.count(record.cache_creation_input_tokens);
    const inclusive = this.cacheInclusive.has(providerId);
    const cacheRead = inclusive ? Math.min(input, rawCacheRead) : rawCacheRead;
    let uncached = inclusive ? input - cacheRead : input;
    if (uncached + cacheRead + cacheWrite + output === 0) {
      uncached = this.count(record.total_tokens);
    }
    return { uncachedInputTokens: uncached, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output };
  }

  total(columns: UsageTokenColumns): number {
    return columns.uncachedInputTokens + columns.cacheReadTokens + columns.cacheWriteTokens + columns.outputTokens;
  }

  private count(value: unknown): number {
    const number = this.codec.finite(value);
    return number > 0 ? Math.floor(number) : 0;
  }
}
