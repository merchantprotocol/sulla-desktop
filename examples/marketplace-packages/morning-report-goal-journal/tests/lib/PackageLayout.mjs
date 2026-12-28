// SPDX-License-Identifier: GPL-2.0-or-later
// Locates the package on disk and resolves package.yaml items to local folders.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';
import { PackagePaths } from './PackagePaths.mjs';

export class PackageLayout {
  constructor(packageDir = PackageLayout.defaultPackageDir()) {
    this.packageDir = packageDir;
    this.repoRoot = path.resolve(packageDir, '..', '..', '..');
    this.desktopRoot = path.join(this.repoRoot, 'pkg', 'sulla-desktop');
  }

  static defaultPackageDir() {
    if (process.env.MRGJ_PACKAGE_DIR) return path.resolve(process.env.MRGJ_PACKAGE_DIR);

    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  }

  manifestPath() {
    return path.join(this.packageDir, 'package.yaml');
  }

  readManifest() {
    const text = fs.readFileSync(this.manifestPath(), 'utf8');

    return YAML.parse(text, { maxAliasCount: 0 });
  }

  items(kind) {
    const manifest = this.readManifest();
    const items = Array.isArray(manifest?.items) ? manifest.items : [];

    return kind ? items.filter(item => String(item?.kind || '').toLowerCase() === kind) : items;
  }

  /** The files item that carries the Files App (`_sulla-app.yaml`). */
  appFilesItem() {
    const files = this.items('files');

    return files.find(item => fs.existsSync(path.join(this.localDirForFilesItem(item) ?? '', '_sulla-app.yaml'))) ?? files[0] ?? null;
  }

  /**
   * Maps a files item to its local copy in the package. Candidates, in order:
   * files/<sourcePath>, files/<targetPath>, files/<basename(target|source)>, files/.
   */
  localDirForFilesItem(item) {
    const filesRoot = path.join(this.packageDir, 'files');
    const source = String(item?.sourcePath ?? item?.source_path ?? '').trim();
    const target = String(item?.targetPath ?? item?.target_path ?? '').trim();
    const candidates = [
      source && path.join(filesRoot, source),
      source && path.join(this.packageDir, source),
      target && path.join(filesRoot, target),
      target && path.join(filesRoot, path.basename(target)),
      source && path.join(filesRoot, path.basename(source)),
      filesRoot,
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
    }

    return null;
  }

  appDir() {
    if (!fs.existsSync(this.manifestPath())) return this.localDirForFilesItem({ targetPath: PackagePaths.APP_TARGET });
    const item = this.appFilesItem();

    return item ? this.localDirForFilesItem(item) : null;
  }

  agentDir(slug) {
    return path.join(this.packageDir, 'agents', slug);
  }

  workflowDir(slug) {
    return path.join(this.packageDir, 'workflows', slug);
  }

  /** Every file in the package except the harness itself and VCS/node noise. */
  allPackageFiles() {
    const out = [];
    const stack = [this.packageDir];

    while (stack.length) {
      const dir = stack.pop();

      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, dirent.name);

        if (dirent.isDirectory()) {
          if (abs === path.join(this.packageDir, 'tests') || dirent.name === 'node_modules' || dirent.name === '.git' || dirent.name === '__pycache__') continue;
          stack.push(abs);
        } else if (dirent.isFile()) {
          out.push(abs);
        }
      }
    }

    return out.sort();
  }

  findCollector() {
    return this.allPackageFiles().find(file => path.basename(file) === PackagePaths.COLLECTOR_BASENAME) ?? null;
  }
}
