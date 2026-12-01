// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { PLUGIN_PACKAGE_MAX_BYTES, PLUGIN_PACKAGE_MAX_FILES } from '../protocol/v1.js';
import { PluginPackagePath } from './PluginPackagePath.js';

export interface PluginPackageListing {
  /** Relative POSIX paths of every packed file, sorted by byte order. */
  files:      string[];
  /** Dot-files and dot-folders that were left out (.git, .DS_Store, …). */
  ignored:    string[];
  totalBytes: number;
}

export class PluginPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginPackageError';
  }
}

/**
 * Walks a plugin source folder the way Desktop walks an installed one: rejects symlinks,
 * special files, unsafe names, more than 2,000 files or more than 20 MB. Anything whose
 * name starts with "." is skipped (and reported) so editor and VCS litter never ships.
 */
export class PluginPackageTree {
  constructor(private readonly maxBytes: number = PLUGIN_PACKAGE_MAX_BYTES, private readonly maxFiles: number = PLUGIN_PACKAGE_MAX_FILES) {}

  async list(rootDir: string): Promise<PluginPackageListing> {
    const rootStat = await fs.promises.lstat(rootDir).catch(() => null);
    if (!rootStat?.isDirectory()) throw new PluginPackageError(`${ rootDir } is not a folder`);
    const listing: PluginPackageListing = { files: [], ignored: [], totalBytes: 0 };
    await this.walk(rootDir, '', listing);
    listing.files.sort();
    listing.ignored.sort();
    return listing;
  }

  private async walk(dir: string, prefix: string, listing: PluginPackageListing): Promise<void> {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix ? `${ prefix }/${ entry.name }` : entry.name;
      if (entry.name.startsWith('.')) {
        listing.ignored.push(relative);
        continue;
      }
      if (!PluginPackagePath.isSafe(relative)) this.fail(`unsafe file name "${ relative }" (use letters, digits and . _ @ + -)`);
      const absolute = path.join(dir, entry.name);
      const stat = await fs.promises.lstat(absolute);
      if (stat.isSymbolicLink()) this.fail(`symlinks are not allowed: ${ relative }`);
      if (stat.isDirectory()) {
        await this.walk(absolute, relative, listing);
        continue;
      }
      if (!stat.isFile()) this.fail(`only regular files are allowed: ${ relative }`);
      listing.totalBytes += stat.size;
      listing.files.push(relative);
      if (listing.totalBytes > this.maxBytes) this.fail(`package is larger than ${ this.maxBytes } bytes unzipped`);
      if (listing.files.length > this.maxFiles) this.fail(`package has more than ${ this.maxFiles } files`);
    }
  }

  private fail(message: string): never {
    throw new PluginPackageError(`Plugin package rejected: ${ message }`);
  }
}
