// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayIncident } from '../RunawayAlarm/RunawayAlarmTypes';
import type { RunawayIncidentSource } from './TokenInsightsTypes';

/**
 * Binds story D's incident reader (`runawayAlarmProvider.alarm.listIncidents`) on first use.
 * Lazy because RunawayAlarmServiceProvider builds its own ledger and turn repositories and
 * reaches the job provider; importing it eagerly here would put it in this provider's load order.
 */
export class LazyRunawayIncidents implements RunawayIncidentSource {
  private reader: Promise<RunawayIncidentSource> | null = null;

  constructor(private readonly load: () => Promise<RunawayIncidentSource>) {}

  async listIncidents(since: Date, limit?: number): Promise<RunawayIncident[]> {
    this.reader ??= this.load();
    return (await this.reader).listIncidents(since, limit);
  }
}
