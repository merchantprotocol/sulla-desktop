// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Ledger for the versioned v7 subject memory -> domain memory migration
 * (agent/memory/migration). One row per migrated v7 item and migration version:
 * the domain, the classification (current | history | ambiguous), and the exact
 * observation, revision and evidence rows written for it. Rollback deletes only
 * rows this ledger lists AND whose written_by is the migration marker.
 *
 * The migration's run.sql repeats this DDL (CREATE ... IF NOT EXISTS) so it can
 * run on a live database before the app is rebuilt; keep both in sync by
 * reusing this exported text (V7DomainMigrationSql imports it).
 */
export const up = `
  CREATE TABLE IF NOT EXISTS memory_v7_domain_migration_ledger (
    migration_version TEXT        NOT NULL,
    v7_item_id        TEXT        NOT NULL,
    v7_tail_item_id   TEXT        NOT NULL,
    v7_state          TEXT        NOT NULL CHECK (v7_state IN ('live','superseded','tombstoned','retired')),
    target_domain     TEXT        NOT NULL CHECK (target_domain IN ('agent','business','environment','human','observation','projects','skills','world')),
    classification    TEXT        NOT NULL CHECK (classification IN ('current','history','ambiguous')),
    ambiguity_reason  TEXT,
    observation_id    UUID        NOT NULL,
    revision_id       UUID        NOT NULL,
    evidence_id       UUID        NOT NULL,
    migrated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT memory_v7_domain_migration_ledger_pkey PRIMARY KEY (migration_version, v7_item_id),
    CONSTRAINT memory_v7_domain_migration_ledger_ambiguity CHECK ((classification = 'ambiguous') = (ambiguity_reason IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS memory_v7_domain_migration_ledger_observation_idx
    ON memory_v7_domain_migration_ledger (migration_version, observation_id);
`;

/** Refuses while any migration is still recorded; roll the migration back first. */
export const down = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM memory_v7_domain_migration_ledger LIMIT 1) THEN
      RAISE EXCEPTION 'Refusing to drop memory_v7_domain_migration_ledger while migration rows exist; run the v7 domain migration rollback first';
    END IF;
  END $$;
  DROP TABLE IF EXISTS memory_v7_domain_migration_ledger;
`;
