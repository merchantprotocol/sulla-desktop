// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FilesAppGrantStore } from '@pkg/main/filesApp/FilesAppGrantStore';
import { KeyedLockManager } from '@pkg/main/marketplace/KeyedLockManager';
import { MarketplaceFilesInstallService } from '@pkg/main/marketplace/MarketplaceFilesInstallService';

import {
  FakeMarketplacePostgres,
  FakeSullaFilesServer,
  buildSignedStandaloneBundle,
  createTestSigningHarness,
} from './MarketplaceFilesTestHarness';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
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

function createGrantStoreWithSpies() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-grant-test-'));
  tempDirs.push(dir);
  const store = new FilesAppGrantStore(path.join(dir, 'files-app-grants.json'));
  const grantSpy = vi.spyOn(store, 'grant');
  const denySpy = vi.spyOn(store, 'deny');
  const revokeSpy = vi.spyOn(store, 'revoke');
  return { store, grantSpy, denySpy, revokeSpy };
}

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
        grantStore:        null,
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
        grantStore:        null,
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
        grantStore:        null,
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
      grantStore:        null,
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
        grantStore:        null,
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
        grantStore:        null,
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

describe('Story D-5 · Files App trust boundary and grant isolation', () => {
  // Story: Installing a Marketplace Files App never pre-grants files.read, files.write, or chat.send permissions; fresh install and uninstall always revoke any grant.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-5, MF-8)
  // Catches: Marketplace installer silently granting Files App permissions or leaving stale grants active across fresh install or uninstall.
  it('calls grantStore.revoke() on fresh install and uninstall and NEVER calls grant() or deny()', async () => {
    const signing = createTestSigningHarness();
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    const { store, grantSpy, denySpy, revokeSpy } = createGrantStoreWithSpies();
    const manifestSha = createHash('sha256').update(Buffer.from(APP_YAML, 'utf8')).digest('hex');

    // Pre-seed a stale grant at the same path to prove fresh install actively revokes it.
    store.grant({
      authorityId:    files.authorityId,
      collectionId:   files.collectionId,
      rootFolder:     'Dashboards/daily-journal',
      manifestSha256: manifestSha,
      appName:        'Stale Prior App',
    });
    expect(store.inspectStatus(files.authorityId, files.collectionId, 'Dashboards/daily-journal', manifestSha)).toBe('granted');
    grantSpy.mockClear();

    const service = new MarketplaceFilesInstallService({
      filesClient:       files,
      repository:        db.createRepository(),
      lockManager:       new KeyedLockManager(),
      grantStore:        store,
      signatureVerifier: signing.verifier,
      database:          db,
    });

    const bundle = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '1.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { '_sulla-app.yaml': APP_YAML, 'index.html': '<h1>Journal</h1>', 'journal.json': '{}' },
      seedOnly:   ['journal.json'],
      hasApp:     true,
      signing,
    });

    const installed = await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, {
      downloadHeaders: bundle.headers,
    });

    expect(installed.isFilesApp).toBe(true);
    expect(revokeSpy).toHaveBeenCalledWith(files.authorityId, files.collectionId, 'Dashboards/daily-journal');
    expect(grantSpy).not.toHaveBeenCalled();
    expect(denySpy).not.toHaveBeenCalled();
    expect(store.inspectStatus(files.authorityId, files.collectionId, 'Dashboards/daily-journal', manifestSha)).toBe('none');

    // User later explicitly approves the app, then uninstalls it -> uninstall must revoke the grant.
    store.grant({
      authorityId:    files.authorityId,
      collectionId:   files.collectionId,
      rootFolder:     'Dashboards/daily-journal',
      manifestSha256: manifestSha,
      appName:        'Daily Journal',
    });
    expect(store.inspectStatus(files.authorityId, files.collectionId, 'Dashboards/daily-journal', manifestSha)).toBe('granted');
    grantSpy.mockClear();
    revokeSpy.mockClear();

    const uninstalled = await service.uninstallStandaloneFiles('daily-journal');
    expect(uninstalled.grantRevoked).toBe(true);
    expect(revokeSpy).toHaveBeenCalledWith(files.authorityId, files.collectionId, 'Dashboards/daily-journal');
    expect(grantSpy).not.toHaveBeenCalled();
    expect(store.inspectStatus(files.authorityId, files.collectionId, 'Dashboards/daily-journal', manifestSha)).toBe('none');
  });
});
