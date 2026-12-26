// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { ProviderUsageStore } from '../../Repositories/ProviderUsageRepository';
import type { ProviderUsageRecordRepository } from '../../Repositories/ProviderUsageRecordRepository';
import type { LiveUsageRecord, UsageLimitSnapshot, UsageProviderDefinition, UsageSummary } from './ProviderUsageTypes';
import { ProviderUsageRowFactory } from './ProviderUsageRowFactory';
import { UsageTurnKey } from './UsageTurnKey';
import { UsageRecordCodec } from './UsageRecordCodec';
import { UsageSummaryBuilder } from './UsageSummaryBuilder';
import { UsageWriteQueue } from './UsageWriteQueue';

const LIMIT_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

type ProviderLimitProbe = { capture(): Promise<UsageLimitSnapshot | null> };
type LimitRefreshState = { lastAttemptAt: number; inFlight?: Promise<void> };

export class ProviderUsageService extends Service {
  /** A rolled window stays visible (as stale) this long after its reset, then is dropped. */
  private static readonly ROLLED_LIMIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
  private readonly limitRefreshes = new Map<string, LimitRefreshState>();

  constructor(
    private readonly repository: ProviderUsageStore,
    private readonly ledger: Pick<ProviderUsageRecordRepository, 'insert'>,
    private readonly rows: ProviderUsageRowFactory,
    private readonly turnKeys: UsageTurnKey,
    private readonly queue: UsageWriteQueue,
    private readonly summaryBuilder: UsageSummaryBuilder,
    private readonly codec: UsageRecordCodec,
    private readonly providers: Readonly<Record<string, UsageProviderDefinition>>,
    private readonly now: () => Date,
    private readonly limitProbes: Readonly<Record<string, ProviderLimitProbe>> = {},
  ) {
    super();
  }

  /**
   * Appends one usage record to the `provider_usage_records` ledger (the only store;
   * the old settings-blob ledger is retired). Codex records are per-turn deltas from
   * CodexUsageAccounting.consume(), stored as-is. A repeated turn (same turn key) is
   * ignored. Returns whether a new row was written.
   */
  async record(providerId: string, record: LiveUsageRecord): Promise<boolean> {
    return this.ledger.insert(this.rows.create(providerId, record, {
      source: 'live',
      dedupeKey: record.turn_key ?? this.turnKey(providerId, record),
    }));
  }

  async recordLimit(providerId: string, snapshot: UsageLimitSnapshot): Promise<void> {
    const key = this.providers[providerId]?.limitSource?.key ?? `${providerId}LimitSnapshot`;
    await this.queue.enqueue(key, async () => {
      const current = this.codec.snapshot(await this.repository.setting(key, null));
      // A stored window with no known duration can never be classified or replaced by a
      // later reading (older builds saved unnamed Claude events as 'current'); drop it.
      const retained = current?.windows.filter((window) => (window.windowMinutes ?? 0) > 0) ?? [];
      const merged = new Map(retained.map((window) => [window.id, window]));
      const incoming = this.codec.snapshot(snapshot) ?? snapshot;
      for (const window of incoming.windows) {
        merged.set(window.id, window);
      }
      const rolledCutoff = this.now().getTime() - ProviderUsageService.ROLLED_LIMIT_RETENTION_MS;
      const windows = [...merged.values()].filter((window) => {
        const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
        return !Number.isFinite(resetAt) || resetAt >= rolledCutoff;
      });
      const value = {
        providerId,
        // Retain rolled windows so QuotaFreshness can label them stale instead of
        // silently turning an expired quota into an unlimited-looking omission.
        capturedAt: this.newestCaptureAt(windows, incoming.capturedAt),
        windows,
      } satisfies UsageLimitSnapshot;
      await this.repository.saveSetting(key, JSON.stringify(value));
    });
  }

  async refreshLimits(providerId: string): Promise<void> {
    const probe = this.limitProbes[providerId];
    if (!probe) return;
    const now = this.now().getTime();
    const previous = this.limitRefreshes.get(providerId);
    if (previous?.inFlight) {
      await previous.inFlight;
      return;
    }
    if (previous && now - previous.lastAttemptAt < LIMIT_REFRESH_INTERVAL_MS) return;

    const state: LimitRefreshState = { lastAttemptAt: now };
    this.limitRefreshes.set(providerId, state);
    const inFlight = (async() => {
      const snapshot = await probe.capture();
      if (snapshot) await this.recordLimit(providerId, snapshot);
    })().catch(() => {
      // Missing/unavailable live data remains missing or stale; never infer an unlimited quota.
    });
    state.inFlight = inFlight;
    try {
      await inFlight;
    } finally {
      if (this.limitRefreshes.get(providerId) === state) state.inFlight = undefined;
    }
  }

  async heartbeatPaceDecision(): Promise<Record<string, unknown> | null> {
    const raw = await this.repository.setting('heartbeatPaceDecision', null);
    if (this.codec.object(raw)) return raw;
    if (typeof raw !== 'string') return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return this.codec.object(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  summary(hours = 24, profileId = 'default', providerFilter?: string): Promise<UsageSummary> {
    return this.summaryBuilder.build(hours, profileId, providerFilter);
  }

  private turnKey(providerId: string, record: LiveUsageRecord): string | null {
    if (providerId === 'codex' && typeof record.cumulative_input_tokens === 'number'
      && typeof record.cumulative_output_tokens === 'number') {
      return this.turnKeys.codex(record.cli_session_id, record.cumulative_input_tokens, record.cumulative_output_tokens);
    }
    if (providerId === 'claude-code') return this.turnKeys.claude(record.cli_session_id, record.result_uuid);
    return null;
  }

  private newestCaptureAt(windows: UsageLimitSnapshot['windows'], fallback: string): string {
    const captures = windows.map((window) => Date.parse(window.capturedAt)).filter(Number.isFinite);
    return captures.length ? new Date(Math.max(...captures)).toISOString() : fallback;
  }
}
