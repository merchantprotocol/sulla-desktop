// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Marketplace artifacts are staged and approved through Sulla Files; package, files, and integration installs retain their specialized pipelines. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as yauzl from 'yauzl';

import {
  downloadTemplatePayload,
  fetchPublicTemplate,
  type MarketplaceDownloadHeaders,
  type MarketplaceKind,
} from './client';
import { FilesBundlePolicyConstants } from './filesBundleTypes';
import { FilesBundlePayloadValidator } from './MarketplaceFilesInstallService';
import {
  isSignedMarketplaceManifest,
  marketplaceSignaturesRequired,
  verifyMarketplaceArtifact,
} from './signature';

import { MARKETPLACE_KINDS as MARKETPLACE_KIND_DEFINITIONS } from '@pkg/composables/marketplaceKinds';

export const MARKETPLACE_KINDS: MarketplaceKind[] = MARKETPLACE_KIND_DEFINITIONS.map(entry => entry.kind);

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;

export interface InstalledArtifact {
  templateId:  string;
  kind:        MarketplaceKind;
  slug:        string;
  name:        string;
  version:     string;
  installedAt: string;
  path:        string;
}

export interface InstallResult {
  kind:                 MarketplaceKind;
  slug:                 string;
  path:                 string;
  name:                 string;
  version:              string;
  alreadyInstalled?:    boolean;
  localEditKept?:       boolean;
  overwriteBlocked?:    boolean;
  confirmationMessage?: string;
  previousVersion?:     string;
  updated?:             boolean;
  warnings?:            string[];
}

function rmrfSync(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

function rejectEntry(entry: yauzl.Entry): string | null {
  const name = entry.fileName;
  if (!name || name.includes('\\') || path.isAbsolute(name) || name.startsWith('/') || name.includes('\0') || name.split('/').includes('..')) {
    return `unsafe bundle path: ${ name }`;
  }
  const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
  if (unixMode && (unixMode & 0o170000) === 0o120000) return `symlink entries are not allowed: ${ name }`;
  if (entry.uncompressedSize > MAX_FILE_BYTES) return `entry exceeds max file size: ${ name }`;
  return null;
}

function extractZipSafely(zipPath: string, destDir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openError, zip) => {
      if (openError || !zip) return reject(openError ?? new Error('failed to open zip'));
      let entries = 0;
      let bytes = 0;
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry) => {
        entries++;
        bytes += entry.uncompressedSize;
        const error = entries > MAX_ENTRIES ? 'zip has too many entries' : bytes > MAX_TOTAL_BYTES ? 'bundle total size exceeds cap' : rejectEntry(entry);
        if (error) { zip.close(); reject(new Error(error)); return }
        const output = path.join(destDir, entry.fileName);
        const resolved = path.resolve(output);
        if (!resolved.startsWith(`${ path.resolve(destDir) }${ path.sep }`)) { zip.close(); reject(new Error(`entry escapes destination: ${ entry.fileName }`)); return }
        if (entry.fileName.endsWith('/')) { fs.mkdirSync(output, { recursive: true }); zip.readEntry(); return }
        fs.mkdirSync(path.dirname(output), { recursive: true });
        zip.openReadStream(entry, (streamError, input) => {
          if (streamError || !input) { zip.close(); reject(streamError ?? new Error('failed to read zip entry')); return }
          const out = fs.createWriteStream(output);
          out.on('error', reject);
          out.on('close', () => zip.readEntry());
          input.on('error', reject);
          input.pipe(out);
        });
      });
      zip.readEntry();
    });
  });
}

async function downloadBundleToTmp(
  id: string,
  maxBytes = MAX_DOWNLOAD_BYTES,
): Promise<{ zipPath: string; tmpdir: string; bytes: Buffer; headers: MarketplaceDownloadHeaders }> {
  const downloaded = await downloadTemplatePayload(id, maxBytes);
  const contentType = (downloaded.headers.contentType ?? '').toLowerCase();
  if (!contentType.includes('zip') && !FilesBundlePayloadValidator.isZipBuffer(downloaded.bytes)) {
    throw new Error('marketplace download is not a zip bundle');
  }
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-marketplace-'));
  const zipPath = path.join(tmpdir, 'bundle.zip');
  try {
    fs.writeFileSync(zipPath, downloaded.bytes);
    return { zipPath, tmpdir, bytes: downloaded.bytes, headers: downloaded.headers };
  } catch (error) {
    rmrfSync(tmpdir);
    throw error;
  }
}

export async function fetchAndExtract(
  templateId: string,
  manifest?: Record<string, unknown>,
  options: { requireSignature?: boolean } = {},
): Promise<{ tmpdir: string; rootPath: string; dirName: string }> {
  const downloaded = await downloadBundleToTmp(templateId);
  try {
    verifyMarketplaceArtifact(
      manifest ?? (await fetchPublicTemplate(templateId)).manifest,
      downloaded.bytes,
      { requireSignature: options.requireSignature, headers: downloaded.headers },
    );
  } catch (error) {
    rmrfSync(downloaded.tmpdir);
    throw error;
  }
  try {
    const stageDir = path.join(downloaded.tmpdir, 'staged');
    fs.mkdirSync(stageDir, { recursive: true });
    await extractZipSafely(downloaded.zipPath, stageDir);
    const entries = fs.readdirSync(stageDir, { withFileTypes: true });
    const dirs = entries.filter(entry => entry.isDirectory());
    if (dirs.length !== 1 || entries.some(entry => !entry.isDirectory())) throw new Error('bundle must contain exactly one top-level directory');
    return { tmpdir: downloaded.tmpdir, rootPath: path.join(stageDir, dirs[0].name), dirName: dirs[0].name };
  } catch (error) {
    rmrfSync(downloaded.tmpdir);
    throw error;
  }
}

/**
 * MF-2: Uniformly downloads raw payload bytes (`bundle.zip` for zip-backed
 * packages, `payload.json` for inline packages) from `/templates/:id/download`
 * and verifies Ed25519 + integrity + MF-1 headers before installing.
 * Never calls `verifySelfContainedMarketplaceArtifact()` on re-stringified JSON.
 */
export async function downloadVerifyAndInstallPackage(
  templateId: string,
  opts: { overwrite?: boolean; update?: boolean; expectedSlug?: string } = {},
) {
  const detail = await fetchPublicTemplate(templateId);
  if (detail.kind !== 'package') {
    throw new Error(`Template ${ templateId } is not a package`);
  }
  if (opts.expectedSlug && detail.slug !== opts.expectedSlug) {
    throw new Error(`Template ${ templateId } slug "${ detail.slug }" does not match expected package "${ opts.expectedSlug }"`);
  }

  const { installPackageManifest, packageHasFilesItems } = await import('./databaseInstaller');
  const hasFiles = packageHasFilesItems(detail.manifest);
  const downloaded = await downloadTemplatePayload(
    detail.id,
    hasFiles ? FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS.maxCompressedBytes : MAX_DOWNLOAD_BYTES,
  );

  verifyMarketplaceArtifact(detail.manifest, downloaded.bytes, {
    requireSignature: hasFiles,
    headers:          downloaded.headers,
  });

  const isZip = (downloaded.headers.contentType ?? '').toLowerCase().includes('zip') ||
    FilesBundlePayloadValidator.isZipBuffer(downloaded.bytes);

  const result = await installPackageManifest(
    detail.id,
    detail.manifest,
    detail.author_display,
    undefined,
    undefined,
    {
      overwrite: opts.overwrite === true,
      update:    opts.update === true,
      zipBuffer: isZip ? downloaded.bytes : undefined,
    },
  );

  return { detail, result };
}

export async function installTemplate(templateId: string, opts: { overwrite?: boolean; replaces?: string } = {}): Promise<InstallResult> {
  if (!templateId) throw new Error('template id is required');
  const detail = await fetchPublicTemplate(templateId);
  if (!MARKETPLACE_KINDS.includes(detail.kind)) throw new Error(`Unknown marketplace kind "${ detail.kind }"`);

  if (detail.kind === 'package') {
    const { result } = await downloadVerifyAndInstallPackage(detail.id, {
      overwrite: opts.overwrite === true,
      update:    Boolean(opts.replaces),
    });
    return {
      kind:     detail.kind,
      slug:     result.package.slug,
      path:     `database:installed_packages/${ result.package.slug }`,
      name:     detail.name ?? result.package.slug,
      version:  result.package.version,
      warnings: result.skipped.map(item => `${ item.kind } "${ item.slug }" skipped: ${ item.reason }`),
    };
  }

  if (detail.kind === 'files') {
    const downloaded = await downloadTemplatePayload(
      detail.id,
      FilesBundlePolicyConstants.FILES_BUNDLE_LIMITS.maxCompressedBytes,
    );
    const { MarketplaceFilesInstallService } = await import('./MarketplaceFilesInstallService');
    const outcome = await new MarketplaceFilesInstallService().installStandaloneFiles(
      detail,
      downloaded.bytes,
      {
        overwrite:       opts.overwrite === true,
        downloadHeaders: downloaded.headers,
      },
    );
    return {
      kind:            'files',
      slug:            outcome.slug,
      path:            outcome.targetPath,
      name:            detail.name ?? outcome.slug,
      version:         outcome.version,
      updated:         outcome.updated,
      ...(outcome.previousVersion ? { previousVersion: outcome.previousVersion } : {}),
      ...(outcome.warnings.length ? { warnings: outcome.warnings } : {}),
    };
  }

  if (detail.kind === 'agent' && !isSignedMarketplaceManifest(detail.manifest as Record<string, unknown>)) {
    // Unsigned agents keep the manifest-only install path until signatures are required.
    if (marketplaceSignaturesRequired()) throw new Error('Marketplace download is unsigned; installation was refused.');
    const { bundleToArtifact } = await import('./databaseInstaller');
    const files = { 'agent.json': JSON.stringify(detail.manifest, null, 2) };
    bundleToArtifact('agent', files, detail.slug);
    const { MarketplaceUseCaseInstallService } = await import('./MarketplaceUseCaseInstallService');
    const outcome = await new MarketplaceUseCaseInstallService().install(
      'agent', detail.slug, detail.version, detail.id,
      files,
      opts.overwrite === true,
    );
    return {
      kind: detail.kind,
      slug: detail.slug,
      path: `/mnt/sulla-files/Use Cases/agents/${ detail.slug }`,
      name: detail.name ?? detail.slug,
      version: detail.version,
      localEditKept: outcome.state === 'local-edit-kept',
      updated: outcome.updated,
      ...(outcome.overwriteBlocked ? { overwriteBlocked: true } : {}),
      ...(outcome.confirmationMessage ? { confirmationMessage: outcome.confirmationMessage } : {}),
      ...(outcome.warning ? { warnings: [outcome.warning] } : {}),
    };
  }

  if (detail.kind === 'agent') {
    const verified = await fetchAndExtract(templateId, detail.manifest);
    try {
      const { bundleToArtifact, readBundleFiles } = await import('./databaseInstaller');
      const files = readBundleFiles(verified.rootPath);
      bundleToArtifact(detail.kind, files, detail.slug);
      const { MarketplaceUseCaseInstallService } = await import('./MarketplaceUseCaseInstallService');
      const outcome = await new MarketplaceUseCaseInstallService().install('agent', detail.slug, detail.version, detail.id, files, opts.overwrite === true);
      return {
        kind: detail.kind,
        slug: detail.slug,
        path: `/mnt/sulla-files/Use Cases/agents/${ detail.slug }`,
        name: detail.name ?? detail.slug,
        version: detail.version,
        localEditKept: outcome.state === 'local-edit-kept',
        updated: outcome.updated,
        ...(outcome.overwriteBlocked ? { overwriteBlocked: true } : {}),
        ...(outcome.confirmationMessage ? { confirmationMessage: outcome.confirmationMessage } : {}),
        ...(outcome.warning ? { warnings: [outcome.warning] } : {}),
      };
    } finally { rmrfSync(verified.tmpdir) }
  }

  const extracted = await fetchAndExtract(templateId, detail.manifest);
  try {
    const { bundleToArtifact, installStandaloneArtifact, isSignedIntegrationPackageManifest, readBundleFiles } = await import('./databaseInstaller');
    const files = readBundleFiles(extracted.rootPath);
    const artifact = bundleToArtifact(detail.kind, files, detail.slug);
    if (detail.kind !== 'integration') {
      const { MarketplaceUseCaseInstallService } = await import('./MarketplaceUseCaseInstallService');
      const outcome = await new MarketplaceUseCaseInstallService().install(detail.kind, detail.slug, detail.version, detail.id, files, opts.overwrite === true);
      const type = detail.kind === 'routine' ? 'workflows' : `${ detail.kind }s`;
      return {
        kind: detail.kind,
        slug: detail.slug,
        path: `/mnt/sulla-files/Use Cases/${ type }/${ detail.slug }`,
        name: detail.name ?? detail.slug,
        version: detail.version,
        localEditKept: outcome.state === 'local-edit-kept',
        updated: outcome.updated,
        ...(outcome.overwriteBlocked ? { overwriteBlocked: true } : {}),
        ...(outcome.confirmationMessage ? { confirmationMessage: outcome.confirmationMessage } : {}),
        ...(outcome.warning ? { warnings: [outcome.warning] } : {}),
      };
    }
    const outcome = await installStandaloneArtifact(detail, artifact, opts.overwrite === true);
    return {
      kind:             detail.kind,
      slug:             detail.slug,
      path:             detail.kind === 'integration' && isSignedIntegrationPackageManifest(artifact.manifest)
        ? `database:integration_packages/${ detail.slug }`
        : `database:${ detail.kind }_definitions/${ detail.slug }`,
      name:             detail.name ?? detail.slug,
      version:          detail.version,
      alreadyInstalled: !outcome.installed,
      updated:          opts.overwrite === true && outcome.installed,
      ...(outcome.reason ? { warnings: [outcome.reason] } : {}),
    };
  } finally {
    rmrfSync(extracted.tmpdir);
  }
}

type DependencyKind = 'agent' | 'skill' | 'integration' | 'function';

function dependencySlug(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && typeof (value as any).slug === 'string') return (value as any).slug.trim();
  return '';
}

export async function installTemplateWithDependencies(templateId: string, opts: { overwrite?: boolean; replaces?: string } = {}): Promise<InstallResult> {
  const detail = await fetchPublicTemplate(templateId);
  const result = await installTemplate(templateId, opts);
  if (detail.kind !== 'routine') return result;
  const summary = (detail.manifest?.routineSummary ?? {}) as Record<string, unknown>;
  const groups: [DependencyKind, unknown][] = [
    ['agent', summary.requiredAgents], ['skill', summary.requiredSkills],
    ['integration', summary.requiredIntegrations], ['function', summary.requiredFunctions],
  ];
  const warnings = [...(result.warnings ?? [])];
  const seen = new Set<string>();
  const { findTemplateBySlug } = await import('./client');
  for (const [kind, values] of groups) {
    if (!Array.isArray(values)) continue;
    for (const value of values) {
      const slug = dependencySlug(value);
      const key = `${ kind }:${ slug }`;
      if (!slug || seen.has(key)) continue;
      seen.add(key);
      try {
        const listing = await findTemplateBySlug(kind, slug);
        if (!listing) warnings.push(`${ kind } "${ slug }" is required but unavailable; skipped.`);
        else {
          const dependency = await installTemplate(listing.id);
          warnings.push(...(dependency.warnings ?? []));
        }
      } catch (error) {
        warnings.push(`${ kind } "${ slug }" could not be installed: ${ error instanceof Error ? error.message : String(error) }`);
      }
    }
  }
  return { ...result, ...(warnings.length ? { warnings } : {}) };
}

export async function listInstalledIncludingAgents(kinds: MarketplaceKind[] = MARKETPLACE_KINDS): Promise<InstalledArtifact[]> {
  const { listInstalledArtifacts } = await import('./databaseInstaller');
  const allowed = new Set(kinds.filter(kind => kind !== 'package'));
  const installed = new Map<string, InstalledArtifact>();
  for (const item of await listInstalledArtifacts()) {
    if (allowed.has(item.kind)) installed.set(`${ item.kind }:${ item.slug }`, item as InstalledArtifact);
  }
  try {
    const { MarketplaceUseCaseInstallService } = await import('./MarketplaceUseCaseInstallService');
    for (const item of await new MarketplaceUseCaseInstallService().listInstalled()) {
      if (!allowed.has(item.kind)) continue;
      installed.set(`${ item.kind }:${ item.slug }`, item as InstalledArtifact);
    }
  } catch { /* Marketplace inventory should remain available from existing local records while Files is offline. */ }
  return [...installed.values()];
}
