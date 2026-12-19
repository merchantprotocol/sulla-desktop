// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as yauzl from 'yauzl';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default:       { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false } },
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  webContents:   { getAllWebContents: () => [] },
  safeStorage:   {},
}));

import { FilesBundleValidator } from '@pkg/main/marketplace/FilesBundleValidator';
import {
  FilesFolderPublishService,
  type FilesFolderClient,
} from '@pkg/main/marketplace/FilesFolderPublishService';
import { FilesPublishSanitizer } from '@pkg/main/marketplace/FilesPublishSanitizer';
import { FilesBundlePayloadValidator } from '@pkg/main/marketplace/MarketplaceFilesInstallService';
import { publishPackage } from '@pkg/main/marketplace/publish';
import * as marketplaceClient from '@pkg/main/marketplace/client';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readZipEntryNames(zipPath: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) return reject(err ?? new Error('failed to open zip'));
      const names: string[] = [];
      zip.on('error', reject);
      zip.on('end', () => resolve(names.sort()));
      zip.on('entry', (entry: yauzl.Entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.readEntry();
    });
  });
}

function makeFakePublishFilesClient(files: Record<string, string | Buffer>): FilesFolderClient {
  const entries = Object.entries(files).map(([filePath, raw], index) => {
    const content = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    return {
      id:                 `file-${ index + 1 }`,
      path:               filePath,
      size:               content.byteLength,
      current_version_id: `ver-${ index + 1 }`,
      content,
    };
  });

  const byId = new Map(entries.map(e => [e.id, e] as const));

  return {
    async currentAuthorityId() {
      return 'auth-user-1';
    },
    async json<T>(endpoint: string): Promise<T> {
      if (endpoint === '/v1/collections') {
        return [{ id: 'col-1', name: 'Files', kind: 'knowledge' }] as unknown as T;
      }
      throw new Error(`Unexpected json endpoint: ${ endpoint }`);
    },
    async request(endpoint: string): Promise<Response> {
      if (endpoint.startsWith('/v1/files?')) {
        const url = new URL(`http://local${ endpoint }`);
        const folder = url.searchParams.get('path') ?? '';
        const prefix = `${ folder }/`;
        const matched = entries
          .filter(e => e.path.startsWith(prefix))
          .map(({ id, path: p, size, current_version_id }) => ({ id, path: p, size, current_version_id, deleted_at: null }));
        return new Response(JSON.stringify(matched), {
          status:  200,
          headers: { 'content-type': 'application/json' },
        });
      }
      const dlMatch = endpoint.match(/^\/v1\/files\/([^/]+)\/download/);
      if (dlMatch) {
        const found = byId.get(decodeURIComponent(dlMatch[1]));
        if (!found) return new Response('Not found', { status: 404 });
        return new Response(new Uint8Array(found.content), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    },
  };
}

const VALID_APP_YAML = [
  'version: 1',
  'name: Daily Journal',
  'description: Track daily notes',
  'entry: index.html',
  'pages:',
  '  - settings.html',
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

describe('Story D-2 · Desktop publish, validation, and secret/PII sanitizer', () => {
  // Story: Publishing a Files folder strips ephemeral/secret files while keeping documented .env templates.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2, MF-5)
  // Catches: user data.json, .env, databases, private keys, .git, or node_modules leaking into published zips, or .env.example being dropped.
  it('auto-excludes data.json, .env, db/sqlite, pem/key, .git, and node_modules while keeping .env.example', () => {
    const sanitizer = new FilesPublishSanitizer();
    const candidates = [
      'index.html',
      'journal.json',
      '.env.example',
      '.env.sample',
      '.env.template',
      'data.json',
      'nested/data.json',
      '.env',
      '.env.local',
      '.env.production',
      'state.db',
      'cache.sqlite',
      'cache.sqlite3',
      'cert.pem',
      'private.key',
      '.git/config',
      'node_modules/pkg/index.js',
      'id_rsa',
      'id_ed25519',
      '.DS_Store',
    ].map(relativePath => ({ relativePath, content: Buffer.from('ok', 'utf8') }));

    const result = sanitizer.filterEntries(candidates);

    expect(result.included.map(e => e.relativePath)).toEqual([
      'index.html',
      'journal.json',
      '.env.example',
      '.env.sample',
      '.env.template',
    ]);
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        'data.json',
        'nested/data.json',
        '.env',
        '.env.local',
        '.env.production',
        'state.db',
        'cache.sqlite',
        'cache.sqlite3',
        'cert.pem',
        'private.key',
        '.git/config',
        'node_modules/pkg/index.js',
        'id_rsa',
        'id_ed25519',
        '.DS_Store',
      ]),
    );
  });

  // Story: Publishing blocks hardcoded secrets, base64-encoded secrets, and local user home paths without false-positiving on image/font data URIs.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2, MF-5)
  // Catches: credentials or /Users/<name>/ paths leaking to Marketplace, or legitimate embedded PNG/WOFF2 assets being blocked.
  it('hard-blocks secrets, base64-encoded secrets, and /Users/<name>/ paths while allowing benign PNG/font data URIs', () => {
    const sanitizer = new FilesPublishSanitizer();
    // Assemble synthetic test fixtures at runtime so GitHub push protection does not flag test literals.
    const fakeAnthropic = ['sk', 'ant', 'api03', 'FAKEKEY1234567890abcd'].join('-');
    const fakeAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const fakeSecretSamples: Array<{ name: string; content: string; expectedRule: string }> = [
      { name: 'pem.txt', content: `${ ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ') }\nMIIEowIBAAKCAQEA`, expectedRule: 'pem_private_key' },
      { name: 'anthropic.js', content: `const k = "${ fakeAnthropic }";`, expectedRule: 'anthropic_api_key' },
      { name: 'openai.js', content: `const k = "${ ['sk', 'proj', 'FAKEOPENAIKEY1234567890'].join('-') }";`, expectedRule: 'openai_api_key' },
      { name: 'aws.txt', content: `AWS_ACCESS_KEY_ID=${ fakeAws }`, expectedRule: 'aws_access_key' },
      { name: 'github.txt', content: `token=${ ['ghp', '1234567890abcdefghij1234567890abcdef'].join('_') }`, expectedRule: 'github_token' },
      { name: 'stripe.txt', content: `key=${ ['sk', 'live', '51FakeStripeSecretKey12345678'].join('_') }`, expectedRule: 'stripe_key' },
      { name: 'slack.txt', content: `token=${ ['xoxb', '12345678901', '1234567890123', 'fakeSlackToken'].join('-') }`, expectedRule: 'slack_token' },
      { name: 'jwt.txt', content: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyMTIzIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.'), expectedRule: 'jwt_token' },
      { name: 'home.html', content: '<a href="/Users/alice/Documents/notes.md">notes</a>', expectedRule: 'local_home_path' },
    ];

    for (const sample of fakeSecretSamples) {
      const scan = sanitizer.scanEntries([
        { relativePath: sample.name, content: Buffer.from(sample.content, 'utf8') },
      ]);
      expect(scan.ok, `expected ${ sample.name } to be blocked`).toBe(false);
      expect(scan.findings.some(f => f.rule === sample.expectedRule)).toBe(true);
      // Error formatter must never echo raw secret values.
      const formatted = sanitizer.formatFindingsError(scan.findings);
      expect(formatted).not.toContain(fakeAnthropic);
      expect(formatted).not.toContain(fakeAws);
    }

    // Base64-encoded Anthropic secret must be decoded and blocked.
    const encodedSecret = Buffer.from(`token=${ ['sk', 'ant', 'api03', 'ENCODEDFAKE123456789'].join('-') }`, 'utf8').toString('base64');
    const b64Scan = sanitizer.scanEntries([
      { relativePath: 'config.js', content: Buffer.from(`const blob = "${ encodedSecret }";`, 'utf8') },
    ]);
    expect(b64Scan.ok).toBe(false);
    expect(b64Scan.findings).toContainEqual(
      expect.objectContaining({ rule: 'anthropic_api_key', encoded: 'base64' }),
    );

    // Benign PNG and WOFF2 data URIs must be allowed even when long.
    const benignPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const benignFont = Buffer.from('wOF2synthetic-font-payload-bytes-for-css-embedding-test', 'utf8').toString('base64');
    const benignHtml = [
      `<img src="data:image/png;base64,${ benignPng }" />`,
      `<style>@font-face{src:url(data:font/woff2;base64,${ benignFont }) format('woff2');}</style>`,
    ].join('\n');
    const benignScan = sanitizer.scanEntries([
      { relativePath: 'index.html', content: Buffer.from(benignHtml, 'utf8') },
    ]);
    expect(benignScan.ok).toBe(true);
    expect(benignScan.findings).toEqual([]);
  });

  // Story: FilesBundleValidator enforces _sulla-app.yaml validity, rejects _sulla-app.yml, path traversal, absolute paths, and forbidden target roots.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2, CD-4, MF-4)
  // Catches: unsafe target roots (Use Cases/, Memory/), traversal paths, or malformed app manifests being published.
  it('validates _sulla-app.yaml via FilesAppManifestParser and rejects _sulla-app.yml, traversal, absolute paths, and forbidden target roots', () => {
    const validator = new FilesBundleValidator();

    // Valid Files App bundle
    const valid = validator.validateBundle({
      targetPath: 'Dashboards/daily-journal',
      seedOnly:   ['journal.json'],
      entries:    [
        { relativePath: '_sulla-app.yaml', content: Buffer.from(VALID_APP_YAML, 'utf8') },
        { relativePath: 'index.html', content: Buffer.from('<h1>Journal</h1>', 'utf8') },
        { relativePath: 'settings.html', content: Buffer.from('<h1>Settings</h1>', 'utf8') },
        { relativePath: 'journal.json', content: Buffer.from('{"entries":[]}', 'utf8') },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.hasAppManifest).toBe(true);
      expect(valid.appSummary?.entry).toBe('index.html');
      expect(valid.resolvedSeedOnly).toEqual(['journal.json']);
    }

    // Rejects _sulla-app.yml
    const ymlRejected = validator.validateBundle({
      targetPath: 'Dashboards/daily-journal',
      entries:    [
        { relativePath: '_sulla-app.yml', content: Buffer.from(VALID_APP_YAML, 'utf8') },
        { relativePath: 'index.html', content: Buffer.from('<h1>Journal</h1>', 'utf8') },
      ],
    });
    expect(ymlRejected.ok).toBe(false);
    if (!ymlRejected.ok) {
      expect(ymlRejected.errors.some(e => e.includes('_sulla-app.yml'))).toBe(true);
    }

    // Rejects invalid _sulla-app.yaml (forbidden agentId sulla-desktop / missing entry file)
    const badAppYaml = VALID_APP_YAML.replace('enabled: false', 'enabled: true\n  agentId: sulla-desktop');
    const badManifest = validator.validateBundle({
      targetPath: 'Dashboards/daily-journal',
      entries:    [
        { relativePath: '_sulla-app.yaml', content: Buffer.from(badAppYaml, 'utf8') },
        { relativePath: 'index.html', content: Buffer.from('<h1>Journal</h1>', 'utf8') },
        { relativePath: 'settings.html', content: Buffer.from('<h1>Settings</h1>', 'utf8') },
      ],
    });
    expect(badManifest.ok).toBe(false);

    // Rejects path traversal and absolute paths
    expect(validator.validateRelativePath('../escape.txt').ok).toBe(false);
    expect(validator.validateRelativePath('sub/../escape.txt').ok).toBe(false);
    expect(validator.validateRelativePath('/etc/passwd').ok).toBe(false);
    expect(validator.validateRelativePath('sub/%2e%2e/escape.txt').ok).toBe(false);

    // Rejects forbidden target roots (Use Cases/, Memory/, Projects/)
    expect(validator.validateTargetPath('Use Cases/my-app').ok).toBe(false);
    expect(validator.validateTargetPath('Memory/my-app').ok).toBe(false);
    expect(validator.validateTargetPath('Projects/my-app').ok).toBe(false);
    expect(validator.validateTargetPath('Dashboards/valid-app').ok).toBe(true);
    expect(validator.validateTargetPath('Templates/valid-tpl').ok).toBe(true);
    expect(validator.validateTargetPath('Documents/valid-doc').ok).toBe(true);
  });

  // Story: Standalone files publishing and zip-backed package publishing produce canonical <slug>/<relPath> and files/<itemSlug>/<relPath> zip archives and manifests.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2, CD-1)
  // Catches: non-canonical zip layouts, missing package.json/README.md at zip root, or leaked excluded files in uploaded zips.
  it('produces canonical <slug>/<relPath> standalone zips and files/<itemSlug>/<relPath> package zips', async () => {
    const fakeClient = makeFakePublishFilesClient({
      'Dashboards/daily-journal/_sulla-app.yaml': VALID_APP_YAML,
      'Dashboards/daily-journal/index.html':      '<h1>Journal</h1>',
      'Dashboards/daily-journal/settings.html':   '<h1>Settings</h1>',
      'Dashboards/daily-journal/journal.json':    '{"entries":[]}',
      'Dashboards/daily-journal/.env.example':    'API_URL=https://example.test\n',
      'Dashboards/daily-journal/.env':            'SECRET=should-never-publish\n',
      'Dashboards/daily-journal/data.json':       '{"private":true}',
    });

    const capturedStandalone: { manifest?: Record<string, unknown>; zipEntries?: string[]; zipBytes?: Buffer } = {};
    const standaloneService = new FilesFolderPublishService({
      filesClient:    fakeClient,
      submitManifest: async (payload) => {
        capturedStandalone.manifest = payload.manifest;
        return {
          id:            'tpl-standalone-1',
          slug:          'daily-journal',
          bundle_status: 'pending',
        } as unknown as marketplaceClient.SubmitManifestResult;
      },
      uploadBundle:   async (_id, zipPath) => {
        capturedStandalone.zipEntries = await readZipEntryNames(zipPath);
        capturedStandalone.zipBytes = fs.readFileSync(zipPath);
        return {
          bundle_status: 'uploaded',
          bundle_size:   capturedStandalone.zipBytes.byteLength,
          status:        'pending',
        } as unknown as marketplaceClient.UploadBundleResult;
      },
    });

    const standaloneRes = await standaloneService.publishFolder({
      targetPath: 'Dashboards/daily-journal',
      seedOnly:   ['journal.json'],
    });
    expect(standaloneRes.slug).toBe('daily-journal');
    expect(standaloneRes.targetPath).toBe('Dashboards/daily-journal');
    expect(capturedStandalone.zipEntries).toEqual([
      'daily-journal/.env.example',
      'daily-journal/_sulla-app.yaml',
      'daily-journal/index.html',
      'daily-journal/journal.json',
      'daily-journal/settings.html',
    ]);
    expect(capturedStandalone.manifest).toMatchObject({
      apiVersion:   'sulla/v3',
      kind:         'Files',
      filesSummary: {
        targetPath:     'Dashboards/daily-journal',
        fileCount:      5,
        seedOnly:       ['journal.json'],
        hasAppManifest: true,
      },
    });

    // Zip-backed package publish: root package.json + README.md + files/<itemSlug>/<relPath>
    const capturedPkg: { manifest?: Record<string, unknown>; zipEntries?: string[] } = {};
    vi.spyOn(marketplaceClient, 'submitManifest').mockImplementation(async (payload) => {
      capturedPkg.manifest = payload.manifest;
      return {
        id:            'tpl-pkg-1',
        slug:          'journal-pack',
        bundle_status: 'pending',
      } as unknown as marketplaceClient.SubmitManifestResult;
    });
    vi.spyOn(marketplaceClient, 'uploadBundle').mockImplementation(async (_id, zipPath) => {
      capturedPkg.zipEntries = await readZipEntryNames(zipPath);
      return {
        bundle_status: 'uploaded',
        bundle_size:   fs.statSync(zipPath).size,
        status:        'pending',
      } as unknown as marketplaceClient.UploadBundleResult;
    });

    const pkgRes = await publishPackage({
      slug:                'journal-pack',
      title:               'Journal Pack',
      description:         'Bundles the Daily Journal Files App',
      filesPublishService: standaloneService,
      items:               [
        {
          kind:       'files',
          slug:       'daily-journal',
          targetPath: 'Dashboards/daily-journal',
          seedOnly:   ['journal.json'],
        },
      ],
    });
    expect(pkgRes.slug).toBe('journal-pack');
    expect(capturedPkg.manifest).toMatchObject({
      apiVersion: 'sulla/v1',
      kind:       'package',
      bundleMode: 'zip',
      where:      'desktop',
    });
    expect(capturedPkg.zipEntries).toEqual([
      'README.md',
      'files/daily-journal/.env.example',
      'files/daily-journal/_sulla-app.yaml',
      'files/daily-journal/index.html',
      'files/daily-journal/journal.json',
      'files/daily-journal/settings.html',
      'package.json',
    ]);
  });

  // Story: A standalone Files bundle published by Desktop's FilesFolderPublishService must be accepted by Desktop's own install validator.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2, CD-1)
  // Catches: publish->install contract drift where FilesManifestBuilder prefixes bundle.files[].path with "<slug>/" while validateStandaloneBundle expects unprefixed relative paths.
  it('round-trips a standalone published bundle through FilesBundlePayloadValidator', async () => {
    const fakeClient = makeFakePublishFilesClient({
      'Dashboards/daily-journal/index.html':   '<h1>Journal</h1>',
      'Dashboards/daily-journal/journal.json': '{"entries":[]}',
    });

    const service = new FilesFolderPublishService({ filesClient: fakeClient });
    const prepared = await service.prepareFolder({
      targetPath: 'Dashboards/daily-journal',
      seedOnly:   ['journal.json'],
    });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-files-rt-'));
    tempDirs.push(tmpDir);
    const zipPath = path.join(tmpDir, 'daily-journal.zip');
    await service.writeStandaloneZip(prepared, zipPath);
    const zipBytes = fs.readFileSync(zipPath);

    const payloadValidator = new FilesBundlePayloadValidator();
    const validated = await payloadValidator.validateStandaloneBundle(
      prepared.slug,
      prepared.manifest,
      zipBytes,
    );

    expect(validated.slug).toBe('daily-journal');
    expect(validated.files.map(f => f.relativePath)).toEqual([
      'index.html',
      'journal.json',
    ]);
  });

  // Story: Documented .env.example templates preserved during publish must also pass install-side path validation.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-2)
  // Catches: FilesBundlePayloadValidator.validateRelativePath rejecting .env.example as dot-hidden even though publish intentionally keeps it.
  it('accepts .env.example in FilesBundlePayloadValidator.validateRelativePath', () => {
    const payloadValidator = new FilesBundlePayloadValidator();
    expect(payloadValidator.validateRelativePath('.env.example')).toBe('.env.example');
    expect(() => payloadValidator.validateRelativePath('.env')).toThrow(/dot-hidden/i);
  });
});
