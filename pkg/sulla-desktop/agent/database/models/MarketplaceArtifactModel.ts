// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { postgresClient } from '../PostgresClient';

export type StoredFile = string | { encoding: 'base64'; content: string };

export interface FunctionDefinition {
  slug:                    string;
  name:                    string;
  description:             string;
  manifest:                Record<string, any>;
  runtime:                 'python' | 'node' | 'shell' | 'agent';
  files:                   Record<string, StoredFile>;
  version:                 string | null;
  source_kind:             'user' | 'marketplace';
  user_edited:             boolean;
  marketplace_template_id: string | null;
  marketplace_author:      string | null;
  enabled?:                boolean;
  use_case_file_id?:       string | null;
  use_case_version_id?:    string | null;
  created_at:              Date | string;
  updated_at:              Date | string;
}

export type FunctionDefinitionListRow = Omit<FunctionDefinition, 'files'>;

interface FunctionDefinitionListSqlClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Process-local enabled-function catalog with a bounded freshness window. */
class EnabledFunctionDefinitionListCache {
  static readonly MAX_AGE_MS = 45_000;
  private cachedRows?: FunctionDefinitionListRow[];
  private expiresAt = 0;
  private refreshPromise?: Promise<FunctionDefinitionListRow[]>;
  private generation = 0;

  constructor(
    private readonly database: FunctionDefinitionListSqlClient,
    private readonly now: () => number = Date.now,
  ) {}

  async list(): Promise<FunctionDefinitionListRow[]> {
    while (true) {
      if (this.cachedRows && this.now() < this.expiresAt) return this.cachedRows;

      const generation = this.generation;
      let refresh = this.refreshPromise;
      if (!refresh) {
        refresh = this.refresh(generation);
        this.refreshPromise = refresh;
      }

      try {
        const rows = await refresh;
        if (generation === this.generation) return rows;
      } finally {
        if (this.refreshPromise === refresh) this.refreshPromise = undefined;
      }
    }
  }

  invalidate(): void {
    this.generation += 1;
    this.cachedRows = undefined;
    this.expiresAt = 0;
    this.refreshPromise = undefined;
  }

  private async refresh(generation: number): Promise<FunctionDefinitionListRow[]> {
    const rows = await this.database.query<FunctionDefinitionListRow>(`
      SELECT slug,name,description,manifest,runtime,version,source_kind,user_edited,
        marketplace_template_id,marketplace_author,enabled,use_case_file_id,use_case_version_id,created_at,updated_at
      FROM function_definitions WHERE enabled=TRUE ORDER BY slug`, []);
    if (generation === this.generation) {
      this.cachedRows = rows;
      this.expiresAt = this.now() + EnabledFunctionDefinitionListCache.MAX_AGE_MS;
    }
    return rows;
  }
}

export interface IntegrationDefinition {
  slug:                    string;
  name:                    string;
  description:             string;
  manifest:                Record<string, any>;
  files:                   Record<string, StoredFile>;
  version:                 string | null;
  source_kind:             'user' | 'marketplace';
  user_edited:             boolean;
  marketplace_template_id: string | null;
  marketplace_author:      string | null;
  created_at:              Date | string;
  updated_at:              Date | string;
}

export interface RecipeDefinition extends IntegrationDefinition {
  compose:                 string;
  enabled?:                boolean;
  use_case_file_id?:       string | null;
  use_case_version_id?:    string | null;
}

export class FunctionDefinitionModel {
  private static readonly enabledListCache = new EnabledFunctionDefinitionListCache(postgresClient);

  static findBySlug(slug: string): Promise<FunctionDefinition | null> {
    return postgresClient.queryOne('SELECT * FROM function_definitions WHERE slug = $1 AND enabled = TRUE', [slug]);
  }

  static list(): Promise<FunctionDefinitionListRow[]> {
    return this.enabledListCache.list();
  }

  static invalidateListCache(): void {
    this.enabledListCache.invalidate();
  }
}

export class IntegrationDefinitionModel {
  static findBySlug(slug: string): Promise<IntegrationDefinition | null> {
    return postgresClient.queryOne('SELECT * FROM integration_definitions WHERE slug = $1', [slug]);
  }

  static list(): Promise<IntegrationDefinition[]> {
    return postgresClient.query('SELECT * FROM integration_definitions ORDER BY slug', []);
  }
}

export class RecipeDefinitionModel {
  static findBySlug(slug: string): Promise<RecipeDefinition | null> {
    return postgresClient.queryOne('SELECT * FROM recipe_definitions WHERE slug = $1 AND enabled = TRUE', [slug]);
  }

  /** Includes disabled rows: Use Cases keep inactive recipes disabled until made active. */
  static findBySlugAnyState(slug: string): Promise<RecipeDefinition | null> {
    return postgresClient.queryOne('SELECT * FROM recipe_definitions WHERE slug = $1', [slug]);
  }

  static list(): Promise<RecipeDefinition[]> {
    return postgresClient.query('SELECT * FROM recipe_definitions WHERE enabled = TRUE ORDER BY slug', []);
  }
}

/** Materialize a DB artifact into a caller-owned temporary directory. */
export function materializeStoredFiles(root: string, files: Record<string, StoredFile>): void {
  for (const [relative, stored] of Object.entries(files)) {
    if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..') || relative.includes('\\')) {
      throw new Error(`Refusing unsafe stored file path: ${ relative }`);
    }
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const content = typeof stored === 'string' ? Buffer.from(stored, 'utf8') : Buffer.from(stored.content, 'base64');
    fs.writeFileSync(target, content);
  }
}
