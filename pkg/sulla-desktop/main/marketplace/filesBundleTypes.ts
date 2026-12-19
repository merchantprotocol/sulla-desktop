// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Frozen Cloud <-> Desktop TypeScript contracts and static policy constants
 * for Marketplace Files and Files Apps bundles (Epic C).
 */

export const ALLOWED_FILES_TARGET_ROOTS = ['Dashboards', 'Templates', 'Documents'] as const;
export type FilesTargetRoot = (typeof ALLOWED_FILES_TARGET_ROOTS)[number];

/** MF-4: Reserved app/folder metadata filenames that require policy validation. */
export const RESERVED_APP_METADATA_FILES = [
  '_sulla-app.yaml',
  '_sulla-app.yml',
  '_folder-metadata.yaml',
  '_folder-metadata.yml',
] as const;
export type ReservedAppMetadataFile = (typeof RESERVED_APP_METADATA_FILES)[number];

export interface FilesBundleLimits {
  readonly maxCompressedBytes:           number;
  readonly maxUnpackedBytes:             number;
  readonly maxEntries:                   number;
  readonly maxSingleFileBytes:           number;
  readonly maxInlineFilesPerItem:        number;
  readonly maxInlineDecodedBytesPerItem: number;
  readonly maxInlineTotalFiles:          number;
  readonly maxInlineTotalDecodedBytes:   number;
  readonly maxPathDepth:                 number;
  readonly maxSegmentLength:             number;
}

/**
 * Cohesive static policy value object owning all frozen Marketplace Files
 * bundle constraints, path patterns, and canonical zip-prefix rules.
 */
export class FilesBundlePolicyConstants {
  static readonly ALLOWED_FILES_TARGET_ROOTS: readonly FilesTargetRoot[] = Object.freeze([
    ...ALLOWED_FILES_TARGET_ROOTS,
  ]);

  /** CD-4: Canonical marketplace slug (1-64 lowercase alphanumeric + hyphen segments). */
  static readonly MARKETPLACE_SLUG_RE: RegExp = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

  /** CD-4: Canonical Files target path `<AllowedRoot>/<slug>`. */
  static readonly FILES_TARGET_PATH_RE: RegExp = /^(Dashboards|Templates|Documents)\/(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

  /** MF-4: Allowed HTML/HTM page filename inside a Files App bundle. */
  static readonly FILES_APP_PAGE_FILENAME_RE: RegExp = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:html|htm)$/i;

  static readonly FILES_BUNDLE_LIMITS: Readonly<FilesBundleLimits> = Object.freeze({
    maxCompressedBytes:           25 * 1024 * 1024,
    maxUnpackedBytes:             20 * 1024 * 1024,
    maxEntries:                   2000,
    maxSingleFileBytes:           5 * 1024 * 1024,
    maxInlineFilesPerItem:        100,
    maxInlineDecodedBytesPerItem: 512 * 1024,
    maxInlineTotalFiles:          200,
    maxInlineTotalDecodedBytes:   650 * 1024,
    maxPathDepth:                 8,
    maxSegmentLength:             128,
  });

  /** MF-4: Reserved app/folder metadata filenames that require policy validation. */
  static readonly RESERVED_APP_METADATA_FILES: readonly ReservedAppMetadataFile[] = Object.freeze([
    ...RESERVED_APP_METADATA_FILES,
  ]);

  /** CD-1: Canonical zip-backed package path prefix (`files/<itemSlug>/<relPath>`). */
  static readonly PACKAGE_FILES_ZIP_PREFIX = 'files/' as const;

  static readonly ALLOWED_ENV_TEMPLATE_RE: RegExp = /^\.env\.(?:example|sample|template)$/;
  static readonly DOT_ENV_RE: RegExp = /^\.env(?:\..+)?$/;
  static readonly PROHIBITED_DIRS_LOWER: readonly string[] = Object.freeze([
    '.git',
    'node_modules',
  ]);
  static readonly PROHIBITED_BASENAMES_LOWER: readonly string[] = Object.freeze([
    'data.json',
    '.ds_store',
    'thumbs.db',
  ]);
  static readonly PROHIBITED_SENSITIVE_EXT_RE: RegExp = /\.(?:pem|key|p12|pfx)$/i;
  static readonly PROHIBITED_DB_EXT_RE: RegExp = /\.db(?:-(?:wal|shm|journal))?$/i;
  static readonly PROHIBITED_SQLITE_EXT_RE: RegExp = /\.sqlite[^/]*$/i;
  static readonly PROHIBITED_SSH_KEY_RE: RegExp = /^(?:id_rsa|id_ed25519)/i;

  private constructor() {}

  static isAllowedTargetRoot(value: unknown): value is FilesTargetRoot {
    return typeof value === 'string' &&
      (FilesBundlePolicyConstants.ALLOWED_FILES_TARGET_ROOTS as readonly string[]).includes(value);
  }

  static isValidSlug(value: string): boolean {
    return FilesBundlePolicyConstants.MARKETPLACE_SLUG_RE.test(value);
  }

  static isValidTargetPath(value: string): boolean {
    return FilesBundlePolicyConstants.FILES_TARGET_PATH_RE.test(value);
  }

  static isValidAppPageFilename(value: string): boolean {
    return FilesBundlePolicyConstants.FILES_APP_PAGE_FILENAME_RE.test(value);
  }

  static isReservedAppMetadataFile(filename: string): filename is ReservedAppMetadataFile {
    return (FilesBundlePolicyConstants.RESERVED_APP_METADATA_FILES as readonly string[]).includes(filename);
  }

  static isReservedAppMetadataFilename(filename: string): boolean {
    const lower = filename.toLowerCase();

    return (FilesBundlePolicyConstants.RESERVED_APP_METADATA_FILES as readonly string[]).some(
      reserved => reserved.toLowerCase() === lower,
    );
  }

  static isAllowedEnvTemplate(leafSegment: string): boolean {
    return FilesBundlePolicyConstants.ALLOWED_ENV_TEMPLATE_RE.test(leafSegment);
  }

  static prohibitedPathReason(relativePath: string): string | null {
    const segments = relativePath.split('/');
    for (const segment of segments) {
      const lower = segment.toLowerCase();
      if (FilesBundlePolicyConstants.PROHIBITED_DIRS_LOWER.includes(lower)) {
        return `prohibited directory "${ segment }" is not allowed in Files bundles`;
      }
    }

    const leaf = segments[segments.length - 1] ?? '';
    const leafLower = leaf.toLowerCase();

    if (FilesBundlePolicyConstants.PROHIBITED_BASENAMES_LOWER.includes(leafLower)) {
      return `prohibited file "${ leaf }" is not allowed in Files bundles`;
    }
    if (
      FilesBundlePolicyConstants.DOT_ENV_RE.test(leafLower) &&
      !FilesBundlePolicyConstants.ALLOWED_ENV_TEMPLATE_RE.test(leaf)
    ) {
      return `environment file "${ leaf }" is not allowed in Files bundles (only .env.example, .env.sample, .env.template are permitted)`;
    }
    if (FilesBundlePolicyConstants.PROHIBITED_DB_EXT_RE.test(leafLower)) {
      return `database file "${ leaf }" is not allowed in Files bundles`;
    }
    if (FilesBundlePolicyConstants.PROHIBITED_SQLITE_EXT_RE.test(leafLower)) {
      return `SQLite file "${ leaf }" is not allowed in Files bundles`;
    }
    if (FilesBundlePolicyConstants.PROHIBITED_SENSITIVE_EXT_RE.test(leafLower)) {
      return `sensitive key/certificate file "${ leaf }" is not allowed in Files bundles`;
    }
    if (FilesBundlePolicyConstants.PROHIBITED_SSH_KEY_RE.test(leafLower)) {
      return `SSH key file "${ leaf }" is not allowed in Files bundles`;
    }

    return null;
  }

  static parseTargetPath(targetPath: string): { targetRoot: FilesTargetRoot; targetSlug: string } | null {
    if (!FilesBundlePolicyConstants.FILES_TARGET_PATH_RE.test(targetPath)) return null;
    const slashIndex = targetPath.indexOf('/');
    const targetRoot = targetPath.slice(0, slashIndex) as FilesTargetRoot;
    const targetSlug = targetPath.slice(slashIndex + 1);

    return { targetRoot, targetSlug };
  }

  static packageFilesZipEntryPath(itemSlug: string, relativePath: string): string {
    const cleanRelative = relativePath.replace(/^\/+/, '');

    return `${ FilesBundlePolicyConstants.PACKAGE_FILES_ZIP_PREFIX }${ itemSlug }/${ cleanRelative }`;
  }
}

export const MARKETPLACE_SLUG_RE = FilesBundlePolicyConstants.MARKETPLACE_SLUG_RE;
export const FILES_TARGET_PATH_RE = FilesBundlePolicyConstants.FILES_TARGET_PATH_RE;
export const FILES_APP_PAGE_FILENAME_RE = FilesBundlePolicyConstants.FILES_APP_PAGE_FILENAME_RE;
export const FILES_BUNDLE_LIMITS = FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS;
export const PACKAGE_FILES_ZIP_PREFIX = FilesBundlePolicyConstants.PACKAGE_FILES_ZIP_PREFIX;

/** CD-2: App-manifest metadata projected onto FilesSummary when `_sulla-app.yaml` is present. */
export interface FilesAppSummary {
  name:         string;
  description?: string;
  entry:        string;
  pages:        string[];
  files: {
    enabled: boolean;
    read:    string[];
    write:   string[];
  };
  chat: {
    enabled: boolean;
    agentId: string | null;
  };
}

/** CD-2: Shared summary contract for standalone Files listings and browse/detail rows. */
export interface FilesSummary {
  targetRoot:     FilesTargetRoot;
  targetSlug:     string;
  targetPath:     string;
  fileCount:      number;
  totalBytes:     number;
  seedOnly:       string[];
  hasAppManifest: boolean;
  app?:           FilesAppSummary;
}

export interface FilesBundleManifestFile {
  path:       string;
  size?:      number;
  sizeBytes?: number;
  sha256:     string;
  mime?:      string;
  seedOnly?:  boolean;
}

export interface FilesManifestMetadata {
  slug?:        string;
  name:         string;
  title?:       string;
  description?: string;
  tagline?:     string;
  version:      string;
  tags?:        string[];
  category?:    string;
  license?:     string;
  author?:      unknown;
  changelog?:   string;
  [key: string]: unknown;
}

export interface FilesManifestBundle {
  bundleSchemaVersion: number;
  totalSize:           number;
  files:               FilesBundleManifestFile[];
}

export interface FilesManifestPreviews {
  coreDoc?: string;
  readme?:  string;
  [key: string]: string | undefined;
}

export interface FilesManifestSignature {
  algorithm: 'ed25519';
  keyId:     string;
  value:     string;
}

/** Standalone `sulla/v3` Files manifest submitted to Cloud and verified on Desktop. */
export interface StandaloneFilesManifest {
  apiVersion:      'sulla/v3';
  kind:            'Files';
  manifestVersion: 1;
  metadata:        FilesManifestMetadata;
  filesSummary:    FilesSummary;
  bundle:          FilesManifestBundle;
  previews?:       FilesManifestPreviews;
  integrity?:      string;
  signature?:      FilesManifestSignature;
  exportedAt?:     string;
  exportedBy?:     { host?: string; sullaVersion?: string | null };
  [key: string]:   unknown;
}

export type PackageBundleMode = 'zip' | 'inline';

export interface PackageFilesInlineEntry {
  path:       string;
  encoding:   'base64' | 'utf8';
  content:    string;
  size?:      number;
  sizeBytes?: number;
  sha256:     string;
  mime?:      string;
  seedOnly?:  boolean;
}

/** CD-3: Package `contents[]` item contract for bundled Files / Files Apps. */
export interface PackageFilesContentItem {
  kind:          'files';
  slug:          string;
  version?:      string;
  bundleMode?:   PackageBundleMode;
  targetRoot?:   FilesTargetRoot;
  targetSlug?:   string;
  targetPath?:   string;
  filesSummary?: FilesSummary;
  manifest:      StandaloneFilesManifest | Record<string, unknown>;
  zipPrefix?:    string;
  bundlePrefix?: string;
  files?:        FilesBundleManifestFile[];
  inlineFiles?:  PackageFilesInlineEntry[];
}

/** Database row projection for `installed_files_bundles` (migration 0206). */
export interface InstalledFilesBundleRecord {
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
  installedAt:  string;
  updatedAt:    string;
}

/** Database row projection for `installed_files_bundle_entries` (migration 0206). */
export interface InstalledFilesBundleEntryRecord {
  bundleSlug:         string;
  relativePath:       string;
  fileId:             string;
  installedVersionId: string;
  contentSha256:      string;
  seedOnly:           boolean;
  skippedExisting:    boolean;
  updatedAt:          string;
}

export interface FilesUninstallOptions {
  removeData?: boolean;
}

export interface FilesInstallOptions {
  overwrite?: boolean;
}
