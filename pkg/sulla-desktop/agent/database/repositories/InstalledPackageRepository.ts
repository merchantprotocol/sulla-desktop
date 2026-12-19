// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';

export type InstalledPackageQueryable = Pick<PoolClient, 'query'>;

export interface InstalledPackageDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

export type InstalledPackageItemKind =
  | 'agent'
  | 'skill'
  | 'routine'
  | 'function'
  | 'integration'
  | 'recipe'
  | 'files';

export interface InstalledPackageSnapshotRow {
  slug:          string;
  template_id:   string;
  version:       string;
  name:          string;
  title:         string;
  icon:          string;
  manifest:      Record<string, unknown>;
  installed_at?: string;
}

export interface InstalledPackageSnapshotItem {
  kind:                  InstalledPackageItemKind;
  item_slug:             string;
  installed_template_id: string;
}

export interface PreviousPackageSnapshot {
  pkg:   InstalledPackageSnapshotRow;
  items: InstalledPackageSnapshotItem[];
}

export interface UpsertInstalledPackageInput {
  slug:       string;
  templateId: string;
  version:    string;
  name:       string;
  title:      string;
  icon:       string;
  manifest:   Record<string, unknown>;
}

export interface InstalledPackageRowWithItems {
  slug:         string;
  template_id?: string | null;
  version:      string;
  name:         string;
  title:        string;
  icon:         string;
  installed_at: Date | string;
  manifest:     Record<string, unknown>;
  items?:       Array<{ kind: InstalledPackageItemKind; slug: string }>;
}

/**
 * Postgres repository for `installed_packages` and `installed_package_items`.
 *
 * Keeps package snapshot capture, upsert, item replacement, Phase 3 snapshot
 * restoration, and package listing SQL inside a single-responsibility
 * repository class.
 */
export class InstalledPackageRepository {
  constructor(
    private readonly database: InstalledPackageDatabase = postgresClient,
  ) {}

  async findBySlugOrTemplate(
    slug: string,
    templateId: string,
    client: InstalledPackageQueryable,
  ): Promise<InstalledPackageSnapshotRow | null> {
    const result = await client.query(
      'SELECT slug, template_id, version, name, title, icon, manifest, installed_at FROM installed_packages WHERE slug = $1 OR template_id = $2',
      [slug, templateId],
    );
    const row = result.rows[0];
    if (!row) return null;

    return {
      slug:         String(row.slug),
      template_id:  String(row.template_id),
      version:      String(row.version),
      name:         String(row.name),
      title:        String(row.title),
      icon:         String(row.icon ?? ''),
      manifest:     this.asObject(row.manifest),
      installed_at: row.installed_at instanceof Date
        ? row.installed_at.toISOString()
        : typeof row.installed_at === 'string'
          ? row.installed_at
          : undefined,
    };
  }

  async captureSnapshotForExisting(
    existingRow: InstalledPackageSnapshotRow,
    client: InstalledPackageQueryable,
  ): Promise<PreviousPackageSnapshot> {
    const prevItemsRes = await client.query(
      'SELECT kind, item_slug, installed_template_id FROM installed_package_items WHERE package_slug = $1',
      [existingRow.slug],
    );

    return {
      pkg:   existingRow,
      items: (prevItemsRes.rows ?? []).map((row: any) => ({
        kind:                  row.kind as InstalledPackageItemKind,
        item_slug:             String(row.item_slug),
        installed_template_id: String(row.installed_template_id),
      })),
    };
  }

  async upsertPackage(
    input: UpsertInstalledPackageInput,
    client: InstalledPackageQueryable,
  ): Promise<void> {
    await client.query(`
      INSERT INTO installed_packages (slug, template_id, version, name, title, icon, manifest)
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
      ON CONFLICT (slug) DO UPDATE SET
        template_id = EXCLUDED.template_id,
        version     = EXCLUDED.version,
        name        = EXCLUDED.name,
        title       = EXCLUDED.title,
        icon        = EXCLUDED.icon,
        manifest    = EXCLUDED.manifest
    `, [
      input.slug,
      input.templateId,
      input.version,
      input.name,
      input.title,
      input.icon,
      JSON.stringify(input.manifest),
    ]);
  }

  async replaceItems(
    packageSlug: string,
    items: readonly { kind: InstalledPackageItemKind; slug: string }[],
    templateId: string,
    clearExisting: boolean,
    client: InstalledPackageQueryable,
  ): Promise<void> {
    if (clearExisting) {
      await client.query('DELETE FROM installed_package_items WHERE package_slug = $1', [packageSlug]);
    }

    for (const item of items) {
      await client.query(
        `INSERT INTO installed_package_items (package_slug, kind, item_slug, installed_template_id)
         VALUES ($1, $2, $3, $4)`,
        [packageSlug, item.kind, item.slug, templateId],
      );
    }
  }

  async restoreSnapshot(
    snapshot: PreviousPackageSnapshot,
    client: InstalledPackageQueryable,
  ): Promise<void> {
    const { pkg, items } = snapshot;
    await this.upsertPackage({
      slug:       pkg.slug,
      templateId: pkg.template_id,
      version:    pkg.version,
      name:       pkg.name,
      title:      pkg.title,
      icon:       pkg.icon,
      manifest:   pkg.manifest,
    }, client);

    await client.query('DELETE FROM installed_package_items WHERE package_slug = $1', [pkg.slug]);
    for (const item of items) {
      await client.query(
        `INSERT INTO installed_package_items (package_slug, kind, item_slug, installed_template_id)
         VALUES ($1, $2, $3, $4)`,
        [pkg.slug, item.kind, item.item_slug, item.installed_template_id],
      );
    }
  }

  async deletePackage(slug: string, client: InstalledPackageQueryable): Promise<void> {
    await client.query('DELETE FROM installed_packages WHERE slug = $1', [slug]);
  }

  async deleteFilesBundleRow(
    slug: string,
    packageSlug: string | null,
    client: InstalledPackageQueryable,
  ): Promise<boolean> {
    const result = await client.query(
      'DELETE FROM installed_files_bundles WHERE slug = $1 AND ($2::text IS NULL OR package_slug = $2) RETURNING slug',
      [slug, packageSlug],
    );

    return (result.rowCount ?? 0) > 0;
  }

  async listInstalledPackages(): Promise<InstalledPackageRowWithItems[]> {
    return this.database.query<InstalledPackageRowWithItems>(`
      SELECT p.*,
             COALESCE(
               jsonb_agg(jsonb_build_object('kind', i.kind, 'slug', i.item_slug) ORDER BY i.kind, i.item_slug)
               FILTER (WHERE i.item_slug IS NOT NULL),
               '[]'::jsonb
             ) AS items
        FROM installed_packages p
        LEFT JOIN installed_package_items i ON i.package_slug = p.slug
       GROUP BY p.slug
       ORDER BY p.installed_at DESC
    `);
  }

  private asObject(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  }
}
