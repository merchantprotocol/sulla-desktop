// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * MarketplaceClient — the agent's view of the Sulla Marketplace.
 *
 * A thin adapter over the same code the Marketplace tab uses:
 *   - HTTP:    main/marketplace/client.ts   (Sulla Cloud workers API)
 *   - install: main/marketplace/install.ts  (download, Ed25519 verify, install/update)
 *   - files:   main/marketplace/MarketplaceFilesInstallService.ts (Files bundles & Apps)
 *   - publish: main/marketplace/publish.ts  (manifest + zip + two-step submit)
 *
 * The agent addresses artifacts as <kind>/<slug>; the API is keyed by
 * template id, so every call resolves (kind, slug) → the newest approved
 * listing first. Browse/info/download work signed-out; publish, unpublish
 * and list_published need a Sulla Cloud session (sign in from the app).
 */

import type { FilesSummary } from '@pkg/main/marketplace/filesBundleTypes';
import {
  fromMarketplaceKind,
  type MarketplaceKind,
  type SearchableKind,
  toMarketplaceKind,
} from './types';

export interface MarketplaceListing {
  id:             string;
  kind:           SearchableKind;
  slug:           string;
  name:           string;
  version:        string;
  description?:   string | null;
  tagline?:       string | null;
  category?:      string | null;
  tags:           string[];
  memoryPack:     boolean;
  author?:        string | null;
  downloads:      number;
  bundleSize?:    number | null;
  updatedAt?:     string;
  filesSummary?:  FilesSummary | null;
  /** Local install of this listing (or an older listing with the same slug), if any. */
  installed?:     { version: string; path: string; templateId: string } | null;
}

export interface SearchOptions {
  query?:    string;
  kind?:     SearchableKind;
  kinds?:    SearchableKind[];
  category?: string;
  limit?:    number;
}

export const SIGN_IN_HINT = 'Sign in to Sulla Cloud in Sulla Desktop (Marketplace tab or My Profile), then retry.';

function requireMarketplaceKind(kind: SearchableKind): MarketplaceKind {
  const mk = toMarketplaceKind(kind);
  if (!mk) throw new Error(`"${ kind }" artifacts aren't distributed through the marketplace.`);

  return mk;
}

async function api() {
  return await import('@pkg/main/marketplace/client');
}

async function installer() {
  return await import('@pkg/main/marketplace/install');
}

export class MarketplaceClient {
  private toListing(row: any, installed: Awaited<ReturnType<typeof listInstalledSafe>>): MarketplaceListing {
    const local = installed.find(a => a.templateId === row.id) ??
      installed.find(a => a.kind === row.kind && a.slug === row.slug) ?? null;

    const tags = Array.isArray(row.tags) ? row.tags : [];
    const filesSummary = (row.filesSummary ?? row.files ?? null) as FilesSummary | null;

    return {
      id:          row.id,
      kind:        fromMarketplaceKind(row.kind),
      slug:        row.slug,
      name:        row.name,
      version:     row.version,
      description: row.description ?? null,
      tagline:     row.tagline ?? null,
      category:    row.category ?? null,
      tags,
      memoryPack:  row.kind === 'skill' && tags.includes('memory-pack'),
      author:      row.author_display ?? null,
      downloads:   Number(row.download_count ?? 0),
      bundleSize:  row.bundle_size ?? null,
      updatedAt:   row.updated_at,
      ...(filesSummary ? { filesSummary } : {}),
      installed:   local ? { version: local.version, path: local.path, templateId: local.templateId } : null,
    };
  }

  async search(opts: SearchOptions): Promise<{ listings: MarketplaceListing[]; total: number }> {
    const { browseTemplates } = await api();
    const page = await browseTemplates({
      kind:     opts.kind ? requireMarketplaceKind(opts.kind) : undefined,
      kinds:    opts.kinds?.map(requireMarketplaceKind),
      q:        opts.query?.trim() || undefined,
      category: opts.category?.trim() || undefined,
      limit:    Math.min(Math.max(opts.limit ?? 25, 1), 100),
    });
    const installed = await listInstalledSafe();

    return { listings: page.templates.map(t => this.toListing(t, installed)), total: page.total };
  }

  /** Newest approved listing for (kind, slug), or null. */
  async resolve(kind: SearchableKind, slug: string): Promise<MarketplaceListing | null> {
    const { findTemplateBySlug } = await api();
    const row = await findTemplateBySlug(requireMarketplaceKind(kind), slug);
    if (!row) return null;

    return this.toListing(row, await listInstalledSafe());
  }

  async info(kind: SearchableKind, slug: string): Promise<{ listing: MarketplaceListing; manifest: Record<string, unknown> }> {
    const listing = await this.resolve(kind, slug);
    if (!listing) throw new Error(notFound(kind, slug));
    const { fetchPublicTemplate } = await api();
    const detail = await fetchPublicTemplate(listing.id);

    return { listing, manifest: detail.manifest ?? {} };
  }

  async install(kind: SearchableKind, slug: string, opts: { overwrite?: boolean } = {}) {
    const listing = await this.resolve(kind, slug);
    if (!listing) throw new Error(notFound(kind, slug));
    const { installTemplate } = await installer();

    return {
      listing,
      result: await installTemplate(listing.id, {
        overwrite: opts.overwrite === true,
        replaces:  listing.installed && listing.installed.templateId !== listing.id ? listing.installed.templateId : undefined,
      }),
    };
  }

  async diffFiles(slug: string) {
    const listing = await this.resolve('files', slug);
    if (!listing) throw new Error(notFound('files', slug));
    const { downloadTemplatePayload, fetchPublicTemplate } = await api();
    const { FilesBundlePolicyConstants } = await import('@pkg/main/marketplace/filesBundleTypes');
    const { MarketplaceFilesInstallService } = await import('@pkg/main/marketplace/MarketplaceFilesInstallService');

    const detail = await fetchPublicTemplate(listing.id);
    const downloaded = await downloadTemplatePayload(
      detail.id,
      FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS.maxCompressedBytes,
    );
    const diff = await new MarketplaceFilesInstallService().diffStandaloneFiles(
      detail,
      downloaded.bytes,
      downloaded.headers,
    );

    return { listing, diff };
  }

  async uninstall(kind: SearchableKind, slug: string, opts: { removeData?: boolean } = {}) {
    const removeData = opts.removeData === true;
    if (kind === 'files') {
      const { MarketplaceFilesInstallService } = await import('@pkg/main/marketplace/MarketplaceFilesInstallService');
      const result = await new MarketplaceFilesInstallService().uninstallStandaloneFiles(slug, { removeData });

      return { kind: 'files' as const, result };
    }
    if (kind === 'package') {
      const { uninstallPackage } = await import('@pkg/main/marketplace/databaseInstaller');
      const result = await uninstallPackage(slug, removeData);

      return { kind: 'package' as const, result };
    }

    throw new Error(`Uninstall is supported for "files" and "package" kinds (got "${ kind }").`);
  }

  /** Download + safely extract the latest listing into a temp dir. Caller must call `cleanup()`. */
  async fetchLatest(kind: SearchableKind, slug: string) {
    const listing = await this.resolve(kind, slug);
    if (!listing) throw new Error(notFound(kind, slug));
    const { fetchAndExtract } = await installer();
    const extracted = await fetchAndExtract(listing.id, undefined, {
      requireSignature: kind === 'files',
    });
    const fs = await import('fs');

    return {
      listing,
      rootPath: extracted.rootPath,
      cleanup:  () => fs.rmSync(extracted.tmpdir, { recursive: true, force: true }),
    };
  }

  async publish(kind: SearchableKind, slug: string, version?: string) {
    if (kind === 'package') {
      throw new Error('Use publishPackage to publish a package.');
    }
    const { publishLocalArtifact } = await import('@pkg/main/marketplace/publish');

    return await publishLocalArtifact({
      kind:      requireMarketplaceKind(kind),
      slug,
      overrides: version ? { version } : undefined,
    });
  }

  /** Every submission the signed-in user authored (all statuses). */
  async mySubmissions() {
    const { listMySubmissions } = await api();
    const rows: Awaited<ReturnType<typeof listMySubmissions>>['templates'] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await listMySubmissions(page, 100);
      rows.push(...res.templates);
      if (rows.length >= res.total || res.templates.length === 0) break;
    }

    return rows;
  }

  async takedown(templateId: string) {
    const { takedownTemplate } = await api();

    return await takedownTemplate(templateId);
  }
}

async function listInstalledSafe() {
  const results: Array<{ templateId: string; kind: MarketplaceKind; slug: string; version: string; path: string }> = [];
  try {
    const artifacts = await (await installer()).listInstalledIncludingAgents();
    results.push(...artifacts);
  } catch {
    // ignore offline/unavailable DB or Files
  }
  try {
    const { listInstalledPackages } = await import('@pkg/main/marketplace/databaseInstaller');
    const packages = await listInstalledPackages();
    for (const pkg of packages) {
      results.push({
        templateId: pkg.templateId ?? (pkg.manifest as any)?.id ?? '',
        kind:       'package',
        slug:       pkg.slug,
        version:    pkg.version,
        path:       `database:installed_packages/${ pkg.slug }`,
      });
    }
  } catch {
    // ignore offline/unavailable DB
  }
  return results;
}

function notFound(kind: SearchableKind, slug: string): string {
  return `No approved marketplace listing for ${ kind }/${ slug }. Try \`sulla marketplace/search '{"query":"${ slug }"}'\`.`;
}

/** True when an error means "not signed in to Sulla Cloud". */
export function isAuthError(err: unknown): boolean {
  return /Not signed in to Sulla Cloud|\b401\b|\b403\b|Invalid or expired access token/i.test(String((err as Error)?.message ?? err));
}

export class MarketplaceClientProvider {
  private instance?: MarketplaceClient;

  resolve(): MarketplaceClient {
    return this.instance ??= new MarketplaceClient();
  }
}

export const marketplaceClientProvider = new MarketplaceClientProvider();

export function getMarketplaceClient(): MarketplaceClient {
  return marketplaceClientProvider.resolve();
}
