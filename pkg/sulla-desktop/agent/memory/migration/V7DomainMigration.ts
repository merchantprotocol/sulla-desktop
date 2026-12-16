// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { V7DomainMigrationIdentity } from './V7DomainMigrationIdentity';
import { V7DomainMigrationRepository, type V7DomainMigrationMetric } from './Repositories/V7DomainMigrationRepository';

/**
 * Entry point a later tool can call to run, roll back or reconcile the v7 subject memory -> domain memory
 * migration (see README.md). The migration only reads subject_memory.*; every write is idempotent and
 * reversible through the ledger.
 */
export class V7DomainMigration {
  constructor(
    private readonly repository: V7DomainMigrationRepository = new V7DomainMigrationRepository(),
    readonly identity: V7DomainMigrationIdentity = V7DomainMigrationIdentity.CURRENT,
  ) {}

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
