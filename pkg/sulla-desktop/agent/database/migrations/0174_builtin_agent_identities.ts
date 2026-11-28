// SPDX-License-Identifier: GPL-2.0-or-later

import { BUILTIN_AGENT_RENAMES } from '../../../shared/agentJobNames';
import { BuiltinAgentHasher } from '../../builtinAgents';
import { rowToDefinition } from '../models/AgentDefinitionModel';

import type { PoolClient } from 'pg';

type DefinitionState = {
  id: string;
  slug: string;
  name: string;
  is_builtin: boolean;
  can_call: string[];
  builtin_hash: string | null;
};

type ProvenanceRow = {
  operation: string;
  entity_key: string;
  before_state: Record<string, any> | string | null;
  after_state: Record<string, any> | string;
};

/**
 * 0174 records only the definition, setting, and seed-ledger rows it actually
 * changed. Rollback refuses to overwrite changed settings/definitions and
 * reverses nothing when the Dev 0170 alias already owns the migration.
 *
 * Safe maintenance entry point (the transaction removes the applied marker
 * together with the data changes):
 * `await postgresClient.transaction(rollbackBuiltinAgentIdentities);`
 * Do not call a blanket DatabaseManager rollback. A database that applied an
 * older 0174 without provenance fails closed and needs a reviewed recovery.
 */
export class BuiltinAgentIdentitiesMigration {
  private static readonly PROVENANCE_TABLE = 'agent_builtin_identity_0174_provenance';
  private static readonly MIGRATION_NAME = '0174_builtin_agent_identities';
  private static readonly DOWN_SAVEPOINT = 'rollback_builtin_agent_identities_0174';

  static async up(client: PoolClient): Promise<void> {
    const existed = await BuiltinAgentIdentitiesMigration.provenanceTableExists(client);
    await client.query(`CREATE TABLE IF NOT EXISTS ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE } (
      operation TEXT NOT NULL,
      entity_key TEXT NOT NULL,
      before_state JSONB,
      after_state JSONB NOT NULL,
      PRIMARY KEY (operation, entity_key)
    )`);

    const recorded = await client.query<ProvenanceRow>(
      `SELECT operation, entity_key, before_state, after_state
       FROM ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE }
       WHERE operation = 'migration' AND entity_key = $1`, [BuiltinAgentIdentitiesMigration.MIGRATION_NAME],
    );
    if (recorded.rows.length) {
      const state = BuiltinAgentIdentitiesMigration.asObject(recorded.rows[0].after_state);
      if (state.schemaVersion !== 1) throw new Error('0174 provenance has an unsupported schema version.');
      return;
    }
    if (existed) throw new Error('0174 provenance table exists without a complete migration record; refusing to guess ownership.');

    const devAlias = await client.query("SELECT to_regclass('sulla_migrations') AS ledger");
    if (devAlias.rows[0]?.ledger && (await client.query(
      'SELECT 1 FROM sulla_migrations WHERE name = $1', ['0170_builtin_agent_identities'],
    )).rows.length) {
      await BuiltinAgentIdentitiesMigration.record(client, 'migration', BuiltinAgentIdentitiesMigration.MIGRATION_NAME, null, {
        schemaVersion: 1,
        aliasSkipped: true,
      });
      return;
    }

    const rows = (await client.query('SELECT * FROM agent_definitions FOR UPDATE')).rows.map(rowToDefinition);
    const liveIds = new Set(rows.map(row => row.id));
    const bySlug = new Map(rows.map(row => [row.slug, row]));
    const settings = (await client.query(`SELECT property, value FROM sulla_settings
      WHERE property IN ('modelRouting','modelDefaults','defaultAgentId') OR property LIKE 'productOwnerWorkflow.%' FOR UPDATE`)).rows as Array<{ property: string; value: string }>;
    const routing = BuiltinAgentIdentitiesMigration.parseSetting(settings.find(setting => setting.property === 'modelRouting')?.value);
    const deferred = new Set<string>();
    const renames = new Map<string, string>();
    const movedDefinitions = new Map<string, string>();

    for (const [oldSlug, slug] of BUILTIN_AGENT_RENAMES) {
      const row = bySlug.get(oldSlug);
      if (row?.is_builtin && !bySlug.has(slug)) {
        const reason = BuiltinAgentIdentitiesMigration.conflict(routing, oldSlug, slug, row.id, liveIds);
        if (reason) {
          deferred.add(oldSlug);
          console.warn(`Deferring built-in ${ oldSlug } → ${ slug }: ${ reason }; retaining the ${ oldSlug } route.`);
        } else {
          renames.set(oldSlug, slug);
          movedDefinitions.set(oldSlug, row.id);
        }
      }
    }

    // Preserve source tombstones. Record only rows the INSERT really creates;
    // an existing destination marker belongs to the earlier install/user.
    for (const [oldSlug, slug] of BUILTIN_AGENT_RENAMES) {
      const inserted = await client.query<{ slug: string; first_seen_at: Date | string | null }>(`INSERT INTO agent_builtin_seed_ledger (slug)
        SELECT $2 FROM agent_builtin_seed_ledger WHERE slug = $1 UNION SELECT $2 WHERE $3::boolean
        ON CONFLICT (slug) DO NOTHING
        RETURNING slug, to_jsonb(agent_builtin_seed_ledger)->>'first_seen_at' AS first_seen_at`, [oldSlug, slug, deferred.has(oldSlug)]);
      for (const marker of inserted.rows) {
        await BuiltinAgentIdentitiesMigration.record(client, 'seed-ledger', marker.slug, null, {
          slug: marker.slug,
          first_seen_at: BuiltinAgentIdentitiesMigration.timestamp(marker.first_seen_at),
        });
      }
    }

    for (const row of rows) {
      const identity = row.is_builtin ? BUILTIN_AGENT_RENAMES.find(([previous]) => previous === row.slug) : undefined;
      const slug = renames.get(row.slug) ?? row.slug;
      const name = renames.has(row.slug) && row.name === identity?.[2] ? identity[3] : row.name;
      const canCall = row.can_call.map(callee => renames.get(callee) ?? callee);
      if (slug === row.slug && name === row.name && canCall.every((callee, index) => callee === row.can_call[index])) continue;

      // Re-stamp only rows whose stored managed hash proves they were not edited.
      const hash = row.is_builtin && (row.builtin_hash === BuiltinAgentHasher.hashManagedContent(row) || row.builtin_hash === BuiltinAgentHasher.hashManagedContentBeforeAgentAwareness(row))
        ? BuiltinAgentHasher.hashManagedContent({ ...row, name, can_call: canCall }) : row.builtin_hash;
      const before = BuiltinAgentIdentitiesMigration.definitionState(row);
      const updated = await client.query('UPDATE agent_definitions SET slug = $2, name = $3, can_call = $4, builtin_hash = $5 WHERE id = $1 RETURNING *',
        [row.id, slug, name, canCall, hash]);
      const after = BuiltinAgentIdentitiesMigration.definitionState(rowToDefinition(updated.rows[0]));
      await BuiltinAgentIdentitiesMigration.record(client, 'definition', row.id, before, after);
    }

    const settingUpdates = new Map<string, { before: string; after: string }>();
    for (const [oldSlug, slug] of renames) {
      const current = settings.find(setting => setting.property === 'defaultAgentId' && setting.value === oldSlug);
      if (current) settingUpdates.set(current.property, { before: current.value, after: slug });
    }

    for (const { property, value } of settings) {
      if (property === 'defaultAgentId') continue;
      const state = property === 'modelRouting' ? routing : BuiltinAgentIdentitiesMigration.parseSetting(value);
      if (!state) continue;
      if (property === 'modelRouting') {
        for (const field of ['workerBindings', 'workerInheritance']) {
          const entries = state[field];
          if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
          for (const [old, slug] of renames) {
            const agentId = movedDefinitions.get(old);
            if (entries[old]?.agentId !== agentId) continue;
            entries[slug] = entries[old];
            delete entries[old];
          }
        }
      } else if (property === 'modelDefaults') {
        for (const route of [state.chat, state.heartbeat]) {
          if (route?.kind === 'agent' && renames.has(route.agentId)) route.agentId = renames.get(route.agentId);
        }
      } else if (renames.has(state.agentSlug) && (!state.agentId || state.agentId === movedDefinitions.get(state.agentSlug))) {
        state.agentSlug = renames.get(state.agentSlug);
      }
      const after = JSON.stringify(state);
      if (JSON.stringify(JSON.parse(value)) !== JSON.stringify(state)) settingUpdates.set(property, { before: value, after });
    }

    for (const [property, update] of settingUpdates) {
      const changed = await client.query<{ value: string }>(
        'UPDATE sulla_settings SET value = $2 WHERE property = $1 AND value = $3 RETURNING value',
        [property, update.after, update.before],
      );
      if (changed.rows.length) {
        await BuiltinAgentIdentitiesMigration.record(client, 'setting', property, { value: update.before }, { value: changed.rows[0].value });
      }
    }

    await BuiltinAgentIdentitiesMigration.record(client, 'migration', BuiltinAgentIdentitiesMigration.MIGRATION_NAME, null, {
      schemaVersion: 1,
      aliasSkipped: false,
    });
  }

  /**
   * Roll back only rows proven to have been written by 0174, and remove its
   * runner marker in the same transaction. The savepoint both requires a
   * caller transaction and restores this operation atomically on any conflict.
   */
  static async down(client: PoolClient): Promise<void> {
    await client.query(`SAVEPOINT ${ BuiltinAgentIdentitiesMigration.DOWN_SAVEPOINT }`);
    try {
      await BuiltinAgentIdentitiesMigration.rollbackOwnedChanges(client);
      await client.query(`RELEASE SAVEPOINT ${ BuiltinAgentIdentitiesMigration.DOWN_SAVEPOINT }`);
    } catch (error) {
      await client.query(`ROLLBACK TO SAVEPOINT ${ BuiltinAgentIdentitiesMigration.DOWN_SAVEPOINT }`);
      await client.query(`RELEASE SAVEPOINT ${ BuiltinAgentIdentitiesMigration.DOWN_SAVEPOINT }`);
      throw error;
    }
  }

  private static async rollbackOwnedChanges(client: PoolClient): Promise<void> {
    const markerExists = await BuiltinAgentIdentitiesMigration.migrationMarkerExists(client);
    const provenanceExists = await BuiltinAgentIdentitiesMigration.provenanceTableExists(client);
    if (!provenanceExists) {
      if (markerExists) throw new Error('0174 is applied without rollback provenance; refusing to guess which identities or seed rows it moved.');
      return;
    }

    const provenance = (await client.query<ProvenanceRow>(
      `SELECT operation, entity_key, before_state, after_state
       FROM ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE } ORDER BY operation, entity_key FOR UPDATE`,
    )).rows;
    const migration = provenance.find(row => row.operation === 'migration' && row.entity_key === BuiltinAgentIdentitiesMigration.MIGRATION_NAME);
    if (!migration) {
      if (markerExists) throw new Error('0174 provenance is incomplete; refusing to perform a partial rollback.');
      if (provenance.length) throw new Error('0174 provenance contains unrecognized operations; refusing to guess ownership.');
      return;
    }

    const unsupported = provenance.find(row => !['migration', 'definition', 'setting', 'seed-ledger'].includes(row.operation));
    if (unsupported) throw new Error(`0174 provenance contains unsupported operation ${ unsupported.operation }; refusing to drop its ownership record.`);

    const migrationState = BuiltinAgentIdentitiesMigration.asObject(migration.after_state);
    if (migrationState.schemaVersion !== 1) throw new Error('0174 provenance has an unsupported schema version.');
    if (migrationState.aliasSkipped === true) {
      await BuiltinAgentIdentitiesMigration.removeMigrationMarker(client);
      await client.query(`DROP TABLE ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE }`);
      return;
    }

    const definitions = provenance.filter(row => row.operation === 'definition');
    const settings = provenance.filter(row => row.operation === 'setting');
    const seedMarkers = provenance.filter(row => row.operation === 'seed-ledger');
    const definitionRows = (await client.query('SELECT * FROM agent_definitions FOR UPDATE')).rows.map(rowToDefinition);
    const byId = new Map(definitionRows.map(row => [row.id, row]));
    const bySlug = new Map(definitionRows.map(row => [row.slug, row]));
    const definitionRestores: Array<{ before: DefinitionState; current: DefinitionState }> = [];
    const deletedBuiltins: string[] = [];
    const movedIdentityIds = new Map<string, string>();

    // Validate every row before changing any row. A changed or reoccupied
    // destination is a hard conflict; the savepoint makes failure atomic.
    for (const record of definitions) {
      const before = BuiltinAgentIdentitiesMigration.asObject(record.before_state) as DefinitionState;
      const after = BuiltinAgentIdentitiesMigration.asObject(record.after_state) as DefinitionState;
      if (before.slug !== after.slug && before.is_builtin) movedIdentityIds.set(after.slug, before.id);
      const currentRow = byId.get(record.entity_key);
      const previousSlugOwner = bySlug.get(before.slug);
      if (previousSlugOwner && previousSlugOwner.id !== record.entity_key) {
        throw new Error(`0174 rollback conflict: ${ before.slug } is now owned by another definition.`);
      }
      if (!currentRow) {
        if (before.slug !== after.slug && before.is_builtin) deletedBuiltins.push(before.slug);
        continue;
      }
      const current = BuiltinAgentIdentitiesMigration.definitionState(currentRow);
      if (!BuiltinAgentIdentitiesMigration.sameDefinitionState(current, after)) {
        throw new Error(`0174 rollback conflict: definition ${ record.entity_key } changed after the migration.`);
      }
      if (before.slug !== after.slug) {
        const destinationOwner = bySlug.get(after.slug);
        if (destinationOwner && destinationOwner.id !== record.entity_key) {
          throw new Error(`0174 rollback conflict: ${ after.slug } is now owned by another definition.`);
        }
      }
      definitionRestores.push({ before, current });
    }

    const settingRows = (await client.query<{ property: string; value: string }>(
      'SELECT property, value FROM sulla_settings FOR UPDATE',
    )).rows;
    const settingRestores: Array<{ property: string; value: string }> = [];
    for (const record of settings) {
      const before = BuiltinAgentIdentitiesMigration.asObject(record.before_state);
      const after = BuiltinAgentIdentitiesMigration.asObject(record.after_state);
      const current = settingRows.find(setting => setting.property === record.entity_key);
      // A setting deleted after 0174 stays deleted; never recreate user data.
      if (!current) continue;
      if (current.value !== after.value) {
        throw new Error(`0174 rollback conflict: setting ${ record.entity_key } changed after the migration.`);
      }
      settingRestores.push({ property: record.entity_key, value: before.value });
    }

    const seedRows = (await client.query<{ slug: string; first_seen_at: Date | string | null }>(
      "SELECT slug, to_jsonb(agent_builtin_seed_ledger)->>'first_seen_at' AS first_seen_at FROM agent_builtin_seed_ledger FOR UPDATE",
    )).rows;
    const removableSeedMarkers: string[] = [];
    for (const record of seedMarkers) {
      const after = BuiltinAgentIdentitiesMigration.asObject(record.after_state);
      const current = seedRows.find(marker => marker.slug === record.entity_key);
      if (!current || after.first_seen_at === null || BuiltinAgentIdentitiesMigration.timestamp(current.first_seen_at) !== after.first_seen_at) continue;
      const owner = bySlug.get(record.entity_key);
      const movedOwnerId = movedIdentityIds.get(record.entity_key);
      // If a new/custom row now owns a formerly-moved slug, its marker is no
      // longer migration-only. Keep it rather than disturbing that row.
      if (owner && owner.id !== movedOwnerId) continue;
      removableSeedMarkers.push(record.entity_key);
    }

    // A row removed after 0174 must stay removed after reverting the code.
    // Restore the original slug's tombstone before removing our copied marker.
    for (const slug of deletedBuiltins) {
      await client.query('INSERT INTO agent_builtin_seed_ledger (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING', [slug]);
    }
    for (const { before } of definitionRestores) {
      await client.query(`UPDATE agent_definitions
        SET slug = $2, name = $3, can_call = $4, builtin_hash = $5
        WHERE id = $1`, [before.id, before.slug, before.name, before.can_call, before.builtin_hash]);
    }
    for (const { property, value } of settingRestores) {
      await client.query('UPDATE sulla_settings SET value = $2 WHERE property = $1', [property, value]);
    }
    for (const slug of removableSeedMarkers) {
      const after = BuiltinAgentIdentitiesMigration.asObject(seedMarkers.find(record => record.entity_key === slug)!.after_state);
      await client.query('DELETE FROM agent_builtin_seed_ledger WHERE slug = $1 AND first_seen_at = $2', [slug, after.first_seen_at]);
    }

    await BuiltinAgentIdentitiesMigration.removeMigrationMarker(client);
    await client.query(`DROP TABLE ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE }`);
  }

  private static async removeMigrationMarker(client: PoolClient): Promise<void> {
    if (!await BuiltinAgentIdentitiesMigration.migrationLedgerExists(client)) return;
    await client.query('DELETE FROM sulla_migrations WHERE name = $1', [BuiltinAgentIdentitiesMigration.MIGRATION_NAME]);
  }

  private static async migrationMarkerExists(client: PoolClient): Promise<boolean> {
    if (!await BuiltinAgentIdentitiesMigration.migrationLedgerExists(client)) return false;
    return (await client.query('SELECT 1 FROM sulla_migrations WHERE name = $1', [BuiltinAgentIdentitiesMigration.MIGRATION_NAME])).rows.length > 0;
  }

  private static async migrationLedgerExists(client: PoolClient): Promise<boolean> {
    const result = await client.query("SELECT to_regclass('sulla_migrations') AS ledger");
    return !!result.rows[0]?.ledger;
  }

  private static async provenanceTableExists(client: PoolClient): Promise<boolean> {
    const result = await client.query(`SELECT to_regclass('${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE }') AS provenance`);
    return !!result.rows[0]?.provenance;
  }

  private static async record(client: PoolClient, operation: string, key: string, before: unknown | null, after: unknown): Promise<void> {
    await client.query(`INSERT INTO ${ BuiltinAgentIdentitiesMigration.PROVENANCE_TABLE }
      (operation, entity_key, before_state, after_state)
      VALUES ($1, $2, $3::jsonb, $4::jsonb)`, [operation, key, before === null ? null : JSON.stringify(before), JSON.stringify(after)]);
  }

  private static definitionState(row: ReturnType<typeof rowToDefinition>): DefinitionState {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      is_builtin: row.is_builtin,
      can_call: [...row.can_call],
      builtin_hash: row.builtin_hash,
    };
  }

  private static sameDefinitionState(left: DefinitionState, right: DefinitionState): boolean {
    return left.id === right.id && left.slug === right.slug && left.name === right.name &&
      left.is_builtin === right.is_builtin && left.builtin_hash === right.builtin_hash &&
      JSON.stringify(left.can_call) === JSON.stringify(right.can_call);
  }

  private static asObject(value: Record<string, any> | string | null): Record<string, any> {
    if (typeof value === 'string') return JSON.parse(value);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    return {};
  }

  private static timestamp(value: Date | string | null): string | null {
    if (value === null) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
  }

  private static parseSetting(value: string | undefined): Record<string, any> | undefined {
    if (!value) return;
    try {
      const state = JSON.parse(value);
      if (state && typeof state === 'object' && !Array.isArray(state)) return state;
    } catch { /* Ignore malformed settings, as before. */ }
  }

  private static conflict(routing: Record<string, any> | undefined, old: string, slug: string, id: string, liveIds: Set<string>): string | undefined {
    for (const field of ['workerBindings', 'workerInheritance']) {
      const entries = routing?.[field];
      if (!entries || typeof entries !== 'object' || Array.isArray(entries) || !Object.prototype.hasOwnProperty.call(entries, slug)) continue;
      const owner = entries[slug]?.agentId;
      if (typeof owner !== 'string' || !owner.trim()) return `${ field } has unknown ownership`;
      if (owner !== id && liveIds.has(owner)) return `${ field } belongs to another definition`;
      // Even the same owner must not gain a dormant pin or inheritance choice.
      if (owner === id && entries[old]?.agentId !== id) return `${ field } would activate an untransferred choice`;
    }
  }
}

export const up = BuiltinAgentIdentitiesMigration.up;
export const down = BuiltinAgentIdentitiesMigration.down;
export const rollbackBuiltinAgentIdentities = BuiltinAgentIdentitiesMigration.down;
