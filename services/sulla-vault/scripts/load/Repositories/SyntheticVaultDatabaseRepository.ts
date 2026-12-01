// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The one query surface the harness needs: run a statement against its own tmpfs test database. */
export interface SyntheticSqlExecutor {
  query(sql: string): string;
}

/** Read-only checks against the disposable synthetic PostgreSQL that backs a load-test Vault. */
export class SyntheticVaultDatabaseRepository {
  constructor(private readonly database: SyntheticSqlExecutor) {}

  /** Counts application tables; a fresh test database must have none before the Vault migrates it. */
  countApplicationTables(): number {
    const raw = this.database.query(
      "SELECT COUNT(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
    ).trim();
    if (!/^\d+$/.test(raw)) throw new Error('Synthetic PostgreSQL returned a non-numeric table count');
    return Number(raw);
  }
}
