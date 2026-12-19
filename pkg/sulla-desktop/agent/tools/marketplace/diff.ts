// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs';
import * as path from 'path';

import { BaseTool, ToolResponse } from '../base';
import { getMarketplaceClient } from './MarketplaceClient';
import { KINDS_HELP, normalizeKind, toMarketplaceKind } from './types';

/**
 * Compare a local artifact (including installed Sulla Files bundles) with the
 * latest marketplace version, file by file. Read-only.
 */
export class MarketplaceDiffWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kind = normalizeKind(input.kind);
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';

    if (!kind) {
      return { successBoolean: false, responseString: `Missing or invalid "kind". Must be one of: ${ KINDS_HELP }.` };
    }
    if (!slug) {
      return { successBoolean: false, responseString: 'Missing required field: slug.' };
    }

    if (kind === 'files') {
      return this.diffFilesBundle(slug);
    }

    if (kind === 'package') {
      return this.diffPackage(slug);
    }

    let latest;
    try {
      latest = await getMarketplaceClient().fetchLatest(kind, slug);
    } catch (err) {
      return { successBoolean: false, responseString: `Could not fetch marketplace copy: ${ (err as Error).message }` };
    }

    let exported: { dir: string; cleanup: () => void } | null = null;
    try {
      const marketplaceKind = toMarketplaceKind(kind);
      if (!marketplaceKind) return { successBoolean: false, responseString: `Unsupported artifact kind: ${ kind }` };
      const { materializeDatabaseArtifact, readDatabaseArtifact } = await import('@pkg/main/marketplace/databaseArtifacts');
      const artifact = await readDatabaseArtifact(marketplaceKind as any, slug);
      exported = materializeDatabaseArtifact(artifact);
      const localDir = exported.dir;

      const { isExcludedFromBundle } = await import('@pkg/main/marketplace/bundleFiles');
      const localFiles = readTree(localDir, isExcludedFromBundle);
      const remoteFiles = readTree(latest.rootPath, isExcludedFromBundle);

      const added: string[] = [];
      const removed: string[] = [];
      const changed: string[] = [];
      let unchanged = 0;
      for (const key of Array.from(new Set([...localFiles.keys(), ...remoteFiles.keys()])).sort()) {
        const l = localFiles.get(key);
        const r = remoteFiles.get(key);
        if (!l && r) added.push(key);
        else if (l && !r) removed.push(key);
        else if (l && r && !l.equals(r)) changed.push(key);
        else unchanged++;
      }

      const localVer = latest.listing.installed ? ` (installed v${ latest.listing.installed.version })` : '';
      const summary = `Diff: local ${ input.kind }/${ slug }${ localVer } vs marketplace v${ latest.listing.version } — ${ localDir }`;

      if (added.length + removed.length + changed.length === 0) {
        return { successBoolean: true, responseString: `${ summary }\n  ✓ identical (${ unchanged } file(s) match)` };
      }

      const lines = [summary];
      if (added.length > 0) lines.push(`\nOnly in marketplace (${ added.length }) — \`marketplace/update\` adds these:\n${ added.map(f => `  + ${ f }`).join('\n') }`);
      if (removed.length > 0) lines.push(`\nOnly local (${ removed.length }) — \`marketplace/update\` replaces the folder, so these would be removed:\n${ removed.map(f => `  - ${ f }`).join('\n') }`);
      if (changed.length > 0) lines.push(`\nDiffering (${ changed.length }) — \`marketplace/update\` overwrites local edits:\n${ changed.map(f => `  ~ ${ f }`).join('\n') }`);
      if (unchanged > 0) lines.push(`\n${ unchanged } file(s) identical.`);

      return { successBoolean: true, responseString: lines.join('\n') };
    } finally {
      exported?.cleanup();
      latest.cleanup();
    }
  }

  private async diffFilesBundle(slug: string): Promise<ToolResponse> {
    try {
      const { diff } = await getMarketplaceClient().diffFiles(slug);
      const localVer = diff.installedVersion ? ` (installed v${ diff.installedVersion })` : ' (not tracked as installed)';
      const summary = `Diff: local files/${ slug }${ localVer } vs marketplace v${ diff.remoteVersion } — ${ diff.targetPath }`;

      if (diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0) {
        const seedNote = diff.seedOnlyPreserved.length > 0
          ? `, ${ diff.seedOnlyPreserved.length } seedOnly file(s) preserved`
          : '';
        return {
          successBoolean: true,
          responseString: `${ summary }\n  ✓ identical (${ diff.unchanged.length } file(s) match${ seedNote })`,
        };
      }

      const lines = [summary];
      if (diff.added.length > 0) {
        lines.push(`\nOnly in marketplace (${ diff.added.length }) — \`marketplace/update\` adds these:\n${ diff.added.map(f => `  + ${ f }`).join('\n') }`);
      }
      if (diff.removed.length > 0) {
        lines.push(`\nOnly local (${ diff.removed.length }) — unmodified removed files are deleted; untracked/edited files are preserved:\n${ diff.removed.map(f => `  - ${ f }`).join('\n') }`);
      }
      if (diff.changed.length > 0) {
        lines.push(`\nDiffering (${ diff.changed.length }):\n${ diff.changed.map(f => `  ~ ${ f }${ diff.localConflicts.includes(f) ? ' [local edit — requires overwrite:true]' : '' }`).join('\n') }`);
      }
      if (diff.seedOnlyPreserved.length > 0) {
        lines.push(`\nSeed-only preserved (${ diff.seedOnlyPreserved.length }) — never overwritten:\n${ diff.seedOnlyPreserved.map(f => `  = ${ f }`).join('\n') }`);
      }
      if (diff.unchanged.length > 0) {
        lines.push(`\n${ diff.unchanged.length } file(s) identical.`);
      }

      return { successBoolean: true, responseString: lines.join('\n') };
    } catch (err) {
      return { successBoolean: false, responseString: `Files diff failed: ${ (err as Error).message }` };
    }
  }

  private async diffPackage(slug: string): Promise<ToolResponse> {
    try {
      const { listing, manifest } = await getMarketplaceClient().info('package', slug);
      const { listInstalledPackages } = await import('@pkg/main/marketplace/databaseInstaller');
      const local = (await listInstalledPackages()).find(p => p.slug === slug);
      if (!local) {
        return {
          successBoolean: false,
          responseString: `package/${ slug } is not installed locally. Use \`marketplace/download\` to install v${ listing.version }.`,
        };
      }
      const remoteItems = Array.isArray(manifest.contents)
        ? (manifest.contents as Array<{ kind: string; slug: string }>).map(i => `${ i.kind }/${ i.slug }`).sort()
        : [];
      const localItems = local.items.map(i => `${ i.kind }/${ i.slug }`).sort();
      const added = remoteItems.filter(item => !localItems.includes(item));
      const removed = localItems.filter(item => !remoteItems.includes(item));

      const lines = [`Diff: local package/${ slug } (v${ local.version }) vs marketplace v${ listing.version }`];
      if (local.version === listing.version && added.length === 0 && removed.length === 0) {
        lines.push('  ✓ same version and item set');
      } else {
        if (added.length > 0) lines.push(`\nAdded items:\n${ added.map(i => `  + ${ i }`).join('\n') }`);
        if (removed.length > 0) lines.push(`\nRemoved items:\n${ removed.map(i => `  - ${ i }`).join('\n') }`);
      }

      return { successBoolean: true, responseString: lines.join('\n') };
    } catch (err) {
      return { successBoolean: false, responseString: `Package diff failed: ${ (err as Error).message }` };
    }
  }
}

function readTree(root: string, excluded: (name: string, isDir: boolean) => boolean): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (excluded(e.name, e.isDirectory())) continue;
      const childRel = rel ? `${ rel }/${ e.name }` : e.name;
      if (e.isDirectory()) stack.push(childRel);
      else if (e.isFile()) {
        try { out.set(childRel, fs.readFileSync(path.join(root, childRel))) } catch { /* unreadable → treat as absent */ }
      }
    }
  }

  return out;
}
