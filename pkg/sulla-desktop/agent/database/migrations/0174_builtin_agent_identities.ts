// SPDX-License-Identifier: GPL-2.0-or-later

import { BUILTIN_AGENT_RENAMES } from '../../../shared/agentJobNames';
import { BuiltinAgentHasher } from '../../builtinAgents';
import { rowToDefinition } from '../models/AgentDefinitionModel';

import type { PoolClient } from 'pg';

/**
 * Reverting the code alone does not undo 0174. Run this down step first, then revert.
 * DatabaseManager has no rollback entry point. With the application's PostgreSQL
 * client initialized, the explicit maintenance call is
 * `await postgresClient.transaction(down)` after importing `down` from this file.
 */
/** Preserve row IDs and captured job state. DatabaseManager runs this in a transaction. */
export class BuiltinAgentIdentitiesMigration {
  static async up(client: PoolClient): Promise<void> {
    // Dev shipped this exact conversion under a different ledger name. A rerun
    // must leave later user edits alone, even if an old slug now exists again.
    // Standalone schema builders may apply migrations without a runner ledger.
    const ledger = await client.query("SELECT to_regclass('sulla_migrations') AS ledger");
    if (ledger.rows[0]?.ledger && (await client.query(
      'SELECT 1 FROM sulla_migrations WHERE name = $1', ['0170_builtin_agent_identities'],
    )).rows.length) return;

    const rows = (await client.query('SELECT * FROM agent_definitions FOR UPDATE')).rows.map(rowToDefinition);
    const liveIds = new Set(rows.map(row => row.id));
    const bySlug = new Map(rows.map(row => [row.slug, row]));
    const settings = (await client.query(`SELECT property, value FROM sulla_settings
      WHERE property IN ('modelRouting','modelDefaults') OR property LIKE 'productOwnerWorkflow.%' FOR UPDATE`)).rows;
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
    for (const [oldSlug, slug] of BUILTIN_AGENT_RENAMES) {
      // Copy the deletion marker too, so an intentionally removed agent stays removed.
      await client.query(`INSERT INTO agent_builtin_seed_ledger (slug)
        SELECT $2 FROM agent_builtin_seed_ledger WHERE slug = $1 UNION SELECT $2 WHERE $3::boolean ON CONFLICT (slug) DO NOTHING`, [oldSlug, slug, deferred.has(oldSlug)]);
    }

    for (const row of rows) {
      const identity = row.is_builtin ? BUILTIN_AGENT_RENAMES.find(([previous]) => previous === row.slug) : undefined;
      const slug = renames.get(row.slug) ?? row.slug;
      const name = !deferred.has(row.slug) && row.name === identity?.[2] ? identity[3] : row.name;
      const canCall = row.can_call.map(callee => renames.get(callee) ?? callee);
      if (slug === row.slug && name === row.name && canCall.every((callee, i) => callee === row.can_call[i])) continue;

      // Re-stamp untouched rows so ordinary seeding can refresh managed prompts.
      const hash = row.is_builtin && (row.builtin_hash === BuiltinAgentHasher.hashManagedContent(row) || row.builtin_hash === BuiltinAgentHasher.hashManagedContentBeforeAgentAwareness(row))
        ? BuiltinAgentHasher.hashManagedContent({ ...row, name, can_call: canCall }) : row.builtin_hash;
      await client.query('UPDATE agent_definitions SET slug = $2, name = $3, can_call = $4, builtin_hash = $5 WHERE id = $1',
        [row.id, slug, name, canCall, hash]);
    }

    if (renames.size === 0) return;
    for (const [old, slug] of renames) {
      await client.query("UPDATE sulla_settings SET value = $2 WHERE property = 'defaultAgentId' AND value = $1", [old, slug]);
    }
    for (const { property, value } of settings) {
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
      if (JSON.stringify(JSON.parse(value)) !== JSON.stringify(state)) {
        await client.query('UPDATE sulla_settings SET value = $2 WHERE property = $1', [property, JSON.stringify(state)]);
      }
    }
  }

  static async down(client: PoolClient): Promise<void> {
    const rows = (await client.query('SELECT * FROM agent_definitions FOR UPDATE')).rows.map(rowToDefinition);
    const bySlug = new Map(rows.map(row => [row.slug, row]));
    const liveIds = new Set(rows.map(row => row.id));
    const settings = (await client.query(`SELECT property, value FROM sulla_settings
      WHERE property IN ('modelRouting','modelDefaults') OR property LIKE 'productOwnerWorkflow.%' OR property = 'defaultAgentId' FOR UPDATE`)).rows;
    const routing = BuiltinAgentIdentitiesMigration.parseSetting(settings.find(setting => setting.property === 'modelRouting')?.value);
    const renames = new Map<string, string>();
    const movedDefinitions = new Map<string, string>();

    for (const [oldSlug, slug] of BUILTIN_AGENT_RENAMES) {
      const row = bySlug.get(slug);
      if (!row?.is_builtin) continue;
      if (bySlug.has(oldSlug)) {
        console.warn(`Deferring built-in ${ slug } → ${ oldSlug }: ${ oldSlug } is already occupied; retaining the ${ slug } identity.`);
        continue;
      }

      const reason = BuiltinAgentIdentitiesMigration.rollbackConflict(routing, slug, oldSlug, row.id, liveIds);
      if (reason) {
        console.warn(`Deferring built-in ${ slug } → ${ oldSlug }: ${ reason }; retaining the ${ slug } route.`);
        continue;
      }
      renames.set(slug, oldSlug);
      movedDefinitions.set(slug, row.id);
    }

    // 0174 copied old deletion markers to the new slugs. Keep each old marker,
    // so the pre-0174 seeder sees its original deletion history after rollback.
    for (const [, slug] of BUILTIN_AGENT_RENAMES) {
      await client.query('DELETE FROM agent_builtin_seed_ledger WHERE slug = $1', [slug]);
    }

    for (const row of rows) {
      const slug = renames.get(row.slug) ?? row.slug;
      const identity = row.is_builtin && renames.has(row.slug) ? BUILTIN_AGENT_RENAMES.find(([, current]) => current === row.slug) : undefined;
      const name = identity && row.name === identity[3] ? identity[2] : row.name;
      const canCall = row.can_call.map(callee => renames.get(callee) ?? callee);
      if (slug === row.slug && name === row.name && canCall.every((callee, index) => callee === row.can_call[index])) continue;

      const isManaged = row.is_builtin && (row.builtin_hash === BuiltinAgentHasher.hashManagedContent(row) || row.builtin_hash === BuiltinAgentHasher.hashManagedContentBeforeAgentAwareness(row));
      const hash = isManaged ? BuiltinAgentHasher.hashManagedContent({ ...row, slug, name, can_call: canCall }) : row.builtin_hash;
      await client.query('UPDATE agent_definitions SET slug = $2, name = $3, can_call = $4, builtin_hash = $5 WHERE id = $1',
        [row.id, slug, name, canCall, hash]);
    }

    if (renames.size === 0) return;
    for (const [slug, oldSlug] of renames) {
      await client.query("UPDATE sulla_settings SET value = $2 WHERE property = 'defaultAgentId' AND value = $1", [slug, oldSlug]);
    }
    for (const { property, value } of settings) {
      const state = property === 'modelRouting' ? routing : BuiltinAgentIdentitiesMigration.parseSetting(value);
      if (!state) continue;
      if (property === 'modelRouting') {
        for (const field of ['workerBindings', 'workerInheritance']) {
          const entries = state[field];
          if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
          for (const [slug, oldSlug] of renames) {
            const agentId = movedDefinitions.get(slug);
            if (entries[slug]?.agentId !== agentId) continue;
            entries[oldSlug] = entries[slug];
            delete entries[slug];
          }
        }
      } else if (property === 'modelDefaults') {
        for (const route of [state.chat, state.heartbeat]) {
          if (route?.kind === 'agent' && renames.has(route.agentId)) route.agentId = renames.get(route.agentId);
        }
      } else if (renames.has(state.agentSlug) && (!state.agentId || state.agentId === movedDefinitions.get(state.agentSlug))) {
        state.agentSlug = renames.get(state.agentSlug);
      }
      if (JSON.stringify(JSON.parse(value)) !== JSON.stringify(state)) {
        await client.query('UPDATE sulla_settings SET value = $2 WHERE property = $1', [property, JSON.stringify(state)]);
      }
    }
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
      if (!entries || !Object.prototype.hasOwnProperty.call(entries, slug)) continue;
      const owner = entries[slug]?.agentId;
      if (typeof owner !== 'string' || !owner.trim()) return `${ field } has unknown ownership`;
      if (owner !== id && liveIds.has(owner)) return `${ field } belongs to another definition`;
      // Even the same owner must not gain a dormant pin or inheritance choice.
      if (owner === id && entries[old]?.agentId !== id) return `${ field } would activate an untransferred choice`;
    }
  }

  private static rollbackConflict(routing: Record<string, any> | undefined, slug: string, old: string, id: string, liveIds: Set<string>): string | undefined {
    const reason = BuiltinAgentIdentitiesMigration.conflict(routing, slug, old, id, liveIds);
    if (reason) return reason;
    for (const field of ['workerBindings', 'workerInheritance']) {
      const entries = routing?.[field];
      if (entries && typeof entries === 'object' && !Array.isArray(entries) && Object.prototype.hasOwnProperty.call(entries, old)) {
        return `${ field } already has a rollback destination`;
      }
    }
  }
}

export const up = BuiltinAgentIdentitiesMigration.up;
export const down = BuiltinAgentIdentitiesMigration.down;
