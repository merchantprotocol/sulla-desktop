// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../../database/PostgresClient';
import { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import { ProviderUsageBackfillSourceRepository } from '../Repositories/ProviderUsageBackfillSourceRepository';
import { ProviderUsageBackfillStateRepository } from '../Repositories/ProviderUsageBackfillStateRepository';
import { ProviderUsageRecordRepository } from '../Repositories/ProviderUsageRecordRepository';
import { CodexCumulativeDelta } from '../Services/ProviderUsage/CodexCumulativeDelta';
import { PricingCatalog } from '../Services/ProviderUsage/PricingCatalog';
import { ProviderUsageLedgerBackfill } from '../Services/ProviderUsage/ProviderUsageLedgerBackfill';
import {
  ProviderUsageLedgerBackfillService,
  type LedgerBackfillTimers,
} from '../Services/ProviderUsage/ProviderUsageLedgerBackfillService';
import { ProviderUsageRowFactory } from '../Services/ProviderUsage/ProviderUsageRowFactory';
import { UsageRecordCodec } from '../Services/ProviderUsage/UsageRecordCodec';
import { UsageTokenSplit } from '../Services/ProviderUsage/UsageTokenSplit';
import { UsageTurnKey } from '../Services/ProviderUsage/UsageTurnKey';

/** Real timers for the background import; neither keeps the process alive. */
export class UnrefLedgerBackfillTimers implements LedgerBackfillTimers {
  pause(ms: number): Promise<void> {
    return new Promise((resolve) => { setTimeout(resolve, ms).unref?.() });
  }

  schedule(ms: number, callback: () => void): () => void {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  }
}

/**
 * Builds the one-time provider usage ledger import (legacy settings blobs and retained
 * Codex/Claude transcript turns). DatabaseManager starts it after migrations.
 */
export class ProviderUsageBackfillServiceProvider {
  readonly backfill: ProviderUsageLedgerBackfillService;

  constructor() {
    const now = () => new Date();
    const connection = new DesktopPostgresConnection(postgresClient);
    const codec = new UsageRecordCodec(now);
    const turnKeys = new UsageTurnKey();
    const rows = new ProviderUsageRowFactory(new UsageTokenSplit(codec), new PricingCatalog(codec), codec, turnKeys, now);
    const worker = new ProviderUsageLedgerBackfill(
      new ProviderUsageBackfillSourceRepository(connection),
      new ProviderUsageRecordRepository(connection),
      rows,
      codec,
      turnKeys,
      new CodexCumulativeDelta(),
      [
        { settingKey: 'claudeCodeUsage', providerId: 'claude-code' },
        { settingKey: 'codexUsage', providerId: 'codex' },
        { settingKey: 'opencodeUsage', providerId: 'opencode' },
        { settingKey: 'antigravityUsage', providerId: 'antigravity' },
        { settingKey: 'cursorUsage', providerId: 'cursor' },
      ],
      [
        { providerId: 'codex', eventType: 'turn.completed' },
        { providerId: 'claude-code', eventType: 'result' },
      ],
    );
    this.backfill = new ProviderUsageLedgerBackfillService(
      worker,
      new ProviderUsageBackfillStateRepository(connection),
      console,
      new UnrefLedgerBackfillTimers(),
      now,
    );
  }
}

export const providerUsageBackfillProvider = new ProviderUsageBackfillServiceProvider();
