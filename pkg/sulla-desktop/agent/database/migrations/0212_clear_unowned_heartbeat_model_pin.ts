// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

/**
 * Clears the Heartbeat's stale model pin. Heartbeat config v1.0.1 wrote
 * `modelRouting.workerBindings.heartbeat` without a file-publication marker, so
 * later publications that dropped the pin never replaced it and every wake
 * still ran that model. A same-version startup skips reconcile, so the stale
 * mapping would survive until someone re-published.
 *
 * Only an un-owned binding is removed: one with neither `filePublication` (a
 * published config that really declares a pin) nor `pendingPublication` (a
 * package mapping still settling). Every other agent's binding, the row's
 * `cast` and its compact JSON format are left exactly as stored. Without the
 * binding the Heartbeat routes by its agent definition's model choice.
 * SullaSettingsModel's legacy cache cleanup evicts `modelRouting` from Redis
 * on the same boot so the next read comes from PostgreSQL.
 */
export class ClearUnownedHeartbeatModelPinMigration {
  static readonly PROPERTY = 'modelRouting';
  static readonly WORKER_SLUG = 'heartbeat';

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    const self = ClearUnownedHeartbeatModelPinMigration;
    const row = (await client.query<{ value: string | null }>(
      'SELECT value FROM sulla_settings WHERE property = $1 FOR UPDATE',
      [self.PROPERTY],
    )).rows[0];
    const next = self.withoutUnownedPin(row?.value ?? null);
    if (next === null) return;

    await client.query('UPDATE sulla_settings SET value = $2 WHERE property = $1', [self.PROPERTY, next]);
  }

  /** The removed pin was stale by definition, so there is nothing to restore. */
  static async down(): Promise<void> {}

  /** The stored value without the un-owned heartbeat binding, or null when nothing changes. */
  private static withoutUnownedPin(value: string | null): string | null {
    const routing = this.parseObject(value);
    const bindings = routing?.workerBindings;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) return null;
    if (!Object.prototype.hasOwnProperty.call(bindings, this.WORKER_SLUG)) return null;
    if (!this.isUnowned(bindings[this.WORKER_SLUG])) return null;

    delete bindings[this.WORKER_SLUG];
    return JSON.stringify(routing);
  }

  private static isUnowned(binding: unknown): boolean {
    if (!binding || typeof binding !== 'object') return false;
    const { filePublication, pendingPublication } = binding as Record<string, unknown>;
    return filePublication == null && pendingPublication == null;
  }

  private static parseObject(value: string | null): Record<string, any> | null {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
}

export const up = ClearUnownedHeartbeatModelPinMigration.up;
export const down = ClearUnownedHeartbeatModelPinMigration.down;
