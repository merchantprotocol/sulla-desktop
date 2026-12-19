// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default:       { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false } },
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  webContents:   { getAllWebContents: () => [] },
  safeStorage:   {},
}));

import { KeyedLockManager } from '@pkg/main/marketplace/KeyedLockManager';
import { MarketplaceFilesInstallService } from '@pkg/main/marketplace/MarketplaceFilesInstallService';

import {
  FakeMarketplacePostgres,
  FakeSullaFilesServer,
  buildSignedStandaloneBundle,
  createTestSigningHarness,
} from './MarketplaceFilesTestHarness';

afterEach(() => {
  vi.restoreAllMocks();
});

const APP_YAML = [
  'version: 1',
  'name: Daily Journal',
  'description: Personal journal',
  'entry: index.html',
  'pages: []',
  'files:',
  '  enabled: true',
  '  read:',
  '    - .json',
  '  write:',
  '    - .json',
  'chat:',
  '  enabled: true',
  '  agentId: journal-coach',
  '',
].join('\n');

describe('Story D-4 · seedOnly preservation across install, update/reinstall, and uninstall', () => {
  // Story: Fresh install creates seedOnly files when absent, preserves pre-existing seedOnly files untouched, and survives 409 creation races without clobbering.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-4)
  // Catches: fresh install overwriting user data in seedOnly files or failing on a 409 seedOnly race.
  it('creates seedOnly when absent, preserves pre-existing seedOnly, and preserves 409-raced seedOnly on fresh install', async () => {
    const signing = createTestSigningHarness();

    // Case 1: Absent -> created
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const service = new MarketplaceFilesInstallService({
        filesClient:       files,
        repository:        db.createRepository(),
        lockManager:       new KeyedLockManager(),
        signatureVerifier: signing.verifier,
        database:          db,
      });

      const bundle = await buildSignedStandaloneBundle({
        slug:       'daily-journal',
        version:    '1.0.0',
        targetRoot: 'Dashboards',
        targetSlug: 'daily-journal',
        files:      { 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
        seedOnly:   ['journal.json'],
        signing,
      });

      const res = await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers });
      expect(res.seedOnlySkipped).toBe(0);
      expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe('{"entries":[]}');
    }

    // Case 2: Already present -> preserved untouched
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const userData = '{"entries":["my private entry"]}';
      files.seedFile('Dashboards/daily-journal/journal.json', userData, 'application/json');

      const service = new MarketplaceFilesInstallService({
        filesClient:       files,
        repository:        db.createRepository(),
        lockManager:       new KeyedLockManager(),
        signatureVerifier: signing.verifier,
        database:          db,
      });

      const bundle = await buildSignedStandaloneBundle({
        slug:       'daily-journal',
        version:    '1.0.0',
        targetRoot: 'Dashboards',
        targetSlug: 'daily-journal',
        files:      { 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
        seedOnly:   ['journal.json'],
        signing,
      });

      const res = await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers });
      expect(res.seedOnlySkipped).toBe(1);
      expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(userData);
      expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBe('<h1>v1</h1>');
    }

    // Case 3: 409 creation race -> raced user file preserved untouched
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const racedUserData = '{"entries":["created concurrently"]}';
      files.raceOnCreate.set('Dashboards/daily-journal/journal.json', Buffer.from(racedUserData, 'utf8'));

      const service = new MarketplaceFilesInstallService({
        filesClient:       files,
        repository:        db.createRepository(),
        lockManager:       new KeyedLockManager(),
        signatureVerifier: signing.verifier,
        database:          db,
      });

      const bundle = await buildSignedStandaloneBundle({
        slug:       'daily-journal',
        version:    '1.0.0',
        targetRoot: 'Dashboards',
        targetSlug: 'daily-journal',
        files:      { 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
        seedOnly:   ['journal.json'],
        signing,
      });

      const res = await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers });
      expect(res.seedOnlySkipped).toBe(1);
      expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(racedUserData);
    }
  });

  // Story: Updating or reinstalling a Files bundle applies updated HTML/assets, conflicts on locally edited non-seed files unless overwrite:true, and NEVER overwrites user-edited seedOnly files even with overwrite:true.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-4)
  // Catches: update/reinstall clobbering journal.json with overwrite:true or silently overwriting user-edited non-seed files without overwrite:true.
  it('preserves user-edited seedOnly even with overwrite:true while guarding locally edited non-seed files on update', async () => {
    const signing = createTestSigningHarness();
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    const service = new MarketplaceFilesInstallService({
      filesClient:       files,
      repository:        db.createRepository(),
      lockManager:       new KeyedLockManager(),
      signatureVerifier: signing.verifier,
      database:          db,
    });

    // Install v1
    const v1 = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '1.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { 'index.html': '<h1>v1</h1>', 'styles.css': 'body{color:#111}', 'journal.json': '{"entries":[]}' },
      seedOnly:   ['journal.json'],
      signing,
    });
    await service.installStandaloneFiles(v1.detail, v1.zipBuffer, { downloadHeaders: v1.headers });

    // User edits journal.json (seedOnly) AND edits index.html (non-seed)
    const editedJournal = '{"entries":["day 1","day 2"]}';
    files.seedFile('Dashboards/daily-journal/journal.json', editedJournal, 'application/json');
    files.seedFile('Dashboards/daily-journal/index.html', '<h1>My Custom Heading</h1>', 'text/html');

    const v2 = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '2.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { 'index.html': '<h1>v2</h1>', 'styles.css': 'body{color:#222}', 'journal.json': '{"entries":["blank-v2"]}' },
      seedOnly:   ['journal.json'],
      signing,
    });

    // Without overwrite:true -> rejects due to local edit on non-seed index.html
    await expect(
      service.installStandaloneFiles(v2.detail, v2.zipBuffer, { downloadHeaders: v2.headers, overwrite: false }),
    ).rejects.toThrow(/Local edits detected.*index\.html/i);
    expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBe('<h1>My Custom Heading</h1>');
    expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(editedJournal);

    // With overwrite:true -> updates index.html & styles.css, STILL preserves user-edited journal.json!
    const updateRes = await service.installStandaloneFiles(v2.detail, v2.zipBuffer, {
      downloadHeaders: v2.headers,
      overwrite:       true,
    });
    expect(updateRes.updated).toBe(true);
    expect(updateRes.previousVersion).toBe('1.0.0');
    expect(updateRes.version).toBe('2.0.0');
    expect(updateRes.seedOnlySkipped).toBe(1);
    expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBe('<h1>v2</h1>');
    expect(files.readActiveText('Dashboards/daily-journal/styles.css')).toBe('body{color:#222}');
    expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(editedJournal);
  });

  // Story: Uninstalling with default removeData:false removes app files while keeping seedOnly data; removeData:true also removes tracked seedOnly data while never deleting untracked user files.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-4)
  // Catches: uninstall deleting user journal.json by default, failing to remove it when removeData:true, or deleting untracked user files.
  it('preserves seedOnly on default uninstall (removeData:false) and removes tracked seedOnly only when removeData:true', async () => {
    const signing = createTestSigningHarness();

    // Case A: default removeData: false
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const service = new MarketplaceFilesInstallService({
        filesClient:       files,
        repository:        db.createRepository(),
        lockManager:       new KeyedLockManager(),
        signatureVerifier: signing.verifier,
        database:          db,
      });

      const v1 = await buildSignedStandaloneBundle({
        slug:       'daily-journal',
        version:    '1.0.0',
        targetRoot: 'Dashboards',
        targetSlug: 'daily-journal',
        files:      { '_sulla-app.yaml': APP_YAML, 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
        seedOnly:   ['journal.json'],
        hasApp:     true,
        signing,
      });
      await service.installStandaloneFiles(v1.detail, v1.zipBuffer, { downloadHeaders: v1.headers });
      files.seedFile('Dashboards/daily-journal/journal.json', '{"entries":["keep me"]}', 'application/json');
      files.seedFile('Dashboards/daily-journal/my-extra-notes.md', 'user untracked note', 'text/markdown');

      const uninstalled = await service.uninstallStandaloneFiles('daily-journal');
      expect(uninstalled.removedPaths).toEqual(['_sulla-app.yaml', 'index.html']);
      expect(uninstalled.preservedPaths).toEqual(['journal.json', 'my-extra-notes.md']);
      expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBeNull();
      expect(files.readActiveText('Dashboards/daily-journal/_sulla-app.yaml')).toBeNull();
      expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe('{"entries":["keep me"]}');
      expect(files.readActiveText('Dashboards/daily-journal/my-extra-notes.md')).toBe('user untracked note');
    }

    // Case B: removeData: true
    {
      const files = new FakeSullaFilesServer();
      const db = new FakeMarketplacePostgres();
      const service = new MarketplaceFilesInstallService({
        filesClient:       files,
        repository:        db.createRepository(),
        lockManager:       new KeyedLockManager(),
        signatureVerifier: signing.verifier,
        database:          db,
      });

      const v1 = await buildSignedStandaloneBundle({
        slug:       'daily-journal',
        version:    '1.0.0',
        targetRoot: 'Dashboards',
        targetSlug: 'daily-journal',
        files:      { '_sulla-app.yaml': APP_YAML, 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
        seedOnly:   ['journal.json'],
        hasApp:     true,
        signing,
      });
      await service.installStandaloneFiles(v1.detail, v1.zipBuffer, { downloadHeaders: v1.headers });
      files.seedFile('Dashboards/daily-journal/my-extra-notes.md', 'user untracked note', 'text/markdown');

      const uninstalled = await service.uninstallStandaloneFiles('daily-journal', { removeData: true });
      expect(uninstalled.removedPaths).toEqual(['_sulla-app.yaml', 'index.html', 'journal.json']);
      expect(uninstalled.preservedPaths).toEqual(['my-extra-notes.md']);
      expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBeNull();
      expect(files.readActiveText('Dashboards/daily-journal/my-extra-notes.md')).toBe('user untracked note');
    }
  });
});

describe('Story S5 · Marketplace Files App install, update, and uninstall decoupled from permissions', () => {
  // Story: Installing, updating, and uninstalling a Marketplace Files App bundle succeeds cleanly with zero Files App permission wiring.
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S5, A7)
  // Catches: Marketplace Files App install/update/uninstall depending on removed permission stores or returning stale permission metadata.
  it('installs, updates, and uninstalls a Files App bundle cleanly without any permission store wiring', async () => {
    const signing = createTestSigningHarness();
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();

    const service = new MarketplaceFilesInstallService({
      filesClient:       files,
      repository:        db.createRepository(),
      lockManager:       new KeyedLockManager(),
      signatureVerifier: signing.verifier,
      database:          db,
    });

    const v1 = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '1.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { '_sulla-app.yaml': APP_YAML, 'index.html': '<h1>Journal v1</h1>', 'journal.json': '{}' },
      seedOnly:   ['journal.json'],
      hasApp:     true,
      signing,
    });

    const installed = await service.installStandaloneFiles(v1.detail, v1.zipBuffer, {
      downloadHeaders: v1.headers,
    });

    expect(installed.isFilesApp).toBe(true);
    expect(installed.updated).toBe(false);
    expect(files.readActiveText('Dashboards/daily-journal/_sulla-app.yaml')).toBe(APP_YAML);

    const v2 = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '1.1.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { '_sulla-app.yaml': APP_YAML, 'index.html': '<h1>Journal v2</h1>', 'journal.json': '{"v2":true}' },
      seedOnly:   ['journal.json'],
      hasApp:     true,
      signing,
    });

    const updated = await service.installStandaloneFiles(v2.detail, v2.zipBuffer, {
      downloadHeaders: v2.headers,
    });

    expect(updated.isFilesApp).toBe(true);
    expect(updated.updated).toBe(true);
    expect(updated.seedOnlySkipped).toBe(1);
    expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBe('<h1>Journal v2</h1>');
    expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe('{}');

    const uninstalled = await service.uninstallStandaloneFiles('daily-journal');

    expect(uninstalled).toEqual({
      slug:           'daily-journal',
      targetPath:     'Dashboards/daily-journal',
      removedPaths:   ['_sulla-app.yaml', 'index.html'],
      preservedPaths: ['journal.json'],
    });
  });
});
