// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Queryable } from '../db.js';
import type { VaultHealthCheck } from '../health/VaultHealthCheck.js';

/**
 * The database health probe. In production DatabaseHealthMonitor calls ping() in the background;
 * check() (an on-demand SELECT 1 on the request path) remains the default for compositions that
 * inject no monitor.
 */
export class PostgresVaultHealthRepository implements VaultHealthCheck {
  constructor(private readonly client: Queryable) {}

  /** Rejects with the driver error when Postgres is unreachable. */
  async ping(): Promise<void> {
    await this.client.query('SELECT 1');
  }

  check(): Promise<void> {
    return this.ping();
  }
}
