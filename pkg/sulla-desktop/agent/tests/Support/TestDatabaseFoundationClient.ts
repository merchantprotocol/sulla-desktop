// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Binding, Row } from '@sulla/foundation';
import type { PostgresClient, PostgresQueryResult } from '@sulla/foundation/postgres';

import type { TestDatabase } from './TestDatabase';

/**
 * Adapts a disposable TestDatabase schema to foundation's PostgresClient contract,
 * the same way DesktopPostgresConnection adapts Desktop's pool in production.
 */
export class TestDatabaseFoundationClient implements PostgresClient {
  constructor(private readonly database: TestDatabase) {}

  async query<T = Row>(text: string, values?: readonly Binding[]): Promise<PostgresQueryResult<T>> {
    const rows = await this.database.query(text, [...(values ?? [])]);

    // Postgres rows are untyped at this boundary; the repository under test names their shape, as pg does.
    return { rows: rows as T[], rowCount: rows.length };
  }
}
