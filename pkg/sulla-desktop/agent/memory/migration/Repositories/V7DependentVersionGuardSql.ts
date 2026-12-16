// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { V7DomainMigrationIdentity } from '../V7DomainMigrationIdentity';

/**
 * A rollback guard: refuses to roll `identity` back while any version built on top of it still has ledger rows
 * (their rows point at this version's rows). Versions roll back newest first: @3, then @2, then @1.
 */
export class V7DependentVersionGuardSql {
  constructor(
    private readonly identity: V7DomainMigrationIdentity,
    private readonly dependents: readonly V7DomainMigrationIdentity[],
  ) {}

  sql(): string {
    if (this.dependents.length === 0) return '';
    const L = this.identity.ledgerTable;
    const own = this.literal(this.identity.version);
    return this.dependents.map(dependent => {
      const version = this.literal(dependent.version);
      return String.raw`
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM ${ L } WHERE migration_version = ${ version }) THEN
    RAISE EXCEPTION 'Refusing to roll back % while % ledger rows exist; roll % back first.', ${ own }, ${ version }, ${ version };
  END IF;
END $$;
`;
    }).join('');
  }

  private literal(value: string): string {
    return `'${ value.replace(/'/g, "''") }'`;
  }
}
