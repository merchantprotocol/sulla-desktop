// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Publish a Postgres artifact or Sulla Files folder to the marketplace:
 * validate & sanitize, build the manifest, package the canonical zip, then
 * run the two-step submit (POST /submit-manifest -> PUT /templates/:id/bundle
 * when bundle_status === 'pending'). The listing lands as `pending` until an
 * admin approves it.
 *
 * Shared by the Library's `bundles-publish` IPC, `marketplace-publish-package`,
 * and the agent's `marketplace/publish` tool.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as yazl from 'yazl';

import { checkAgentManifestForPublish } from './agentPublishSafety';
import { listBundleFiles } from './bundleFiles';
import { submitManifest, uploadBundle, type MarketplaceKind, type SubmitManifestResult, type UploadBundleResult } from './client';
import {
  materializeDatabaseArtifact,
  packageContent,
  readDatabaseArtifact,
  type PublishablePackageContent,
  type PublishablePackageItemKind,
} from './databaseArtifacts';
import {
  FILES_BUNDLE_LIMITS,
  FilesBundlePolicyConstants,
  type FilesBundleLimits,
  type PackageBundleMode,
} from './filesBundleTypes';
import { FilesBundleValidator, type PackageFilesPlacementEntry } from './FilesBundleValidator';
import { FilesFolderPublishService, type PreparedFilesBundle } from './FilesFolderPublishService';
import { buildManifest } from './manifestBuilder';

import type { InstallableKind, PackageManifest } from './databaseInstaller';

export interface PublishOverrides {
  name?:         string;
  description?:  string;
  version?:      string;
  tags?:         string[];
  targetPath?:   string;
  sourcePath?:   string;
  collectionId?: string;
  seedOnly?:     readonly string[];
  exclude?:      readonly string[];
}

export interface PublishResult {
  templateId:    string;
  slug:          string;
  bundle_status: 'uploaded';
  bundle_size:   number;
  status:        'pending' | 'approved';
  targetPath?:   string;
  warnings?:     string[];
}

export interface PublishLocalArtifactArgs {
  kind:                 MarketplaceKind;
  slug:                 string;
  overrides?:           PublishOverrides;
  targetPath?:          string;
  sourcePath?:          string;
  collectionId?:        string;
  seedOnly?:            readonly string[];
  exclude?:             readonly string[];
  filesPublishService?: FilesFolderPublishService;
}

export interface PackagePublishItemInput {
  kind:          PublishablePackageItemKind;
  slug:          string;
  targetPath?:   string;
  sourcePath?:   string;
  collectionId?: string;
  seedOnly?:     readonly string[];
  exclude?:      readonly string[];
  version?:      string;
}

export interface PublishPackageArgs {
  slug:                 string;
  title:                string;
  description:          string;
  line?:                string;
  topic?:               string;
  version?:             string;
  items:                PackagePublishItemInput[];
  filesPublishService?: FilesFolderPublishService;
}

export interface PublishablePackageManifest extends Omit<PackageManifest, 'contents'> {
  line:        string;
  topic:       string;
  bundleMode?: PackageBundleMode;
  contents:    PublishablePackageContent[];
}

class MarketplacePublishCoordinator {
  private static readonly DEFAULT_PACKAGE_TOPIC = 'productivity';
  private static readonly MAX_PACKAGE_LINE_LENGTH = 160;

  constructor(
    private readonly filesPublishService: FilesFolderPublishService = new FilesFolderPublishService(),
    private readonly validator: FilesBundleValidator = new FilesBundleValidator(),
    private readonly limits: Readonly<FilesBundleLimits> = FILES_BUNDLE_LIMITS,
    private readonly submitManifestFn: (payload: Parameters<typeof submitManifest>[0]) => Promise<SubmitManifestResult> = submitManifest,
    private readonly uploadBundleFn: (templateId: string, zipPath: string) => Promise<UploadBundleResult> = uploadBundle,
  ) {}

  zipDirectory(sourceDir: string, slug: string, zipPath: string): Promise<void> {
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

    return new Promise((resolve, reject) => {
      const zip = new yazl.ZipFile();

      for (const absFile of listBundleFiles(sourceDir)) {
        const relPath = path.relative(sourceDir, absFile).split(path.sep).join('/');

        zip.addFile(absFile, `${ slug }/${ relPath }`);
      }
      zip.end();

      const out = fs.createWriteStream(zipPath);

      out.on('error', reject);
      out.on('close', () => resolve());
      zip.outputStream.on('error', reject).pipe(out);
    });
  }

  async publishLocalArtifact(args: PublishLocalArtifactArgs): Promise<PublishResult> {
    const { kind, slug, overrides } = args;

    if (kind === 'package') throw new Error('Use publishPackage for package submissions');

    if (kind === 'files') {
      return await this.filesPublishService.publishFolder({
        slug,
        targetPath:   args.targetPath ?? overrides?.targetPath,
        sourcePath:   args.sourcePath ?? overrides?.sourcePath,
        collectionId: args.collectionId ?? overrides?.collectionId,
        seedOnly:     args.seedOnly ?? overrides?.seedOnly,
        exclude:      args.exclude ?? overrides?.exclude,
        overrides,
      });
    }

    const artifact = await readDatabaseArtifact(kind as InstallableKind, slug);
    const materialized = materializeDatabaseArtifact(artifact);
    let effectiveSourceDir = materialized.dir;
    let stagingDir: string | null = null;
    const warnings: string[] = [];

    if (kind === 'agent') {
      const manifest = artifact.manifest as any;
      const serialized = `${ JSON.stringify(manifest, null, 2) }\n`;
      const check = checkAgentManifestForPublish(manifest);

      if (check.secret) {
        materialized.cleanup();
        throw new Error(`agent.json contains a possible ${ check.secret } secret. Remove credentials from the agent before publishing.`);
      }
      if (check.sensitiveField) {
        materialized.cleanup();
        throw new Error(`agent.json contains a ${ check.sensitiveField }. Remove private data from the agent before publishing.`);
      }
      warnings.push(...check.warnings);

      fs.writeFileSync(path.join(effectiveSourceDir, 'agent.json'), serialized, 'utf8');
    }

    if (!fs.existsSync(effectiveSourceDir) || !fs.statSync(effectiveSourceDir).isDirectory()) {
      materialized.cleanup();
      throw new Error(`bundle source does not exist: ${ effectiveSourceDir }`);
    }

    // Workflow manifests are sanitized in-place by the builder. Work from a
    // publish-only copy so exporting can never rewrite the user's source file.
    if (kind === 'routine') {
      stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-workflow-publish-'));
      const stagedRoot = path.join(stagingDir, slug);

      fs.mkdirSync(stagedRoot, { recursive: true });
      for (const sourceFile of listBundleFiles(effectiveSourceDir)) {
        const relative = path.relative(effectiveSourceDir, sourceFile);
        const destination = path.join(stagedRoot, relative);

        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(sourceFile, destination);
      }
      effectiveSourceDir = stagedRoot;
    }

    let manifest: Record<string, unknown>;

    try {
      manifest = buildManifest(kind, { slug, bundleRoot: effectiveSourceDir, overrides, writeSanitized: kind === 'routine' });
    } catch (err) {
      if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
      materialized.cleanup();
      throw new Error(`manifest build failed: ${ err instanceof Error ? err.message : String(err) }`);
    }

    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-publish-'));
    const zipPath = path.join(tmpdir, `${ slug }.zip`);

    try {
      await this.zipDirectory(effectiveSourceDir, slug, zipPath);

      const meta = (manifest.metadata ?? {}) as Record<string, unknown>;
      const submit = await this.submitManifestFn({
        kind,
        name:        String(meta.name ?? meta.title ?? slug),
        description: String(meta.description ?? ''),
        version:     String(meta.version ?? '1.0.0'),
        tags:        Array.isArray(meta.tags) ? meta.tags as string[] : [],
        manifest,
      });

      if ((submit.bundle_status as string) === 'pending') {
        const upload = await this.uploadBundleFn(submit.id, zipPath);

        return {
          templateId:    submit.id,
          slug:          submit.slug,
          bundle_status: upload.bundle_status,
          bundle_size:   upload.bundle_size,
          status:        upload.status,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      const submitExtra = submit as unknown as { status?: 'pending' | 'approved'; bundle_size?: number };

      return {
        templateId:    submit.id,
        slug:          submit.slug,
        bundle_status: 'uploaded',
        bundle_size:   typeof submitExtra.bundle_size === 'number' ? submitExtra.bundle_size : 0,
        status:        submitExtra.status ?? 'pending',
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
      if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
      materialized.cleanup();
    }
  }

  async publishPackage(args: PublishPackageArgs): Promise<PublishResult> {
    const slugCheck = this.validator.validateSlug(args.slug, 'Package slug');

    if (!slugCheck.ok) throw new Error(slugCheck.error);

    const trimmedTitle = args.title.trim();

    if (!trimmedTitle) throw new Error('Package title is required');
    if (!Array.isArray(args.items) || args.items.length === 0) {
      throw new Error('Package contents must include at least one artifact');
    }

    const seenDbItems = new Set<string>();
    const contents: PublishablePackageContent[] = [];
    const preparedFilesBundles: PreparedFilesBundle[] = [];
    const filesPlacements: PackageFilesPlacementEntry[] = [];
    let includesWebApp = false;
    let includesFilesApp = false;

    for (const item of args.items) {
      if (item.kind === 'files') {
        const prepared = await this.filesPublishService.prepareFolder({
          slug:         item.slug,
          targetPath:   item.targetPath,
          sourcePath:   item.sourcePath,
          collectionId: item.collectionId,
          seedOnly:     item.seedOnly,
          exclude:      item.exclude,
          overrides:    item.version ? { version: item.version } : undefined,
        });
        const filesContent = this.filesPublishService.toPackageContentItem(prepared);

        contents.push(filesContent);
        preparedFilesBundles.push(prepared);
        filesPlacements.push({
          slug:         prepared.slug,
          targetPath:   prepared.targetPath,
          bundlePrefix: filesContent.zipPrefix ?? `${ FilesBundlePolicyConstants.PACKAGE_FILES_ZIP_PREFIX }${ prepared.slug }/`,
        });
        if (prepared.filesSummary.hasAppManifest) includesFilesApp = true;
        continue;
      }

      const key = `${ item.kind }:${ item.slug }`;

      if (seenDbItems.has(key)) continue;
      seenDbItems.add(key);

      const artifact = await readDatabaseArtifact(item.kind, item.slug);

      contents.push(packageContent(artifact));
      if (item.kind === 'recipe' && Array.isArray(artifact.manifest.runtime?.webPorts) && artifact.manifest.runtime.webPorts.length > 0) {
        includesWebApp = true;
      }
    }

    const hasFilesItems = preparedFilesBundles.length > 0;

    if (hasFilesItems) {
      const placementCheck = this.validator.validatePackageFilesPlacements(filesPlacements);

      if (!placementCheck.ok) {
        throw new Error(`Invalid package files layout:\n${ placementCheck.errors.map(err => `  - ${ err }`).join('\n') }`);
      }
    }

    const version = args.version?.trim() || '1.0.0';
    const line = this.derivePackageLine(args.line, args.description, trimmedTitle);
    const topic = args.topic?.trim() || MarketplacePublishCoordinator.DEFAULT_PACKAGE_TOPIC;

    const manifest: PublishablePackageManifest = {
      apiVersion:     'sulla/v1',
      kind:           'package',
      slug:           args.slug,
      name:           trimmedTitle,
      title:          trimmedTitle,
      line,
      topic,
      app:            includesWebApp ? 'app' : includesFilesApp ? 'dashboard' : 'none',
      where:          'desktop',
      ...(hasFilesItems ? { bundleMode: 'zip' as const } : {}),
      version,
      description_md: args.description,
      contents,
    };

    const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-package-publish-'));
    const zipPath = path.join(tmpdir, `${ args.slug }.zip`);

    try {
      // Build canonical root-level package zip (CD-1: NO outer `<pkgSlug>/` wrapper)
      // before submitManifest so oversized archives fail locally without leaving a
      // pending server record.
      const zipSize = await this.writePackageZip({
        manifest,
        title:        trimmedTitle,
        description:  args.description,
        filesBundles: preparedFilesBundles,
        zipPath,
      });

      const submit = await this.submitManifestFn({
        kind:        'package',
        name:        trimmedTitle,
        description: args.description,
        version,
        tags:        [topic],
        manifest:    manifest as unknown as Record<string, unknown>,
      });

      if ((submit.bundle_status as string) === 'pending') {
        const upload = await this.uploadBundleFn(submit.id, zipPath);

        return {
          templateId:    submit.id,
          slug:          submit.slug,
          bundle_status: upload.bundle_status,
          bundle_size:   upload.bundle_size,
          status:        upload.status,
        };
      }

      const submitExtra = submit as unknown as { status?: 'pending' | 'approved'; bundle_size?: number };

      return {
        templateId:    submit.id,
        slug:          submit.slug,
        bundle_status: 'uploaded',
        bundle_size:   typeof submitExtra.bundle_size === 'number' ? submitExtra.bundle_size : (hasFilesItems ? zipSize : 0),
        status:        submitExtra.status ?? 'pending',
      };
    } finally {
      fs.rmSync(tmpdir, { recursive: true, force: true });
    }
  }

  /**
   * CD-1 canonical zip-backed package layout:
   * - root `package.json` and `README.md` (NO `<pkgSlug>/` wrapper)
   * - every `files` item at exact `files/<itemSlug>/<relPath>`
   */
  private async writePackageZip(params: {
    manifest:     PublishablePackageManifest;
    title:        string;
    description:  string;
    filesBundles: readonly PreparedFilesBundle[];
    zipPath:      string;
  }): Promise<number> {
    const { manifest, title, description, filesBundles, zipPath } = params;
    const packageJsonBuf = Buffer.from(`${ JSON.stringify(manifest, null, 2) }\n`, 'utf8');
    const readmeBuf = Buffer.from(`# ${ title }\n\n${ description }\n`, 'utf8');

    if (filesBundles.length > 0) {
      let totalEntries = 2; // package.json + README.md
      let totalUnpackedBytes = packageJsonBuf.byteLength + readmeBuf.byteLength;

      for (const bundle of filesBundles) {
        totalEntries += bundle.entries.length;
        for (const entry of bundle.entries) {
          totalUnpackedBytes += entry.sizeBytes;
        }
      }

      if (totalEntries > this.limits.maxEntries) {
        throw new Error(`Package zip has ${ totalEntries } entries, exceeding maximum of ${ this.limits.maxEntries }.`);
      }

      if (totalUnpackedBytes > this.limits.maxUnpackedBytes) {
        throw new Error(
          `Package zip unpacked size (${ totalUnpackedBytes } bytes) exceeds maximum of ${ this.limits.maxUnpackedBytes } bytes.`,
        );
      }
    }

    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

    await new Promise<void>((resolve, reject) => {
      const zip = new yazl.ZipFile();

      zip.addBuffer(packageJsonBuf, 'package.json');
      zip.addBuffer(readmeBuf, 'README.md');

      for (const bundle of filesBundles) {
        for (const entry of bundle.entries) {
          const zipEntryPath = FilesBundlePolicyConstants.packageFilesZipEntryPath(bundle.slug, entry.relativePath);

          zip.addBuffer(entry.content, zipEntryPath);
        }
      }

      zip.end();

      const out = fs.createWriteStream(zipPath);

      out.on('error', reject);
      out.on('close', () => resolve());
      zip.outputStream.on('error', reject).pipe(out);
    });

    const zipSize = fs.statSync(zipPath).size;

    if (filesBundles.length > 0) {
      const sizeCheck = this.validator.validateCompressedZipSize(zipSize);

      if (!sizeCheck.ok) {
        fs.rmSync(zipPath, { force: true });
        throw new Error(sizeCheck.error);
      }
    }

    return zipSize;
  }

  private derivePackageLine(explicitLine: string | undefined, description: string, title: string): string {
    const firstDescLine = description
      .split(/\r?\n/)
      .map(segment => segment.trim())
      .find(Boolean) ?? '';
    const chosen = explicitLine?.trim() || firstDescLine || title;

    return chosen.slice(0, MarketplacePublishCoordinator.MAX_PACKAGE_LINE_LENGTH);
  }
}

export function zipDirectory(sourceDir: string, slug: string, zipPath: string): Promise<void> {
  return new MarketplacePublishCoordinator().zipDirectory(sourceDir, slug, zipPath);
}

export async function publishLocalArtifact(args: PublishLocalArtifactArgs): Promise<PublishResult> {
  return await new MarketplacePublishCoordinator(args.filesPublishService).publishLocalArtifact(args);
}

export async function publishPackage(args: PublishPackageArgs): Promise<PublishResult> {
  return await new MarketplacePublishCoordinator(args.filesPublishService).publishPackage(args);
}

export { checkAgentManifestForPublish, findAgentSecret, hasAbsoluteHomePath } from './agentPublishSafety';
