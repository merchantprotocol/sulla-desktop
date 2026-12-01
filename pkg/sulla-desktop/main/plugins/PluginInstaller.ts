// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PluginBundleExtractor } from './PluginBundleExtractor';
import { PluginError } from './PluginErrors';
import { PluginManifestValidator } from './PluginManifestValidator';
import { PluginPackageTree } from './PluginPackageTree';
import type { PluginPackageVerifier } from './PluginPackageVerifier';
import { PluginPermissionHasher } from './PluginPermissionHasher';
import type { PluginStore } from './PluginStore';

import type { MarketplaceSignatureManifest } from '@pkg/main/marketplace/signature';
import type { PluginInstallPreview, PluginInstallResult } from '@pkg/shared/plugins/PluginHostIpc';
import { PLUGIN_MANIFEST_FILE, PLUGIN_PACKAGE_MAX_BYTES, type PluginManifest } from '@pkg/shared/plugins/PluginManifest';

export interface PluginListing {
  kind:     string;
  version?: string;
  /** The signed listing manifest (carries `integrity` + `signature`). */
  manifest: MarketplaceSignatureManifest;
}

/** Marketplace access the installer needs; the production adapter wraps main/marketplace/client.ts. */
export interface PluginBundleSource {
  fetchListing(templateId: string): Promise<PluginListing>;
  downloadBundle(templateId: string, destFile: string): Promise<void>;
}

interface PreparedPlugin {
  tmpDir:    string;
  rootDir:   string;
  manifest:  PluginManifest;
  permHash:  string;
  signedBy:  string;
}

/**
 * Marketplace download → fail-closed signature check → safe extract → manifest validation →
 * consent check → PluginStore. Nothing is written to the store unless every step passes.
 */
export class PluginInstaller {
  /** A zip can't usefully be bigger than its unzipped cap; leave headroom for zip overhead. */
  private static readonly MAX_DOWNLOAD_BYTES = PLUGIN_PACKAGE_MAX_BYTES + 5 * 1024 * 1024;

  constructor(
    private readonly source: PluginBundleSource,
    private readonly verifier: PluginPackageVerifier,
    private readonly store: PluginStore,
    private readonly tmpRoot: string = os.tmpdir(),
    private readonly extractor: PluginBundleExtractor = new PluginBundleExtractor(),
    private readonly tree: PluginPackageTree = new PluginPackageTree(),
    private readonly validator: PluginManifestValidator = new PluginManifestValidator(),
    private readonly hasher: PluginPermissionHasher = new PluginPermissionHasher(),
  ) {}

  /** What the consent screen shows. The returned permHash is what `install` must be called with. */
  async preview(templateId: string): Promise<PluginInstallPreview> {
    const prepared = await this.prepare(templateId);
    try {
      return {
        manifest:    prepared.manifest,
        permissions: [...prepared.manifest.permissions],
        permHash:    prepared.permHash,
        signedBy:    prepared.signedBy,
        version:     prepared.manifest.version,
      };
    } finally { await this.cleanup(prepared.tmpDir) }
  }

  async install(templateId: string, consentPermHash: string): Promise<PluginInstallResult> {
    if (typeof consentPermHash !== 'string' || !consentPermHash) throw this.consentMismatch();
    const prepared = await this.prepare(templateId);
    try {
      if (prepared.permHash !== consentPermHash) throw this.consentMismatch();
      return await this.store.install({
        manifest:  prepared.manifest,
        sourceDir: prepared.rootDir,
        grants:    { permHash: prepared.permHash, permissions: [...prepared.manifest.permissions] },
      });
    } finally { await this.cleanup(prepared.tmpDir) }
  }

  private async prepare(templateId: string): Promise<PreparedPlugin> {
    if (typeof templateId !== 'string' || !templateId.trim()) throw new PluginError('not_a_plugin', 'A marketplace template id is required.');
    const listing = await this.source.fetchListing(templateId);
    if (listing?.kind !== 'plugin') throw new PluginError('not_a_plugin', `Marketplace template ${ templateId } is not a plugin.`);
    const tmpDir = await fs.promises.mkdtemp(path.join(this.tmpRoot, 'sulla-plugin-'));
    try {
      const zipPath = path.join(tmpDir, 'bundle.zip');
      await this.source.downloadBundle(templateId, zipPath);
      const stat = await fs.promises.stat(zipPath);
      if (stat.size > PluginInstaller.MAX_DOWNLOAD_BYTES) throw new PluginError('invalid_package', 'Plugin bundle download is too large.');
      const signedBy = this.verifier.verify(listing.manifest, await fs.promises.readFile(zipPath)).keyId;

      const stageDir = path.join(tmpDir, 'staged');
      await fs.promises.mkdir(stageDir);
      await this.extractor.extract(zipPath, stageDir);
      const rootDir = await this.packageRoot(stageDir);
      const { files } = await this.tree.list(rootDir);
      const manifest = this.validator.validate(await this.readManifest(rootDir), new Set(files));
      if (listing.version && listing.version !== manifest.version) {
        throw new PluginError('invalid_manifest', `Plugin version ${ manifest.version } does not match the listing version ${ listing.version }.`);
      }
      return { tmpDir, rootDir, manifest, permHash: this.hasher.hash(manifest), signedBy };
    } catch (error) {
      await this.cleanup(tmpDir);
      throw error;
    }
  }

  /** `sulla-plugin.json` at the zip root, or inside a single top-level folder (marketplace bundle layout). */
  private async packageRoot(stageDir: string): Promise<string> {
    if (fs.existsSync(path.join(stageDir, PLUGIN_MANIFEST_FILE))) return stageDir;
    const entries = await fs.promises.readdir(stageDir, { withFileTypes: true });
    if (entries.length === 1 && entries[0].isDirectory() && fs.existsSync(path.join(stageDir, entries[0].name, PLUGIN_MANIFEST_FILE))) {
      return path.join(stageDir, entries[0].name);
    }
    throw new PluginError('invalid_package', `Plugin bundle has no ${ PLUGIN_MANIFEST_FILE } at its root.`);
  }

  private async readManifest(rootDir: string): Promise<unknown> {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(rootDir, PLUGIN_MANIFEST_FILE), 'utf8'));
    } catch {
      throw new PluginError('invalid_manifest', `Plugin manifest rejected: ${ PLUGIN_MANIFEST_FILE } is not valid JSON.`);
    }
  }

  private consentMismatch(): PluginError {
    return new PluginError('consent_mismatch', 'Plugin install refused: the permissions consented to do not match this version. Review them again.');
  }

  private async cleanup(tmpDir: string): Promise<void> {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
