// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayIncidentSource } from './TokenInsightsTypes';

type IncidentReader = { listIncidents(since: Date): Promise<unknown[]> };

/**
 * Binds the runaway-alarm incident reader (RunawayAlarmService.listIncidents) on first use.
 * Loading lazily avoids an import cycle (the alarm service consumes the same ledger and turn
 * repositories). If the alarm service isn't registered, the view reports no incidents rather than failing.
 */
export class LazyRunawayIncidents implements RunawayIncidentSource {
  private reader: Promise<IncidentReader | null> | null = null;

  constructor(private readonly load: () => Promise<IncidentReader | null>) {}

  async listIncidents(since: Date): Promise<unknown[]> {
    this.reader ??= this.load().catch(() => null);
    const reader = await this.reader;
    if (!reader) return [];
    const rows = await reader.listIncidents(since);
    return Array.isArray(rows) ? rows : [];
  }
}
