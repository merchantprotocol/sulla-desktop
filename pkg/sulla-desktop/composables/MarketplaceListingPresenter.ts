// SPDX-License-Identifier: GPL-2.0-or-later
import type { MarketplaceBrowseRow } from '@pkg/typings/electron-ipc';

import { marketplaceKindInfo, marketplaceKindLabel } from './marketplaceKinds';

export interface MarketplaceListingPresentation {
  image:      string;
  video:      boolean;
  videoUrl:   string;
  duration:   string;
  price:      string;
  topic:      string;
  apps:       string[];
  draftsOnly: boolean;
  kindLabel:  string;
  kindColor:  string;
  iconName:   string;
  isFilesApp: boolean;
}

export interface NormalizedFilesSummary {
  targetPath: string;
  fileCount:  number | null;
  seedOnly:   string[];
  isFilesApp: boolean;
  appEntry:   string;
}

/** Formats listing fields once for all marketplace result surfaces. */
export class MarketplaceListingPresenter {
  private static readonly ICON_NAMES: Readonly<Record<string, string>> = {
    agent:       'agent',
    routine:     'workflow',
    workflow:    'workflow',
    skill:       'skill',
    function:    'function',
    integration: 'integration',
    recipe:      'recipe',
    files:       'files',
  };

  present(row: MarketplaceBrowseRow): MarketplaceListingPresentation {
    const video = Boolean(row.video_url || row.hero_media?.type === 'video');
    const image = video
      ? row.poster_url || row.hero_media?.poster || ''
      : row.photos?.[0] || row.poster_url || row.hero_media?.poster || row.hero_media?.url || '';
    const kindInfo = marketplaceKindInfo(row.kind);

    return {
      image,
      video,
      videoUrl:   row.video_url || '',
      duration:   typeof row.video_duration_seconds === 'number' ? this.duration(row.video_duration_seconds) : '',
      price:      this.price(row),
      topic:      row.topic || row.category || 'Uncategorized',
      apps:       row.requires_apps ?? [],
      draftsOnly: row.approval_mode === 'drafts_only',
      kindLabel:  row.kind_label || marketplaceKindLabel(row.kind),
      kindColor:  kindInfo?.color ?? '',
      iconName:   MarketplaceListingPresenter.iconForKind(row.kind),
      isFilesApp: MarketplaceListingPresenter.isFilesApp(row),
    };
  }

  static iconForKind(kind: unknown): string {
    if (typeof kind !== 'string') return 'box';

    return MarketplaceListingPresenter.ICON_NAMES[kind] ?? 'box';
  }

  static isFilesApp(row?: Record<string, unknown> | MarketplaceBrowseRow | null, manifest?: Record<string, unknown> | null): boolean {
    const summary = MarketplaceListingPresenter.extractFilesSummary(row, manifest);

    return Boolean(summary?.isFilesApp);
  }

  static extractFilesSummary(
    row?: Record<string, unknown> | MarketplaceBrowseRow | null,
    manifest?: Record<string, unknown> | null,
  ): NormalizedFilesSummary | null {
    const m = MarketplaceListingPresenter.asRecord(manifest);
    const r = MarketplaceListingPresenter.asRecord(row);
    const rSummary = MarketplaceListingPresenter.asRecord(r.summary);
    const candidates = [
      MarketplaceListingPresenter.asRecord(m.filesSummary),
      MarketplaceListingPresenter.asRecord(m.files),
      MarketplaceListingPresenter.asRecord(r.filesSummary),
      MarketplaceListingPresenter.asRecord(r.files),
      MarketplaceListingPresenter.asRecord(rSummary.filesSummary),
      MarketplaceListingPresenter.asRecord(rSummary.files),
      rSummary,
      r,
    ].filter(obj => Object.keys(obj).length > 0);

    const hasExplicitSummary = [
      m.filesSummary,
      m.files,
      r.filesSummary,
      r.files,
      rSummary.filesSummary,
      rSummary.files,
    ].some(val => Boolean(val && typeof val === 'object' && !Array.isArray(val)));
    const isFilesKind = r.kind === 'files' || String(m.kind ?? '').toLowerCase() === 'files';

    const targetPath = MarketplaceListingPresenter.pickTargetPath(candidates);
    const slugPrefixes = MarketplaceListingPresenter.collectSlugPrefixes(candidates, m, targetPath);
    const fileCount = MarketplaceListingPresenter.pickFileCount(candidates, m, hasExplicitSummary || isFilesKind);
    const seedOnly = MarketplaceListingPresenter.pickSeedOnly(candidates, m, hasExplicitSummary || isFilesKind, slugPrefixes);
    const isFilesApp = candidates.some(c => c.hasAppManifest === true || c.isFilesApp === true);
    const appEntry = MarketplaceListingPresenter.pickAppEntry(candidates);

    if (!hasExplicitSummary && !isFilesKind && !targetPath && fileCount === null && seedOnly.length === 0 && !isFilesApp && !appEntry) {
      return null;
    }

    return {
      targetPath,
      fileCount,
      seedOnly,
      isFilesApp,
      appEntry,
    };
  }

  private static asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  }

  private static nonEmptyString(value: unknown): string {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  private static pickTargetPath(candidates: Record<string, unknown>[]): string {
    for (const c of candidates) {
      const direct = MarketplaceListingPresenter.nonEmptyString(c.targetPath);
      if (direct) return direct;
      const root = MarketplaceListingPresenter.nonEmptyString(c.targetRoot);
      const slug = MarketplaceListingPresenter.nonEmptyString(c.targetSlug);
      if (root && slug) return `${ root }/${ slug }`;
    }

    return '';
  }

  private static pickFileCount(
    candidates: Record<string, unknown>[],
    manifest: Record<string, unknown>,
    allowBundleFallback: boolean,
  ): number | null {
    for (const c of candidates) {
      if (typeof c.fileCount === 'number' && Number.isFinite(c.fileCount) && c.fileCount >= 0) {
        return c.fileCount;
      }
    }
    if (allowBundleFallback) {
      const bundle = MarketplaceListingPresenter.asRecord(manifest.bundle);
      if (Array.isArray(bundle.files) && bundle.files.length > 0) {
        return bundle.files.length;
      }
    }

    return null;
  }

  private static collectSlugPrefixes(
    candidates: Record<string, unknown>[],
    manifest: Record<string, unknown>,
    targetPath: string,
  ): string[] {
    const prefixes = new Set<string>();
    const metadata = MarketplaceListingPresenter.asRecord(manifest.metadata);
    const metaSlug = MarketplaceListingPresenter.nonEmptyString(metadata.slug);
    if (metaSlug) prefixes.add(`${ metaSlug }/`);

    for (const c of candidates) {
      const targetSlug = MarketplaceListingPresenter.nonEmptyString(c.targetSlug);
      if (targetSlug) prefixes.add(`${ targetSlug }/`);
      const slug = MarketplaceListingPresenter.nonEmptyString(c.slug);
      if (slug) prefixes.add(`${ slug }/`);
    }

    const parts = targetPath.split('/').filter(Boolean);
    if (parts.length >= 2) {
      prefixes.add(`${ parts[parts.length - 1] }/`);
    }

    return [...prefixes];
  }

  private static normalizeSeedOnlyPath(rawPath: string, slugPrefixes: readonly string[]): string {
    let clean = rawPath.trim().replace(/^\.?\//, '');
    for (const prefix of slugPrefixes) {
      if (clean.startsWith(prefix)) {
        clean = clean.slice(prefix.length);
        break;
      }
    }

    return clean;
  }

  private static pickSeedOnly(
    candidates: Record<string, unknown>[],
    manifest: Record<string, unknown>,
    allowBundleFallback: boolean,
    slugPrefixes: readonly string[] = [],
  ): string[] {
    const paths = new Set<string>();
    for (const c of candidates) {
      if (Array.isArray(c.seedOnly)) {
        for (const entry of c.seedOnly) {
          const clean = MarketplaceListingPresenter.nonEmptyString(entry);
          if (clean) paths.add(MarketplaceListingPresenter.normalizeSeedOnlyPath(clean, slugPrefixes));
        }
      }
    }
    if (allowBundleFallback) {
      const bundle = MarketplaceListingPresenter.asRecord(manifest.bundle);
      if (Array.isArray(bundle.files)) {
        for (const file of bundle.files) {
          const rec = MarketplaceListingPresenter.asRecord(file);
          const filePath = MarketplaceListingPresenter.nonEmptyString(rec.path);
          if (rec.seedOnly === true && filePath) {
            paths.add(MarketplaceListingPresenter.normalizeSeedOnlyPath(filePath, slugPrefixes));
          }
        }
      }
    }

    return [...paths];
  }

  private static pickAppEntry(candidates: Record<string, unknown>[]): string {
    for (const c of candidates) {
      const app = MarketplaceListingPresenter.asRecord(c.app);
      const entry = MarketplaceListingPresenter.nonEmptyString(app.entry) || MarketplaceListingPresenter.nonEmptyString(c.appEntry);
      if (entry) return entry;
    }

    return '';
  }

  private duration(seconds: number): string {
    const total = Math.floor(seconds);
    return `${ Math.floor(total / 60) }:${ String(total % 60).padStart(2, '0') }`;
  }

  private price(row: MarketplaceBrowseRow): string {
    if (row.price_cents === 0) return 'Free';
    if (typeof row.price_cents !== 'number' || row.price_cents < 0) return '';
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: row.currency || 'USD' }).format(row.price_cents / 100);
    } catch {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(row.price_cents / 100);
    }
  }
}
