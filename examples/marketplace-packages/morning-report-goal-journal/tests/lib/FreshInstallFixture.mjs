// SPDX-License-Identifier: GPL-2.0-or-later
// One throwaway fresh install: mkdtemp Files root (never /mnt/sulla-files) with the
// package's app files item prepared by the real publish validators and installed by
// FilesInstallSimulator.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BundlePreparer } from './BundlePreparer.mjs';
import { FilesInstallSimulator } from './FilesInstallSimulator.mjs';
import { PackageLayout } from './PackageLayout.mjs';
import { PackagePaths } from './PackagePaths.mjs';

export class FreshInstallFixture {
  static DEFAULT_TARGET = PackagePaths.APP_TARGET;

  constructor({ layout = new PackageLayout(), preparer, filesRoot }) {
    this.layout = layout;
    this.preparer = preparer;
    this.filesRoot = filesRoot;
    this.simulator = new FilesInstallSimulator(filesRoot);
  }

  static async create(options = {}) {
    const filesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mrgj-fresh-files-'));

    if (path.resolve(filesRoot).startsWith('/mnt/sulla-files')) throw new Error('Refusing to use the live Files root');

    return new FreshInstallFixture({ ...options, preparer: await BundlePreparer.create(), filesRoot });
  }

  /** The app files item from package.yaml, or the documented default when package.yaml is absent. */
  appItem() {
    if (fs.existsSync(this.layout.manifestPath())) {
      const item = this.layout.appFilesItem();

      if (item) return { item, fromManifest: true };
    }

    return { item: { kind: 'files', targetPath: FreshInstallFixture.DEFAULT_TARGET, seedOnly: [PackagePaths.JOURNAL], exclude: [PackagePaths.DATA_JSON] }, fromManifest: false };
  }

  targetPathOf(item) {
    return String(item.targetPath ?? item.target_path ?? item.sourcePath ?? FreshInstallFixture.DEFAULT_TARGET).replace(/\/+$/, '');
  }

  prepareFrom(bundleRoot, item = this.appItem().item) {
    return this.preparer.prepare({
      bundleRoot,
      targetPath: this.targetPathOf(item),
      seedOnly:   item.seedOnly ?? item.seed_only ?? [],
      exclude:    item.exclude ?? [],
    });
  }

  installApp(options = {}) {
    const { item } = this.appItem();
    const sourceDir = this.layout.localDirForFilesItem(item);

    if (!sourceDir) throw new Error('Package has no local folder for the app files item');
    const prepared = this.prepareFrom(sourceDir, item);

    if (!prepared.ok) throw new Error(`Bundle rejected by real validators:\n${ prepared.errors.join('\n') }`);
    const result = this.simulator.install(prepared, options);

    return { prepared, result, appDir: path.join(this.filesRoot, prepared.targetPath) };
  }

  /** Copies the app's source folder into a scratch dir so tests can plant/modify files safely. */
  cloneAppSource() {
    const src = this.layout.appDir();
    const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'mrgj-src-copy-'));

    fs.cpSync(src, dst, { recursive: true });

    return dst;
  }

  dispose() {
    fs.rmSync(this.filesRoot, { recursive: true, force: true });
  }
}
