// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { V7DomainMigrationSql } from './Repositories/V7DomainMigrationSql';

export interface V7DomainMigrationFileWriter {
  writeFile(path: string, text: string): void;
}

/**
 * Renders the committed psql scripts in ./sql from V7DomainMigrationSql so the files and the app class never
 * drift. Regenerate after changing a map (see README.md).
 */
export class V7DomainMigrationSqlFiles {
  static readonly NAMES = ['run', 'rollback', 'reconcile'] as const;

  constructor(
    private readonly writer: V7DomainMigrationFileWriter,
    private readonly sql: V7DomainMigrationSql = new V7DomainMigrationSql(),
  ) {}

  render(): Record<string, string> {
    return Object.fromEntries(V7DomainMigrationSqlFiles.NAMES.map(name => [`${ name }.sql`, this.sql.file(name)]));
  }

  writeTo(directory: string): string[] {
    return Object.entries(this.render()).map(([name, text]) => {
      const path = `${ directory.replace(/\/+$/, '') }/${ name }`;
      this.writer.writeFile(path, text);
      return path;
    });
  }
}
