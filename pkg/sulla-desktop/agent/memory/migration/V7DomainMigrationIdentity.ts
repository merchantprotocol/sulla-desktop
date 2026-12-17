// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Names one immutable version of the v7 -> domain memory migration. The marker is written to every
 * revision/evidence row the migration creates and is the exact key rollback deletes by (together with the
 * ledger). Deterministic row ids are uuid(md5('<version>:<role>:<v7 item id>')).
 */
export class V7DomainMigrationIdentity {
  /** @1: the first copy of v7 into the eight domains (applied live 2026-12-16). */
  static readonly CURRENT = new V7DomainMigrationIdentity('v7-subject-memory@1');

  /** @2: re-homes @1 observations whose domain the @2 routing changes (supersede by archive, never delete). */
  static readonly REHOME = new V7DomainMigrationIdentity('v7-subject-memory@2');

  /** @3: supersedes migrated DON'T items whose content lost the negation (rendered as a bare "(rule)"). */
  static readonly DONT_MARKER = new V7DomainMigrationIdentity('v7-subject-memory@3');

  /** @4: copies the v7 learned skills (subject_memory.skills, not seeded) into the skills domain, one revision per version. */
  static readonly LEARNED_SKILLS = new V7DomainMigrationIdentity('v7-subject-memory@4');

  readonly ledgerTable = 'memory_v7_domain_migration_ledger';
  /** pg_advisory_xact_lock(key1, key2) serializes run/rollback of this migration. */
  readonly advisoryLockKeys: readonly [number, number] = [1_446_466_123, 7];

  constructor(readonly version: string) {
    if (!/^[a-z0-9-]+@[0-9]+$/.test(version)) throw new Error(`Invalid v7 domain migration version: ${ version }`);
  }

  get writtenBy(): string {
    return `migration:${ this.version }`;
  }
}
