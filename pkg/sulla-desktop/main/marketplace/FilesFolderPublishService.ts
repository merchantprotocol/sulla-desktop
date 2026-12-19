// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as yazl from 'yazl';

import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';
import { getSullaFilesClient, type SullaFilesClient } from '@pkg/main/sullaFilesClient';

import { submitManifest, uploadBundle, type SubmitManifestResult, type UploadBundleResult } from './client';
import {
  ALLOWED_FILES_TARGET_ROOTS,
  FILES_BUNDLE_LIMITS,
  PACKAGE_FILES_ZIP_PREFIX,
  type FilesBundleLimits,
  type FilesBundleManifestFile,
  type FilesManifestMetadata,
  type FilesManifestPreviews,
  type FilesSummary,
  type FilesTargetRoot,
  type PackageFilesContentItem,
  type StandaloneFilesManifest,
} from './filesBundleTypes';
import {
  FilesBundleValidator,
  type FilesBundleInputEntry,
  type FilesBundleValidationResult,
  type ValidatedFilesBundleEntry,
} from './FilesBundleValidator';
import { FilesPublishSanitizer, type FilesSanitizerFinding } from './FilesPublishSanitizer';

export type FilesFolderClient = Pick<SullaFilesClient, 'json' | 'request' | 'currentAuthorityId'>;

export interface FilesFolderOverrides {
  name?:        string;
  description?: string;
  version?:     string;
  tags?:        string[];
}

export interface PrepareFilesFolderOptions {
  slug?:         string;
  targetPath?:   string;
  sourcePath?:   string;
  collectionId?: string;
  seedOnly?:     readonly string[];
  exclude?:      readonly string[];
  overrides?:    FilesFolderOverrides;
}

export interface PreparedFilesBundleEntry {
  relativePath: string;
  content:      Buffer;
  sizeBytes:    number;
  sha256:       string;
  mime?:        string;
  seedOnly:     boolean;
}

export interface PreparedFilesBundle {
  slug:         string;
  version:      string;
  collectionId: string;
  sourceFolder: string;
  targetRoot:   FilesTargetRoot;
  targetSlug:   string;
  targetPath:   string;
  filesSummary: FilesSummary;
  metadata:     FilesManifestMetadata;
  manifest:     StandaloneFilesManifest;
  entries:      PreparedFilesBundleEntry[];
  excluded:     string[];
}

export type ValidateFilesFolderResult =
  | {
      ok:       true;
      prepared: PreparedFilesBundle;
      excluded: string[];
      findings: [];
      errors:   [];
    }
  | {
      ok:       false;
      errors:   string[];
      findings: FilesSanitizerFinding[];
      excluded: string[];
    };

export interface FilesFolderPublishResult {
  templateId:    string;
  slug:          string;
  targetPath:    string;
  bundle_status: 'uploaded';
  bundle_size:   number;
  status:        'pending' | 'approved';
  warnings?:     string[];
}

export interface FilesFolderPublishServiceDeps {
  filesClient?:    FilesFolderClient;
  validator?:      FilesBundleValidator;
  sanitizer?:      FilesPublishSanitizer;
  manifestBuilder?: FilesManifestBuilder;
  limits?:         Readonly<FilesBundleLimits>;
  submitManifest?: (payload: Parameters<typeof submitManifest>[0]) => Promise<SubmitManifestResult>;
  uploadBundle?:   (templateId: string, zipPath: string) => Promise<UploadBundleResult>;
}

interface FilesCollectionRecord {
  id:                   string;
  name?:                string;
  kind?:                string;
  compatibility_state?: string | null;
  agent_run_id?:        string | null;
  system_area?:         string | null;
  systemArea?:          string | null;
  published?:           boolean;
  legacy_source?:       boolean;
}

interface SullaFilesRow {
  id?:                 string;
  path?:               string;
  size?:               number | string;
  mime?:               string;
  current_version_id?: string | null;
  deleted_at?:         unknown;
}

/**
 * Pure manifest builder for standalone `kind: 'files'` (`sulla/v3`) listings
 * and package-embedded `PackageFilesContentItem` entries (CD-2, CD-3).
 */
export class FilesManifestBuilder {
  private static readonly MANIFEST_API_VERSION = 'sulla/v3' as const;
  private static readonly MANIFEST_KIND = 'Files' as const;
  private static readonly MANIFEST_VERSION = 1 as const;
  private static readonly BUNDLE_SCHEMA_VERSION = 1 as const;

  constructor(
    private readonly validator: FilesBundleValidator = new FilesBundleValidator(),
    private readonly sanitizer: FilesPublishSanitizer = new FilesPublishSanitizer(),
    private readonly hostnameProvider: () => string = () => os.hostname(),
    private readonly sullaVersionProvider: () => string | null = () => process.env.npm_package_version ?? null,
    private readonly nowProvider: () => Date = () => new Date(),
  ) {}

  buildFromValidation(params: {
    validation: Extract<FilesBundleValidationResult, { ok: true }>;
    overrides?: FilesFolderOverrides;
  }): {
    entries:  PreparedFilesBundleEntry[];
    metadata: FilesManifestMetadata;
    manifest: StandaloneFilesManifest;
    version:  string;
  } {
    const { validation, overrides } = params;
    const slug = validation.slug;
    const version = overrides?.version?.trim() || '1.0.0';
    const name = overrides?.name?.trim() || validation.appSummary?.name || slug;
    const description = overrides?.description ?? validation.appSummary?.description ?? '';
    const tags = this.uniqueStrings(overrides?.tags ?? []);

    const entries: PreparedFilesBundleEntry[] = validation.entries.map((entry: ValidatedFilesBundleEntry) => ({
      relativePath: entry.relativePath,
      content:      entry.content,
      sizeBytes:    entry.sizeBytes,
      sha256:       this.sha256Hex(entry.content),
      ...(entry.mime ? { mime: entry.mime } : {}),
      seedOnly:     entry.seedOnly,
    }));

    const bundleFiles: FilesBundleManifestFile[] = entries.map(entry => ({
      path:   `${ slug }/${ entry.relativePath }`,
      size:   entry.sizeBytes,
      sha256: entry.sha256,
      ...(entry.mime ? { mime: entry.mime } : {}),
      ...(entry.seedOnly ? { seedOnly: true } : {}),
    }));

    const previews = this.extractPreviews(entries);
    const metadata: FilesManifestMetadata = {
      slug,
      name,
      description,
      version,
      tags,
    };

    const manifest: StandaloneFilesManifest = {
      apiVersion:      FilesManifestBuilder.MANIFEST_API_VERSION,
      kind:            FilesManifestBuilder.MANIFEST_KIND,
      manifestVersion: FilesManifestBuilder.MANIFEST_VERSION,
      metadata,
      filesSummary:    validation.filesSummary,
      bundle:          {
        bundleSchemaVersion: FilesManifestBuilder.BUNDLE_SCHEMA_VERSION,
        totalSize:           validation.totalBytes,
        files:               bundleFiles,
      },
      ...(previews ? { previews } : {}),
      exportedAt:      this.nowProvider().toISOString(),
      exportedBy:      {
        host:         this.hostnameProvider(),
        sullaVersion: this.sullaVersionProvider(),
      },
    };

    return { entries, metadata, manifest, version };
  }

  buildFromDirectory(params: {
    slug:       string;
    bundleRoot: string;
    targetPath?: string;
    seedOnly?:  readonly string[];
    exclude?:   readonly string[];
    overrides?: FilesFolderOverrides;
  }): StandaloneFilesManifest {
    const resolvedTarget = this.resolveTargetForDirectory(params.slug, params.targetPath);
    const rawEntries = this.readDirectoryEntries(params.bundleRoot, params.exclude);
    const sanitized = this.sanitizer.sanitize(rawEntries, params.exclude);

    if (!sanitized.ok) {
      throw new Error(this.sanitizer.formatFindingsError(sanitized.findings));
    }

    const validation = this.validator.validateBundle({
      targetPath: resolvedTarget.targetPath,
      slug:       resolvedTarget.slug,
      entries:    sanitized.included,
      seedOnly:   params.seedOnly,
    });

    if (!validation.ok) {
      throw new Error(`Files bundle validation failed:\n${ validation.errors.map(err => `  - ${ err }`).join('\n') }`);
    }

    return this.buildFromValidation({ validation, overrides: params.overrides }).manifest;
  }

  toPackageContentItem(prepared: PreparedFilesBundle): PackageFilesContentItem {
    const bundlePrefix = `${ PACKAGE_FILES_ZIP_PREFIX }${ prepared.slug }/`;
    const manifestFiles = prepared.entries.map(entry => ({
      path:      entry.relativePath,
      sha256:    entry.sha256,
      sizeBytes: entry.sizeBytes,
      ...(entry.seedOnly ? { seedOnly: true } : {}),
    }));
    const itemFiles: FilesBundleManifestFile[] = prepared.entries.map(entry => ({
      path:   entry.relativePath,
      size:   entry.sizeBytes,
      sha256: entry.sha256,
      ...(entry.mime ? { mime: entry.mime } : {}),
      ...(entry.seedOnly ? { seedOnly: true } : {}),
    }));

    return {
      kind:         'files',
      slug:         prepared.slug,
      version:      prepared.version,
      bundleMode:   'zip',
      targetRoot:   prepared.targetRoot,
      targetSlug:   prepared.targetSlug,
      targetPath:   prepared.targetPath,
      filesSummary: prepared.filesSummary,
      zipPrefix:    bundlePrefix,
      files:        itemFiles,
      manifest:     {
        apiVersion:      FilesManifestBuilder.MANIFEST_API_VERSION,
        kind:            FilesManifestBuilder.MANIFEST_KIND,
        manifestVersion: FilesManifestBuilder.MANIFEST_VERSION,
        metadata:        prepared.metadata,
        filesSummary:    prepared.filesSummary,
        bundleMode:      'zip',
        bundlePrefix,
        files:           manifestFiles,
      },
    };
  }

  private resolveTargetForDirectory(slug: string, explicitTargetPath?: string): { targetPath: string; slug: string } {
    if (explicitTargetPath) {
      const check = this.validator.validateTargetPath(explicitTargetPath);

      if (!check.ok) throw new Error(check.error);

      const effectiveSlug = slug.includes('/') ? check.targetSlug : (slug.trim() || check.targetSlug);
      const slugCheck = this.validator.validateSlug(effectiveSlug, 'slug');

      if (!slugCheck.ok) throw new Error(slugCheck.error);

      return { targetPath: check.targetPath, slug: effectiveSlug };
    }

    const fromSlug = this.validator.validateTargetPath(slug);

    if (fromSlug.ok) {
      return { targetPath: fromSlug.targetPath, slug: fromSlug.targetSlug };
    }

    throw new Error('Building a "files" manifest requires targetPath (e.g. "Dashboards/<slug>", "Templates/<slug>", or "Documents/<slug>").');
  }

  private readDirectoryEntries(bundleRoot: string, extraExcludes?: readonly string[]): FilesBundleInputEntry[] {
    const entries: FilesBundleInputEntry[] = [];
    const stack: { absDir: string; relPrefix: string }[] = [{ absDir: bundleRoot, relPrefix: '' }];

    while (stack.length > 0) {
      const current = stack.pop()!;
      const dirents = fs.readdirSync(current.absDir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );

      for (const dirent of dirents) {
        const absPath = path.join(current.absDir, dirent.name);
        const relPath = current.relPrefix ? `${ current.relPrefix }/${ dirent.name }` : dirent.name;

        if (dirent.isSymbolicLink()) {
          entries.push({
            relativePath: relPath,
            content:      Buffer.alloc(0),
            isSymlink:    true,
            isRegular:    false,
          });
          continue;
        }

        if (dirent.isDirectory()) {
          if (this.sanitizer.isExcluded(`${ relPath }/__dir__`, extraExcludes)) continue;
          stack.push({ absDir: absPath, relPrefix: relPath });
          continue;
        }

        if (!dirent.isFile()) {
          entries.push({
            relativePath: relPath,
            content:      Buffer.alloc(0),
            isSymlink:    false,
            isRegular:    false,
          });
          continue;
        }

        entries.push({
          relativePath: relPath,
          content:      fs.readFileSync(absPath),
          isSymlink:    false,
          isRegular:    true,
        });
      }
    }

    return entries;
  }

  private extractPreviews(entries: readonly PreparedFilesBundleEntry[]): FilesManifestPreviews | undefined {
    const previews: FilesManifestPreviews = {};

    for (const entry of entries) {
      if (entry.relativePath === '_sulla-app.yaml') {
        previews.coreDoc = entry.content.toString('utf8');
      } else if (entry.relativePath.toLowerCase() === 'readme.md' && !entry.relativePath.includes('/')) {
        previews.readme = entry.content.toString('utf8');
      }
    }

    return Object.keys(previews).length > 0 ? previews : undefined;
  }

  private sha256Hex(buffer: Buffer): string {
    return createHash('sha256').update(buffer).digest('hex');
  }

  private uniqueStrings(values: readonly unknown[]): string[] {
    return Array.from(new Set(values.map(v => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)));
  }
}

/**
 * Reads active folders from Sulla Files via `SullaFilesClient`, strips excluded
 * files and enforces secret/PII checks via `FilesPublishSanitizer`, validates
 * paths/limits/`_sulla-app.yaml`/`seedOnly` via `FilesBundleValidator`, builds
 * canonical `sulla/v3` manifests and `<slug>/<relPath>` zips, and publishes to
 * the Sulla Marketplace.
 */
export class FilesFolderPublishService {
  private static readonly MOUNT_PREFIX_RE = /^\/mnt\/sulla-files\/+/;
  private static readonly UNSAFE_SOURCE_CONTROL_RE = /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
  private static readonly PERCENT_TRAVERSAL_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
  private static readonly URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;

  private readonly filesClient:     FilesFolderClient;
  private readonly validator:       FilesBundleValidator;
  private readonly sanitizer:       FilesPublishSanitizer;
  private readonly manifestBuilder: FilesManifestBuilder;
  private readonly limits:          Readonly<FilesBundleLimits>;
  private readonly submitManifestFn: (payload: Parameters<typeof submitManifest>[0]) => Promise<SubmitManifestResult>;
  private readonly uploadBundleFn:   (templateId: string, zipPath: string) => Promise<UploadBundleResult>;

  constructor(deps: FilesFolderPublishServiceDeps = {}) {
    this.filesClient = deps.filesClient ?? getSullaFilesClient();
    this.limits = deps.limits ?? FILES_BUNDLE_LIMITS;
    this.validator = deps.validator ?? new FilesBundleValidator(undefined, this.limits);
    this.sanitizer = deps.sanitizer ?? new FilesPublishSanitizer();
    this.manifestBuilder = deps.manifestBuilder ?? new FilesManifestBuilder(this.validator, this.sanitizer);
    this.submitManifestFn = deps.submitManifest ?? submitManifest;
    this.uploadBundleFn = deps.uploadBundle ?? uploadBundle;
  }

  async prepareFolder(options: PrepareFilesFolderOptions): Promise<PreparedFilesBundle> {
    const result = await this.validateFolder(options);

    if (!result.ok) {
      const parts: string[] = [];

      if (result.findings.length > 0) {
        parts.push(this.sanitizer.formatFindingsError(result.findings));
      }
      if (result.errors.length > 0) {
        parts.push(`Files bundle validation failed:\n${ result.errors.map(err => `  - ${ err }`).join('\n') }`);
      }

      throw new Error(parts.join('\n'));
    }

    return result.prepared;
  }

  async validateFolder(options: PrepareFilesFolderOptions): Promise<ValidateFilesFolderResult> {
    const authorityBefore = await this.filesClient.currentAuthorityId();

    if (!authorityBefore) {
      return {
        ok:       false,
        errors:   ['Sign in to Sulla Files before validating or publishing Marketplace Files bundles.'],
        findings: [],
        excluded: [],
      };
    }

    let collectionId: string;
    let resolved: { sourceFolder: string; targetPath: string; slug: string };

    try {
      collectionId = await this.resolveCollectionId(options.collectionId);
      resolved = await this.resolveFolderAndTarget(collectionId, options);
    } catch (error) {
      return {
        ok:       false,
        errors:   [error instanceof Error ? error.message : String(error)],
        findings: [],
        excluded: [],
      };
    }

    const excluded: string[] = [];
    const activeRows: { row: SullaFilesRow; relativePath: string }[] = [];
    const seenPaths = new Set<string>();
    const folderPrefix = `${ resolved.sourceFolder }/`;

    try {
      for await (const page of FilesListingPager.pages<SullaFilesRow>(
        url => this.filesClient.request(url),
        '/v1/files',
        { collectionId, path: resolved.sourceFolder, trash: 'false' },
      )) {
        for (const row of page) {
          if (row.deleted_at != null) continue;
          if (typeof row.id !== 'string' || !row.id || typeof row.path !== 'string') continue;
          if (!row.path.startsWith(folderPrefix)) continue;

          const relativePath = row.path.slice(folderPrefix.length);

          if (!relativePath || seenPaths.has(row.path)) continue;
          seenPaths.add(row.path);

          if (this.sanitizer.isExcluded(relativePath, options.exclude)) {
            excluded.push(relativePath);
            continue;
          }

          activeRows.push({ row, relativePath });

          if (activeRows.length > this.limits.maxEntries) {
            return {
              ok:       false,
              errors:   [`Folder "${ resolved.sourceFolder }" exceeds the maximum of ${ this.limits.maxEntries } publishable files.`],
              findings: [],
              excluded,
            };
          }
        }
      }
    } catch (error) {
      return {
        ok:       false,
        errors:   [`Failed to list Sulla Files folder "${ resolved.sourceFolder }": ${ error instanceof Error ? error.message : String(error) }`],
        findings: [],
        excluded,
      };
    }

    if (activeRows.length === 0) {
      return {
        ok:       false,
        errors:   [`No publishable active files found in Sulla Files folder "${ resolved.sourceFolder }".`],
        findings: [],
        excluded,
      };
    }

    activeRows.sort((left, right) =>
      left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
    );

    const downloadedEntries: FilesBundleInputEntry[] = [];
    let runningBytes = 0;

    for (const item of activeRows) {
      const declaredSize = typeof item.row.size === 'number'
        ? item.row.size
        : typeof item.row.size === 'string' && /^\d+$/.test(item.row.size)
          ? Number(item.row.size)
          : undefined;

      if (declaredSize !== undefined && declaredSize > this.limits.maxSingleFileBytes) {
        return {
          ok:       false,
          errors:   [`File "${ item.relativePath }" (${ declaredSize } bytes) exceeds single-file cap of ${ this.limits.maxSingleFileBytes } bytes.`],
          findings: [],
          excluded,
        };
      }

      let content: Buffer;

      try {
        content = await this.downloadFileBytes(item.row.id!, item.row.current_version_id ?? null, item.relativePath);
      } catch (error) {
        return {
          ok:       false,
          errors:   [error instanceof Error ? error.message : String(error)],
          findings: [],
          excluded,
        };
      }

      runningBytes += content.byteLength;

      if (runningBytes > this.limits.maxUnpackedBytes) {
        return {
          ok:       false,
          errors:   [`Folder "${ resolved.sourceFolder }" unpacked size exceeds maximum of ${ this.limits.maxUnpackedBytes } bytes.`],
          findings: [],
          excluded,
        };
      }

      downloadedEntries.push({
        relativePath: item.relativePath,
        content,
        ...(typeof item.row.mime === 'string' && item.row.mime ? { mime: item.row.mime } : {}),
        isSymlink:    false,
        isRegular:    true,
      });
    }

    const authorityAfter = await this.filesClient.currentAuthorityId();

    if (authorityAfter !== authorityBefore) {
      return {
        ok:       false,
        errors:   ['Sulla Files account changed while reading folder; retry after switching accounts.'],
        findings: [],
        excluded,
      };
    }

    const scanResult = this.sanitizer.scanEntries(downloadedEntries);
    const validation = this.validator.validateBundle({
      targetPath: resolved.targetPath,
      slug:       resolved.slug,
      entries:    downloadedEntries,
      seedOnly:   options.seedOnly,
    });

    if (!scanResult.ok || !validation.ok) {
      return {
        ok:       false,
        errors:   validation.ok ? [] : validation.errors,
        findings: scanResult.findings,
        excluded,
      };
    }

    const built = this.manifestBuilder.buildFromValidation({
      validation,
      overrides: options.overrides,
    });

    const prepared: PreparedFilesBundle = {
      slug:         validation.slug,
      version:      built.version,
      collectionId,
      sourceFolder: resolved.sourceFolder,
      targetRoot:   validation.targetRoot,
      targetSlug:   validation.targetSlug,
      targetPath:   validation.targetPath,
      filesSummary: validation.filesSummary,
      metadata:     built.metadata,
      manifest:     built.manifest,
      entries:      built.entries,
      excluded,
    };

    return {
      ok:       true,
      prepared,
      excluded,
      findings: [],
      errors:   [],
    };
  }

  toPackageContentItem(prepared: PreparedFilesBundle): PackageFilesContentItem {
    return this.manifestBuilder.toPackageContentItem(prepared);
  }

  async writeStandaloneZip(prepared: PreparedFilesBundle, zipPath: string): Promise<number> {
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

    await new Promise<void>((resolve, reject) => {
      const zip = new yazl.ZipFile();

      for (const entry of prepared.entries) {
        zip.addBuffer(entry.content, `${ prepared.slug }/${ entry.relativePath }`);
      }
      zip.end();

      const out = fs.createWriteStream(zipPath);

      out.on('error', reject);
      out.on('close', () => resolve());
      zip.outputStream.on('error', reject).pipe(out);
    });

    const zipSize = fs.statSync(zipPath).size;
    const sizeCheck = this.validator.validateCompressedZipSize(zipSize);

    if (!sizeCheck.ok) {
      fs.rmSync(zipPath, { force: true });
      throw new Error(sizeCheck.error);
    }

    return zipSize;
  }

  async publishFolder(options: PrepareFilesFolderOptions): Promise<FilesFolderPublishResult> {
    const prepared = await this.prepareFolder(options);
    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-files-publish-'));
    const zipPath = path.join(tmpdir, `${ prepared.slug }.zip`);

    try {
      const zipSize = await this.writeStandaloneZip(prepared, zipPath);
      const meta = prepared.metadata;
      const submit = await this.submitManifestFn({
        kind:        'files',
        name:        String(meta.name ?? meta.title ?? prepared.slug),
        description: String(meta.description ?? ''),
        version:     String(meta.version ?? '1.0.0'),
        tags:        Array.isArray(meta.tags) ? meta.tags : [],
        manifest:    prepared.manifest as unknown as Record<string, unknown>,
      });

      if ((submit.bundle_status as string) === 'pending') {
        const upload = await this.uploadBundleFn(submit.id, zipPath);

        return {
          templateId:    submit.id,
          slug:          submit.slug,
          targetPath:    prepared.targetPath,
          bundle_status: upload.bundle_status,
          bundle_size:   upload.bundle_size,
          status:        upload.status,
        };
      }

      const submitExtra = submit as unknown as { status?: 'pending' | 'approved'; bundle_size?: number };

      return {
        templateId:    submit.id,
        slug:          submit.slug,
        targetPath:    prepared.targetPath,
        bundle_status: 'uploaded',
        bundle_size:   typeof submitExtra.bundle_size === 'number' ? submitExtra.bundle_size : zipSize,
        status:        submitExtra.status ?? 'pending',
      };
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  }

  private async resolveCollectionId(explicitCollectionId?: string): Promise<string> {
    const trimmed = typeof explicitCollectionId === 'string' ? explicitCollectionId.trim() : '';

    if (trimmed) return trimmed;

    const collections = await this.filesClient.json<FilesCollectionRecord[]>('/v1/collections');

    if (!Array.isArray(collections) || collections.length === 0) {
      throw new Error('The authenticated Sulla Files collection is unavailable.');
    }

    const isPrimaryUserCollection = (item: FilesCollectionRecord): boolean =>
      item.compatibility_state !== 'legacy' &&
      !item.agent_run_id &&
      (item.system_area ?? item.systemArea ?? null) === null &&
      item.published !== false &&
      item.legacy_source !== true;

    const selected =
      collections.find(item => item.name === 'Files' && isPrimaryUserCollection(item)) ??
      collections.find(item => item.kind === 'knowledge' && isPrimaryUserCollection(item)) ??
      collections.find(item => item.kind === 'knowledge') ??
      collections[0];

    if (!selected?.id) {
      throw new Error('The authenticated Sulla Files collection is unavailable.');
    }

    return selected.id;
  }

  private async resolveFolderAndTarget(
    collectionId: string,
    options: PrepareFilesFolderOptions,
  ): Promise<{ sourceFolder: string; targetPath: string; slug: string }> {
    const rawTarget = typeof options.targetPath === 'string' ? options.targetPath.trim() : '';
    const rawSource = typeof options.sourcePath === 'string' ? options.sourcePath.trim() : '';
    const rawSlug = typeof options.slug === 'string' ? options.slug.trim() : '';

    const cleanedSource = rawSource ? this.normalizeSourceFolder(rawSource) : '';

    let candidateTarget = rawTarget;

    if (!candidateTarget && rawSlug.includes('/')) {
      candidateTarget = rawSlug.replace(FilesFolderPublishService.MOUNT_PREFIX_RE, '').replace(/^\/+|\/+$/g, '');
    } else if (!candidateTarget && cleanedSource) {
      candidateTarget = cleanedSource;
    }

    if (candidateTarget) {
      const targetCheck = this.validator.validateTargetPath(candidateTarget);

      if (!targetCheck.ok) {
        throw new Error(targetCheck.error);
      }

      const explicitSlug = rawSlug && !rawSlug.includes('/') ? rawSlug : targetCheck.targetSlug;
      const slugCheck = this.validator.validateSlug(explicitSlug, 'slug');

      if (!slugCheck.ok) {
        throw new Error(slugCheck.error);
      }

      return {
        sourceFolder: cleanedSource || targetCheck.targetPath,
        targetPath:   targetCheck.targetPath,
        slug:         explicitSlug,
      };
    }

    if (!rawSlug) {
      throw new Error('Publishing a Files bundle requires targetPath (e.g. "Dashboards/<slug>") or slug.');
    }

    const slugCheck = this.validator.validateSlug(rawSlug, 'slug');

    if (!slugCheck.ok) {
      throw new Error(slugCheck.error);
    }

    const matchingTargets: string[] = [];

    for (const root of ALLOWED_FILES_TARGET_ROOTS) {
      const candidate = `${ root }/${ rawSlug }`;
      const hasFiles = await FilesListingPager.some<SullaFilesRow>(
        url => this.filesClient.request(url),
        '/v1/files',
        { collectionId, path: candidate, trash: 'false' },
        row => row.deleted_at == null && typeof row.path === 'string' && row.path.startsWith(`${ candidate }/`),
      );

      if (hasFiles) {
        matchingTargets.push(candidate);
      }
    }

    if (matchingTargets.length === 0) {
      throw new Error(
        `No Sulla Files folder found for "${ rawSlug }" under ${ ALLOWED_FILES_TARGET_ROOTS.join(', ') }. Specify targetPath explicitly.`,
      );
    }

    if (matchingTargets.length > 1) {
      throw new Error(
        `Multiple Sulla Files folders match "${ rawSlug }" (${ matchingTargets.join(', ') }). Specify targetPath explicitly.`,
      );
    }

    const resolvedTarget = matchingTargets[0];

    return {
      sourceFolder: resolvedTarget,
      targetPath:   resolvedTarget,
      slug:         rawSlug,
    };
  }

  private normalizeSourceFolder(raw: string): string {
    const stripped = raw.replace(FilesFolderPublishService.MOUNT_PREFIX_RE, '').replace(/^\/+|\/+$/g, '');

    if (!stripped) {
      throw new Error('sourcePath must reference a non-empty folder inside Sulla Files.');
    }

    if (
      stripped.includes('\\') ||
      FilesFolderPublishService.UNSAFE_SOURCE_CONTROL_RE.test(stripped) ||
      FilesFolderPublishService.URL_SCHEME_RE.test(stripped) ||
      FilesFolderPublishService.PERCENT_TRAVERSAL_RE.test(stripped)
    ) {
      throw new Error(`Unsafe Sulla Files sourcePath: "${ raw }"`);
    }

    const segments = stripped.split('/');

    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
        throw new Error(`Invalid segment in Sulla Files sourcePath: "${ raw }"`);
      }
    }

    const normalized = path.posix.normalize(stripped);

    if (normalized !== stripped) {
      throw new Error(`Sulla Files sourcePath must be normalized: "${ raw }"`);
    }

    return normalized;
  }

  private async downloadFileBytes(fileId: string, versionId: string | null, relativePath: string): Promise<Buffer> {
    const versionQuery = versionId ? `?versionId=${ encodeURIComponent(versionId) }` : '';
    const endpoint = `/v1/files/${ encodeURIComponent(fileId) }/download${ versionQuery }`;
    const response = await this.filesClient.request(endpoint, { method: 'GET' });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to download Sulla Files entry "${ relativePath }" (HTTP ${ response.status }).`);
    }

    const maxBytes = this.limits.maxSingleFileBytes;

    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let total = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) break;
          if (!value || value.byteLength === 0) continue;

          total += value.byteLength;

          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error(`File "${ relativePath }" exceeds single-file cap of ${ maxBytes } bytes.`);
          }

          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }

      return Buffer.concat(chunks, total);
    }

    const arrayBuffer = await response.arrayBuffer();

    if (arrayBuffer.byteLength > maxBytes) {
      throw new Error(`File "${ relativePath }" exceeds single-file cap of ${ maxBytes } bytes.`);
    }

    return Buffer.from(arrayBuffer);
  }
}
