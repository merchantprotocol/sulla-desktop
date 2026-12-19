// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

const ipcInvokeMock = vi.hoisted(() => vi.fn());

vi.mock('electron', () => ({
  default:       { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false } },
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  webContents:   { getAllWebContents: () => [] },
  safeStorage:   {},
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: ipcInvokeMock,
  },
}));

import { marketplaceToolManifests } from '@pkg/agent/tools/marketplace/manifests';
import { PackageUpdater, type PackageInstallerPort } from '@pkg/composables/PackageUpdater';
import { packagesIpc } from '@pkg/composables/usePackages';
import { FilesBundleValidator } from '@pkg/main/marketplace/FilesBundleValidator';
import { FilesPublishSanitizer } from '@pkg/main/marketplace/FilesPublishSanitizer';
import { KeyedLockManager } from '@pkg/main/marketplace/KeyedLockManager';
import {
  FilesBundlePayloadValidator,
  MarketplaceFilesInstallService,
} from '@pkg/main/marketplace/MarketplaceFilesInstallService';
import { isExcludedFromBundle } from '@pkg/main/marketplace/bundleFiles';
import type {
  PackageFilesContentItem,
  StandaloneFilesManifest,
} from '@pkg/main/marketplace/filesBundleTypes';

import {
  FakeMarketplacePostgres,
  FakeSullaFilesServer,
  buildSignedStandaloneBundle,
  createTestSigningHarness,
  createZipBuffer,
} from './MarketplaceFilesTestHarness';

afterEach(() => {
  vi.restoreAllMocks();
  ipcInvokeMock.mockReset();
});

function sha256(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

const VALID_APP_YAML = [
  'version: 1',
  'name: Daily Journal',
  'description: Track daily notes',
  'entry: index.html',
  'pages: []',
  'files:',
  '  enabled: true',
  '  read:',
  '    - .json',
  '  write:',
  '    - .json',
  'chat:',
  '  enabled: false',
  '',
].join('\n');

describe('DR-1 · Standalone bundle <slug>/ prefix parity and sizeBytes support', () => {
  // Story: Standalone Files bundles published by Cloud or Desktop with `<slug>/` manifest paths and `sizeBytes` pass install validation while unprefixed paths or conflicting sizes are rejected.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-1, PR #4309) & MARKETPLACE-FILES-BRIEF.md (CD-1)
  // Catches: validateStandaloneBundle rejecting valid Cloud `sizeBytes` manifests or silently accepting unprefixed bundle.files paths or mismatched size/sizeBytes.
  it('accepts canonical <slug>/ prefixed manifest paths with sizeBytes and rejects unprefixed paths or size conflicts', async () => {
    const validator = new FilesBundlePayloadValidator();
    const html = '<h1>Standalone DR-1</h1>';
    const seed = '{"entries":[]}';
    const zipBuffer = await createZipBuffer({
      'daily-journal/index.html':   html,
      'daily-journal/journal.json': seed,
    });

    const cloudManifest: StandaloneFilesManifest = {
      apiVersion:      'sulla/v3',
      kind:            'Files',
      manifestVersion: 1,
      metadata:        { slug: 'daily-journal', name: 'Daily Journal', version: '1.0.0' },
      filesSummary:    {
        targetRoot:     'Dashboards',
        targetSlug:     'daily-journal',
        targetPath:     'Dashboards/daily-journal',
        fileCount:      2,
        totalBytes:     Buffer.byteLength(html) + Buffer.byteLength(seed),
        seedOnly:       ['journal.json'],
        hasAppManifest: false,
      },
      bundle:          {
        bundleSchemaVersion: 1,
        totalSize:           Buffer.byteLength(html) + Buffer.byteLength(seed),
        files:               [
          { path: 'daily-journal/index.html', sizeBytes: Buffer.byteLength(html), sha256: sha256(html) },
          { path: 'daily-journal/journal.json', sizeBytes: Buffer.byteLength(seed), sha256: sha256(seed), seedOnly: true },
        ],
      },
    };

    const prepared = await validator.validateStandaloneBundle('daily-journal', cloudManifest, zipBuffer);
    expect(prepared.files.map(f => f.relativePath)).toEqual(['index.html', 'journal.json']);
    expect(prepared.files.find(f => f.relativePath === 'journal.json')?.seedOnly).toBe(true);

    // Unprefixed bundle.files[].path must be rejected (CD-1 parity).
    const unprefixedManifest: StandaloneFilesManifest = {
      ...cloudManifest,
      bundle: {
        ...cloudManifest.bundle,
        files: [
          { path: 'index.html', sizeBytes: Buffer.byteLength(html), sha256: sha256(html) },
          { path: 'journal.json', sizeBytes: Buffer.byteLength(seed), sha256: sha256(seed), seedOnly: true },
        ],
      },
    };
    await expect(
      validator.validateStandaloneBundle('daily-journal', unprefixedManifest, zipBuffer),
    ).rejects.toThrow(/must start with "daily-journal\/"/i);

    // Conflicting size vs sizeBytes on the same entry must be rejected.
    const conflictingSizeManifest: StandaloneFilesManifest = {
      ...cloudManifest,
      bundle: {
        ...cloudManifest.bundle,
        files: [
          { path: 'daily-journal/index.html', size: Buffer.byteLength(html), sizeBytes: Buffer.byteLength(html) + 1, sha256: sha256(html) },
          { path: 'daily-journal/journal.json', sizeBytes: Buffer.byteLength(seed), sha256: sha256(seed), seedOnly: true },
        ],
      },
    };
    await expect(
      validator.validateStandaloneBundle('daily-journal', conflictingSizeManifest, zipBuffer),
    ).rejects.toThrow(/conflicting size/i);
  });
});

describe('DR-2 / DR-2a / DR-2b · Cloud-schema package item.manifest parity and strict bundleMode validation', () => {
  // Story: Desktop installs Cloud-schema zip packages whose files metadata (`bundleMode`, `bundlePrefix`, `filesSummary`, and `<slug>/`-prefixed `bundle.files[]` with `sizeBytes`) lives inside `item.manifest`.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-2, DR-2a, PR #4309 & PR #4311)
  // Catches: Cloud-issued zip packages failing install because Desktop only read top-level fields or failed to strip `<slug>/` from `item.manifest.bundle.files`.
  it('accepts Cloud-schema zip package items with item.manifest.bundle.files (<slug>/ stripped) and sizeBytes', async () => {
    const validator = new FilesBundlePayloadValidator();
    const html = '<h1>Cloud Package Board</h1>';
    const seed = '{"items":[]}';

    const zipBuffer = await createZipBuffer({
      'package.json':                    '{"slug":"cloud-pack"}',
      'README.md':                       '# Cloud Pack\n',
      'files/ops-board/index.html':      html,
      'files/ops-board/state.seed.json': seed,
    });

    const cloudZipItem: PackageFilesContentItem = {
      kind:     'files',
      slug:     'ops-board',
      manifest: {
        apiVersion:   'sulla/v3',
        kind:         'Files',
        metadata:     { slug: 'ops-board', name: 'Ops Board', version: '1.2.0' },
        bundleMode:   'zip',
        bundlePrefix: 'files/ops-board/',
        filesSummary: {
          targetRoot:     'Dashboards',
          targetSlug:     'ops-board',
          targetPath:     'Dashboards/ops-board',
          fileCount:      2,
          totalBytes:     Buffer.byteLength(html) + Buffer.byteLength(seed),
          seedOnly:       ['state.seed.json'],
          hasAppManifest: false,
        },
        bundle: {
          bundleSchemaVersion: 1,
          files:               [
            { path: 'ops-board/index.html', sizeBytes: Buffer.byteLength(html), sha256: sha256(html) },
            { path: 'ops-board/state.seed.json', sizeBytes: Buffer.byteLength(seed), sha256: sha256(seed), seedOnly: true },
          ],
        },
      },
    };

    const prepared = await validator.validatePackageFilesItems('1.2.0', [cloudZipItem], zipBuffer, 'zip');
    expect(prepared).toHaveLength(1);
    expect(prepared[0].targetPath).toBe('Dashboards/ops-board');
    expect(prepared[0].files.map(f => f.relativePath)).toEqual(['index.html', 'state.seed.json']);
    expect(prepared[0].files.find(f => f.relativePath === 'state.seed.json')?.seedOnly).toBe(true);
  });

  // Story: Desktop installs Cloud-schema inline package files items where inline entries omit `encoding` (defaulting to `utf8`) and declare `sizeBytes`.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-2, DR-2a, PR #4309 & PR #4311)
  // Catches: inline packages failing when Cloud omits default `encoding: "utf8"` or uses `sizeBytes`.
  it('defaults omitted inline encoding to utf8 and accepts sizeBytes in Cloud-schema inline package items', async () => {
    const validator = new FilesBundlePayloadValidator();
    const doc = '# Inline Cloud Guide\n';

    const cloudInlineItem: PackageFilesContentItem = {
      kind:     'files',
      slug:     'inline-guide',
      manifest: {
        apiVersion:   'sulla/v3',
        kind:         'Files',
        metadata:     { slug: 'inline-guide', name: 'Inline Guide', version: '1.0.0' },
        bundleMode:   'inline',
        filesSummary: {
          targetRoot:     'Documents',
          targetSlug:     'inline-guide',
          targetPath:     'Documents/inline-guide',
          fileCount:      1,
          totalBytes:     Buffer.byteLength(doc),
          seedOnly:       [],
          hasAppManifest: false,
        },
        files: [
          {
            path:      'guide.md',
            content:   doc,
            sizeBytes: Buffer.byteLength(doc),
            sha256:    sha256(doc),
          },
        ],
      },
    };

    const prepared = await validator.validatePackageFilesItems('1.0.0', [cloudInlineItem], undefined, 'inline');
    expect(prepared).toHaveLength(1);
    expect(prepared[0].targetPath).toBe('Documents/inline-guide');
    expect(prepared[0].files).toHaveLength(1);
    expect(prepared[0].files[0].relativePath).toBe('guide.md');
    expect(prepared[0].files[0].content.toString('utf8')).toBe(doc);
  });

  // Story: Package validation rejects mismatches between item bundleMode and packageBundleMode as well as inlineFiles smuggled into zip-mode items.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-2b, PR #4311)
  // Catches: mixed-mode package manifests smuggling inlineFiles alongside zip payloads or contradicting the package-level bundleMode.
  it('rejects packageBundleMode mismatch and inlineFiles present on a zip-mode item', async () => {
    const validator = new FilesBundlePayloadValidator();
    const doc = 'hello';

    const inlineItem: PackageFilesContentItem = {
      kind:     'files',
      slug:     'mismatch-item',
      manifest: {
        bundleMode:   'inline',
        filesSummary: {
          targetRoot: 'Documents',
          targetSlug: 'mismatch-item',
          targetPath: 'Documents/mismatch-item',
        },
        files: [
          { path: 'note.md', content: doc, sizeBytes: Buffer.byteLength(doc), sha256: sha256(doc) },
        ],
      },
    };

    // Item declares inline, but package declares zip -> must reject.
    await expect(
      validator.validatePackageFilesItems('1.0.0', [inlineItem], undefined, 'zip'),
    ).rejects.toThrow(/does not match package bundleMode/i);

    // Item declares zip AND supplies inlineFiles -> must reject.
    const smuggledItem: PackageFilesContentItem = {
      kind:        'files',
      slug:        'smuggled-item',
      bundleMode:  'zip',
      targetRoot:  'Documents',
      targetSlug:  'smuggled-item',
      targetPath:  'Documents/smuggled-item',
      inlineFiles: [
        { path: 'note.md', encoding: 'utf8', content: doc, size: Buffer.byteLength(doc), sha256: sha256(doc) },
      ],
      manifest: {
        bundleMode: 'zip',
      },
    };

    await expect(
      validator.validatePackageFilesItems('1.0.0', [smuggledItem], undefined, 'zip'),
    ).rejects.toThrow(/must not provide inlineFiles when bundleMode is "zip"/i);
  });
});

describe('DR-3 & DR-10 · Disposal review approval before Trash purge and clean reinstall after uninstall', () => {
  // Story: Rollback deletes and purges newly created files by approving disposal review before calling Trash purge so retries never hit 409 tombstones.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-3, DR-10, PR #4309)
  // Catches: rollback calling DELETE /v1/trash/:id/purge without POST /v1/files/:id/disposal-review, causing 409 and leaving tombstones behind.
  it('calls POST /v1/files/:id/disposal-review before DELETE /v1/trash/:id/purge during rollback', async () => {
    const signing = createTestSigningHarness();
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    db.failNextTransactionError = new Error('Simulated Phase 2 DB failure');

    const service = new MarketplaceFilesInstallService({
      filesClient:       files,
      repository:        db.createRepository(),
      lockManager:       new KeyedLockManager(),
      signatureVerifier: signing.verifier,
      database:          db,
    });

    const bundle = await buildSignedStandaloneBundle({
      slug:       'rollback-board',
      version:    '1.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'rollback-board',
      files:      { 'index.html': '<h1>Rollback Me</h1>' },
      signing,
    });

    await expect(
      service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers }),
    ).rejects.toThrow(/Simulated Phase 2 DB failure/i);

    const softDeleteIdx = files.requestLog.findIndex(r => r.method === 'DELETE' && /^\/v1\/files\/[^/]+$/.test(r.pathname));
    const disposalIdx = files.requestLog.findIndex(r => r.method === 'POST' && /^\/v1\/files\/[^/]+\/disposal-review$/.test(r.pathname));
    const purgeIdx = files.requestLog.findIndex(r => r.method === 'DELETE' && /^\/v1\/trash\/[^/]+\/purge$/.test(r.pathname));

    expect(softDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(disposalIdx).toBeGreaterThan(softDeleteIdx);
    expect(purgeIdx).toBeGreaterThan(disposalIdx);
    expect(files.activePaths()).toEqual([]);
    expect(files.trashedPaths()).toEqual([]);
  });

  // Story: After uninstalling a Files App, reinstalling the same bundle succeeds cleanly without 409 collisions while preserving user-edited seedOnly data.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-10, PR #4309)
  // Catches: uninstall leaving unpurged non-seed Trash tombstones that cause 409 conflicts on subsequent reinstall.
  it('allows clean fresh reinstall after uninstall without 409 while preserving seedOnly user data', async () => {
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

    const bundle = await buildSignedStandaloneBundle({
      slug:       'daily-journal',
      version:    '1.0.0',
      targetRoot: 'Dashboards',
      targetSlug: 'daily-journal',
      files:      { '_sulla-app.yaml': VALID_APP_YAML, 'index.html': '<h1>v1</h1>', 'journal.json': '{"entries":[]}' },
      seedOnly:   ['journal.json'],
      hasApp:     true,
      signing,
    });

    await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers });
    const userJournal = '{"entries":["kept across uninstall and reinstall"]}';
    files.seedFile('Dashboards/daily-journal/journal.json', userJournal, 'application/json');

    const uninstalled = await service.uninstallStandaloneFiles('daily-journal', { removeData: false });
    expect(uninstalled.removedPaths).toEqual(['_sulla-app.yaml', 'index.html']);
    expect(files.trashedPaths()).toEqual([]);

    const reinstalled = await service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers });
    expect(reinstalled.updated).toBe(false);
    expect(reinstalled.seedOnlySkipped).toBe(1);
    expect(files.readActiveText('Dashboards/daily-journal/index.html')).toBe('<h1>v1</h1>');
    expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(userJournal);
  });
});

describe('DR-4 · Atomic create-if-absent PUT /v1/files/import for seedOnly creation', () => {
  // Story: Creating a missing seedOnly file uses atomic PUT /v1/files/import so a concurrent creation race returns 409 without clobbering user data or adding the user's file to rollback.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-4, PR #4309)
  // Catches: seedOnly creation using overwriting PUT /v1/files/upload or rolling back a 409-raced user file when Phase 2 fails.
  it('uses PUT /v1/files/import for create_seedOnly and preserves 409-raced user data even if Phase 2 rolls back', async () => {
    const signing = createTestSigningHarness();
    const files = new FakeSullaFilesServer();
    const db = new FakeMarketplacePostgres();
    const racedContent = '{"entries":["created by user milliseconds before install"]}';
    files.raceOnCreate.set('Dashboards/daily-journal/journal.json', Buffer.from(racedContent, 'utf8'));
    db.failNextTransactionError = new Error('Simulated Phase 2 DB failure after seedOnly 409');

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

    await expect(
      service.installStandaloneFiles(bundle.detail, bundle.zipBuffer, { downloadHeaders: bundle.headers }),
    ).rejects.toThrow(/Simulated Phase 2 DB failure/i);

    const importCalls = files.requestLog.filter(r => r.method === 'PUT' && r.pathname === '/v1/files/import');
    const uploadCalls = files.requestLog.filter(r => r.method === 'PUT' && r.pathname === '/v1/files/upload');
    expect(importCalls.some(r => r.endpoint.includes('journal.json'))).toBe(true);
    expect(uploadCalls).toEqual([]);

    // Non-seed index.html was rolled back, while the 409-raced seedOnly file stayed completely intact!
    expect(files.activePaths()).toEqual(['Dashboards/daily-journal/journal.json']);
    expect(files.readActiveText('Dashboards/daily-journal/journal.json')).toBe(racedContent);
  });
});

describe('DR-5 · Renderer PackageUpdater and usePackages invoke atomic packages:update IPC', () => {
  // Story: Updating an installed package from the Desktop UI invokes atomic in-place `packages:update` IPC instead of destructive uninstall + install.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-5, PR #4309)
  // Catches: renderer update flow uninstalling the package first and losing active state, trust grants, or atomic rollback.
  it('invokes packages:update IPC via packagesIpc and PackageUpdater without calling uninstall or install', async () => {
    ipcInvokeMock.mockResolvedValue({
      ok:      true,
      package: { slug: 'journal-kit', version: '2.0.0' },
    });

    const updater = new PackageUpdater(packagesIpc);
    const result = await updater.update(
      { slug: 'journal-kit', active: false },
      { id: 'tpl-pkg-v2', title: 'Journal Kit' },
    );

    expect(result).toEqual({ ok: true });
    expect(ipcInvokeMock).toHaveBeenCalledTimes(1);
    expect(ipcInvokeMock).toHaveBeenCalledWith('packages:update', {
      slug:       'journal-kit',
      templateId: 'tpl-pkg-v2',
    });

    // Also verify explicit overwrite forwarding on packagesIpc.update
    ipcInvokeMock.mockClear();
    await packagesIpc.update('journal-kit', 'tpl-pkg-v2', true);
    expect(ipcInvokeMock).toHaveBeenCalledWith('packages:update', {
      slug:       'journal-kit',
      templateId: 'tpl-pkg-v2',
      overwrite:  true,
    });

    // Verify PackageUpdater surfaces failure from update() and never falls back to uninstall().
    const port: PackageInstallerPort = {
      install:   vi.fn(),
      update:    vi.fn().mockResolvedValue({ ok: false, error: 'Local edits detected' }),
      uninstall: vi.fn(),
      setActive: vi.fn(),
    };
    const failed = await new PackageUpdater(port).update(
      { slug: 'journal-kit', active: true },
      { id: 'tpl-pkg-v2', title: 'Journal Kit' },
    );
    expect(failed).toEqual({ ok: false, error: 'Local edits detected' });
    expect(port.uninstall).not.toHaveBeenCalled();
    expect(port.install).not.toHaveBeenCalled();
  });
});

describe('DR-6 & DR-7 · App manifest placement/case, .env.example parity, SQLite sidecars, and SVG data-URI secret bypass', () => {
  // Story: Nested or uppercase `_SULLA-APP.YAML` is rejected on both publish and install, while documented `.env.example` templates are allowed on both sides.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-6, PR #4309)
  // Catches: nested/uppercase app manifests slipping past publish or install guards, or `.env.example` succeeding on publish but failing on install.
  it('rejects nested and uppercase _SULLA-APP.YAML while allowing .env.example on both publish and install', () => {
    const publishValidator = new FilesBundleValidator();
    const installValidator = new FilesBundlePayloadValidator();

    for (const badPath of ['sub/_sulla-app.yaml', '_SULLA-APP.YAML', 'nested/_Sulla-App.yaml', '_sulla-app.yml', 'sub/_sulla-app.yml']) {
      expect(publishValidator.validateRelativePath(badPath).ok, `publish should reject ${ badPath }`).toBe(false);
      expect(() => installValidator.validateRelativePath(badPath), `install should reject ${ badPath }`).toThrow();
    }

    for (const envTemplate of ['.env.example', '.env.sample', '.env.template', 'config/.env.example']) {
      expect(publishValidator.validateRelativePath(envTemplate).ok, `publish should allow ${ envTemplate }`).toBe(true);
      expect(installValidator.validateRelativePath(envTemplate)).toBe(envTemplate);
    }

    for (const badEnv of ['.env', '.env.local', 'config/.env.production']) {
      expect(publishValidator.validateRelativePath(badEnv).ok, `publish should reject ${ badEnv }`).toBe(false);
      expect(() => installValidator.validateRelativePath(badEnv), `install should reject ${ badEnv }`).toThrow();
    }
  });

  // Story: SQLite WAL/SHM/journal sidecars are excluded from publish and rejected on install, and base64 secrets embedded in `image/svg+xml` data URIs are caught by the sanitizer.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-6, DR-7, PR #4309)
  // Catches: SQLite WAL/SHM/journal files leaking user databases or attackers hiding secrets inside `data:image/svg+xml;base64,...` URIs.
  it('excludes SQLite -wal/-shm/-journal sidecars and catches image/svg+xml base64 data-URI secret bypasses', () => {
    const sanitizer = new FilesPublishSanitizer();
    const installValidator = new FilesBundlePayloadValidator();

    const sidecars = [
      'app.db-wal',
      'app.db-shm',
      'app.db-journal',
      'data.sqlite-wal',
      'data.sqlite-shm',
      'data.sqlite-journal',
      'cache.sqlite3-wal',
      'cache.sqlite3-shm',
      'cache.sqlite3-journal',
    ];

    for (const sidecar of sidecars) {
      expect(sanitizer.isExcluded(sidecar), `FilesPublishSanitizer should exclude ${ sidecar }`).toBe(true);
      expect(isExcludedFromBundle(sidecar, false), `bundleFiles policy should exclude ${ sidecar }`).toBe(true);
      expect(() => installValidator.validateRelativePath(sidecar), `install validator should reject ${ sidecar }`).toThrow(/forbidden/i);
    }

    // Secret smuggled inside data:image/svg+xml;base64,... MUST be decoded and caught!
    const fakeAnthropic = ['sk', 'ant', 'api03', 'SVGBYPASSFAKE12345678'].join('-');
    const svgPayload = `<svg xmlns="http://www.w3.org/2000/svg"><text>${ fakeAnthropic }</text></svg>`;
    const svgDataUri = `data:image/svg+xml;base64,${ Buffer.from(svgPayload, 'utf8').toString('base64') }`;

    const svgScan = sanitizer.scanEntries([
      { relativePath: 'index.html', content: Buffer.from(`<img src="${ svgDataUri }" />`, 'utf8') },
    ]);
    expect(svgScan.ok).toBe(false);
    expect(svgScan.findings).toContainEqual(
      expect.objectContaining({ path: 'index.html', rule: 'anthropic_api_key', encoded: 'base64' }),
    );
  });
});

describe('DR-8 · Marketplace CLI tool schemaDef exposes Files & uninstall parameters', () => {
  // Story: Agents calling marketplace CLI tools can pass `removeData`, `targetPath`, and `seedOnly` without the tool registry rejecting or stripping those parameters.
  // Asked: 2026-12-18 · Source: Epic C Opus Review (DR-8, PR #4309)
  // Catches: tool schemaDef omitting `removeData` on uninstall or `targetPath`/`seedOnly` on validate and publish, breaking agent CLI workflows.
  it('exposes removeData on uninstall and targetPath/seedOnly on validate and publish manifests', () => {
    const byName = new Map(marketplaceToolManifests.map(m => [m.name, m] as const));

    const uninstall = byName.get('uninstall');
    expect(uninstall?.schemaDef).toMatchObject({
      kind:       { type: 'string' },
      slug:       { type: 'string' },
      removeData: { type: 'boolean', optional: true },
    });

    for (const toolName of ['validate', 'publish'] as const) {
      const manifest = byName.get(toolName);
      expect(manifest?.schemaDef, `${ toolName } schemaDef`).toMatchObject({
        kind:         { type: 'string' },
        slug:         { type: 'string', optional: true },
        targetPath:   { type: 'string', optional: true },
        sourcePath:   { type: 'string', optional: true },
        collectionId: { type: 'string', optional: true },
        seedOnly:     { type: 'array', optional: true },
        exclude:      { type: 'array', optional: true },
        items:        { type: 'array', optional: true },
      });
    }
  });
});
