// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient, QueryResult } from 'pg';

import { postgresClient, type PostgresTransactionOptions } from '../../../database/PostgresClient';
import { V7DomainMigrationSql, type V7DomainMigrationSqlRenderer } from './V7DomainMigrationSql';

/** The transaction surface this repository needs from PostgresClient. */
export interface V7DomainMigrationDatabase {
  transaction<T>(callback: (client: PoolClient) => Promise<T>, options?: PostgresTransactionOptions): Promise<T>;
}

export interface V7DomainMigrationMetric {
  readonly metric: string;
  readonly value: number;
}

/**
 * Executes the rendered migration SQL in one app-managed transaction. Each body is a multi-statement simple
 * query (no bind parameters); the last statement's rows are the result.
 */
export class V7DomainMigrationRepository {
  constructor(
    private readonly database: V7DomainMigrationDatabase = postgresClient,
    private readonly sql: V7DomainMigrationSqlRenderer = new V7DomainMigrationSql(),
  ) {}

  async run(): Promise<V7DomainMigrationMetric[]> {
    return this.metrics(await this.execute(this.sql.runBody(), {}));
  }

  async rollback(): Promise<V7DomainMigrationMetric[]> {
    return this.metrics(await this.execute(this.sql.rollbackBody(), {}));
  }

  /** Read-only reconciliation report as markdown. */
  async reconcile(): Promise<string> {
    const rows = await this.execute(this.sql.reconcileBody(), { readOnly: true });
    return rows.map(row => String(row.line ?? '')).join('\n');
  }

  private execute(body: string, options: PostgresTransactionOptions): Promise<Record<string, unknown>[]> {
    return this.database.transaction(async(client) => {
      const result = await client.query(body) as unknown as QueryResult | QueryResult[];
      const results = Array.isArray(result) ? result : [result];
      return (results[results.length - 1]?.rows ?? []) as Record<string, unknown>[];
    }, options);
  }

  private metrics(rows: Record<string, unknown>[]): V7DomainMigrationMetric[] {
    return rows.map(row => ({ metric: String(row.metric), value: Number(row.value) }));
  }
}
