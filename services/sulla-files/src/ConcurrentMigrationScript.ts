// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** One CREATE INDEX CONCURRENTLY statement and the index it builds. */
export interface ConcurrentIndexStatement {
  readonly index:string;
  readonly sql:string;
}

/**
 * A migration explicitly marked `-- sulla-files:concurrent` on a line of its own. PostgreSQL
 * refuses CREATE INDEX CONCURRENTLY inside a transaction block (including a multi-statement
 * query string), so such a migration may hold only
 * `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON ...` statements, which the
 * migrator runs one at a time outside a transaction. Anything else fails startup loudly.
 */
export class ConcurrentMigrationScript {
  private static readonly MARKER = /^[ \t]*--[ \t]*sulla-files:concurrent[ \t]*$/m;
  private static readonly STATEMENT = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s+ON\s/i;

  constructor(readonly file:string, readonly statements:readonly ConcurrentIndexStatement[]) {}

  static isConcurrent(sql:string):boolean { return ConcurrentMigrationScript.MARKER.test(sql) }

  static parse(file:string, sql:string):ConcurrentMigrationScript {
    const statements = sql.replace(/--[^\n]*/g, '').split(';').map(s => s.trim()).filter(Boolean).map((statement) => {
      const match = ConcurrentMigrationScript.STATEMENT.exec(statement);
      if (!match) throw new Error(`[SullaFiles] concurrent migration ${ file } may only contain CREATE INDEX CONCURRENTLY IF NOT EXISTS statements: ${ statement.slice(0, 80) }`);
      return { index: match[1].toLowerCase(), sql: statement };
    });
    if (!statements.length) throw new Error(`[SullaFiles] concurrent migration ${ file } has no statements`);
    return new ConcurrentMigrationScript(file, statements);
  }
}
