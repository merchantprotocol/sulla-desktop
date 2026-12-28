// SPDX-License-Identifier: GPL-2.0-or-later
// Simulates MarketplaceFilesInstallService against a throwaway on-disk Files root.
// Ported semantics (pkg/sulla-desktop/main/marketplace/MarketplaceFilesInstallService.ts):
//  - planActions (~L2490): seedOnly + live -> skip (never overwritten, even with overwrite);
//    seedOnly + missing -> create; non-seed missing -> create; non-seed live on update ->
//    keep/update when unchanged since install, else conflict unless overwrite.
//  - update (~L2541): tracked non-seed files dropped from the new bundle are deleted when unchanged.
//  - uninstallBundleFiles (~L2382): seedOnly kept unless removeData; modified non-seed kept;
//    untracked user files (e.g. data.json) are NEVER deleted.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class FilesInstallSimulator {
  constructor(filesRoot) {
    this.filesRoot = filesRoot;
    this.tracked = new Map(); // targetPath -> Map(relativePath -> {sha256, seedOnly})
  }

  absolute(targetPath, relativePath) {
    const resolved = path.resolve(this.filesRoot, targetPath, relativePath);

    if (!resolved.startsWith(path.resolve(this.filesRoot) + path.sep)) throw new Error(`Path escapes Files root: ${ relativePath }`);

    return resolved;
  }

  sha(buf) {
    return createHash('sha256').update(buf).digest('hex');
  }

  liveSha(targetPath, rel) {
    const abs = this.absolute(targetPath, rel);

    return fs.existsSync(abs) ? this.sha(fs.readFileSync(abs)) : null;
  }

  install(prepared, { overwrite = false } = {}) {
    const { targetPath, files } = prepared;
    const existing = this.tracked.get(targetPath);
    const isUpdate = Boolean(existing);
    const actions = [];
    const conflicts = [];

    for (const file of files) {
      const live = this.liveSha(targetPath, file.relativePath);
      const tracked = existing?.get(file.relativePath);

      if (file.seedOnly) {
        actions.push({ kind: live ? 'skip_seedOnly' : 'create_seedOnly', file });
      } else if (!live) {
        actions.push({ kind: 'create', file });
      } else if (!isUpdate) {
        if (overwrite) actions.push({ kind: 'update', file });
        else conflicts.push(file.relativePath);
      } else if (tracked && live === tracked.sha256) {
        actions.push({ kind: tracked.sha256 === file.sha256 ? 'keep_unchanged' : 'update', file });
      } else if (overwrite) {
        actions.push({ kind: 'update', file });
      } else {
        conflicts.push(file.relativePath);
      }
    }

    if (conflicts.length) throw new Error(`Local edits detected in "${ targetPath }" for: ${ conflicts.join(', ') }`);

    const incoming = new Set(files.map(f => f.relativePath));

    for (const [rel, tracked] of existing ?? []) {
      if (incoming.has(rel) || tracked.seedOnly) continue;
      if (this.liveSha(targetPath, rel) === tracked.sha256) actions.push({ kind: 'delete_removed', rel });
    }

    const nextTracked = new Map();

    for (const action of actions) {
      if (action.kind === 'delete_removed') {
        fs.rmSync(this.absolute(targetPath, action.rel));
        continue;
      }
      const { file } = action;
      const abs = this.absolute(targetPath, file.relativePath);

      if (action.kind === 'create' || action.kind === 'create_seedOnly' || action.kind === 'update') {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.content);
      }
      const prior = existing?.get(file.relativePath);
      nextTracked.set(file.relativePath, {
        sha256:   action.kind === 'skip_seedOnly' ? (prior?.sha256 ?? this.sha(fs.readFileSync(abs))) : file.sha256,
        seedOnly: file.seedOnly,
      });
    }
    this.tracked.set(targetPath, nextTracked);

    return { actions: actions.map(a => ({ kind: a.kind, path: a.file?.relativePath ?? a.rel })) };
  }

  uninstall(targetPath, { removeData = false } = {}) {
    const entries = this.tracked.get(targetPath);

    if (!entries) throw new Error(`Bundle at "${ targetPath }" is not installed`);
    const removed = [];
    const preserved = [];

    for (const [rel, entry] of entries) {
      const live = this.liveSha(targetPath, rel);

      if (!live) continue;
      if (entry.seedOnly && !removeData) { preserved.push(rel); continue; }
      if (!entry.seedOnly && live !== entry.sha256) { preserved.push(rel); continue; }
      fs.rmSync(this.absolute(targetPath, rel));
      removed.push(rel);
    }
    this.tracked.delete(targetPath);

    return { removed: removed.sort(), preserved: preserved.sort() };
  }
}
