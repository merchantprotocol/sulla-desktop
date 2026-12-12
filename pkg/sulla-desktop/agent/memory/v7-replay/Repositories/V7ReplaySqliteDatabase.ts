// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createRequire } from 'node:module';
import { lstat, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface V7ReplaySqliteRunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface V7ReplaySqliteStatement {
  run(...values: unknown[]): V7ReplaySqliteRunResult;
  get(...values: unknown[]): unknown;
  all(...values: unknown[]): readonly unknown[];
}

export interface V7ReplaySqliteDatabase {
  exec(sql: string): void;
  pragma(sql: string): unknown;
  prepare(sql: string): V7ReplaySqliteStatement;
  close(): void;
}

export interface V7ReplaySqliteDatabaseFactory {
  open(): Promise<V7ReplaySqliteDatabase>;
}

interface BetterSqliteDatabase extends V7ReplaySqliteDatabase {}

interface BetterSqliteConstructor {
  new (path: string, options: Readonly<{ timeout: number }>): BetterSqliteDatabase;
}

/** Opens only an explicitly named, isolated rehearsal journal database. */
export class BetterSqliteV7ReplayDatabaseFactory implements V7ReplaySqliteDatabaseFactory {
  private readonly databasePath: string;
  private readonly fixtureRoot: string;

  constructor(databasePath: string, fixtureRoot: string) {
    if (!isAbsolute(databasePath) || !isAbsolute(fixtureRoot)) {
      throw new Error('Replay journal and fixture root must be explicit absolute paths');
    }
    this.databasePath = resolve(databasePath);
    this.fixtureRoot = resolve(fixtureRoot);
    if (!this.databasePath.endsWith('.v7-replay-journal.sqlite')) {
      throw new Error('Replay journal path must use the isolated rehearsal suffix');
    }
  }

  async open(): Promise<V7ReplaySqliteDatabase> {
    const parent = dirname(this.databasePath);
    const realParent = await realpath(parent);
    const parentStat = await stat(realParent);
    if (!parentStat.isDirectory() || realParent !== parent) {
      throw new Error('Replay journal directory must be an existing canonical directory');
    }
    const realFixtureRoot = await realpath(this.fixtureRoot);
    const fixtureStat = await stat(realFixtureRoot);
    if (!fixtureStat.isDirectory() ||
        this.isSameOrNested(realFixtureRoot, realParent) ||
        this.isSameOrNested(realParent, realFixtureRoot)) {
      throw new Error('Replay journal and source fixtures must use separate isolated directories');
    }

    try {
      const existing = await lstat(this.databasePath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error('Replay journal must be a regular file, not a symlink');
      }
    } catch (error) {
      if (this.errorCode(error) !== 'ENOENT') throw error;
    }

    const loaded = createRequire(import.meta.url)('better-sqlite3') as
      | BetterSqliteConstructor
      | Readonly<{ default: BetterSqliteConstructor }>;
    const Database = typeof loaded === 'function' ? loaded : loaded.default;
    if (typeof Database !== 'function') throw new Error('Replay journal SQLite driver is unavailable');
    return new Database(this.databasePath, { timeout: 0 });
  }

  private errorCode(error: unknown): string | undefined {
    if (!error || typeof error !== 'object' || !('code' in error)) return undefined;
    const code = (error as { readonly code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }

  private isSameOrNested(root: string, candidate: string): boolean {
    const pathFromRoot = relative(root, candidate);
    return pathFromRoot === '' ||
      (!isAbsolute(pathFromRoot) && pathFromRoot !== '..' && !pathFromRoot.startsWith('..' + sep));
  }
}
