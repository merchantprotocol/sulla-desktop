// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PricingCatalog } from './PricingCatalog';
import type { LiveUsageRecord, ProviderUsageRow, ProviderUsageRowSource } from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';
import { UsageTokenSplit } from './UsageTokenSplit';
import { UsageTurnKey } from './UsageTurnKey';

export interface UsageRowOptions {
  source: ProviderUsageRowSource;
  /** Overrides record.turn_key (backfill/legacy build their own identity). */
  dedupeKey?: string | null;
  transcriptMessageId?: string | null;
}

/** Turns one provider usage record into a normalized, priced ledger row (T3 columns). */
export class ProviderUsageRowFactory {
  constructor(
    private readonly split: UsageTokenSplit,
    private readonly pricing: PricingCatalog,
    private readonly codec: UsageRecordCodec,
    private readonly turnKeys: UsageTurnKey,
    private readonly now: () => Date,
  ) {}

  create(providerId: string, record: LiveUsageRecord, options: UsageRowOptions): ProviderUsageRow {
    const sanitized = this.codec.sanitize({ ...record, ts: record.ts ?? this.now().toISOString() });
    const parsedTs = Date.parse(sanitized.ts);
    const ts = Number.isFinite(parsedTs) ? new Date(parsedTs) : this.now();
    const columns = this.split.split(providerId, sanitized);
    const total = this.split.total(columns);
    const estimate = this.pricing.estimate(
      sanitized,
      total,
      columns.uncachedInputTokens,
      columns.outputTokens,
      columns.cacheReadTokens,
      columns.cacheWriteTokens,
    );
    return {
      ts,
      providerId,
      model: sanitized.model?.trim() || null,
      ...columns,
      costUsd: estimate.priced ? estimate.cost : null,
      agentId: this.text(record.agent_id),
      jobId: this.text(record.job_id),
      taskIndex: typeof record.task_index === 'number' && Number.isSafeInteger(record.task_index) ? record.task_index : null,
      threadId: this.text(record.thread_id),
      cliSessionId: this.text(record.cli_session_id),
      transcriptMessageId: options.transcriptMessageId ?? null,
      source: options.source,
      dedupeKey: options.dedupeKey ?? this.text(record.turn_key) ?? this.turnKeys.unique(providerId),
    };
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : null;
  }
}
