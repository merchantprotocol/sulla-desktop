// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import * as yauzl from 'yauzl';

import { PluginError } from './PluginErrors';
import { PluginPackagePath } from './PluginPackagePath';

import { PLUGIN_PACKAGE_MAX_BYTES } from '@pkg/shared/plugins/PluginManifest';

/**
 * Safe zip extraction for plugin bundles. Same rules as the marketplace extractor
 * (no traversal, no absolute paths, no symlinks) with the plugin caps, and it counts
 * the bytes actually written so a lying size header can't exceed the cap.
 */
export class PluginBundleExtractor {
  constructor(private readonly maxBytes: number = PLUGIN_PACKAGE_MAX_BYTES, private readonly maxEntries = 2_000) {}

  extract(zipPath: string, destDir: string): Promise<void> {
    const root = path.resolve(destDir);
    return new Promise((resolve, reject) => {
      yauzl.open(zipPath, { lazyEntries: true, validateEntrySizes: true }, (openError, zip) => {
        if (openError || !zip) return reject(this.error(openError?.message ?? 'failed to open zip'));
        let entries = 0;
        let written = 0;
        let failed = false;
        const abort = (error: Error): void => {
          if (failed) return;
          failed = true;
          zip.close();
          reject(error);
        };
        zip.on('error', (error: Error) => abort(this.error(error.message)));
        zip.on('end', () => { if (!failed) resolve() });
        zip.on('entry', (entry: yauzl.Entry) => {
          entries++;
          const problem = entries > this.maxEntries ? 'zip has too many entries' : this.entryProblem(entry);
          if (problem) return abort(this.error(problem));
          const output = path.resolve(root, entry.fileName);
          if (!output.startsWith(`${ root }${ path.sep }`)) return abort(this.error(`entry escapes destination: ${ entry.fileName }`));
          if (entry.fileName.endsWith('/')) { fs.mkdirSync(output, { recursive: true }); zip.readEntry(); return }
          fs.mkdirSync(path.dirname(output), { recursive: true });
          zip.openReadStream(entry, (streamError, input) => {
            if (streamError || !input) return abort(this.error(streamError?.message ?? 'failed to read zip entry'));
            const out = fs.createWriteStream(output, { flags: 'wx' });
            input.on('data', (chunk: Buffer) => {
              written += chunk.length;
              if (written > this.maxBytes) {
                input.destroy();
                out.destroy();
                abort(this.error(`bundle is larger than ${ this.maxBytes } bytes unzipped`));
              }
            });
            input.on('error', error => abort(this.error(error.message)));
            out.on('error', error => abort(this.error(error.message)));
            out.on('close', () => { if (!failed) zip.readEntry() });
            input.pipe(out);
          });
        });
        zip.readEntry();
      });
    });
  }

  private entryProblem(entry: yauzl.Entry): string | null {
    const name = entry.fileName;
    const filePath = name.endsWith('/') ? name.slice(0, -1) : name;
    if (!PluginPackagePath.isSafe(filePath)) return `unsafe bundle path: ${ name }`;
    const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
    if (unixMode && (unixMode & 0o170000) === 0o120000) return `symlink entries are not allowed: ${ name }`;
    if (entry.uncompressedSize > this.maxBytes) return `entry is larger than ${ this.maxBytes } bytes: ${ name }`;
    return null;
  }

  private error(message: string): PluginError {
    return new PluginError('invalid_package', `Plugin bundle rejected: ${ message }`);
  }
}
