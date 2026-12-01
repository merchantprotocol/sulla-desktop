// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FakePluginPublisher, PluginTestFixtures, StaticPluginKeys } from './PluginTestFixtures';

import { PluginInstaller, type PluginBundleSource, type PluginListing } from '@pkg/main/plugins/PluginInstaller';
import { PluginPackageVerifier } from '@pkg/main/plugins/PluginPackageVerifier';
import { PluginStore } from '@pkg/main/plugins/PluginStore';
import { PluginTrustPolicy } from '@pkg/main/plugins/TrustedPluginPublisherKeys';

/** Stands in for the marketplace HTTP endpoints (external network service). */
class FakeMarketplace implements PluginBundleSource {
  downloads = 0;
  constructor(private readonly listing: PluginListing, private readonly bundle: Buffer) {}
  async fetchListing(): Promise<PluginListing> { return this.listing }
  async downloadBundle(_id: string, destFile: string): Promise<void> {
    this.downloads++;
    fs.writeFileSync(destFile, this.bundle);
  }
}

const fixtures = new PluginTestFixtures();
const publisher = new FakePluginPublisher();

afterEach(() => fixtures.cleanup());

async function setup(options: { bundle?: Buffer; listing?: Partial<PluginListing>; signed?: boolean } = {}) {
  const bundle = options.bundle ?? await fixtures.zip(fixtures.files());
  const manifest = options.signed === false ? { slug: 'chat-drawer' } : publisher.signedListing(bundle);
  const marketplace = new FakeMarketplace({ kind: 'plugin', version: '1.0.0', manifest: manifest as any, ...options.listing }, bundle);
  const root = fixtures.tempDir('plugin-root-');
  const tmpRoot = fixtures.tempDir('plugin-tmp-');
  const store = new PluginStore(root, { clean: async() => undefined });
  const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), new PluginTrustPolicy('production'));
  return { root, tmpRoot, store, marketplace, installer: new PluginInstaller(marketplace, verifier, store, tmpRoot) };
}

describe('PluginInstaller', () => {
  // risk: business logic — preview shows exactly what will be consented to; install with that hash succeeds.
  it('previews the signed package then installs it with the matching consent hash', async() => {
    const { installer, store, root, tmpRoot } = await setup();

    const preview = await installer.preview('tpl-1');
    expect(preview).toMatchObject({ version: '1.0.0', signedBy: publisher.keyId, permissions: ['chat.agents.read', 'chat.results.read', 'chat.navigate'] });
    expect(preview.manifest.id).toBe('com.sulla.chat-drawer');

    const result = await installer.install('tpl-1', preview.permHash);
    expect(result).toMatchObject({ id: 'com.sulla.chat-drawer', version: '1.0.0', alreadyInstalled: false });
    expect(fs.readFileSync(path.join(root, 'com.sulla.chat-drawer', '1.0.0', 'js', 'app.js'), 'utf8')).toBe('console.log(1)');
    expect((await store.grants('com.sulla.chat-drawer'))?.permHash).toBe(preview.permHash);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: permissions — consent given for a different permission set must not install anything.
  it('refuses to install when the consent hash does not match the manifest permissions', async() => {
    const { installer, store, root, tmpRoot } = await setup();
    const narrower = await fixtures.zip(fixtures.files(fixtures.manifest({ permissions: ['chat.agents.read'] })));
    const narrowerSetup = await setup({ bundle: narrower });
    const consentForNarrower = (await narrowerSetup.installer.preview('tpl-1')).permHash;

    await expect(installer.install('tpl-1', consentForNarrower)).rejects.toMatchObject({ code: 'consent_mismatch' });
    await expect(installer.install('tpl-1', '')).rejects.toMatchObject({ code: 'consent_mismatch' });
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: policy — unsigned plugins never install, even with matching consent.
  it('refuses an unsigned listing and stores nothing', async() => {
    const { installer, store, tmpRoot } = await setup({ signed: false });
    await expect(installer.install('tpl-1', 'sha256:any')).rejects.toMatchObject({ code: 'untrusted_signature' });
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: policy — only marketplace templates of kind plugin go through this path; nothing is downloaded otherwise.
  it('refuses a template that is not a plugin before downloading', async() => {
    const { installer, marketplace } = await setup({ listing: { kind: 'integration' } });
    await expect(installer.preview('tpl-1')).rejects.toMatchObject({ code: 'not_a_plugin' });
    expect(marketplace.downloads).toBe(0);
  });

  // risk: data accuracy — the version consented to must be the version listed.
  it('refuses a bundle whose manifest version differs from the listing', async() => {
    const { installer } = await setup({ listing: { version: '2.0.0' } });
    await expect(installer.preview('tpl-1')).rejects.toMatchObject({ code: 'invalid_manifest' });
  });

  // risk: policy — a signed bundle containing a symlink is still rejected.
  it('rejects a signed bundle that contains a symlink entry', async() => {
    const bundle = await fixtures.zip(fixtures.files(), { 'link.html': '/etc/passwd' });
    const { installer, store } = await setup({ bundle });
    await expect(installer.preview('tpl-1')).rejects.toThrow(/symlink entries are not allowed/);
    expect(await store.list()).toEqual([]);
  });

  // risk: policy — a signed bundle with a path-traversal entry is rejected before anything lands outside the stage dir.
  it('rejects a signed bundle with a path traversal entry', async() => {
    const bundle = fixtures.renameEntry(await fixtures.zip({ ...fixtures.files(), 'zz/evil.txt': 'x' }), 'zz/evil.txt', '../evil.txt');
    const { installer, tmpRoot } = await setup({ bundle });
    await expect(installer.preview('tpl-1')).rejects.toMatchObject({ code: 'invalid_package', message: expect.stringMatching(/\.\.\/evil\.txt/) });
    expect(fs.existsSync(path.join(tmpRoot, '..', 'evil.txt'))).toBe(false);
  });

  // risk: policy — an invalid manifest inside a correctly signed bundle is still rejected.
  it('rejects a signed bundle whose manifest asks for an unknown permission', async() => {
    const bundle = await fixtures.zip(fixtures.files(fixtures.manifest({ permissions: ['vault.read'] })));
    const { installer } = await setup({ bundle });
    await expect(installer.preview('tpl-1')).rejects.toMatchObject({ code: 'invalid_manifest' });
  });
});
