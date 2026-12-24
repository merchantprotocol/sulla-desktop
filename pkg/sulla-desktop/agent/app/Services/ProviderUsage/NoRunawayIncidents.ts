// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayIncidentSource } from './TokenInsightsTypes';

/** Used until the runaway-alarm incident store is bound; reports no incidents rather than failing the view. */
export class NoRunawayIncidents implements RunawayIncidentSource {
  async listIncidents(_since: Date): Promise<unknown[]> {
    return [];
  }
}
