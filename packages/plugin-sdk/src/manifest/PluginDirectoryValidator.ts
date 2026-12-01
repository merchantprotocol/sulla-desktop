// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_MANIFEST_FILE } from '../protocol/v1.js';
import { PluginManifestValidator, type ManifestValidationResult } from './PluginManifestValidator.js';
import { PluginPackageError, PluginPackageTree, type PluginPackageListing } from './PluginPackageTree.js';

export interface PluginDirectoryReport extends ManifestValidationResult {
  listing?: PluginPackageListing;
}

/** Validates a plugin source folder: the file tree first, then `sulla-plugin.json` against it. */
export class PluginDirectoryValidator {
  constructor(
    private readonly tree: PluginPackageTree = new PluginPackageTree(),
    private readonly manifests: PluginManifestValidator = new PluginManifestValidator(),
  ) {}

  async validate(dir: string): Promise<PluginDirectoryReport> {
    let listing: PluginPackageListing;
    try {
      listing = await this.tree.list(dir);
    } catch (error) {
      if (error instanceof PluginPackageError) return { ok: false, errors: [error.message], warnings: [] };
      throw error;
    }
    if (!listing.files.includes(PLUGIN_MANIFEST_FILE)) {
      return { ok: false, errors: [`${ PLUGIN_MANIFEST_FILE } is missing from the folder root`], warnings: [], listing };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.promises.readFile(path.join(dir, PLUGIN_MANIFEST_FILE), 'utf8'));
    } catch (error) {
      return { ok: false, errors: [`${ PLUGIN_MANIFEST_FILE } is not valid JSON: ${ (error as Error).message }`], warnings: [], listing };
    }
    return { ...this.manifests.validate(raw, new Set(listing.files)), listing };
  }
}
