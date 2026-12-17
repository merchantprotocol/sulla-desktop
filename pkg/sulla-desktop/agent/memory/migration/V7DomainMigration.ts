// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { V7DomainMigrationIdentity } from './V7DomainMigrationIdentity';
import { V7DomainMigrationRepository, type V7DomainMigrationMetric } from './Repositories/V7DomainMigrationRepository';
import { postgresClient } from '../../database/PostgresClient';
import { V7DomainRehomeSql } from './Repositories/V7DomainRehomeSql';
import { V7DomainDontMarkerSql } from './Repositories/V7DomainDontMarkerSql';
import { V7DomainLearnedSkillsSql } from './Repositories/V7DomainLearnedSkillsSql';

/**
 * Entry point a later tool can call to run, roll back or reconcile the v7 subject memory -> domain memory
 * migration (see README.md): the default instance is @1, V7DomainMigration.rehome() is @2, dontMarker() is @3, learnedSkills() is @4. The migration only reads subject_memory.*; every write is idempotent and
 * reversible through the ledger.
 */
export class V7DomainMigration {
  constructor(
    private readonly repository: V7DomainMigrationRepository = new V7DomainMigrationRepository(),
    readonly identity: V7DomainMigrationIdentity = V7DomainMigrationIdentity.CURRENT,
  ) {}

  /** The @2 re-home (v7-subject-memory@2): same run/rollback/reconcile surface. */
  static rehome(): V7DomainMigration {
    return new V7DomainMigration(new V7DomainMigrationRepository(postgresClient, new V7DomainRehomeSql()), V7DomainMigrationIdentity.REHOME);
  }

  /** The @3 correction (v7-subject-memory@3): restores the DON'T marker on migrated rows that lost it. */
  static dontMarker(): V7DomainMigration {
    return new V7DomainMigration(new V7DomainMigrationRepository(postgresClient, new V7DomainDontMarkerSql()), V7DomainMigrationIdentity.DONT_MARKER);
  }

  /** The @4 copy (v7-subject-memory@4): v7 learned skills (subject_memory.skills) into the skills domain. */
  static learnedSkills(): V7DomainMigration {
    return new V7DomainMigration(new V7DomainMigrationRepository(postgresClient, new V7DomainLearnedSkillsSql()), V7DomainMigrationIdentity.LEARNED_SKILLS);
  }

  /** Inserts what is missing; a rerun on unchanged v7 data reports zero inserts. */
  run(): Promise<V7DomainMigrationMetric[]> {
    return this.repository.run();
  }

  /** Deletes only ledger-listed rows written by this version's marker; keeps live-writer revisions current. */
  rollback(): Promise<V7DomainMigrationMetric[]> {
    return this.repository.rollback();
  }

  /** Markdown report comparing v7 counts with the migrated rows, plus integrity checks. */
  reconcile(): Promise<string> {
    return this.repository.reconcile();
  }
}
