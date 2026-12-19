// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';
import type {
  InstalledFilesBundleEntryRecord,
  InstalledFilesBundleRecord,
  StandaloneFilesManifest,
} from '@pkg/main/marketplace/filesBundleTypes';

export type InstalledFilesBundleQueryable = Pick<PoolClient, 'query'>;

export interface InstalledFilesBundleDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
  queryOne<T = any>(text: string, params?: any[]): Promise<T | null>;
  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
}

export interface UpsertInstalledFilesBundleInput {
  slug:         string;
  templateId:   string;
  packageSlug:  string | null;
  version:      string;
  name:         string;
  authorityId:  string;
  collectionId: string;
  targetPath:   string;
  isFilesApp:   boolean;
  manifest:     StandaloneFilesManifest | Record<string, unknown>;
  author:       string | null;
}

export interface UpsertInstalledFilesBundleEntryInput {
  relativePath:       string;
  fileId:             string;
  installedVersionId: string;
  contentSha256:      string;
  seedOnly:           boolean;
  skippedExisting:    boolean;
}

export interface InstalledFilesBundleSnapshot {
  bundle:  InstalledFilesBundleRecord;
  entries: InstalledFilesBundleEntryRecord[];
}

/**
 * Postgres repository for `installed_files_bundles` and
 * `installed_files_bundle_entries` (migration 0206).
 *
 * Every method accepts an optional transactional `PoolClient` so callers can
 * compose Files bundle persistence inside a single Phase 2 transaction
 * alongside package, agent, skill, workflow, function, and recipe updates.
 */
export class InstalledFilesBundleRepository {
  constructor(
    private readonly database: InstalledFilesBundleDatabase = postgresClient,
  ) {}

  async findBySlug(
    slug: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleRecord | null> {
    const sql = `
      SELECT slug, template_id, package_slug, version, name, authority_id,
             collection_id, target_path, is_files_app, manifest, author,
             installed_at, updated_at
        FROM installed_files_bundles
       WHERE slug = $1
    `;
    const row = await this.queryOneRow(sql, [slug], client);

    return row ? this.mapBundleRow(row) : null;
  }

  async findByTargetPath(
    authorityId: string,
    collectionId: string,
    targetPath: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleRecord | null> {
    const sql = `
      SELECT slug, template_id, package_slug, version, name, authority_id,
             collection_id, target_path, is_files_app, manifest, author,
             installed_at, updated_at
        FROM installed_files_bundles
       WHERE authority_id = $1
         AND collection_id = $2
         AND LOWER(target_path) = LOWER($3)
       LIMIT 1
    `;
    const row = await this.queryOneRow(sql, [authorityId, collectionId, targetPath], client);

    return row ? this.mapBundleRow(row) : null;
  }

  async listAll(client?: InstalledFilesBundleQueryable): Promise<InstalledFilesBundleRecord[]> {
    const sql = `
      SELECT slug, template_id, package_slug, version, name, authority_id,
             collection_id, target_path, is_files_app, manifest, author,
             installed_at, updated_at
        FROM installed_files_bundles
       ORDER BY installed_at DESC, slug ASC
    `;
    const rows = await this.queryRows(sql, [], client);

    return rows.map(row => this.mapBundleRow(row));
  }

  async listByPackageSlug(
    packageSlug: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleRecord[]> {
    const sql = `
      SELECT slug, template_id, package_slug, version, name, authority_id,
             collection_id, target_path, is_files_app, manifest, author,
             installed_at, updated_at
        FROM installed_files_bundles
       WHERE package_slug = $1
       ORDER BY slug ASC
    `;
    const rows = await this.queryRows(sql, [packageSlug], client);

    return rows.map(row => this.mapBundleRow(row));
  }

  async listEntries(
    bundleSlug: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleEntryRecord[]> {
    const sql = `
      SELECT bundle_slug, relative_path, file_id, installed_version_id,
             content_sha256, seed_only, skipped_existing, updated_at
        FROM installed_files_bundle_entries
       WHERE bundle_slug = $1
       ORDER BY relative_path ASC
    `;
    const rows = await this.queryRows(sql, [bundleSlug], client);

    return rows.map(row => this.mapEntryRow(row));
  }

  async captureSnapshot(
    slug: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleSnapshot | null> {
    const bundle = await this.findBySlug(slug, client);
    if (!bundle) return null;
    const entries = await this.listEntries(slug, client);

    return { bundle, entries };
  }

  async upsertBundle(
    input: UpsertInstalledFilesBundleInput,
    client?: InstalledFilesBundleQueryable,
  ): Promise<InstalledFilesBundleRecord> {
    const sql = `
      INSERT INTO installed_files_bundles (
        slug, template_id, package_slug, version, name,
        authority_id, collection_id, target_path, is_files_app,
        manifest, author, installed_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, now(), now())
      ON CONFLICT (slug) DO UPDATE SET
        template_id   = EXCLUDED.template_id,
        package_slug  = EXCLUDED.package_slug,
        version       = EXCLUDED.version,
        name          = EXCLUDED.name,
        authority_id  = EXCLUDED.authority_id,
        collection_id = EXCLUDED.collection_id,
        target_path   = EXCLUDED.target_path,
        is_files_app  = EXCLUDED.is_files_app,
        manifest      = EXCLUDED.manifest,
        author        = EXCLUDED.author,
        updated_at    = now()
      RETURNING slug, template_id, package_slug, version, name, authority_id,
                collection_id, target_path, is_files_app, manifest, author,
                installed_at, updated_at
    `;
    const params = [
      input.slug,
      input.templateId,
      input.packageSlug,
      input.version,
      input.name,
      input.authorityId,
      input.collectionId,
      input.targetPath,
      input.isFilesApp,
      JSON.stringify(input.manifest),
      input.author,
    ];
    const row = await this.queryOneRow(sql, params, client);
    if (!row) throw new Error(`Failed to persist installed_files_bundles row for "${ input.slug }"`);

    return this.mapBundleRow(row);
  }

  async replaceEntries(
    bundleSlug: string,
    entries: readonly UpsertInstalledFilesBundleEntryInput[],
    client: InstalledFilesBundleQueryable,
  ): Promise<void> {
    await client.query(
      'DELETE FROM installed_files_bundle_entries WHERE bundle_slug = $1',
      [bundleSlug],
    );

    const insertSql = `
      INSERT INTO installed_files_bundle_entries (
        bundle_slug, relative_path, file_id, installed_version_id,
        content_sha256, seed_only, skipped_existing, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, now())
    `;

    for (const entry of entries) {
      await client.query(insertSql, [
        bundleSlug,
        entry.relativePath,
        entry.fileId,
        entry.installedVersionId,
        entry.contentSha256,
        entry.seedOnly,
        entry.skippedExisting,
      ]);
    }
  }

  async deleteBySlug(
    slug: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<boolean> {
    const sql = 'DELETE FROM installed_files_bundles WHERE slug = $1 RETURNING slug';
    const row = await this.queryOneRow(sql, [slug], client);

    return row !== null;
  }

  /**
   * Restores a previously captured bundle + entries snapshot inside a
   * transaction (used by Phase 3 update compensation on post-commit failure).
   */
  async restoreSnapshot(
    snapshot: InstalledFilesBundleSnapshot,
    client: InstalledFilesBundleQueryable,
  ): Promise<void> {
    const { bundle, entries } = snapshot;
    await client.query(`
      INSERT INTO installed_files_bundles (
        slug, template_id, package_slug, version, name,
        authority_id, collection_id, target_path, is_files_app,
        manifest, author, installed_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::timestamptz, $13::timestamptz)
      ON CONFLICT (slug) DO UPDATE SET
        template_id   = EXCLUDED.template_id,
        package_slug  = EXCLUDED.package_slug,
        version       = EXCLUDED.version,
        name          = EXCLUDED.name,
        authority_id  = EXCLUDED.authority_id,
        collection_id = EXCLUDED.collection_id,
        target_path   = EXCLUDED.target_path,
        is_files_app  = EXCLUDED.is_files_app,
        manifest      = EXCLUDED.manifest,
        author        = EXCLUDED.author,
        installed_at  = EXCLUDED.installed_at,
        updated_at    = EXCLUDED.updated_at
    `, [
      bundle.slug,
      bundle.templateId,
      bundle.packageSlug,
      bundle.version,
      bundle.name,
      bundle.authorityId,
      bundle.collectionId,
      bundle.targetPath,
      bundle.isFilesApp,
      JSON.stringify(bundle.manifest),
      bundle.author,
      bundle.installedAt,
      bundle.updatedAt,
    ]);

    await client.query(
      'DELETE FROM installed_files_bundle_entries WHERE bundle_slug = $1',
      [bundle.slug],
    );

    const insertEntrySql = `
      INSERT INTO installed_files_bundle_entries (
        bundle_slug, relative_path, file_id, installed_version_id,
        content_sha256, seed_only, skipped_existing, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
    `;

    for (const entry of entries) {
      await client.query(insertEntrySql, [
        bundle.slug,
        entry.relativePath,
        entry.fileId,
        entry.installedVersionId,
        entry.contentSha256,
        entry.seedOnly,
        entry.skippedExisting,
        entry.updatedAt,
      ]);
    }
  }

  private async queryRows(
    sql: string,
    params: unknown[],
    client?: InstalledFilesBundleQueryable,
  ): Promise<any[]> {
    if (client) {
      const result = await client.query(sql, params);

      return result.rows;
    }

    return this.database.query(sql, params);
  }

  private async queryOneRow(
    sql: string,
    params: unknown[],
    client?: InstalledFilesBundleQueryable,
  ): Promise<any | null> {
    if (client) {
      const result = await client.query(sql, params);

      return result.rows[0] ?? null;
    }

    return this.database.queryOne(sql, params);
  }

  private mapBundleRow(row: any): InstalledFilesBundleRecord {
    return {
      slug:         String(row.slug),
      templateId:   String(row.template_id),
      packageSlug:  row.package_slug == null ? null : String(row.package_slug),
      version:      String(row.version),
      name:         String(row.name),
      authorityId:  String(row.authority_id),
      collectionId: String(row.collection_id),
      targetPath:   String(row.target_path),
      isFilesApp:   row.is_files_app === true,
      manifest:     this.parseManifest(row.manifest),
      author:       row.author == null ? null : String(row.author),
      installedAt:  this.toIsoString(row.installed_at),
      updatedAt:    this.toIsoString(row.updated_at),
    };
  }

  private mapEntryRow(row: any): InstalledFilesBundleEntryRecord {
    return {
      bundleSlug:         String(row.bundle_slug),
      relativePath:       String(row.relative_path),
      fileId:             String(row.file_id),
      installedVersionId: String(row.installed_version_id),
      contentSha256:      String(row.content_sha256),
      seedOnly:           row.seed_only === true,
      skippedExisting:    row.skipped_existing === true,
      updatedAt:          this.toIsoString(row.updated_at),
    };
  }

  private parseManifest(value: unknown): StandaloneFilesManifest | Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as StandaloneFilesManifest | Record<string, unknown>;
    }
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as StandaloneFilesManifest | Record<string, unknown>;
        }
      } catch {
        // Fall through to empty object.
      }
    }

    return {};
  }

  private toIsoString(value: unknown): string {
    if (value instanceof Date) return value.toISOString();

    return typeof value === 'string' ? value : new Date().toISOString();
  }
}
