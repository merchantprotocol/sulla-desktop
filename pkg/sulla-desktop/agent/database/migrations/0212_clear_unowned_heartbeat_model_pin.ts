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
 * Only that exact leftover is removed: an un-owned binding (no `filePublication`,
 * no `pendingPublication`) at revision 1 whose only candidate is
 * antigravity/gemini-4-neon. A pin the owner chose in AI Models is kept. Every other agent's binding, the row's
 * `cast` and its compact JSON format are left exactly as stored. Without the
 * binding the Heartbeat routes by its agent definition's model choice.
 * SullaSettingsModel's legacy cache cleanup evicts `modelRouting` from Redis
 * on the same boot so the next read comes from PostgreSQL.
 */
export class ClearUnownedHeartbeatModelPinMigration {
  static readonly PROPERTY = 'modelRouting';
  static readonly WORKER_SLUG = 'heartbeat';
  static readonly STALE_PROVIDER = 'antigravity';
  static readonly STALE_MODEL = 'gemini-4-neon';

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

  /**
   * Only the exact leftover of config v1.0.1 qualifies: an un-owned, never-edited (revision 1)
   * binding whose only candidate is the retired gemini-4-neon pin. A pin the owner set in
   * AI Models also carries no publication marker, so anything else is the owner's choice and stays.
   */
  private static isUnowned(binding: unknown): boolean {
    if (!binding || typeof binding !== 'object') return false;
    const { filePublication, pendingPublication, revision, candidates } = binding as Record<string, unknown>;
    if (filePublication != null || pendingPublication != null || revision !== 1) return false;
    return Array.isArray(candidates) && candidates.length === 1 && this.isStalePin(candidates[0]);
  }

  private static isStalePin(candidate: unknown): boolean {
    if (typeof candidate === 'string') return candidate === `${ this.STALE_PROVIDER }/${ this.STALE_MODEL }`;
    if (!candidate || typeof candidate !== 'object') return false;
    const { provider, providerId, model, modelId } = candidate as Record<string, unknown>;
    return (provider ?? providerId) === this.STALE_PROVIDER && (model ?? modelId) === this.STALE_MODEL;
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
