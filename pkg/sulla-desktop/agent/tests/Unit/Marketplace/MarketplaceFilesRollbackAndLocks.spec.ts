// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default:       { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false } },
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  webContents:   { getAllWebContents: () => [] },
  safeStorage:   {},
}));

import { KeyedLockManager } from '@pkg/main/marketplace/KeyedLockManager';
import { MarketplaceFilesInstallService } from '@pkg/main/marketplace/MarketplaceFilesInstallService';
import { installPackageManifest, type PackageManifest } from '@pkg/main/marketplace/databaseInstaller';

import {
  FakeMarketplacePostgres,
  FakeSullaFilesServer,
  buildPackageFilesItem,
  createZipBuffer,
} from './MarketplaceFilesTestHarness';

const noOpPublisher = { announce: vi.fn() };

function createMultiItemPackage(version: string, htmlSuffix: string) {
  const bundleA = buildPackageFilesItem({
    slug:       'alpha-board',
    version,
    targetRoot: 'Dashboards',
    targetSlug: 'alpha-board',
    files:      {
      'index.html':   `<h1>Alpha ${ htmlSuffix }</h1>`,
      'journal.json': `{"seed":"${ version }"}`,
    },
    seedOnly: ['journal.json'],
  });
  const bundleB = buildPackageFilesItem({
    slug:       'beta-docs',
    version,
    targetRoot: 'Documents',
    targetSlug: 'beta-docs',
    files:      {
      'guide.md': `# Beta ${ htmlSuffix }`,
      'extra.md': `# Extra ${ htmlSuffix }`,
    },
  });

  const manifest: PackageManifest = {
    apiVersion: 'sulla/v1',
    kind:       'package',
    slug:       'ops-kit',
    name:       'Ops Kit',
    title:      'Ops Kit',
    version,
    where:      'desktop',
    contents:   [bundleA.item, bundleB.item],
  };

  return {
    manifest,
    buildZip: () => createZipBuffer({
      'package.json': JSON.stringify(manifest),
      'README.md':    '# Ops Kit\n',
      ...bundleA.zipEntries,
      ...bundleB.zipEntries,
    }),
  };
}

describe('Story D-6 · Atomic multi-item package rollback and deadlock-free locks', () => {
  // Story: If a multi-item package fails midway while uploading to Sulla Files, all newly created files and folders are rolled back while pre-existing seedOnly user data stays untouched.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-6, MF-6, MF-7)
  // Catches: partial package files left behind in Sulla Files or rollback deleting pre-existing user seedOnly data.
  it('rolls back Phase 1 midway Sulla Files upload failure without touching pre-existing seedOnly files', async () => {
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    const existingUserSeed = '{"entries":["pre-existing user data"]}';
    files.seedFile('Dashboards/alpha-board/journal.json', existingUserSeed, 'application/json');

    // Fail midway on the second item's upload
    files.failUploadOnPath.add('Documents/beta-docs/guide.md');

    const filesService = new MarketplaceFilesInstallService({
      filesClient: files,
      repository:  db.createRepository(),
      lockManager: new KeyedLockManager(),
      database:    db,
    });

    const pkg = createMultiItemPackage('1.0.0', 'v1');
    const zipBuffer = await pkg.buildZip();

    await expect(
      installPackageManifest('tpl-pkg-v1', pkg.manifest, 'Sulla', db, noOpPublisher, {
        zipBuffer,
        filesInstallService: filesService,
        lockManager:         new KeyedLockManager(),
      }),
    ).rejects.toThrow(/Injected upload failure/i);

    // Newly created files from alpha-board and beta-docs must be deleted & purged; pre-existing seedOnly stays intact.
    expect(files.activePaths()).toEqual(['Dashboards/alpha-board/journal.json']);
    expect(files.trashedPaths()).toEqual([]);
    expect(files.readActiveText('Dashboards/alpha-board/journal.json')).toBe(existingUserSeed);
    expect(db.getPackage('ops-kit')).toBeUndefined();
    expect(db.getBundles()).toEqual([]);
  });

  // Story: If Phase 2 Postgres transaction fails after Sulla Files uploads succeed, compensating rollback cleans up all newly created Sulla Files items without touching pre-existing seedOnly files.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-6, MF-6)
  // Catches: orphaned Sulla Files left behind when Postgres commit fails.
  it('rolls back all newly created Sulla Files when Phase 2 Postgres transaction fails', async () => {
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    const existingUserSeed = '{"entries":["do not delete"]}';
    files.seedFile('Dashboards/alpha-board/journal.json', existingUserSeed, 'application/json');

    db.failNextTransactionError = new Error('Simulated Postgres Phase 2 serialization failure');

    const filesService = new MarketplaceFilesInstallService({
      filesClient: files,
      repository:  db.createRepository(),
      lockManager: new KeyedLockManager(),
      database:    db,
    });

    const pkg = createMultiItemPackage('1.0.0', 'v1');
    const zipBuffer = await pkg.buildZip();

    await expect(
      installPackageManifest('tpl-pkg-v1', pkg.manifest, 'Sulla', db, noOpPublisher, {
        zipBuffer,
        filesInstallService: filesService,
        lockManager:         new KeyedLockManager(),
      }),
    ).rejects.toThrow(/Simulated Postgres Phase 2/i);

    expect(files.activePaths()).toEqual(['Dashboards/alpha-board/journal.json']);
    expect(files.trashedPaths()).toEqual([]);
    expect(files.readActiveText('Dashboards/alpha-board/journal.json')).toBe(existingUserSeed);
    expect(db.getPackage('ops-kit')).toBeUndefined();
    expect(db.getBundles()).toEqual([]);
  });

  // Story: If Phase 3 post-commit fails on a fresh install, both Sulla Files and Postgres rows are compensated; if Phase 3 fails on an in-place update, both Sulla Files and Postgres are restored to v1.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-6, MF-7)
  // Catches: RollbackJournal being discarded before Phase 3 or update compensation failing to restore v1 file versions and Postgres rows.
  it('compensates Phase 3 post-commit failure on both fresh install and in-place update', async () => {
    // Subcase A: Fresh install Phase 3 failure -> wipes new Files & Postgres rows while preserving pre-existing seedOnly
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const existingUserSeed = '{"entries":["pre-existing"]}';
      files.seedFile('Dashboards/alpha-board/journal.json', existingUserSeed, 'application/json');

      const filesService = new MarketplaceFilesInstallService({
        filesClient: files,
        repository:  db.createRepository(),
        lockManager: new KeyedLockManager(),
        database:    db,
      });

      const pkg = createMultiItemPackage('1.0.0', 'v1');
      const zipBuffer = await pkg.buildZip();

      await expect(
        installPackageManifest('tpl-pkg-v1', pkg.manifest, 'Sulla', db, noOpPublisher, {
          zipBuffer,
          filesInstallService: filesService,
          lockManager:         new KeyedLockManager(),
          postCommitHook:      async () => {
            throw new Error('Simulated Phase 3 hook failure on fresh install');
          },
        }),
      ).rejects.toThrow(/Simulated Phase 3 hook failure on fresh install/i);

      expect(files.activePaths()).toEqual(['Dashboards/alpha-board/journal.json']);
      expect(files.trashedPaths()).toEqual([]);
      expect(files.readActiveText('Dashboards/alpha-board/journal.json')).toBe(existingUserSeed);
      expect(db.getPackage('ops-kit')).toBeUndefined();
      expect(db.getBundles()).toEqual([]);
    }

    // Subcase B: In-place update (v1 -> v2) Phase 3 failure -> restores v1 Sulla Files content AND v1 Postgres state
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const lockManager = new KeyedLockManager();
      const filesService = new MarketplaceFilesInstallService({
        filesClient: files,
        repository:  db.createRepository(),
        lockManager,
        database:    db,
      });

      const pkgV1 = createMultiItemPackage('1.0.0', 'v1');
      const v1Res = await installPackageManifest('tpl-pkg-v1', pkgV1.manifest, 'Sulla', db, noOpPublisher, {
        zipBuffer:           await pkgV1.buildZip(),
        filesInstallService: filesService,
        lockManager,
      });
      expect(v1Res.ok).toBe(true);
      expect(files.readActiveText('Dashboards/alpha-board/index.html')).toBe('<h1>Alpha v1</h1>');
      expect(db.getPackage('ops-kit')?.version).toBe('1.0.0');
      expect(db.getBundle('alpha-board')?.version).toBe('1.0.0');

      const pkgV2 = createMultiItemPackage('2.0.0', 'v2');
      await expect(
        installPackageManifest('tpl-pkg-v2', pkgV2.manifest, 'Sulla', db, noOpPublisher, {
          zipBuffer:           await pkgV2.buildZip(),
          filesInstallService: filesService,
          lockManager,
          overwrite:           true,
          update:              true,
          postCommitHook:      async () => {
            throw new Error('Simulated Phase 3 hook failure on update');
          },
        }),
      ).rejects.toThrow(/Simulated Phase 3 hook failure on update/i);

      // Sulla Files must be restored back to v1 content
      expect(files.readActiveText('Dashboards/alpha-board/index.html')).toBe('<h1>Alpha v1</h1>');
      expect(files.readActiveText('Documents/beta-docs/guide.md')).toBe('# Beta v1');
      // Postgres package & files bundle rows must be restored back to v1
      expect(db.getPackage('ops-kit')?.version).toBe('1.0.0');
      expect(db.getPackage('ops-kit')?.template_id).toBe('tpl-pkg-v1');
      expect(db.getBundle('alpha-board')?.version).toBe('1.0.0');
      expect(db.getBundle('beta-docs')?.version).toBe('1.0.0');
    }
  });

  // Story: Concurrent Marketplace operations targeting overlapping pkg:/path: keys in opposite orders acquire locks in canonical sorted order without deadlocking or overlapping critical sections.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-6, MF-8)
  // Catches: A/B lock-order deadlock or leaked locks after an exception.
  it('acquires overlapping pkg:/path: keys in canonical sorted order without deadlock and releases cleanly on errors', async () => {
    const manager = new KeyedLockManager();

    expect(
      KeyedLockManager.buildLockKeys(['pkg-b', 'PKG-A', 'pkg-a'], ['Documents/Z', 'Dashboards/A']),
    ).toEqual([
      'path:dashboards/a',
      'path:documents/z',
      'pkg:pkg-a',
      'pkg:pkg-b',
    ]);

    const activeByKey = new Map<string, number>();
    let maxOverlap = 0;

    const runCriticalSection = async (keys: string[]) =>
      manager.withLocks(keys, async () => {
        for (const k of keys) {
          const next = (activeByKey.get(k) ?? 0) + 1;
          activeByKey.set(k, next);
          if (next > maxOverlap) maxOverlap = next;
        }
        await Promise.resolve();
        await new Promise(resolve => setImmediate(resolve));
        for (const k of keys) {
          activeByKey.set(k, (activeByKey.get(k) ?? 1) - 1);
        }
      });

    // Opposite key orders across concurrent tasks must never deadlock or overlap on shared keys
    await Promise.all([
      runCriticalSection(['pkg:kit-a', 'path:dashboards/shared', 'path:documents/b']),
      runCriticalSection(['path:documents/b', 'path:dashboards/shared', 'pkg:kit-b']),
      runCriticalSection(['path:dashboards/shared', 'pkg:kit-a']),
      runCriticalSection(['pkg:kit-b', 'path:documents/b']),
    ]);

    expect(maxOverlap).toBe(1);
    expect(manager.activeLockCount()).toBe(0);

    // Locks must be released even if the critical section throws
    await expect(
      manager.withLocks(['pkg:fail-test', 'path:dashboards/fail-test'], async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(manager.activeLockCount()).toBe(0);
  });
});
