// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import path from 'node:path';

import * as yauzl from 'yauzl';

import {
  InstalledFilesBundleRepository,
  type InstalledFilesBundleQueryable,
  type InstalledFilesBundleSnapshot,
  type UpsertInstalledFilesBundleEntryInput,
} from '@pkg/agent/database/repositories/InstalledFilesBundleRepository';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';
import { FilesAppGrantStore } from '@pkg/main/filesApp/FilesAppGrantStore';
import { FilesAppManifestParser } from '@pkg/main/filesApp/FilesAppManifestParser';
import { getSullaFilesClient, type FilesRequestOptions, type SullaFilesClient } from '@pkg/main/sullaFilesClient';
import paths from '@pkg/utils/paths';
import Logging from '@pkg/utils/logging';

import {
  FilesBundlePolicyConstants,
  type FilesBundleManifestFile,
  type FilesInstallOptions,
  type FilesSummary,
  type FilesTargetRoot,
  type FilesUninstallOptions,
  type InstalledFilesBundleEntryRecord,
  type InstalledFilesBundleRecord,
  type PackageBundleMode,
  type PackageFilesContentItem,
  type PackageFilesInlineEntry,
  type StandaloneFilesManifest,
} from './filesBundleTypes';
import { getMarketplaceKeyedLockManager, KeyedLockManager } from './KeyedLockManager';
import {
  MarketplaceSignatureVerifier,
  type MarketplaceDownloadHeaders,
  type MarketplaceSignatureManifest,
} from './signature';
import type { MarketplaceTemplateDetail } from './client';

const console = Logging.background;

/**
 * Trust-boundary narrow interface: the installer may ONLY revoke grants.
 * It is structurally incapable of calling `grant()` or `deny()` (MF-8).
 */
export type FilesAppGrantRevoker = Pick<FilesAppGrantStore, 'revoke'>;

export interface SullaFilesInstallClientPort {
  request(endpoint: string, init?: RequestInit, options?: FilesRequestOptions): Promise<Response>;
  json<T>(endpoint: string, init?: RequestInit, options?: FilesRequestOptions): Promise<T>;
  currentAuthorityId(): Promise<string>;
}

export interface ValidatedBundleFile {
  relativePath: string;
  content:      Buffer;
  size:         number;
  sha256:       string;
  mime:         string;
  seedOnly:     boolean;
}

export interface PreparedFilesBundle {
  slug:           string;
  name:           string;
  version:        string;
  targetRoot:     FilesTargetRoot;
  targetSlug:     string;
  targetPath:     string;
  isFilesApp:     boolean;
  appManifestSha: string | null;
  manifest:       StandaloneFilesManifest | Record<string, unknown>;
  files:          ValidatedBundleFile[];
}

export type RollbackJournalEntry =
  | { kind: 'folder_created'; collectionId: string; path: string }
  | { kind: 'file_created'; collectionId: string; fileId: string; path: string; versionId: string }
  | { kind: 'file_updated'; collectionId: string; fileId: string; path: string; previousVersionId: string; newVersionId: string }
  | { kind: 'file_deleted'; collectionId: string; fileId: string; path: string; previousVersionId: string };

/** Mutable per-install journal recording Sulla Files mutations for compensating rollback. */
export class RollbackJournal {
  private readonly items: RollbackJournalEntry[] = [];

  record(entry: RollbackJournalEntry): void {
    this.items.push(entry);
  }

  entries(): readonly RollbackJournalEntry[] {
    return this.items;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  size(): number {
    return this.items.length;
  }
}

export interface StagedFilesBundleInstall {
  prepared:         PreparedFilesBundle;
  templateId:       string;
  packageSlug:      string | null;
  author:           string | null;
  authorityId:      string;
  collectionId:     string;
  isUpdate:         boolean;
  previousSnapshot: InstalledFilesBundleSnapshot | null;
  writtenEntries:   UpsertInstalledFilesBundleEntryInput[];
  warnings:         string[];
}

export interface StandaloneFilesInstallResult {
  slug:             string;
  version:          string;
  targetPath:       string;
  authorityId:      string;
  collectionId:     string;
  isFilesApp:       boolean;
  updated:          boolean;
  previousVersion?: string;
  filesWritten:     number;
  seedOnlySkipped:  number;
  removedStale:     number;
  warnings:         string[];
}

export interface FilesBundleUninstallResult {
  slug:           string;
  targetPath:     string;
  removedPaths:   string[];
  preservedPaths: string[];
  grantRevoked:   boolean;
}

export interface FilesBundleDiffResult {
  slug:              string;
  targetPath:        string;
  installedVersion:  string | null;
  remoteVersion:     string;
  added:             string[];
  removed:           string[];
  changed:           string[];
  unchanged:         string[];
  seedOnlyPreserved: string[];
  localConflicts:    string[];
}

interface LiveFilesRow {
  id:                 string;
  path:               string;
  currentVersionId:   string;
  size?:              number;
  mime?:              string;
  deletedAt?:         string | null;
}

interface TrashItemRow {
  kind?:             string;
  id?:               string;
  path?:             string;
  revision?:         string;
  currentTombstone?: Record<string, unknown>;
}

type PlannedAction =
  | { kind: 'skip_seedOnly'; file: ValidatedBundleFile; live: LiveFilesRow; tracked?: InstalledFilesBundleEntryRecord }
  | { kind: 'create_seedOnly'; file: ValidatedBundleFile }
  | { kind: 'create'; file: ValidatedBundleFile }
  | { kind: 'keep_unchanged'; file: ValidatedBundleFile; live: LiveFilesRow }
  | { kind: 'update'; file: ValidatedBundleFile; live: LiveFilesRow }
  | { kind: 'delete_removed'; tracked: InstalledFilesBundleEntryRecord; live: LiveFilesRow };

interface BundleInstallPlan {
  prepared:         PreparedFilesBundle;
  isUpdate:         boolean;
  previousSnapshot: InstalledFilesBundleSnapshot | null;
  existingFolders:  Set<string>;
  actions:          PlannedAction[];
  warnings:         string[];
}

export interface NormalizedPackageFilesItem {
  slug:          string;
  version?:      string;
  bundleMode:    PackageBundleMode;
  targetRoot:    FilesTargetRoot;
  targetSlug:    string;
  targetPath:    string;
  filesSummary:  Partial<FilesSummary>;
  zipPrefix?:    string;
  declaredFiles: FilesBundleManifestFile[] | null;
  inlineFiles:   PackageFilesInlineEntry[] | null;
  manifest:      Record<string, unknown>;
}

const CONTROL_OR_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/;
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const PERCENT_TRAVERSAL_RE = /%(?:2e|2f|5c|00)/i;
const ZIP64_EXTRA_FIELD_ID = 0x0001;
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const ZIP_GP_ENCRYPTED = 0x0001;
const ZIP_GP_STRONG_ENCRYPTED = 0x0040;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm':  'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml':  'application/yaml; charset=utf-8',
  '.md':   'text/markdown; charset=utf-8',
  '.txt':  'text/plain; charset=utf-8',
  '.csv':  'text/csv; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif':  'image/gif',
  '.ico':  'image/x-icon',
  '.pdf':  'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
});

/** Resolves the Desktop FilesAppGrantStore file (`<userData>/files-app-grants.json`). */
export class DefaultFilesAppGrantStoreFactory {
  create(): FilesAppGrantRevoker | null {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const electron = require('electron') as { app?: { getPath?: (name: string) => string } };
      const userData = electron?.app?.getPath?.('userData');
      if (userData) {
        return new FilesAppGrantStore(path.join(userData, 'files-app-grants.json'));
      }
    } catch {
      // Headless or non-Electron context; fall back to paths.appHome.
    }

    const fallbackDir = process.env.SULLA_USER_DATA_DIR?.trim() || paths.appHome;
    if (fallbackDir) {
      return new FilesAppGrantStore(path.join(fallbackDir, 'files-app-grants.json'));
    }

    return null;
  }
}

/**
 * Defense-in-depth validator and in-memory extractor for standalone `files`
 * zips, zip-backed package `files` items, and inline package `files` items
 * (CD-1, CD-4, MF-5).
 */
export class FilesBundlePayloadValidator {
  private static readonly ALLOWED_PACKAGE_ROOT_FILES: readonly string[] = Object.freeze([
    'package.json',
    'README.md',
  ]);

  constructor(
    private readonly manifestParser: FilesAppManifestParser = new FilesAppManifestParser(),
  ) {}

  static resolveDeclaredSize(
    entry: { size?: unknown; sizeBytes?: unknown },
    label: string,
  ): number | undefined {
    const hasSize = typeof entry.size === 'number';
    const hasSizeBytes = typeof entry.sizeBytes === 'number';
    if (hasSize && hasSizeBytes && entry.size !== entry.sizeBytes) {
      throw new Error(
        `${ label } has conflicting size (${ entry.size }) and sizeBytes (${ entry.sizeBytes }).`,
      );
    }
    if (hasSizeBytes) return entry.sizeBytes as number;
    if (hasSize) return entry.size as number;

    return undefined;
  }

  /**
   * Normalizes a package `kind: 'files'` content item across both Desktop
   * top-level schema and Cloud `item.manifest`-nested schema (plus optional
   * package-root `bundleMode` fallback), rejecting any contradictions when
   * fields are provided in multiple locations.
   */
  static normalizePackageFilesItem(
    rawItem: PackageFilesContentItem | Record<string, unknown>,
    packageBundleMode?: PackageBundleMode,
  ): NormalizedPackageFilesItem {
    const item = (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem))
      ? rawItem as Record<string, unknown>
      : {};
    const slug = typeof item.slug === 'string' ? item.slug.trim() : '';
    if (!FilesBundlePolicyConstants.isValidSlug(slug)) {
      throw new Error(`Package files item has invalid slug "${ String(item.slug ?? '') }".`);
    }

    const manifestObj = (item.manifest && typeof item.manifest === 'object' && !Array.isArray(item.manifest))
      ? item.manifest as Record<string, unknown>
      : {};

    const topMode = typeof item.bundleMode === 'string' ? item.bundleMode.trim() : undefined;
    const manifestMode = typeof manifestObj.bundleMode === 'string' ? manifestObj.bundleMode.trim() : undefined;
    if (topMode !== undefined && manifestMode !== undefined && topMode !== manifestMode) {
      throw new Error(
        `Package files item "${ slug }" has conflicting bundleMode ("${ topMode }") and manifest.bundleMode ("${ manifestMode }").`,
      );
    }
    const resolvedMode = topMode ?? manifestMode ?? packageBundleMode;
    if (resolvedMode !== 'zip' && resolvedMode !== 'inline') {
      throw new Error(`Package files item "${ slug }" has invalid bundleMode "${ String(resolvedMode ?? '') }".`);
    }
    if (packageBundleMode !== undefined && resolvedMode !== packageBundleMode) {
      throw new Error(
        `Package files item "${ slug }" bundleMode "${ resolvedMode }" does not match package bundleMode "${ packageBundleMode }".`,
      );
    }
    if (resolvedMode === 'zip' && item.inlineFiles !== undefined) {
      throw new Error(`Package files item "${ slug }" must not provide inlineFiles when bundleMode is "zip".`);
    }

    const topSummary = FilesBundlePayloadValidator.asRecordOrNull(item.filesSummary);
    const manifestSummary = FilesBundlePayloadValidator.asRecordOrNull(manifestObj.filesSummary);
    const filesSummary = FilesBundlePayloadValidator.mergeFilesSummaries(slug, topSummary, manifestSummary);

    const targetPath = FilesBundlePayloadValidator.pickConsistentString(
      slug,
      'targetPath',
      [item.targetPath, manifestObj.targetPath, filesSummary.targetPath],
    );
    const targetRootRaw = FilesBundlePayloadValidator.pickConsistentString(
      slug,
      'targetRoot',
      [item.targetRoot, manifestObj.targetRoot, filesSummary.targetRoot],
    );
    const targetSlugRaw = FilesBundlePayloadValidator.pickConsistentString(
      slug,
      'targetSlug',
      [item.targetSlug, manifestObj.targetSlug, filesSummary.targetSlug],
    );

    const resolvedTargetPath = targetPath ?? (targetRootRaw && targetSlugRaw ? `${ targetRootRaw }/${ targetSlugRaw }` : '');
    if (!resolvedTargetPath || !FilesBundlePolicyConstants.isValidTargetPath(resolvedTargetPath)) {
      throw new Error(
        `Package files item "${ slug }" has invalid targetPath "${ String(resolvedTargetPath) }". Must match ^(Dashboards|Templates|Documents)/<kebab-slug> (1-64 chars).`,
      );
    }
    const parsedTarget = FilesBundlePolicyConstants.parseTargetPath(resolvedTargetPath)!;
    if (targetRootRaw && targetRootRaw !== parsedTarget.targetRoot) {
      throw new Error(
        `Package files item "${ slug }" targetRoot "${ targetRootRaw }" does not match targetPath "${ resolvedTargetPath }".`,
      );
    }
    if (targetSlugRaw && targetSlugRaw !== parsedTarget.targetSlug) {
      throw new Error(
        `Package files item "${ slug }" targetSlug "${ targetSlugRaw }" does not match targetPath "${ resolvedTargetPath }".`,
      );
    }

    const normalizePrefix = (value: string) => (value.endsWith('/') ? value : `${ value }/`);
    const rawPrefixes = [item.zipPrefix, item.bundlePrefix, manifestObj.zipPrefix, manifestObj.bundlePrefix]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map(v => normalizePrefix(v.trim()));
    const distinctPrefixes = [...new Set(rawPrefixes)];
    if (distinctPrefixes.length > 1) {
      throw new Error(
        `Package files item "${ slug }" has conflicting zip/bundle prefixes: ${ distinctPrefixes.map(p => `"${ p }"`).join(' vs ') }.`,
      );
    }

    const canonicalPrefix = FilesBundlePolicyConstants.packageFilesZipEntryPath(slug, '');
    let zipPrefix: string | undefined;
    if (resolvedMode === 'zip') {
      const chosen = distinctPrefixes[0] ?? canonicalPrefix;
      if (chosen !== canonicalPrefix) {
        throw new Error(
          `Package files item "${ slug }" zip prefix "${ chosen }" must be canonical "${ canonicalPrefix }" (CD-1/CD-3).`,
        );
      }
      zipPrefix = canonicalPrefix;
    } else if (distinctPrefixes.length === 1) {
      zipPrefix = distinctPrefixes[0];
    }

    const topFiles = Array.isArray(item.files) ? item.files : null;
    const manifestFiles = Array.isArray(manifestObj.files) ? manifestObj.files : null;
    const manifestBundleObj = FilesBundlePayloadValidator.asRecordOrNull(manifestObj.bundle);
    const manifestBundleFiles = Array.isArray(manifestBundleObj?.files) ? manifestBundleObj.files as unknown[] : null;
    const topInlineFiles = Array.isArray(item.inlineFiles) ? item.inlineFiles : null;
    const manifestInlineFiles = Array.isArray(manifestObj.inlineFiles) ? manifestObj.inlineFiles : null;

    const isInlineEntryList = (list: unknown[] | null): boolean =>
      Boolean(
        list &&
        list.length > 0 &&
        list.every(entry => Boolean(
          entry &&
          typeof entry === 'object' &&
          !Array.isArray(entry) &&
          ('encoding' in entry || 'content' in entry),
        )),
      );

    let inlineFiles: PackageFilesInlineEntry[] | null = null;
    if (resolvedMode === 'inline') {
      const inlineCandidates: Array<{ source: string; entries: PackageFilesInlineEntry[] }> = [];
      if (topInlineFiles) {
        inlineCandidates.push({
          source:  'item.inlineFiles',
          entries: FilesBundlePayloadValidator.normalizeInlineEntries(slug, topInlineFiles),
        });
      }
      if (manifestInlineFiles) {
        inlineCandidates.push({
          source:  'item.manifest.inlineFiles',
          entries: FilesBundlePayloadValidator.normalizeInlineEntries(slug, manifestInlineFiles),
        });
      }
      if (isInlineEntryList(manifestFiles)) {
        inlineCandidates.push({
          source:  'item.manifest.files',
          entries: FilesBundlePayloadValidator.normalizeInlineEntries(slug, manifestFiles!),
        });
      }
      if (isInlineEntryList(topFiles)) {
        inlineCandidates.push({
          source:  'item.files',
          entries: FilesBundlePayloadValidator.normalizeInlineEntries(slug, topFiles!),
        });
      }

      if (inlineCandidates.length > 1) {
        FilesBundlePayloadValidator.assertInlineListsConsistent(slug, inlineCandidates);
      }
      inlineFiles = inlineCandidates[0]?.entries ?? null;
    }

    const declaredCandidates: Array<{ source: string; entries: FilesBundleManifestFile[] }> = [];
    if (topFiles && topFiles.length > 0) {
      declaredCandidates.push({
        source:  'item.files',
        entries: FilesBundlePayloadValidator.normalizeDeclaredEntries(slug, topFiles),
      });
    }
    if (manifestFiles && manifestFiles.length > 0) {
      declaredCandidates.push({
        source:  'item.manifest.files',
        entries: FilesBundlePayloadValidator.normalizeDeclaredEntries(slug, manifestFiles),
      });
    }
    if (manifestBundleFiles && manifestBundleFiles.length > 0) {
      declaredCandidates.push({
        source:  'item.manifest.bundle.files',
        entries: FilesBundlePayloadValidator.normalizeDeclaredEntries(slug, manifestBundleFiles, true),
      });
    }

    if (declaredCandidates.length > 1) {
      FilesBundlePayloadValidator.assertDeclaredListsConsistent(slug, declaredCandidates);
    }

    const mergedDeclared = declaredCandidates.length > 0
      ? FilesBundlePayloadValidator.mergeDeclaredLists(declaredCandidates.map(c => c.entries))
      : null;

    const version = typeof item.version === 'string' && item.version.trim()
      ? item.version.trim()
      : undefined;

    return {
      slug,
      version,
      bundleMode:    resolvedMode,
      targetRoot:    parsedTarget.targetRoot,
      targetSlug:    parsedTarget.targetSlug,
      targetPath:    resolvedTargetPath,
      filesSummary:  {
        ...filesSummary,
        targetRoot: parsedTarget.targetRoot,
        targetSlug: parsedTarget.targetSlug,
        targetPath: resolvedTargetPath,
      },
      zipPrefix,
      declaredFiles: mergedDeclared,
      inlineFiles,
      manifest:      manifestObj,
    };
  }

  private static asRecordOrNull(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  }

  private static pickConsistentString(
    slug: string,
    field: string,
    values: readonly unknown[],
  ): string | undefined {
    const cleaned = values
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map(v => v.trim());
    const distinct = [...new Set(cleaned)];
    if (distinct.length > 1) {
      throw new Error(
        `Package files item "${ slug }" has conflicting ${ field } values: ${ distinct.map(v => `"${ v }"`).join(' vs ') }.`,
      );
    }
    return distinct[0];
  }

  private static mergeFilesSummaries(
    slug: string,
    topSummary: Record<string, unknown> | null,
    manifestSummary: Record<string, unknown> | null,
  ): Partial<FilesSummary> {
    if (!topSummary && !manifestSummary) return {};
    if (!topSummary) return manifestSummary as Partial<FilesSummary>;
    if (!manifestSummary) return topSummary as Partial<FilesSummary>;

    for (const key of ['targetPath', 'targetRoot', 'targetSlug', 'fileCount', 'totalBytes', 'hasAppManifest'] as const) {
      const a = topSummary[key];
      const b = manifestSummary[key];
      if (a !== undefined && b !== undefined && a !== b) {
        throw new Error(
          `Package files item "${ slug }" has conflicting filesSummary.${ key } (${ String(a) } vs ${ String(b) }).`,
        );
      }
    }

    if (Array.isArray(topSummary.seedOnly) && Array.isArray(manifestSummary.seedOnly)) {
      const norm = (arr: unknown[]) => [...new Set(arr.filter((v): v is string => typeof v === 'string').map(v => v.trim()).filter(Boolean))].sort();
      const a = norm(topSummary.seedOnly);
      const b = norm(manifestSummary.seedOnly);
      if (a.length !== b.length || a.some((val, idx) => val !== b[idx])) {
        throw new Error(`Package files item "${ slug }" has conflicting filesSummary.seedOnly arrays.`);
      }
    }

    return {
      ...(manifestSummary as Partial<FilesSummary>),
      ...(topSummary as Partial<FilesSummary>),
    };
  }

  private static normalizeDeclaredEntries(
    slug: string,
    rawList: readonly unknown[],
    allowSlugPrefix = false,
  ): FilesBundleManifestFile[] {
    const slugPrefix = `${ slug }/`;
    const stripSlugPrefix = allowSlugPrefix && rawList.length > 0 && rawList.every((raw) => {
      const rec = FilesBundlePayloadValidator.asRecordOrNull(raw);
      return typeof rec?.path === 'string' && rec.path.startsWith(slugPrefix);
    });

    return rawList.map((raw, index) => {
      const entry = FilesBundlePayloadValidator.asRecordOrNull(raw);
      if (!entry || typeof entry.path !== 'string') {
        throw new Error(`Package files item "${ slug }" declared file entry [${ index }] must be an object with a string path.`);
      }
      const normalizedPath = stripSlugPrefix ? entry.path.slice(slugPrefix.length) : entry.path;
      const resolvedSize = FilesBundlePayloadValidator.resolveDeclaredSize(
        entry,
        `Package files item "${ slug }" entry "${ normalizedPath }"`,
      );
      return {
        path:      normalizedPath,
        ...(resolvedSize !== undefined ? { size: resolvedSize } : {}),
        sha256:    typeof entry.sha256 === 'string' ? entry.sha256 : '',
        ...(typeof entry.mime === 'string' && entry.mime.trim() ? { mime: entry.mime.trim() } : {}),
        ...(entry.seedOnly === true ? { seedOnly: true } : {}),
      };
    });
  }

  private static normalizeInlineEntries(slug: string, rawList: readonly unknown[]): PackageFilesInlineEntry[] {
    return rawList.map((raw, index) => {
      const entry = FilesBundlePayloadValidator.asRecordOrNull(raw);
      if (!entry || typeof entry.path !== 'string') {
        throw new Error(`Package inline files item "${ slug }" entry [${ index }] must be an object with a string path.`);
      }
      const encodingRaw = entry.encoding === undefined ? 'utf8' : entry.encoding;
      if (encodingRaw !== 'utf8' && encodingRaw !== 'base64') {
        throw new Error(`Inline file "${ entry.path }" in "${ slug }" has unsupported encoding "${ String(encodingRaw) }".`);
      }
      const resolvedSize = FilesBundlePayloadValidator.resolveDeclaredSize(
        entry,
        `Inline file "${ entry.path }" in "${ slug }"`,
      );
      return {
        path:     entry.path,
        encoding: encodingRaw,
        content:  typeof entry.content === 'string' ? entry.content : '',
        ...(resolvedSize !== undefined ? { size: resolvedSize } : {}),
        sha256:   typeof entry.sha256 === 'string' ? entry.sha256 : '',
        ...(typeof entry.mime === 'string' && entry.mime.trim() ? { mime: entry.mime.trim() } : {}),
        ...(entry.seedOnly === true ? { seedOnly: true } : {}),
      };
    });
  }

  private static assertDeclaredListsConsistent(
    slug: string,
    lists: readonly { source: string; entries: FilesBundleManifestFile[] }[],
  ): void {
    const baseline = lists[0];
    const toMap = (entries: readonly FilesBundleManifestFile[]) =>
      new Map(entries.map(e => [e.path, e] as const));
    const baseMap = toMap(baseline.entries);

    for (let i = 1; i < lists.length; i++) {
      const other = lists[i];
      const otherMap = toMap(other.entries);
      if (other.entries.length !== baseline.entries.length || otherMap.size !== baseMap.size) {
        throw new Error(
          `Package files item "${ slug }" has conflicting file lists between ${ baseline.source } and ${ other.source }.`,
        );
      }
      for (const [filePath, baseEntry] of baseMap.entries()) {
        const otherEntry = otherMap.get(filePath);
        if (!otherEntry) {
          throw new Error(
            `Package files item "${ slug }" file "${ filePath }" in ${ baseline.source } is missing from ${ other.source }.`,
          );
        }
        if (
          baseEntry.size !== undefined &&
          otherEntry.size !== undefined &&
          baseEntry.size !== otherEntry.size
        ) {
          throw new Error(
            `Package files item "${ slug }" file "${ filePath }" size mismatch between ${ baseline.source } (${ baseEntry.size }) and ${ other.source } (${ otherEntry.size }).`,
          );
        }
        if (baseEntry.sha256.trim().toLowerCase() !== otherEntry.sha256.trim().toLowerCase()) {
          throw new Error(
            `Package files item "${ slug }" file "${ filePath }" SHA-256 mismatch between ${ baseline.source } and ${ other.source }.`,
          );
        }
        if ((baseEntry.seedOnly === true) !== (otherEntry.seedOnly === true)) {
          throw new Error(
            `Package files item "${ slug }" file "${ filePath }" seedOnly mismatch between ${ baseline.source } and ${ other.source }.`,
          );
        }
        if (baseEntry.mime && otherEntry.mime && baseEntry.mime !== otherEntry.mime) {
          throw new Error(
            `Package files item "${ slug }" file "${ filePath }" mime mismatch between ${ baseline.source } and ${ other.source }.`,
          );
        }
      }
    }
  }

  private static mergeDeclaredLists(lists: readonly FilesBundleManifestFile[][]): FilesBundleManifestFile[] {
    const merged = new Map<string, FilesBundleManifestFile>();
    for (const list of lists) {
      for (const entry of list) {
        const existing = merged.get(entry.path);
        if (!existing) {
          merged.set(entry.path, { ...entry });
        } else {
          merged.set(entry.path, {
            ...existing,
            size:     existing.size ?? entry.size,
            mime:     existing.mime ?? entry.mime,
            seedOnly: existing.seedOnly === true || entry.seedOnly === true ? true : undefined,
          });
        }
      }
    }
    return [...merged.values()];
  }

  private static assertInlineListsConsistent(
    slug: string,
    lists: readonly { source: string; entries: PackageFilesInlineEntry[] }[],
  ): void {
    const baseline = lists[0];
    const baseMap = new Map(baseline.entries.map(e => [e.path, e] as const));

    for (let i = 1; i < lists.length; i++) {
      const other = lists[i];
      const otherMap = new Map(other.entries.map(e => [e.path, e] as const));
      if (other.entries.length !== baseline.entries.length || otherMap.size !== baseMap.size) {
        throw new Error(
          `Package inline files item "${ slug }" has conflicting inline file lists between ${ baseline.source } and ${ other.source }.`,
        );
      }
      for (const [filePath, baseEntry] of baseMap.entries()) {
        const otherEntry = otherMap.get(filePath);
        if (
          !otherEntry ||
          baseEntry.encoding !== otherEntry.encoding ||
          baseEntry.content !== otherEntry.content ||
          baseEntry.size !== otherEntry.size ||
          baseEntry.sha256.trim().toLowerCase() !== otherEntry.sha256.trim().toLowerCase() ||
          (baseEntry.seedOnly === true) !== (otherEntry.seedOnly === true)
        ) {
          throw new Error(
            `Package inline files item "${ slug }" file "${ filePath }" conflicts between ${ baseline.source } and ${ other.source }.`,
          );
        }
      }
    }
  }

  static sha256Hex(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  static mimeForPath(relativePath: string, declaredMime?: string): string {
    if (typeof declaredMime === 'string' && declaredMime.trim()) {
      return declaredMime.trim();
    }
    const ext = path.posix.extname(relativePath).toLowerCase();
    return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
  }

  static isZipBuffer(buffer: Buffer): boolean {
    return buffer.byteLength >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (
        (buffer[2] === 0x03 && buffer[3] === 0x04) ||
        (buffer[2] === 0x05 && buffer[3] === 0x06)
      );
  }

  validateTargetPath(targetPath: string): { targetRoot: FilesTargetRoot; targetSlug: string } {
    if (typeof targetPath !== 'string' || !FilesBundlePolicyConstants.isValidTargetPath(targetPath)) {
      throw new Error(
        `Invalid Files bundle targetPath "${ String(targetPath ?? '') }". Must match ^(Dashboards|Templates|Documents)/<kebab-slug> (1-64 chars).`,
      );
    }
    const parsed = FilesBundlePolicyConstants.parseTargetPath(targetPath);
    if (!parsed) {
      throw new Error(`Invalid Files bundle targetPath "${ targetPath }".`);
    }
    return parsed;
  }

  validateRelativePath(relativePath: string): string {
    const limits = FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS;

    if (typeof relativePath !== 'string' || !relativePath) {
      throw new Error('Bundle file path must be a non-empty string.');
    }
    if (relativePath.includes('\0') || relativePath.includes('\\')) {
      throw new Error(`Unsafe bundle file path (NUL or backslash): "${ relativePath }"`);
    }
    if (relativePath.startsWith('/') || relativePath.endsWith('/')) {
      throw new Error(`Bundle file path must be relative without leading/trailing slash: "${ relativePath }"`);
    }
    if (DRIVE_PREFIX_RE.test(relativePath) || URL_SCHEME_RE.test(relativePath)) {
      throw new Error(`Unsafe bundle file path (drive or URL scheme): "${ relativePath }"`);
    }
    if (PERCENT_TRAVERSAL_RE.test(relativePath)) {
      throw new Error(`Unsafe bundle file path (percent-encoded traversal): "${ relativePath }"`);
    }
    try {
      const decoded = decodeURIComponent(relativePath);
      if (
        decoded.includes('\0') ||
        decoded.includes('\\') ||
        decoded.split('/').some(seg => seg === '.' || seg === '..')
      ) {
        throw new Error(`Unsafe bundle file path (encoded traversal): "${ relativePath }"`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Unsafe bundle file path')) {
        throw err;
      }
      // Literal `%` not forming a valid URI escape sequence is allowed as long as PERCENT_TRAVERSAL_RE passed.
    }
    if (CONTROL_OR_BIDI_RE.test(relativePath)) {
      throw new Error(`Unsafe bundle file path (control or bidi character): "${ relativePath }"`);
    }
    if (relativePath.normalize('NFC') !== relativePath) {
      throw new Error(`Bundle file path must be Unicode NFC normalized: "${ relativePath }"`);
    }

    const segments = relativePath.split('/');
    if (segments.length > limits.maxPathDepth) {
      throw new Error(`Bundle file path exceeds max depth (${ limits.maxPathDepth }): "${ relativePath }"`);
    }

    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const isLeaf = index === segments.length - 1;
      if (!segment) {
        throw new Error(`Bundle file path contains an empty segment: "${ relativePath }"`);
      }
      if (segment.length > limits.maxSegmentLength) {
        throw new Error(`Bundle file path segment exceeds ${ limits.maxSegmentLength } chars: "${ relativePath }"`);
      }
      if (segment === '.' || segment === '..') {
        throw new Error(`Bundle file path contains traversal segment: "${ relativePath }"`);
      }
      if (segment.startsWith('.')) {
        const isAllowedEnvTemplate = isLeaf && FilesBundlePolicyConstants.isAllowedEnvTemplate(segment);
        if (!isAllowedEnvTemplate) {
          throw new Error(`Bundle file path contains dot-hidden segment: "${ relativePath }"`);
        }
      }
      if (segment.trim() !== segment) {
        throw new Error(`Bundle file path segment has leading/trailing whitespace: "${ relativePath }"`);
      }
      if (segment.endsWith('.')) {
        throw new Error(`Bundle file path segment cannot end with a dot: "${ relativePath }"`);
      }
      if (segment.toLowerCase() === '_sulla-app.yml') {
        throw new Error('Reserved filename "_sulla-app.yml" is forbidden; use "_sulla-app.yaml".');
      }
    }

    const leaf = segments[segments.length - 1];
    if (leaf.toLowerCase() === '_sulla-app.yaml' && relativePath !== '_sulla-app.yaml') {
      throw new Error('"_sulla-app.yaml" is only allowed at the root of a Files bundle with exact lowercase filename.');
    }

    const prohibitedReason = FilesBundlePolicyConstants.prohibitedPathReason(relativePath);
    if (prohibitedReason) {
      throw new Error(`Bundle file path "${ relativePath }" is forbidden: ${ prohibitedReason }.`);
    }

    return relativePath;
  }

  /**
   * Reads and validates every entry in a zip buffer against all security caps
   * (compressed size, unpacked size, entry count, per-file cap, ZIP64,
   * encryption, Unix file modes, duplicate entries).
   */
  async readSafeZipEntries(zipBuffer: Buffer): Promise<Map<string, Buffer>> {
    const limits = FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS;

    if (!Buffer.isBuffer(zipBuffer) || zipBuffer.byteLength === 0) {
      throw new Error('Marketplace Files bundle zip is empty.');
    }
    if (zipBuffer.byteLength > limits.maxCompressedBytes) {
      throw new Error(`Zip bundle exceeds maximum compressed size of ${ limits.maxCompressedBytes } bytes.`);
    }
    if (this.hasZip64EndOfCentralDirectoryLocator(zipBuffer)) {
      throw new Error('ZIP64 archives are not allowed in Marketplace Files bundles.');
    }

    return new Promise<Map<string, Buffer>>((resolve, reject) => {
      yauzl.fromBuffer(
        zipBuffer,
        { lazyEntries: true, decodeStrings: true, validateEntrySizes: true },
        (openErr, zip) => {
          if (openErr || !zip) {
            return reject(openErr ?? new Error('Failed to open Marketplace Files zip bundle.'));
          }

          if ((zip as unknown as { isZip64?: boolean }).isZip64 === true) {
            zip.close();
            return reject(new Error('ZIP64 archives are not allowed in Marketplace Files bundles.'));
          }

          const files = new Map<string, Buffer>();
          const seenExact = new Set<string>();
          const seenLower = new Set<string>();
          let entryCount = 0;
          let declaredUnpackedBytes = 0;
          let actualUnpackedBytes = 0;
          let settled = false;

          const fail = (message: string) => {
            if (settled) return;
            settled = true;
            try {
              zip.close();
            } catch {
              // ignore close errors
            }
            reject(new Error(message));
          };

          zip.on('error', (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          });

          zip.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(files);
          });

          zip.on('entry', (entry: yauzl.Entry) => {
            if (settled) return;

            entryCount += 1;
            if (entryCount > limits.maxEntries) {
              return fail(`Zip bundle exceeds maximum entry count (${ limits.maxEntries }).`);
            }

            if (this.isEncryptedEntry(entry)) {
              return fail(`Encrypted zip entries are not allowed: "${ entry.fileName }"`);
            }

            if (this.isZip64Entry(entry)) {
              return fail(`ZIP64 zip entries are not allowed: "${ entry.fileName }"`);
            }

            const modeError = this.validateEntryUnixMode(entry);
            if (modeError) {
              return fail(modeError);
            }

            const rawName = entry.fileName;
            if (!rawName || rawName.includes('\0') || rawName.includes('\\') || rawName.startsWith('/') || rawName.split('/').some(seg => seg === '..')) {
              return fail(`Unsafe zip entry path: "${ rawName }"`);
            }

            const isDir = rawName.endsWith('/');
            const normalizedKey = isDir ? rawName.slice(0, -1) : rawName;
            if (seenExact.has(rawName) || (!isDir && seenLower.has(normalizedKey.toLowerCase()))) {
              return fail(`Duplicate or case-colliding zip entry: "${ rawName }"`);
            }
            seenExact.add(rawName);

            if (isDir) {
              if (entry.uncompressedSize > 0) {
                return fail(`Directory zip entry must not contain data: "${ rawName }"`);
              }
              zip.readEntry();
              return;
            }

            seenLower.add(normalizedKey.toLowerCase());

            if (entry.uncompressedSize > limits.maxSingleFileBytes) {
              return fail(`Zip entry "${ rawName }" exceeds max file size (${ limits.maxSingleFileBytes } bytes).`);
            }
            declaredUnpackedBytes += entry.uncompressedSize;
            if (declaredUnpackedBytes > limits.maxUnpackedBytes) {
              return fail(`Zip bundle exceeds maximum unpacked size (${ limits.maxUnpackedBytes } bytes).`);
            }

            zip.openReadStream(entry, (streamErr, stream) => {
              if (settled) return;
              if (streamErr || !stream) {
                return fail(`Failed to read zip entry "${ rawName }": ${ streamErr?.message ?? 'unknown error' }`);
              }

              const chunks: Buffer[] = [];
              let entryBytes = 0;

              stream.on('data', (chunk: Buffer) => {
                if (settled) return;
                entryBytes += chunk.byteLength;
                actualUnpackedBytes += chunk.byteLength;
                if (entryBytes > limits.maxSingleFileBytes) {
                  stream.destroy();
                  return fail(`Zip entry "${ rawName }" decompressed beyond max file size (${ limits.maxSingleFileBytes } bytes).`);
                }
                if (actualUnpackedBytes > limits.maxUnpackedBytes) {
                  stream.destroy();
                  return fail(`Zip bundle decompressed beyond max total size (${ limits.maxUnpackedBytes } bytes).`);
                }
                chunks.push(chunk);
              });

              stream.on('error', (err) => {
                fail(`Error decompressing zip entry "${ rawName }": ${ err.message }`);
              });

              stream.on('end', () => {
                if (settled) return;
                if (entryBytes !== entry.uncompressedSize) {
                  return fail(`Zip entry "${ rawName }" decompressed size (${ entryBytes }) does not match header (${ entry.uncompressedSize }).`);
                }
                files.set(rawName, Buffer.concat(chunks, entryBytes));
                zip.readEntry();
              });
            });
          });

          zip.readEntry();
        },
      );
    });
  }

  /**
   * Validates a standalone `kind: 'files'` bundle against CD-1 / CD-4 / MF-5
   * and returns the validated in-memory file set ready for Phase 0/1.
   */
  async validateStandaloneBundle(
    slug: string,
    manifest: StandaloneFilesManifest | Record<string, unknown>,
    zipBuffer: Buffer,
  ): Promise<PreparedFilesBundle> {
    if (!FilesBundlePolicyConstants.isValidSlug(slug)) {
      throw new Error(`Invalid Files bundle slug "${ slug }".`);
    }

    const typed = manifest as Partial<StandaloneFilesManifest>;
    if (typed.apiVersion !== 'sulla/v3' || typed.kind !== 'Files') {
      throw new Error(`Standalone Files manifest must have apiVersion "sulla/v3" and kind "Files".`);
    }

    const summary = typed.filesSummary;
    if (!summary || typeof summary !== 'object') {
      throw new Error('Standalone Files manifest is missing filesSummary.');
    }

    const { targetRoot, targetSlug } = this.validateTargetPath(summary.targetPath);
    if (summary.targetRoot !== targetRoot || summary.targetSlug !== targetSlug) {
      throw new Error(`filesSummary targetRoot/targetSlug do not match targetPath "${ summary.targetPath }".`);
    }

    const declaredFiles = typed.bundle?.files;
    if (!Array.isArray(declaredFiles) || declaredFiles.length === 0) {
      throw new Error('Standalone Files manifest bundle.files must be a non-empty array.');
    }

    const zipEntries = await this.readSafeZipEntries(zipBuffer);
    const expectedPrefix = `${ slug }/`;
    const extracted = new Map<string, Buffer>();

    for (const [entryPath, content] of zipEntries.entries()) {
      if (!entryPath.startsWith(expectedPrefix)) {
        throw new Error(`Standalone Files zip contains unexpected path "${ entryPath }" outside "${ expectedPrefix }" (CD-1).`);
      }
      const rel = entryPath.slice(expectedPrefix.length);
      this.validateRelativePath(rel);
      extracted.set(rel, content);
    }

    const normalizedDeclaredFiles: FilesBundleManifestFile[] = declaredFiles.map((declared) => {
      const rawPath = typeof declared?.path === 'string' ? declared.path : '';
      if (!rawPath.startsWith(expectedPrefix)) {
        throw new Error(
          `Standalone Files manifest bundle.files entry "${ rawPath }" must start with "${ expectedPrefix }" (CD-1).`,
        );
      }
      const rel = rawPath.slice(expectedPrefix.length);
      const resolvedSize = FilesBundlePayloadValidator.resolveDeclaredSize(
        declared,
        `Declared file "${ rawPath }"`,
      );
      return {
        ...declared,
        path:      rel,
        size:      resolvedSize,
        sizeBytes: undefined,
      };
    });

    const seedOnlySet = this.collectSeedOnlySet(summary.seedOnly, normalizedDeclaredFiles);
    const validatedFiles = this.verifyDeclaredParity(extracted, normalizedDeclaredFiles, seedOnlySet);
    const totalBytes = validatedFiles.reduce((acc, f) => acc + f.size, 0);

    if (typeof summary.fileCount === 'number' && summary.fileCount !== validatedFiles.length) {
      throw new Error(`filesSummary.fileCount (${ summary.fileCount }) does not match bundle file count (${ validatedFiles.length }).`);
    }
    if (typeof summary.totalBytes === 'number' && summary.totalBytes !== totalBytes) {
      throw new Error(`filesSummary.totalBytes (${ summary.totalBytes }) does not match bundle total bytes (${ totalBytes }).`);
    }

    const appCheck = this.validateFilesAppIfPresent(
      validatedFiles,
      summary.targetPath,
      summary.hasAppManifest === true,
    );

    const name = String(typed.metadata?.name ?? typed.metadata?.title ?? slug);
    const version = String(typed.metadata?.version ?? '1.0.0');

    return {
      slug,
      name,
      version,
      targetRoot,
      targetSlug,
      targetPath:     summary.targetPath,
      isFilesApp:     appCheck.isFilesApp,
      appManifestSha: appCheck.manifestSha256,
      manifest,
      files:          validatedFiles,
    };
  }

  /**
   * Validates all `kind: 'files'` items inside a package manifest (supporting
   * both zip-backed `bundleMode === 'zip'` and `bundleMode === 'inline'`).
   * Enforces CD-1 package zip layout, unique targetPaths, non-overlapping
   * prefixes, inline caps, 1:1 file/hash parity, and `_sulla-app.yaml` rules.
   */
  async validatePackageFilesItems(
    packageVersion: string,
    items: readonly PackageFilesContentItem[],
    zipBuffer?: Buffer,
    packageBundleMode?: PackageBundleMode,
  ): Promise<PreparedFilesBundle[]> {
    if (items.length === 0) return [];

    const limits = FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS;
    const seenTargetPaths = new Set<string>();
    const seenSlugs = new Set<string>();
    const normalizedItems: NormalizedPackageFilesItem[] = [];
    const zipItems: Array<{ item: NormalizedPackageFilesItem; prefix: string }> = [];
    const inlineItems: NormalizedPackageFilesItem[] = [];

    for (const rawItem of items) {
      const normalized = FilesBundlePayloadValidator.normalizePackageFilesItem(rawItem, packageBundleMode);
      if (seenSlugs.has(normalized.slug)) {
        throw new Error(`Package contains duplicate files item slug "${ normalized.slug }".`);
      }
      seenSlugs.add(normalized.slug);

      const lowerTarget = normalized.targetPath.toLowerCase();
      if (seenTargetPaths.has(lowerTarget)) {
        throw new Error(`Package contains duplicate Files targetPath "${ normalized.targetPath }".`);
      }
      seenTargetPaths.add(lowerTarget);

      normalizedItems.push(normalized);
      if (normalized.bundleMode === 'zip') {
        zipItems.push({ item: normalized, prefix: normalized.zipPrefix! });
      } else {
        inlineItems.push(normalized);
      }
    }

    // Check overlapping prefixes among zip-backed items (CD-1).
    const sortedPrefixes = zipItems.map(entry => entry.prefix).sort();
    for (let i = 0; i < sortedPrefixes.length; i++) {
      for (let j = i + 1; j < sortedPrefixes.length; j++) {
        if (sortedPrefixes[j].toLowerCase().startsWith(sortedPrefixes[i].toLowerCase())) {
          throw new Error(`Package contains overlapping Files zip prefixes: "${ sortedPrefixes[i] }" and "${ sortedPrefixes[j] }".`);
        }
      }
    }

    const preparedBySlug = new Map<string, PreparedFilesBundle>();

    if (zipItems.length > 0) {
      if (!zipBuffer || !FilesBundlePayloadValidator.isZipBuffer(zipBuffer)) {
        throw new Error('Zip-backed package containing Files items requires a verified bundle.zip download.');
      }
      const zipEntries = await this.readSafeZipEntries(zipBuffer);
      const buckets = new Map<string, Map<string, Buffer>>();
      for (const { item } of zipItems) {
        buckets.set(item.slug, new Map<string, Buffer>());
      }

      for (const [entryPath, content] of zipEntries.entries()) {
        if (FilesBundlePayloadValidator.ALLOWED_PACKAGE_ROOT_FILES.includes(entryPath)) {
          continue;
        }
        const matched = zipItems.find(({ prefix }) => entryPath.startsWith(prefix));
        if (!matched) {
          throw new Error(`Package zip contains unexpected/orphan entry "${ entryPath }" outside declared files/<slug>/ prefixes (CD-1).`);
        }
        const rel = entryPath.slice(matched.prefix.length);
        this.validateRelativePath(rel);
        buckets.get(matched.item.slug)!.set(rel, content);
      }

      for (const { item } of zipItems) {
        const declaredFiles = item.declaredFiles;
        if (!declaredFiles || declaredFiles.length === 0) {
          throw new Error(`Package files item "${ item.slug }" must declare a non-empty manifest file list.`);
        }
        const extracted = buckets.get(item.slug)!;
        const seedOnlySet = this.collectSeedOnlySet(item.filesSummary.seedOnly, declaredFiles);
        const validatedFiles = this.verifyDeclaredParity(extracted, declaredFiles, seedOnlySet);
        const prepared = this.buildPreparedPackageItem(item, packageVersion, validatedFiles);
        preparedBySlug.set(item.slug, prepared);
      }
    }

    if (inlineItems.length > 0) {
      let totalInlineFiles = 0;
      let totalInlineDecodedBytes = 0;

      for (const item of inlineItems) {
        const rawEntries = item.inlineFiles;
        if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
          throw new Error(`Inline package files item "${ item.slug }" must provide a non-empty inlineFiles or manifest.files array.`);
        }
        if (rawEntries.length > limits.maxInlineFilesPerItem) {
          throw new Error(`Inline package files item "${ item.slug }" exceeds ${ limits.maxInlineFilesPerItem } files.`);
        }
        totalInlineFiles += rawEntries.length;
        if (totalInlineFiles > limits.maxInlineTotalFiles) {
          throw new Error(`Package inline files exceed total limit of ${ limits.maxInlineTotalFiles } files.`);
        }

        const decodedMap = new Map<string, Buffer>();
        const inlineDeclared: FilesBundleManifestFile[] = [];
        let itemDecodedBytes = 0;

        for (const entry of rawEntries) {
          this.validateRelativePath(entry.path);
          const buf = this.decodeInlineEntry(item.slug, entry);
          const expectedSize = FilesBundlePayloadValidator.resolveDeclaredSize(
            entry,
            `Inline file "${ entry.path }" in "${ item.slug }"`,
          );
          itemDecodedBytes += buf.byteLength;
          totalInlineDecodedBytes += buf.byteLength;
          if (itemDecodedBytes > limits.maxInlineDecodedBytesPerItem) {
            throw new Error(`Inline package files item "${ item.slug }" exceeds ${ limits.maxInlineDecodedBytesPerItem } decoded bytes.`);
          }
          if (totalInlineDecodedBytes > limits.maxInlineTotalDecodedBytes) {
            throw new Error(`Package inline files exceed total decoded cap of ${ limits.maxInlineTotalDecodedBytes } bytes.`);
          }
          if (expectedSize === undefined || buf.byteLength !== expectedSize) {
            throw new Error(`Inline file "${ entry.path }" in "${ item.slug }" size mismatch (expected ${ String(expectedSize) }, got ${ buf.byteLength }).`);
          }
          const actualSha = FilesBundlePayloadValidator.sha256Hex(buf);
          if (actualSha !== String(entry.sha256 ?? '').toLowerCase()) {
            throw new Error(`Inline file "${ entry.path }" in "${ item.slug }" SHA-256 mismatch.`);
          }
          if (decodedMap.has(entry.path)) {
            throw new Error(`Duplicate inline file path "${ entry.path }" in "${ item.slug }".`);
          }
          decodedMap.set(entry.path, buf);
          inlineDeclared.push({
            path:     entry.path,
            size:     expectedSize,
            sha256:   entry.sha256,
            mime:     entry.mime,
            seedOnly: entry.seedOnly,
          });
        }

        const manifestDeclared = item.declaredFiles ?? inlineDeclared;
        const seedOnlySet = this.collectSeedOnlySet(item.filesSummary.seedOnly, [...manifestDeclared, ...inlineDeclared]);
        const validatedFiles = this.verifyDeclaredParity(decodedMap, manifestDeclared, seedOnlySet);
        const prepared = this.buildPreparedPackageItem(item, packageVersion, validatedFiles);
        preparedBySlug.set(item.slug, prepared);
      }
    }

    return normalizedItems.map(item => preparedBySlug.get(item.slug)!);
  }

  private decodeInlineEntry(slug: string, entry: PackageFilesInlineEntry): Buffer {
    if (entry.encoding === 'base64') {
      return Buffer.from(entry.content, 'base64');
    }
    if (entry.encoding === 'utf8') {
      return Buffer.from(entry.content, 'utf8');
    }
    throw new Error(`Inline file "${ entry.path }" in "${ slug }" has unsupported encoding "${ String((entry as any).encoding) }".`);
  }

  private collectSeedOnlySet(
    summarySeedOnly: unknown,
    declaredFiles: readonly FilesBundleManifestFile[],
  ): Set<string> {
    const seedOnly = new Set<string>();
    const addSeedPath = (rawPath: string) => {
      const validated = this.validateRelativePath(rawPath);
      const leaf = path.posix.basename(validated);
      if (FilesBundlePolicyConstants.isReservedAppMetadataFilename(leaf)) {
        throw new Error(`Reserved metadata file "${ validated }" cannot be marked seedOnly.`);
      }
      seedOnly.add(validated);
    };

    if (Array.isArray(summarySeedOnly)) {
      for (const raw of summarySeedOnly) {
        if (typeof raw === 'string' && raw.trim()) {
          addSeedPath(raw.trim());
        }
      }
    }
    for (const file of declaredFiles) {
      if (file.seedOnly === true) {
        addSeedPath(file.path);
      }
    }
    return seedOnly;
  }

  private verifyDeclaredParity(
    actualFiles: Map<string, Buffer>,
    declaredFiles: readonly FilesBundleManifestFile[],
    seedOnlySet: Set<string>,
  ): ValidatedBundleFile[] {
    const limits = FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS;
    const seenLower = new Set<string>();
    const declaredByPath = new Map<string, FilesBundleManifestFile>();
    let totalBytes = 0;

    for (const declared of declaredFiles) {
      const rel = this.validateRelativePath(declared.path);
      const lower = rel.toLowerCase();
      if (seenLower.has(lower)) {
        throw new Error(`Duplicate or case-colliding declared file path: "${ rel }"`);
      }
      seenLower.add(lower);
      declaredByPath.set(rel, declared);
    }

    if (actualFiles.size !== declaredByPath.size) {
      const extra = [...actualFiles.keys()].filter(k => !declaredByPath.has(k));
      const missing = [...declaredByPath.keys()].filter(k => !actualFiles.has(k));
      throw new Error(
        `Files bundle parity mismatch: extra=[${ extra.join(', ') }] missing=[${ missing.join(', ') }].`,
      );
    }

    // Check file-vs-directory prefix collisions (e.g. file "foo" and file "foo/bar").
    const directoryPrefixes = new Set<string>();
    for (const rel of declaredByPath.keys()) {
      const parts = rel.split('/');
      for (let i = 1; i < parts.length; i++) {
        directoryPrefixes.add(parts.slice(0, i).join('/').toLowerCase());
      }
    }
    for (const rel of declaredByPath.keys()) {
      if (directoryPrefixes.has(rel.toLowerCase())) {
        throw new Error(`Files bundle path collision between file and directory prefix: "${ rel }"`);
      }
    }

    const validated: ValidatedBundleFile[] = [];
    for (const [rel, declared] of [...declaredByPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const buf = actualFiles.get(rel);
      if (!buf) {
        throw new Error(`Declared file "${ rel }" is missing from bundle payload.`);
      }
      if (buf.byteLength > limits.maxSingleFileBytes) {
        throw new Error(`File "${ rel }" exceeds max single file size (${ limits.maxSingleFileBytes } bytes).`);
      }
      const declaredSize = FilesBundlePayloadValidator.resolveDeclaredSize(
        declared,
        `File "${ rel }"`,
      );
      if (declaredSize !== undefined && buf.byteLength !== declaredSize) {
        throw new Error(`File "${ rel }" size mismatch: manifest declares ${ declaredSize } bytes, payload has ${ buf.byteLength } bytes.`);
      }
      const actualSha = FilesBundlePayloadValidator.sha256Hex(buf);
      const expectedSha = typeof declared.sha256 === 'string' ? declared.sha256.trim().toLowerCase() : '';
      if (!expectedSha || actualSha !== expectedSha) {
        throw new Error(`File "${ rel }" SHA-256 mismatch: expected ${ expectedSha || '<missing>' }, got ${ actualSha }.`);
      }
      totalBytes += buf.byteLength;
      if (totalBytes > limits.maxUnpackedBytes) {
        throw new Error(`Files bundle total size exceeds ${ limits.maxUnpackedBytes } bytes.`);
      }

      validated.push({
        relativePath: rel,
        content:      buf,
        size:         buf.byteLength,
        sha256:       actualSha,
        mime:         FilesBundlePayloadValidator.mimeForPath(rel, declared.mime),
        seedOnly:     seedOnlySet.has(rel) || declared.seedOnly === true,
      });
    }

    for (const seedPath of seedOnlySet) {
      if (!declaredByPath.has(seedPath)) {
        throw new Error(`seedOnly path "${ seedPath }" is not present in bundle files.`);
      }
    }

    return validated;
  }

  private validateFilesAppIfPresent(
    files: readonly ValidatedBundleFile[],
    targetPath: string,
    manifestClaimsApp: boolean,
  ): { isFilesApp: boolean; manifestSha256: string | null } {
    const byPath = new Map(files.map(f => [f.relativePath, f] as const));
    if (byPath.has('_sulla-app.yml')) {
      throw new Error('Reserved filename "_sulla-app.yml" is forbidden; use "_sulla-app.yaml".');
    }

    const appManifestFile = byPath.get('_sulla-app.yaml');
    if (!appManifestFile) {
      if (manifestClaimsApp) {
        throw new Error('Manifest declares hasAppManifest=true, but "_sulla-app.yaml" is missing from the bundle.');
      }
      return { isFilesApp: false, manifestSha256: null };
    }

    if (appManifestFile.seedOnly) {
      throw new Error('"_sulla-app.yaml" cannot be marked seedOnly.');
    }

    const parsed = this.manifestParser.parse(appManifestFile.content, targetPath);
    if (!parsed.ok) {
      throw new Error(`Invalid "_sulla-app.yaml" for "${ targetPath }": ${ parsed.error }`);
    }

    const requiredPages = [parsed.manifest.entry, ...parsed.manifest.pages];
    for (const page of requiredPages) {
      const pageFile = byPath.get(page);
      if (!pageFile) {
        throw new Error(`Files App page "${ page }" declared in "_sulla-app.yaml" is missing from the bundle.`);
      }
      if (pageFile.seedOnly) {
        throw new Error(`Files App page "${ page }" declared in "_sulla-app.yaml" cannot be marked seedOnly.`);
      }
    }

    return {
      isFilesApp:     true,
      manifestSha256: parsed.manifestSha256,
    };
  }

  private buildPreparedPackageItem(
    item: NormalizedPackageFilesItem,
    packageVersion: string,
    validatedFiles: ValidatedBundleFile[],
  ): PreparedFilesBundle {
    const targetPath = item.targetPath;
    const { targetRoot, targetSlug } = this.validateTargetPath(targetPath);
    const totalBytes = validatedFiles.reduce((acc, f) => acc + f.size, 0);

    if (typeof item.filesSummary.fileCount === 'number' && item.filesSummary.fileCount !== validatedFiles.length) {
      throw new Error(`Package files item "${ item.slug }" fileCount mismatch.`);
    }
    if (typeof item.filesSummary.totalBytes === 'number' && item.filesSummary.totalBytes !== totalBytes) {
      throw new Error(`Package files item "${ item.slug }" totalBytes mismatch.`);
    }

    const appCheck = this.validateFilesAppIfPresent(
      validatedFiles,
      targetPath,
      item.filesSummary.hasAppManifest === true,
    );

    const manifestObj = item.manifest;
    const metadata = (manifestObj.metadata && typeof manifestObj.metadata === 'object')
      ? manifestObj.metadata as Record<string, unknown>
      : {};
    const name = String(metadata.name ?? metadata.title ?? item.filesSummary.app?.name ?? item.slug);
    const version = String(item.version ?? metadata.version ?? packageVersion);

    return {
      slug:           item.slug,
      name,
      version,
      targetRoot,
      targetSlug,
      targetPath,
      isFilesApp:     appCheck.isFilesApp,
      appManifestSha: appCheck.manifestSha256,
      manifest:       manifestObj,
      files:          validatedFiles,
    };
  }

  private isEncryptedEntry(entry: yauzl.Entry): boolean {
    if (typeof (entry as unknown as { isEncrypted?: () => boolean }).isEncrypted === 'function' && entry.isEncrypted()) {
      return true;
    }
    return (entry.generalPurposeBitFlag & (ZIP_GP_ENCRYPTED | ZIP_GP_STRONG_ENCRYPTED)) !== 0;
  }

  private isZip64Entry(entry: yauzl.Entry): boolean {
    if (entry.uncompressedSize > 0xffffffff || entry.compressedSize > 0xffffffff || entry.relativeOffsetOfLocalHeader > 0xffffffff) {
      return true;
    }
    if (Array.isArray(entry.extraFields) && entry.extraFields.some(field => field.id === ZIP64_EXTRA_FIELD_ID)) {
      return true;
    }
    return false;
  }

  private hasZip64EndOfCentralDirectoryLocator(zipBuffer: Buffer): boolean {
    // Locate standard EOCD within trailing 65,557 bytes and inspect the 20 bytes
    // immediately preceding it for the ZIP64 EOCD Locator signature (PK\x06\x07).
    const minOffset = Math.max(0, zipBuffer.byteLength - 65557);
    for (let offset = zipBuffer.byteLength - 22; offset >= minOffset; offset--) {
      if (zipBuffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
        const commentLen = zipBuffer.readUInt16LE(offset + 20);
        if (offset + 22 + commentLen !== zipBuffer.byteLength) continue;
        const entryCount = zipBuffer.readUInt16LE(offset + 10);
        const cdSize = zipBuffer.readUInt32LE(offset + 12);
        const cdOffset = zipBuffer.readUInt32LE(offset + 16);
        if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
          return true;
        }
        if (offset >= 20 && zipBuffer.readUInt32LE(offset - 20) === ZIP64_LOCATOR_SIGNATURE) {
          return true;
        }
        return false;
      }
    }
    return false;
  }

  private validateEntryUnixMode(entry: yauzl.Entry): string | null {
    const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
    const fileType = unixMode & S_IFMT;
    if (fileType === 0) return null;

    const isDir = entry.fileName.endsWith('/');
    if (isDir) {
      if (fileType !== S_IFDIR) {
        return `Zip directory entry "${ entry.fileName }" has forbidden Unix mode 0o${ fileType.toString(8) }.`;
      }
      return null;
    }
    if (fileType !== S_IFREG) {
      return `Zip entry "${ entry.fileName }" has forbidden non-regular Unix file mode 0o${ fileType.toString(8) } (symlinks/FIFOs/devices/sockets are forbidden).`;
    }
    return null;
  }
}

/**
 * Desktop-authority HTTP adapter over Sulla Files (`/v1/files/upload`,
 * `/v1/folders`, `/v1/files`, `/v1/trash`). Never touches Use Cases publish
 * requests.
 */
export class SullaFilesBundleStorageAdapter {
  private static readonly DESKTOP_AUTHORITY: FilesRequestOptions = Object.freeze<FilesRequestOptions>({
    authority: { kind: 'desktop' },
  });

  constructor(
    private readonly client: SullaFilesInstallClientPort = getSullaFilesClient(),
    private readonly explicitCollectionId?: string,
  ) {}

  async resolveScope(): Promise<{ authorityId: string; collectionId: string }> {
    const authorityId = (await this.client.currentAuthorityId())?.trim();
    if (!authorityId) {
      throw new Error('Sign in to Sulla Files before installing Marketplace Files bundles.');
    }

    if (this.explicitCollectionId?.trim()) {
      return { authorityId, collectionId: this.explicitCollectionId.trim() };
    }

    const collections = await this.client.json<Array<{
      id?:                  string;
      name?:                string;
      kind?:                string;
      system_area?:         string | null;
      compatibility_state?: string | null;
    }>>('/v1/collections', {}, SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY);

    if (!Array.isArray(collections) || collections.length === 0) {
      throw new Error('No Sulla Files collections are available.');
    }

    const collection =
      collections.find(item => item.name === 'Files' && item.compatibility_state !== 'legacy') ??
      collections.find(item => item.kind === 'knowledge' && item.compatibility_state !== 'legacy') ??
      collections.find(item => !item.system_area && item.compatibility_state !== 'legacy') ??
      collections[0];

    if (!collection?.id) {
      throw new Error('The authenticated Sulla Files collection is unavailable.');
    }

    return { authorityId, collectionId: collection.id };
  }

  async assertAuthorityUnchanged(expectedAuthorityId: string): Promise<void> {
    const current = (await this.client.currentAuthorityId())?.trim();
    if (current !== expectedAuthorityId) {
      throw new Error('Sulla Files account changed during Marketplace install; aborting and rolling back.');
    }
  }

  async listActiveFiles(collectionId: string, targetPath: string): Promise<Map<string, LiveFilesRow>> {
    const prefix = `${ targetPath }/`;
    const active = new Map<string, LiveFilesRow>();

    for await (const page of FilesListingPager.pages<Record<string, unknown>>(
      url => this.client.request(url, {}, SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY),
      '/v1/files',
      { collectionId, path: targetPath, trash: 'false' },
    )) {
      for (const raw of page) {
        const id = typeof raw.id === 'string' ? raw.id : '';
        const filePath = typeof raw.path === 'string' ? raw.path : '';
        const deletedAt = raw.deleted_at ?? raw.deletedAt ?? null;
        if (!id || !filePath || deletedAt != null) continue;
        if (filePath !== targetPath && !filePath.startsWith(prefix)) continue;

        const currentVersionId = String(raw.current_version_id ?? raw.currentVersionId ?? '');
        active.set(filePath, {
          id,
          path:             filePath,
          currentVersionId,
          size:             typeof raw.size === 'number' ? raw.size : undefined,
          mime:             typeof raw.mime === 'string' ? raw.mime : undefined,
          deletedAt:        null,
        });
      }
    }

    return active;
  }

  async listExistingFolders(collectionId: string): Promise<Set<string>> {
    const folders = new Set<string>();

    for await (const page of FilesListingPager.pages<unknown>(
      url => this.client.request(url, {}, SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY),
      '/v1/folders',
      { collectionId },
    )) {
      for (const raw of page) {
        if (typeof raw === 'string' && raw.trim()) {
          folders.add(raw.trim().replace(/^\/+|\/+$/g, ''));
        } else if (raw && typeof raw === 'object') {
          const p = (raw as { path?: unknown }).path;
          if (typeof p === 'string' && p.trim()) {
            folders.add(p.trim().replace(/^\/+|\/+$/g, ''));
          }
        }
      }
    }

    return folders;
  }

  async downloadFileBytes(fileId: string, versionId?: string): Promise<Buffer> {
    const query = versionId ? `?versionId=${ encodeURIComponent(versionId) }` : '';
    const response = await this.client.request(
      `/v1/files/${ encodeURIComponent(fileId) }/download${ query }`,
      { method: 'GET' },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (!response.ok) {
      throw new Error(`Failed to read Sulla Files object ${ fileId } (${ response.status }).`);
    }
    return Buffer.from(await response.arrayBuffer());
  }

  async createFolder(collectionId: string, folderPath: string): Promise<{ created: boolean }> {
    const response = await this.client.request(
      '/v1/folders',
      {
        method: 'POST',
        body:   JSON.stringify({ collectionId, path: folderPath }),
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );

    if (response.status === 409) {
      return { created: false };
    }
    if (!response.ok) {
      const msg = await this.readErrorMessage(response, `Failed to create folder "${ folderPath }"`);
      throw new Error(msg);
    }

    return { created: true };
  }

  async deleteFolder(collectionId: string, folderPath: string): Promise<void> {
    const query = new URLSearchParams({ collectionId, path: folderPath });
    const response = await this.client.request(
      `/v1/folders?${ query.toString() }`,
      { method: 'DELETE' },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (!response.ok && response.status !== 404 && response.status !== 409) {
      const msg = await this.readErrorMessage(response, `Failed to remove folder "${ folderPath }"`);
      throw new Error(msg);
    }
  }

  async createFileIfAbsent(
    collectionId: string,
    fullPath: string,
    bytes: Buffer,
    mime: string,
  ): Promise<
    | { ok: true; fileId: string; versionId: string }
    | { ok: false; conflict: true; status: 409; message: string; currentVersionId?: string; fileId?: string }
  > {
    const query = new URLSearchParams({
      collectionId,
      path: fullPath,
    });

    const response = await this.client.request(
      `/v1/files/import?${ query.toString() }`,
      {
        method:  'PUT',
        headers: {
          'content-type':           mime,
          'x-sulla-expected-bytes': String(bytes.byteLength),
        },
        body: bytes as unknown as BodyInit,
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );

    return this.parseFileWriteResponse(response, fullPath, 'import');
  }

  async uploadFile(
    collectionId: string,
    fullPath: string,
    bytes: Buffer,
    mime: string,
    baseVersionId?: string,
  ): Promise<
    | { ok: true; fileId: string; versionId: string }
    | { ok: false; conflict: true; status: 409; message: string; currentVersionId?: string; fileId?: string }
  > {
    const query = new URLSearchParams({
      collectionId,
      path: fullPath,
    });
    if (baseVersionId) {
      query.set('baseVersionId', baseVersionId);
    }

    const response = await this.client.request(
      `/v1/files/upload?${ query.toString() }`,
      {
        method:  'PUT',
        headers: { 'content-type': mime },
        body:    bytes as unknown as BodyInit,
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );

    return this.parseFileWriteResponse(response, fullPath, 'upload');
  }

  private async parseFileWriteResponse(
    response: Response,
    fullPath: string,
    operation: 'import' | 'upload',
  ): Promise<
    | { ok: true; fileId: string; versionId: string }
    | { ok: false; conflict: true; status: 409; message: string; currentVersionId?: string; fileId?: string }
  > {
    if (response.status === 409) {
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      return {
        ok:               false,
        conflict:         true,
        status:           409,
        message:          String(body.error ?? body.message ?? `Conflict during ${ operation } for "${ fullPath }"`),
        currentVersionId: typeof body.currentVersionId === 'string'
          ? body.currentVersionId
          : typeof body.current_version_id === 'string'
            ? body.current_version_id
            : undefined,
        fileId:           typeof body.id === 'string'
          ? body.id
          : typeof body.fileId === 'string'
            ? body.fileId
            : undefined,
      };
    }

    if (!response.ok) {
      const msg = await this.readErrorMessage(response, `Failed to ${ operation } "${ fullPath }"`);
      throw new Error(msg);
    }

    const saved = await response.json().catch(() => ({})) as Record<string, unknown>;
    const nestedFile = saved.file && typeof saved.file === 'object' ? saved.file as Record<string, unknown> : null;
    const nestedVersion = saved.version && typeof saved.version === 'object' ? saved.version as Record<string, unknown> : null;
    const fileId = String(saved.id ?? saved.fileId ?? saved.file_id ?? nestedFile?.id ?? '');
    const versionId = String(
      saved.current_version_id ??
      saved.currentVersionId ??
      saved.versionId ??
      saved.version_id ??
      nestedFile?.current_version_id ??
      nestedFile?.currentVersionId ??
      nestedVersion?.id ??
      '',
    );
    if (!fileId || !versionId) {
      throw new Error(`Sulla Files ${ operation } did not return fileId/versionId for "${ fullPath }".`);
    }

    return { ok: true, fileId, versionId };
  }

  async softDeleteFile(fileId: string): Promise<void> {
    const response = await this.client.request(
      `/v1/files/${ encodeURIComponent(fileId) }`,
      { method: 'DELETE' },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (!response.ok && response.status !== 404) {
      const msg = await this.readErrorMessage(response, `Failed to delete file "${ fileId }"`);
      throw new Error(msg);
    }
  }

  async restoreFileVersion(fileId: string, versionId: string, expectedVersionId: string): Promise<void> {
    const response = await this.client.request(
      `/v1/files/${ encodeURIComponent(fileId) }/restore`,
      {
        method: 'POST',
        body:   JSON.stringify({ versionId, expectedVersionId }),
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (!response.ok) {
      const msg = await this.readErrorMessage(response, `Failed to restore version "${ versionId }" for file "${ fileId }"`);
      throw new Error(msg);
    }
  }

  /**
   * Soft-deletes a file, approves disposal review under desktop authority, and
   * purges its Trash tombstone so a subsequent retry or reinstall never
   * collides with a leftover trashed entry.
   */
  async deleteAndPurgeFile(collectionId: string, fileId: string, filePath: string): Promise<void> {
    await this.softDeleteFile(fileId);

    const disposalResponse = await this.client.request(
      `/v1/files/${ encodeURIComponent(fileId) }/disposal-review`,
      {
        method: 'POST',
        body:   JSON.stringify({ decision: 'approve' }),
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (disposalResponse.status === 404) {
      return;
    }
    if (!disposalResponse.ok) {
      const msg = await this.readErrorMessage(disposalResponse, `Disposal review approval failed for "${ filePath }"`);
      console.warn(`[marketplace-files] ${ msg }`);
      return;
    }

    const trashItem = await this.findTrashedFile(collectionId, fileId, filePath);
    if (!trashItem?.id || !trashItem.revision || !trashItem.currentTombstone) {
      return;
    }

    const purgeResponse = await this.client.request(
      `/v1/trash/${ encodeURIComponent(trashItem.id) }/purge`,
      {
        method: 'DELETE',
        body:   JSON.stringify({
          expectedRevision: trashItem.revision,
          currentTombstone: trashItem.currentTombstone,
          invalidateUndo:   true,
        }),
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );

    if (!purgeResponse.ok && purgeResponse.status !== 404) {
      console.warn(`[marketplace-files] Trash purge returned ${ purgeResponse.status } for "${ filePath }"`);
    }
  }

  /** Restores a soft-deleted file from Trash during compensating rollback. */
  async restoreTrashedFile(collectionId: string, fileId: string, filePath: string): Promise<void> {
    const trashItem = await this.findTrashedFile(collectionId, fileId, filePath);
    if (!trashItem?.id || !trashItem.revision || !trashItem.currentTombstone) {
      throw new Error(`Could not locate trashed file "${ filePath }" (${ fileId }) to restore during rollback.`);
    }

    const response = await this.client.request(
      `/v1/trash/${ encodeURIComponent(trashItem.id) }/restore`,
      {
        method: 'POST',
        body:   JSON.stringify({
          kind:             'file',
          expectedRevision: trashItem.revision,
          currentTombstone: trashItem.currentTombstone,
        }),
      },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );

    if (!response.ok) {
      const msg = await this.readErrorMessage(response, `Failed to restore trashed file "${ filePath }"`);
      throw new Error(msg);
    }
  }

  private async findTrashedFile(
    collectionId: string,
    fileId: string,
    filePath: string,
  ): Promise<TrashItemRow | null> {
    const response = await this.client.request(
      `/v1/trash?collectionId=${ encodeURIComponent(collectionId) }`,
      { method: 'GET' },
      SullaFilesBundleStorageAdapter.DESKTOP_AUTHORITY,
    );
    if (!response.ok) return null;

    const rows = await response.json().catch(() => []) as TrashItemRow[];
    if (!Array.isArray(rows)) return null;

    return (
      rows.find(item => (item.kind === undefined || item.kind === 'file') && item.id === fileId) ??
      rows.find(item => (item.kind === undefined || item.kind === 'file') && item.path === filePath) ??
      null
    );
  }

  private async readErrorMessage(response: Response, fallback: string): Promise<string> {
    const body = await response.clone().json().catch(() => ({})) as { error?: unknown; message?: unknown };
    if (typeof body.error === 'string' && body.error) return `${ fallback }: ${ body.error }`;
    if (typeof body.message === 'string' && body.message) return `${ fallback }: ${ body.message }`;
    return `${ fallback } (HTTP ${ response.status })`;
  }
}

export interface MarketplaceFilesInstallServiceDeps {
  filesClient?:       SullaFilesInstallClientPort;
  storage?:           SullaFilesBundleStorageAdapter;
  repository?:        InstalledFilesBundleRepository;
  lockManager?:       KeyedLockManager;
  grantStore?:        FilesAppGrantRevoker | null;
  signatureVerifier?: MarketplaceSignatureVerifier;
  payloadValidator?:  FilesBundlePayloadValidator;
  database?:          Pick<typeof postgresClient, 'transaction'>;
  collectionId?:      string;
}

/**
 * Orchestrates standalone `kind: 'files'` and package-embedded `files`
 * installs, in-place updates, read-only diffs, `removeData` uninstalls, and
 * two-phase compensating rollback sagas across Sulla Files + Postgres.
 *
 * Security invariants:
 * - Ed25519 signature verification is ALWAYS mandatory (`requireSignature: true`).
 * - Canonically sorted locks guard install, update, and uninstall.
 * - `FilesAppGrantStore.grant()` is NEVER called; fresh installs and uninstalls
 *   always revoke any stale trust grant (MF-8).
 * - `seedOnly` files are NEVER overwritten (even when `overwrite: true`), and
 *   409 creation races preserve existing files without adding them to rollback.
 * - `RollbackJournal` stays alive through Phase 3 post-commit hooks.
 */
export class MarketplaceFilesInstallService {
  private readonly storage: SullaFilesBundleStorageAdapter;
  private readonly repository: InstalledFilesBundleRepository;
  private readonly lockManager: KeyedLockManager;
  private readonly grantStore: FilesAppGrantRevoker | null;
  private readonly signatureVerifier: MarketplaceSignatureVerifier;
  private readonly payloadValidator: FilesBundlePayloadValidator;
  private readonly database: Pick<typeof postgresClient, 'transaction'>;

  constructor(deps: MarketplaceFilesInstallServiceDeps = {}) {
    this.storage = deps.storage ?? new SullaFilesBundleStorageAdapter(deps.filesClient, deps.collectionId);
    this.repository = deps.repository ?? new InstalledFilesBundleRepository();
    this.lockManager = deps.lockManager ?? getMarketplaceKeyedLockManager();
    this.grantStore = deps.grantStore !== undefined ? deps.grantStore : new DefaultFilesAppGrantStoreFactory().create();
    this.signatureVerifier = deps.signatureVerifier ?? new MarketplaceSignatureVerifier();
    this.payloadValidator = deps.payloadValidator ?? new FilesBundlePayloadValidator();
    this.database = deps.database ?? postgresClient;
  }

  /**
   * Full standalone `kind: 'files'` install or in-place update with mandatory
   * signature check, canonically sorted locking, and 3-phase rollback saga.
   */
  async installStandaloneFiles(
    detail: Pick<MarketplaceTemplateDetail, 'id' | 'slug' | 'name' | 'version' | 'manifest' | 'author_display'>,
    zipBuffer: Buffer,
    options: FilesInstallOptions & {
      downloadHeaders?: MarketplaceDownloadHeaders;
      postCommitHook?:  () => Promise<void>;
    } = {},
  ): Promise<StandaloneFilesInstallResult> {
    this.signatureVerifier.verify(
      detail.manifest as MarketplaceSignatureManifest,
      zipBuffer,
      { requireSignature: true, headers: options.downloadHeaders },
    );

    const prepared = await this.payloadValidator.validateStandaloneBundle(
      detail.slug,
      detail.manifest as StandaloneFilesManifest,
      zipBuffer,
    );

    const lockKeys = KeyedLockManager.buildLockKeys([prepared.slug], [prepared.targetPath]);

    return this.lockManager.withLocks(lockKeys, async () => {
      const journal = new RollbackJournal();
      const { authorityId, collectionId } = await this.storage.resolveScope();

      // Phase 0: Pre-flight read-only ownership + live Files classification
      const plan = await this.planSingleBundle(
        prepared,
        null,
        authorityId,
        collectionId,
        options.overwrite === true,
      );

      // Phase 1: Sulla Files writes with compensating rollback on error
      let staged: StagedFilesBundleInstall;
      try {
        staged = await this.executePhase1Bundle(
          plan,
          detail.id,
          null,
          detail.author_display ?? null,
          authorityId,
          collectionId,
          journal,
        );
      } catch (err) {
        await this.rollbackFiles(journal, authorityId);
        throw err;
      }

      // Phase 2: Single Postgres transaction
      try {
        await this.database.transaction(async (client) => {
          await this.persistStagedBundlesInTransaction([staged], client);
        });
      } catch (err) {
        await this.rollbackFiles(journal, authorityId);
        throw err;
      }

      // Phase 3: Post-commit (grant isolation + optional post-commit hooks)
      // Keep RollbackJournal alive through Phase 3!
      try {
        this.applyPostCommitGrants([staged]);
        if (options.postCommitHook) {
          await options.postCommitHook();
        }
      } catch (err) {
        await this.compensatePhase3Failure([staged], journal, authorityId);
        throw err;
      }

      const filesWritten = plan.actions.filter(
        a => a.kind === 'create' || a.kind === 'create_seedOnly' || a.kind === 'update',
      ).length;
      const seedOnlySkipped = staged.writtenEntries.filter(e => e.seedOnly && e.skippedExisting).length;
      const removedStale = plan.actions.filter(a => a.kind === 'delete_removed').length;

      return {
        slug:            prepared.slug,
        version:         prepared.version,
        targetPath:      prepared.targetPath,
        authorityId,
        collectionId,
        isFilesApp:      prepared.isFilesApp,
        updated:         staged.isUpdate,
        previousVersion: staged.previousSnapshot?.bundle.version,
        filesWritten,
        seedOnlySkipped,
        removedStale,
        warnings:        staged.warnings,
      };
    });
  }

  /**
   * Validates package-embedded `files` items in memory prior to locking and
   * Phase 0/1 execution (called by `databaseInstaller.installPackageManifest`).
   */
  async preparePackageFilesItems(
    packageVersion: string,
    items: readonly PackageFilesContentItem[],
    zipBuffer?: Buffer,
    packageBundleMode?: PackageBundleMode,
  ): Promise<PreparedFilesBundle[]> {
    return this.payloadValidator.validatePackageFilesItems(packageVersion, items, zipBuffer, packageBundleMode);
  }

  /**
   * Executes Phase 0 (all bundles read-only) followed by Phase 1 (Sulla Files
   * writes into the shared `RollbackJournal`) for package-embedded `files`
   * items. Caller holds the canonically sorted package + targetPath locks.
   */
  async executePackagePhase0And1(
    packageSlug: string,
    templateId: string,
    author: string | null,
    preparedBundles: readonly PreparedFilesBundle[],
    overwrite: boolean,
    journal: RollbackJournal,
  ): Promise<{ authorityId: string; collectionId: string; staged: StagedFilesBundleInstall[] }> {
    const { authorityId, collectionId } = await this.storage.resolveScope();

    // Run Phase 0 for EVERY bundle before writing a single byte to Sulla Files.
    const plans: BundleInstallPlan[] = [];
    for (const prepared of preparedBundles) {
      plans.push(await this.planSingleBundle(
        prepared,
        packageSlug,
        authorityId,
        collectionId,
        overwrite,
      ));
    }

    // Run Phase 1 across all bundles sharing one RollbackJournal.
    const staged: StagedFilesBundleInstall[] = [];
    try {
      for (const plan of plans) {
        staged.push(await this.executePhase1Bundle(
          plan,
          templateId,
          packageSlug,
          author,
          authorityId,
          collectionId,
          journal,
        ));
      }
    } catch (err) {
      await this.rollbackFiles(journal, authorityId);
      throw err;
    }

    return { authorityId, collectionId, staged };
  }

  /**
   * Persists staged Files bundles and entries inside the caller's Phase 2
   * Postgres transaction.
   */
  async persistStagedBundlesInTransaction(
    stagedBundles: readonly StagedFilesBundleInstall[],
    client: InstalledFilesBundleQueryable,
  ): Promise<void> {
    for (const staged of stagedBundles) {
      await this.repository.upsertBundle({
        slug:         staged.prepared.slug,
        templateId:   staged.templateId,
        packageSlug:  staged.packageSlug,
        version:      staged.prepared.version,
        name:         staged.prepared.name,
        authorityId:  staged.authorityId,
        collectionId: staged.collectionId,
        targetPath:   staged.prepared.targetPath,
        isFilesApp:   staged.prepared.isFilesApp,
        manifest:     staged.prepared.manifest,
        author:       staged.author,
      }, client);

      await this.repository.replaceEntries(staged.prepared.slug, staged.writtenEntries, client);
    }
  }

  /**
   * MF-8 grant isolation:
   * - Fresh install: ALWAYS revoke any pre-existing grant for `(authorityId, collectionId, targetPath)`.
   * - In-place update where `_sulla-app.yaml` was removed: revoke any prior grant.
   * - In-place update where `_sulla-app.yaml` remains: preserve existing grant
   *   (`FilesAppGrantStore` already pins `manifestSha256` and invalidates if changed).
   * - NEVER calls `grant()` or `deny()`.
   */
  applyPostCommitGrants(stagedBundles: readonly StagedFilesBundleInstall[]): void {
    if (!this.grantStore) return;
    for (const staged of stagedBundles) {
      if (!staged.isUpdate || !staged.prepared.isFilesApp) {
        this.grantStore.revoke(staged.authorityId, staged.collectionId, staged.prepared.targetPath);
      }
    }
  }

  /**
   * Phase 3 compensation for standalone bundles (or Files-only portion of a
   * package rollback): rolls back Sulla Files mutations AND deletes fresh rows
   * or restores prior v1 snapshots in Postgres.
   */
  async compensatePhase3Failure(
    stagedBundles: readonly StagedFilesBundleInstall[],
    journal: RollbackJournal,
    authorityId: string,
    client?: InstalledFilesBundleQueryable,
  ): Promise<void> {
    await this.rollbackFiles(journal, authorityId);

    const applyDbRollback = async (tx: InstalledFilesBundleQueryable) => {
      for (const staged of stagedBundles) {
        if (staged.isUpdate && staged.previousSnapshot) {
          await this.repository.restoreSnapshot(staged.previousSnapshot, tx);
        } else {
          await this.repository.deleteBySlug(staged.prepared.slug, tx);
        }
      }
    };

    if (client) {
      await applyDbRollback(client);
    } else {
      await this.database.transaction(applyDbRollback);
    }
  }

  /**
   * Executes compensating Sulla Files rollback in strict reverse order.
   * Newly created files (including newly created `seedOnly` files) are
   * soft-deleted and purged from Trash so retries never collide; pre-existing
   * or 409-raced `seedOnly` files are never in the journal and never touched.
   */
  async rollbackFiles(journal: RollbackJournal, authorityId: string): Promise<void> {
    const entries = journal.entries();
    if (entries.length === 0) return;

    const errors: string[] = [];

    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      try {
        await this.storage.assertAuthorityUnchanged(authorityId);
        switch (entry.kind) {
        case 'file_created':
          await this.storage.deleteAndPurgeFile(entry.collectionId, entry.fileId, entry.path);
          break;
        case 'file_updated':
          await this.storage.restoreFileVersion(entry.fileId, entry.previousVersionId, entry.newVersionId);
          break;
        case 'file_deleted':
          await this.storage.restoreTrashedFile(entry.collectionId, entry.fileId, entry.path);
          break;
        case 'folder_created':
          await this.storage.deleteFolder(entry.collectionId, entry.path);
          break;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${ entry.kind }(${ entry.path }): ${ message }`);
        console.warn(`[marketplace-files] rollback step failed: ${ entry.kind } ${ entry.path }: ${ message }`);
      }
    }

    if (errors.length > 0) {
      console.error(`[marketplace-files] rollback completed with ${ errors.length } warning(s): ${ errors.join('; ') }`);
    }
  }

  /**
   * Read-only diff comparing an installed (or targetPath-present) Files bundle
   * against the verified latest Marketplace bundle.
   */
  async diffStandaloneFiles(
    detail: Pick<MarketplaceTemplateDetail, 'id' | 'slug' | 'version' | 'manifest'>,
    zipBuffer: Buffer,
    downloadHeaders?: MarketplaceDownloadHeaders,
  ): Promise<FilesBundleDiffResult> {
    this.signatureVerifier.verify(
      detail.manifest as MarketplaceSignatureManifest,
      zipBuffer,
      { requireSignature: true, headers: downloadHeaders },
    );

    const prepared = await this.payloadValidator.validateStandaloneBundle(
      detail.slug,
      detail.manifest as StandaloneFilesManifest,
      zipBuffer,
    );

    const { collectionId } = await this.storage.resolveScope();
    const existingBundle = await this.repository.findBySlug(prepared.slug);
    const trackedEntries = existingBundle ? await this.repository.listEntries(prepared.slug) : [];
    const trackedByRel = new Map(trackedEntries.map(e => [e.relativePath, e] as const));

    const liveFiles = await this.storage.listActiveFiles(collectionId, prepared.targetPath);
    const incomingByRel = new Map(prepared.files.map(f => [f.relativePath, f] as const));

    const added: string[] = [];
    const removed: string[] = [];
    const changed: string[] = [];
    const unchanged: string[] = [];
    const seedOnlyPreserved: string[] = [];
    const localConflicts: string[] = [];

    const prefix = `${ prepared.targetPath }/`;
    const liveByRel = new Map<string, LiveFilesRow>();
    for (const [fullPath, row] of liveFiles.entries()) {
      if (fullPath.startsWith(prefix)) {
        liveByRel.set(fullPath.slice(prefix.length), row);
      }
    }

    const allRels = [...new Set([...incomingByRel.keys(), ...liveByRel.keys()])].sort((a, b) => a.localeCompare(b));

    for (const rel of allRels) {
      const incoming = incomingByRel.get(rel);
      const live = liveByRel.get(rel);
      const tracked = trackedByRel.get(rel);

      if (incoming && !live) {
        added.push(rel);
        continue;
      }

      if (!incoming && live) {
        removed.push(rel);
        continue;
      }

      if (!incoming || !live) continue;

      if (incoming.seedOnly) {
        seedOnlyPreserved.push(rel);
        continue;
      }

      // Compare live content against incoming and tracked versions
      if (tracked && live.currentVersionId === tracked.installedVersionId) {
        if (tracked.contentSha256 === incoming.sha256) {
          unchanged.push(rel);
        } else {
          changed.push(rel);
        }
        continue;
      }

      const liveBytes = await this.storage.downloadFileBytes(live.id, live.currentVersionId || undefined);
      const liveSha = FilesBundlePayloadValidator.sha256Hex(liveBytes);
      if (liveSha === incoming.sha256) {
        unchanged.push(rel);
      } else {
        changed.push(rel);
        if (!tracked || liveSha !== tracked.contentSha256) {
          localConflicts.push(rel);
        }
      }
    }

    return {
      slug:             prepared.slug,
      targetPath:       prepared.targetPath,
      installedVersion: existingBundle?.version ?? null,
      remoteVersion:    prepared.version,
      added,
      removed,
      changed,
      unchanged,
      seedOnlyPreserved,
      localConflicts,
    };
  }

  /**
   * Uninstalls a standalone installed `files` bundle under canonically sorted
   * locks, respecting `removeData` semantics and revoking any Files App grant.
   */
  async uninstallStandaloneFiles(
    slug: string,
    options: FilesUninstallOptions = {},
  ): Promise<FilesBundleUninstallResult> {
    const initial = await this.repository.findBySlug(slug);
    if (!initial) {
      throw new Error(`Files bundle "${ slug }" is not installed.`);
    }

    const lockKeys = KeyedLockManager.buildLockKeys([initial.slug], [initial.targetPath]);

    return this.lockManager.withLocks(lockKeys, async () => {
      const current = await this.repository.findBySlug(slug);
      if (!current) {
        throw new Error(`Files bundle "${ slug }" is not installed.`);
      }
      if (current.packageSlug) {
        throw new Error(
          `Files bundle "${ slug }" belongs to package "${ current.packageSlug }". Uninstall the package instead.`,
        );
      }

      await this.storage.assertAuthorityUnchanged(current.authorityId);

      const entries = await this.repository.listEntries(slug);
      const outcome = await this.uninstallBundleFiles(current, entries, options.removeData === true);

      await this.database.transaction(async (client) => {
        await this.repository.deleteBySlug(slug, client);
      });

      const grantRevoked = this.grantStore
        ? this.grantStore.revoke(current.authorityId, current.collectionId, current.targetPath)
        : false;

      return { ...outcome, grantRevoked };
    });
  }

  /**
   * Uninstalls all `files` bundles belonging to a package (called by
   * `databaseInstaller.uninstallPackage` while holding package + targetPath locks).
   */
  async uninstallPackageBundles(
    packageSlug: string,
    removeData: boolean,
  ): Promise<FilesBundleUninstallResult[]> {
    const bundles = await this.repository.listByPackageSlug(packageSlug);
    for (const bundle of bundles) {
      await this.storage.assertAuthorityUnchanged(bundle.authorityId);
    }

    const results: FilesBundleUninstallResult[] = [];

    for (const bundle of bundles) {
      await this.storage.assertAuthorityUnchanged(bundle.authorityId);
      const entries = await this.repository.listEntries(bundle.slug);
      const outcome = await this.uninstallBundleFiles(bundle, entries, removeData);
      const grantRevoked = this.grantStore
        ? this.grantStore.revoke(bundle.authorityId, bundle.collectionId, bundle.targetPath)
        : false;
      results.push({ ...outcome, grantRevoked });
    }

    return results;
  }

  private async uninstallBundleFiles(
    bundle: InstalledFilesBundleRecord,
    entries: readonly InstalledFilesBundleEntryRecord[],
    removeData: boolean,
  ): Promise<Omit<FilesBundleUninstallResult, 'grantRevoked'>> {
    const liveFiles = await this.storage.listActiveFiles(bundle.collectionId, bundle.targetPath);
    const removedPaths: string[] = [];
    const preservedPaths: string[] = [];
    const trackedFullPaths = new Set<string>();

    for (const entry of entries) {
      const fullPath = `${ bundle.targetPath }/${ entry.relativePath }`;
      trackedFullPaths.add(fullPath);
      const live = liveFiles.get(fullPath);
      if (!live) continue;

      if (entry.seedOnly) {
        if (!removeData) {
          preservedPaths.push(entry.relativePath);
          continue;
        }
        // removeData=true: soft-delete tracked seedOnly files to Sulla Files Trash.
        await this.storage.softDeleteFile(live.id);
        removedPaths.push(entry.relativePath);
        continue;
      }

      // Non-seed tracked file: only remove if live version or SHA-256 still matches installed copy.
      // Purge after disposal review so a subsequent reinstall never collides (409) with trashed non-seed paths.
      const unchanged = await this.isLiveFileUnchanged(live, entry);
      if (!unchanged) {
        preservedPaths.push(entry.relativePath);
        continue;
      }

      await this.storage.deleteAndPurgeFile(bundle.collectionId, live.id, fullPath);
      removedPaths.push(entry.relativePath);
    }

    // Untracked user files (e.g. user-created data.json) are NEVER deleted.
    const prefix = `${ bundle.targetPath }/`;
    for (const fullPath of liveFiles.keys()) {
      if (!trackedFullPaths.has(fullPath) && fullPath.startsWith(prefix)) {
        preservedPaths.push(fullPath.slice(prefix.length));
      }
    }

    removedPaths.sort((a, b) => a.localeCompare(b));
    preservedPaths.sort((a, b) => a.localeCompare(b));

    return {
      slug:       bundle.slug,
      targetPath: bundle.targetPath,
      removedPaths,
      preservedPaths,
    };
  }

  private async planSingleBundle(
    prepared: PreparedFilesBundle,
    packageSlug: string | null,
    authorityId: string,
    collectionId: string,
    overwrite: boolean,
  ): Promise<BundleInstallPlan> {
    // Ownership check (MF-6): UNIQUE(authority_id, collection_id, target_path)
    const ownerByTarget = await this.repository.findByTargetPath(authorityId, collectionId, prepared.targetPath);
    if (ownerByTarget && ownerByTarget.slug !== prepared.slug) {
      throw new Error(
        `Target path "${ prepared.targetPath }" is already owned by installed bundle "${ ownerByTarget.slug }".`,
      );
    }
    if (ownerByTarget && ownerByTarget.packageSlug !== packageSlug) {
      const ownerLabel = ownerByTarget.packageSlug ? `package "${ ownerByTarget.packageSlug }"` : `standalone bundle "${ ownerByTarget.slug }"`;
      throw new Error(
        `Target path "${ prepared.targetPath }" is owned by ${ ownerLabel } and cannot be overwritten by a different owner.`,
      );
    }

    const existingSnapshot = await this.repository.captureSnapshot(prepared.slug);
    if (existingSnapshot) {
      if (existingSnapshot.bundle.packageSlug !== packageSlug) {
        const ownerLabel = existingSnapshot.bundle.packageSlug ? `package "${ existingSnapshot.bundle.packageSlug }"` : 'standalone Files bundle';
        throw new Error(`Files bundle "${ prepared.slug }" is already owned by ${ ownerLabel }.`);
      }
      if (
        existingSnapshot.bundle.authorityId === authorityId &&
        existingSnapshot.bundle.collectionId === collectionId &&
        existingSnapshot.bundle.targetPath !== prepared.targetPath
      ) {
        throw new Error(
          `Installed bundle "${ prepared.slug }" is bound to "${ existingSnapshot.bundle.targetPath }" and cannot relocate to "${ prepared.targetPath }". Uninstall first.`,
        );
      }
    }

    const isUpdate = existingSnapshot !== null;
    const trackedByRel = new Map(
      (existingSnapshot?.entries ?? []).map(entry => [entry.relativePath, entry] as const),
    );

    const [liveFiles, existingFolders] = await Promise.all([
      this.storage.listActiveFiles(collectionId, prepared.targetPath),
      this.storage.listExistingFolders(collectionId),
    ]);

    const actions: PlannedAction[] = [];
    const conflicts: string[] = [];
    const warnings: string[] = [];
    const incomingRelSet = new Set(prepared.files.map(f => f.relativePath));

    for (const file of prepared.files) {
      const fullPath = `${ prepared.targetPath }/${ file.relativePath }`;
      const live = liveFiles.get(fullPath);
      const tracked = trackedByRel.get(file.relativePath);

      if (file.seedOnly) {
        if (live) {
          actions.push({ kind: 'skip_seedOnly', file, live, tracked });
        } else {
          actions.push({ kind: 'create_seedOnly', file });
        }
        continue;
      }

      if (!live) {
        actions.push({ kind: 'create', file });
        continue;
      }

      if (!isUpdate) {
        if (overwrite) {
          actions.push({ kind: 'update', file, live });
        } else {
          conflicts.push(file.relativePath);
        }
        continue;
      }

      // In-place update for an existing non-seed file
      if (tracked && live.currentVersionId === tracked.installedVersionId) {
        if (tracked.contentSha256 === file.sha256) {
          actions.push({ kind: 'keep_unchanged', file, live });
        } else {
          actions.push({ kind: 'update', file, live });
        }
        continue;
      }

      const unchanged = tracked ? await this.isLiveFileUnchanged(live, tracked) : false;
      if (unchanged || overwrite) {
        actions.push({ kind: 'update', file, live });
      } else {
        conflicts.push(file.relativePath);
      }
    }

    if (conflicts.length > 0) {
      throw new Error(
        `Local edits detected in "${ prepared.targetPath }" for: ${ conflicts.join(', ') }. Re-run with overwrite:true to replace modified non-seed files (seedOnly files are always preserved).`,
      );
    }

    // Schedule removed v1 unmodified non-seed files for deletion with rollback entry.
    if (isUpdate && existingSnapshot) {
      for (const tracked of existingSnapshot.entries) {
        if (incomingRelSet.has(tracked.relativePath)) continue;
        if (tracked.seedOnly) continue;

        const fullPath = `${ prepared.targetPath }/${ tracked.relativePath }`;
        const live = liveFiles.get(fullPath);
        if (!live) continue;

        const unchanged = await this.isLiveFileUnchanged(live, tracked);
        if (unchanged) {
          actions.push({ kind: 'delete_removed', tracked, live });
        } else {
          warnings.push(`Preserved locally modified removed file: ${ tracked.relativePath }`);
        }
      }
    }

    return {
      prepared,
      isUpdate,
      previousSnapshot: existingSnapshot,
      existingFolders,
      actions,
      warnings,
    };
  }

  private async executePhase1Bundle(
    plan: BundleInstallPlan,
    templateId: string,
    packageSlug: string | null,
    author: string | null,
    authorityId: string,
    collectionId: string,
    journal: RollbackJournal,
  ): Promise<StagedFilesBundleInstall> {
    const { prepared } = plan;

    // 1. Ensure targetRoot, targetPath, and all nested parent folders exist (top-down)
    const requiredFolders = this.computeRequiredFolders(prepared);
    for (const folder of requiredFolders) {
      if (plan.existingFolders.has(folder)) continue;
      await this.storage.assertAuthorityUnchanged(authorityId);
      const { created } = await this.storage.createFolder(collectionId, folder);
      if (created) {
        journal.record({ kind: 'folder_created', collectionId, path: folder });
        plan.existingFolders.add(folder);
      }
    }

    const writtenEntries: UpsertInstalledFilesBundleEntryInput[] = [];

    // 2. Execute planned writes & deletions
    for (const action of plan.actions) {
      await this.storage.assertAuthorityUnchanged(authorityId);

      switch (action.kind) {
      case 'skip_seedOnly':
        writtenEntries.push({
          relativePath:       action.file.relativePath,
          fileId:             action.live.id,
          installedVersionId: action.live.currentVersionId,
          contentSha256:      action.tracked?.contentSha256 ?? action.file.sha256,
          seedOnly:           true,
          skippedExisting:    true,
        });
        break;

      case 'keep_unchanged':
        writtenEntries.push({
          relativePath:       action.file.relativePath,
          fileId:             action.live.id,
          installedVersionId: action.live.currentVersionId,
          contentSha256:      action.file.sha256,
          seedOnly:           false,
          skippedExisting:    false,
        });
        break;

      case 'create_seedOnly': {
        const fullPath = `${ prepared.targetPath }/${ action.file.relativePath }`;
        const upload = await this.storage.createFileIfAbsent(
          collectionId,
          fullPath,
          action.file.content,
          action.file.mime,
        );
        if (!upload.ok) {
          // 409 race on seedOnly: treat as preserved/skipped; NEVER clobber and NEVER record in rollback journal!
          const existing = await this.resolveRacedLiveFile(collectionId, prepared.targetPath, fullPath, upload);
          writtenEntries.push({
            relativePath:       action.file.relativePath,
            fileId:             existing.fileId,
            installedVersionId: existing.versionId,
            contentSha256:      action.file.sha256,
            seedOnly:           true,
            skippedExisting:    true,
          });
          break;
        }
        journal.record({
          kind:         'file_created',
          collectionId,
          fileId:       upload.fileId,
          path:         fullPath,
          versionId:    upload.versionId,
        });
        writtenEntries.push({
          relativePath:       action.file.relativePath,
          fileId:             upload.fileId,
          installedVersionId: upload.versionId,
          contentSha256:      action.file.sha256,
          seedOnly:           true,
          skippedExisting:    false,
        });
        break;
      }

      case 'create': {
        const fullPath = `${ prepared.targetPath }/${ action.file.relativePath }`;
        const upload = await this.storage.createFileIfAbsent(
          collectionId,
          fullPath,
          action.file.content,
          action.file.mime,
        );
        if (!upload.ok) {
          throw new Error(upload.message);
        }
        journal.record({
          kind:         'file_created',
          collectionId,
          fileId:       upload.fileId,
          path:         fullPath,
          versionId:    upload.versionId,
        });
        writtenEntries.push({
          relativePath:       action.file.relativePath,
          fileId:             upload.fileId,
          installedVersionId: upload.versionId,
          contentSha256:      action.file.sha256,
          seedOnly:           false,
          skippedExisting:    false,
        });
        break;
      }

      case 'update': {
        const fullPath = `${ prepared.targetPath }/${ action.file.relativePath }`;
        const upload = await this.storage.uploadFile(
          collectionId,
          fullPath,
          action.file.content,
          action.file.mime,
          action.live.currentVersionId,
        );
        if (!upload.ok) {
          throw new Error(upload.message);
        }
        journal.record({
          kind:              'file_updated',
          collectionId,
          fileId:            upload.fileId,
          path:              fullPath,
          previousVersionId: action.live.currentVersionId,
          newVersionId:      upload.versionId,
        });
        writtenEntries.push({
          relativePath:       action.file.relativePath,
          fileId:             upload.fileId,
          installedVersionId: upload.versionId,
          contentSha256:      action.file.sha256,
          seedOnly:           false,
          skippedExisting:    false,
        });
        break;
      }

      case 'delete_removed': {
        const fullPath = `${ prepared.targetPath }/${ action.tracked.relativePath }`;
        await this.storage.softDeleteFile(action.live.id);
        journal.record({
          kind:              'file_deleted',
          collectionId,
          fileId:            action.live.id,
          path:              fullPath,
          previousVersionId: action.live.currentVersionId,
        });
        break;
      }
      }
    }

    writtenEntries.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    return {
      prepared,
      templateId,
      packageSlug,
      author,
      authorityId,
      collectionId,
      isUpdate:         plan.isUpdate,
      previousSnapshot: plan.previousSnapshot,
      writtenEntries,
      warnings:         plan.warnings,
    };
  }

  private async resolveRacedLiveFile(
    collectionId: string,
    targetPath: string,
    fullPath: string,
    conflict: { fileId?: string; currentVersionId?: string },
  ): Promise<{ fileId: string; versionId: string }> {
    if (conflict.fileId && conflict.currentVersionId) {
      return { fileId: conflict.fileId, versionId: conflict.currentVersionId };
    }
    const active = await this.storage.listActiveFiles(collectionId, targetPath);
    const live = active.get(fullPath);
    return {
      fileId:    live?.id ?? conflict.fileId ?? '',
      versionId: live?.currentVersionId ?? conflict.currentVersionId ?? '',
    };
  }

  private computeRequiredFolders(prepared: PreparedFilesBundle): string[] {
    const folders = new Set<string>();
    folders.add(prepared.targetRoot);
    folders.add(prepared.targetPath);

    for (const file of prepared.files) {
      const parts = file.relativePath.split('/');
      for (let i = 1; i < parts.length; i++) {
        folders.add(`${ prepared.targetPath }/${ parts.slice(0, i).join('/') }`);
      }
    }

    return [...folders].sort((a, b) => {
      const depthDiff = a.split('/').length - b.split('/').length;
      return depthDiff !== 0 ? depthDiff : a.localeCompare(b);
    });
  }

  private async isLiveFileUnchanged(
    live: LiveFilesRow,
    tracked: InstalledFilesBundleEntryRecord,
  ): Promise<boolean> {
    if (live.currentVersionId && live.currentVersionId === tracked.installedVersionId) {
      return true;
    }
    try {
      const bytes = await this.storage.downloadFileBytes(live.id, live.currentVersionId || undefined);
      return FilesBundlePayloadValidator.sha256Hex(bytes) === tracked.contentSha256;
    } catch {
      return false;
    }
  }
}
