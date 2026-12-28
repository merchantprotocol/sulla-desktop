// SPDX-License-Identifier: GPL-2.0-or-later
// Builds a Files bundle from a local folder exactly the way the publish path does:
// directory walk (mirrors FilesFolderPublishService.readDirectoryEntries) ->
// REAL FilesPublishSanitizer.sanitize (auto + item excludes, secret/PII scan) ->
// REAL FilesBundleValidator.validateBundle (paths, manifest, seedOnly resolution).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class BundlePreparer {
  constructor(sanitizer, validator) {
    this.sanitizer = sanitizer;
    this.validator = validator;
  }

  static async create() {
    const { FilesPublishSanitizer } = await import('@pkg/main/marketplace/FilesPublishSanitizer');
    const { FilesBundleValidator } = await import('@pkg/main/marketplace/FilesBundleValidator');

    return new BundlePreparer(new FilesPublishSanitizer(), new FilesBundleValidator());
  }

  readDirectoryEntries(bundleRoot, extraExcludes = []) {
    const entries = [];
    const stack = [{ absDir: bundleRoot, relPrefix: '' }];

    while (stack.length > 0) {
      const current = stack.pop();
      const dirents = fs.readdirSync(current.absDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const dirent of dirents) {
        const absPath = path.join(current.absDir, dirent.name);
        const relPath = current.relPrefix ? `${ current.relPrefix }/${ dirent.name }` : dirent.name;

        if (dirent.isSymbolicLink()) {
          entries.push({ relativePath: relPath, content: Buffer.alloc(0), isSymlink: true, isRegular: false });
        } else if (dirent.isDirectory()) {
          if (!this.sanitizer.isExcluded(`${ relPath }/__dir__`, extraExcludes)) stack.push({ absDir: absPath, relPrefix: relPath });
        } else if (dirent.isFile()) {
          entries.push({ relativePath: relPath, content: fs.readFileSync(absPath), isSymlink: false, isRegular: true });
        } else {
          entries.push({ relativePath: relPath, content: Buffer.alloc(0), isSymlink: false, isRegular: false });
        }
      }
    }

    return entries;
  }

  /** @returns {{ok:true, targetPath, files:[{relativePath, content, sha256, seedOnly}], excluded:string[]} | {ok:false, errors:string[]}} */
  prepare({ bundleRoot, targetPath, seedOnly = [], exclude = [] }) {
    const raw = this.readDirectoryEntries(bundleRoot, exclude);
    const sanitized = this.sanitizer.sanitize(raw, exclude);

    if (!sanitized.ok) {
      return { ok: false, errors: [this.sanitizer.formatFindingsError(sanitized.findings)] };
    }

    const validation = this.validator.validateBundle({ targetPath, entries: sanitized.included, seedOnly });

    if (!validation.ok) return { ok: false, errors: validation.errors };

    const files = validation.entries.map(entry => ({
      relativePath: entry.relativePath,
      content:      entry.content,
      sha256:       createHash('sha256').update(entry.content).digest('hex'),
      seedOnly:     entry.seedOnly === true,
    }));

    return { ok: true, targetPath: validation.targetPath ?? targetPath, files, excluded: sanitized.excluded, validation };
  }
}
