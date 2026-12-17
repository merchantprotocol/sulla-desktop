// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { V7DomainMigrationSql, type V7DomainMigrationSqlRenderer } from './Repositories/V7DomainMigrationSql';
import { V7DomainRehomeSql } from './Repositories/V7DomainRehomeSql';
import { V7DomainDontMarkerSql } from './Repositories/V7DomainDontMarkerSql';
import { V7DomainLearnedSkillsSql } from './Repositories/V7DomainLearnedSkillsSql';

export interface V7DomainMigrationFileWriter {
  writeFile(path: string, text: string): void;
}

/**
 * Renders the committed psql scripts from a version's renderer so the files and the app class never drift:
 * ./sql for @1 (V7DomainMigrationSql), ./sql/v2 for the @2 re-home (V7DomainRehomeSql, see forRehome()), ./sql/v3
 * for the @3 DON'T-marker correction (V7DomainDontMarkerSql, see forDontMarker()) and ./sql/v4 for the @4 learned
 * skills copy (V7DomainLearnedSkillsSql, see forLearnedSkills()).
 * Regenerate after changing a map (see README.md).
 */
export class V7DomainMigrationSqlFiles {
  static readonly NAMES = ['run', 'rollback', 'reconcile'] as const;

  constructor(
    private readonly writer: V7DomainMigrationFileWriter,
    private readonly sql: V7DomainMigrationSqlRenderer = new V7DomainMigrationSql(),
  ) {}

  /** Files for the @2 re-home (write them to sql/v2). */
  static forRehome(writer: V7DomainMigrationFileWriter): V7DomainMigrationSqlFiles {
    return new V7DomainMigrationSqlFiles(writer, new V7DomainRehomeSql());
  }

  /** Files for the @3 DON'T-marker correction (write them to sql/v3). */
  static forDontMarker(writer: V7DomainMigrationFileWriter): V7DomainMigrationSqlFiles {
    return new V7DomainMigrationSqlFiles(writer, new V7DomainDontMarkerSql());
  }

  /** Files for the @4 learned skills -> skills domain copy (write them to sql/v4). */
  static forLearnedSkills(writer: V7DomainMigrationFileWriter): V7DomainMigrationSqlFiles {
    return new V7DomainMigrationSqlFiles(writer, new V7DomainLearnedSkillsSql());
  }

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
