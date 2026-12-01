// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PluginError } from './PluginErrors';
import { PluginPackagePath } from './PluginPackagePath';

import { PLUGIN_PACKAGE_MAX_BYTES } from '@pkg/shared/plugins/PluginManifest';

export interface PluginPackageListing {
  /** Relative POSIX paths of every regular file, sorted. */
  files:      string[];
  totalBytes: number;
}

/**
 * Walks an extracted or installed plugin directory. Rejects symlinks, special files,
 * unsafe names and oversize trees, and computes the content hash used to detect tampering.
 */
export class PluginPackageTree {
  constructor(private readonly maxBytes: number = PLUGIN_PACKAGE_MAX_BYTES, private readonly maxFiles = 2_000) {}

  async list(rootDir: string): Promise<PluginPackageListing> {
    const files: string[] = [];
    let totalBytes = 0;
    const walk = async(dir: string, prefix: string): Promise<void> => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const relative = prefix ? `${ prefix }/${ entry.name }` : entry.name;
        if (!PluginPackagePath.isSafe(relative)) this.fail(`unsafe file name "${ relative }"`);
        const absolute = path.join(dir, entry.name);
        const stat = await fs.promises.lstat(absolute);
        if (stat.isSymbolicLink()) this.fail(`symlinks are not allowed: ${ relative }`);
        if (stat.isDirectory()) { await walk(absolute, relative); continue }
        if (!stat.isFile()) this.fail(`only regular files are allowed: ${ relative }`);
        totalBytes += stat.size;
        files.push(relative);
        if (totalBytes > this.maxBytes) this.fail(`package is larger than ${ this.maxBytes } bytes unzipped`);
        if (files.length > this.maxFiles) this.fail(`package has more than ${ this.maxFiles } files`);
      }
    };
    await walk(rootDir, '');
    files.sort();
    return { files, totalBytes };
  }

  /** `sha256:` over the sorted {path: sha256(file)} map. Any added, removed or changed file changes it. */
  async hash(rootDir: string): Promise<string> {
    const { files } = await this.list(rootDir);
    const digest = createHash('sha256');
    for (const file of files) {
      const content = await fs.promises.readFile(path.join(rootDir, ...file.split('/')));
      digest.update(`${ JSON.stringify(file) }:${ createHash('sha256').update(content).digest('hex') }\n`);
    }
    return `sha256:${ digest.digest('hex') }`;
  }

  private fail(message: string): never {
    throw new PluginError('invalid_package', `Plugin package rejected: ${ message }`);
  }
}
