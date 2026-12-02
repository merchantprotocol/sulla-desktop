// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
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
  templateId: string;
  tmpDir:    string;
  rootDir:   string;
  manifest:  PluginManifest;
  permHash:  string;
  signedBy:  string;
  integrity: string;
}

interface PluginInstallPreviewTicket {
  readonly templateId: string;
  readonly pluginId: string;
  readonly version: string;
  readonly integrity: string;
  readonly keyId: string;
  readonly permHash: string;
  readonly stagedDigest: string;
  readonly expiresAt: number;
  readonly prepared: PreparedPlugin;
}

export interface PluginInstallerClock {
  now(): number;
}

export class PluginInstallerSystemClock implements PluginInstallerClock {
  now(): number { return Date.now() }
}

/**
 * Marketplace download → fail-closed signature check → safe extract → manifest validation →
 * consent check → PluginStore. Nothing is written to the store unless every step passes.
 */
export class PluginInstaller {
  /** A zip can't usefully be bigger than its unzipped cap; leave headroom for zip overhead. */
  private static readonly MAX_DOWNLOAD_BYTES = PLUGIN_PACKAGE_MAX_BYTES + 5 * 1024 * 1024;
  private static readonly PREVIEW_TICKET_TTL_MS = 10 * 60 * 1000;
  private static readonly MAX_PREVIEW_TICKETS = 32;
  private readonly previewTickets = new Map<string, PluginInstallPreviewTicket>();

  constructor(
    private readonly source: PluginBundleSource,
    private readonly verifier: PluginPackageVerifier,
    private readonly store: PluginStore,
    private readonly tmpRoot: string = os.tmpdir(),
    private readonly extractor: PluginBundleExtractor = new PluginBundleExtractor(),
    private readonly tree: PluginPackageTree = new PluginPackageTree(),
    private readonly validator: PluginManifestValidator = new PluginManifestValidator(),
    private readonly hasher: PluginPermissionHasher = new PluginPermissionHasher(),
    private readonly clock: PluginInstallerClock = new PluginInstallerSystemClock(),
  ) {}

  /** What the consent screen shows. Its opaque ticket binds consent to this verified staged package. */
  async preview(templateId: string): Promise<PluginInstallPreview> {
    await this.expireTickets();
    const prepared = await this.prepare(templateId);
    try {
      const stagedDigest = await this.tree.hash(prepared.rootDir);
      const ticketId = randomUUID();
      const ticket: PluginInstallPreviewTicket = {
        templateId: prepared.templateId,
        pluginId: prepared.manifest.id,
        version: prepared.manifest.version,
        integrity: prepared.integrity,
        keyId: prepared.signedBy,
        permHash: prepared.permHash,
        stagedDigest,
        expiresAt: this.clock.now() + PluginInstaller.PREVIEW_TICKET_TTL_MS,
        prepared,
      };
      await this.rememberTicket(ticketId, ticket);
      return {
        ticketId,
        manifest:    prepared.manifest,
        permissions: [...prepared.manifest.permissions],
        permHash:    prepared.permHash,
        signedBy:    prepared.signedBy,
        version:     prepared.manifest.version,
      };
    } catch (error) {
      await this.cleanup(prepared.tmpDir);
      throw error;
    }
  }

  /** Consumes a preview ticket once and installs its exact verified staged package. */
  async install(ticketId: string, beforeVersionChange?: (pluginId: string) => void): Promise<PluginInstallResult> {
    if (typeof ticketId !== 'string' || !ticketId.trim()) throw this.consentMismatch();
    await this.expireTickets();
    const ticket = this.previewTickets.get(ticketId);
    if (!ticket) throw this.consentMismatch();
    // Delete before any asynchronous work: concurrent or repeated installs cannot reuse it.
    this.previewTickets.delete(ticketId);
    if (ticket.expiresAt <= this.clock.now()) {
      await this.cleanup(ticket.prepared.tmpDir);
      throw this.consentMismatch();
    }
    try {
      if (await this.tree.hash(ticket.prepared.rootDir) !== ticket.stagedDigest) {
        throw new PluginError('integrity_mismatch', 'Plugin install refused: the staged package changed after preview.');
      }
      const { files } = await this.tree.list(ticket.prepared.rootDir);
      const manifest = this.validator.validate(await this.readManifest(ticket.prepared.rootDir), new Set(files));
      if (!this.ticketMatches(ticket, manifest)) throw this.consentMismatch();
      if (ticket.expiresAt <= this.clock.now()) throw this.consentMismatch();
      const active = await this.store.get(manifest.id);
      if (active && active.version !== manifest.version) beforeVersionChange?.(manifest.id);
      return await this.store.install({
        manifest,
        sourceDir: ticket.prepared.rootDir,
        grants:    { permHash: ticket.permHash, permissions: [...manifest.permissions] },
      });
    } finally { await this.cleanup(ticket.prepared.tmpDir) }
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
      const signature = this.verifier.verify(listing.manifest, await fs.promises.readFile(zipPath));

      const stageDir = path.join(tmpDir, 'staged');
      await fs.promises.mkdir(stageDir);
      await this.extractor.extract(zipPath, stageDir);
      const rootDir = await this.packageRoot(stageDir);
      const { files } = await this.tree.list(rootDir);
      const manifest = this.validator.validate(await this.readManifest(rootDir), new Set(files));
      if (listing.version && listing.version !== manifest.version) {
        throw new PluginError('invalid_manifest', `Plugin version ${ manifest.version } does not match the listing version ${ listing.version }.`);
      }
      return {
        templateId,
        tmpDir,
        rootDir,
        manifest,
        permHash: this.hasher.hash(manifest),
        signedBy: signature.keyId,
        integrity: signature.integrity,
      };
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
    return new PluginError('consent_mismatch', 'Plugin install refused: the preview ticket is invalid or expired. Review the plugin again.');
  }

  private ticketMatches(ticket: PluginInstallPreviewTicket, manifest: PluginManifest): boolean {
    const prepared = ticket.prepared;
    return prepared.templateId === ticket.templateId
      && manifest.id === ticket.pluginId
      && manifest.version === ticket.version
      && prepared.integrity === ticket.integrity
      && prepared.signedBy === ticket.keyId
      && this.hasher.hash(manifest) === ticket.permHash;
  }

  private async rememberTicket(id: string, ticket: PluginInstallPreviewTicket): Promise<void> {
    while (this.previewTickets.size >= PluginInstaller.MAX_PREVIEW_TICKETS) {
      const oldest = this.previewTickets.entries().next().value as [string, PluginInstallPreviewTicket] | undefined;
      if (!oldest) break;
      this.previewTickets.delete(oldest[0]);
      await this.cleanup(oldest[1].prepared.tmpDir);
    }
    this.previewTickets.set(id, ticket);
  }

  private async expireTickets(): Promise<void> {
    const expired = [...this.previewTickets.entries()].filter(([, ticket]) => ticket.expiresAt <= this.clock.now());
    for (const [id, ticket] of expired) {
      this.previewTickets.delete(id);
      await this.cleanup(ticket.prepared.tmpDir);
    }
  }

  private async cleanup(tmpDir: string): Promise<void> {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
