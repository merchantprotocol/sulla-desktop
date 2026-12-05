// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakePluginPublisher, PluginTestFixtures, StaticPluginKeys } from './PluginTestFixtures';

import { PluginInstaller, type PluginBundleSource, type PluginInstallerClock, type PluginListing } from '@pkg/main/plugins/PluginInstaller';
import { PluginPackageVerifier } from '@pkg/main/plugins/PluginPackageVerifier';
import { PluginStore } from '@pkg/main/plugins/PluginStore';
import { PluginTrustPolicy } from '@pkg/main/plugins/TrustedPluginPublisherKeys';

/** Stands in for the marketplace HTTP endpoints (external network service). */
class FakeMarketplace implements PluginBundleSource {
  downloads = 0;
  constructor(private listing: PluginListing, private bundle: Buffer) {}
  replace(listing: PluginListing, bundle: Buffer): void { this.listing = listing; this.bundle = bundle }
  async fetchListing(): Promise<PluginListing> { return this.listing }
  async downloadBundle(_id: string, destFile: string): Promise<void> {
    this.downloads++;
    fs.writeFileSync(destFile, this.bundle);
  }
}

const fixtures = new PluginTestFixtures();
const publisher = new FakePluginPublisher();

afterEach(() => fixtures.cleanup());

async function setup(options: { bundle?: Buffer; listing?: Partial<PluginListing>; signed?: boolean; clock?: PluginInstallerClock } = {}) {
  const bundle = options.bundle ?? await fixtures.zip(fixtures.files());
  const manifest = options.signed === false ? { slug: 'chat-drawer' } : publisher.signedListing(bundle);
  const marketplace = new FakeMarketplace({ kind: 'plugin', version: '1.0.0', manifest: manifest as any, ...options.listing }, bundle);
  const root = fixtures.tempDir('plugin-root-');
  const tmpRoot = fixtures.tempDir('plugin-tmp-');
  const store = new PluginStore(root, { clean: async() => undefined });
  const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), new PluginTrustPolicy('production'));
  return {
    root, tmpRoot, store, marketplace,
    installer: new PluginInstaller(marketplace, verifier, store, tmpRoot, undefined, undefined, undefined, undefined, options.clock),
  };
}

class FakeClock implements PluginInstallerClock {
  constructor(private time = 1_800_000_000_000) {}
  now(): number { return this.time }
  advance(ms: number): void { this.time += ms }
}

describe('PluginInstaller', () => {
  // risk: permissions — approval remains bound to the exact signed artifact shown in preview.
  it('installs the staged artifact even if the marketplace changes before install', async() => {
    const { installer, store, root, tmpRoot, marketplace } = await setup();

    const preview = await installer.preview('tpl-1');
    expect(preview).toMatchObject({ version: '1.0.0', signedBy: publisher.keyId, permissions: ['chat.agents.read', 'chat.results.read', 'chat.navigate'] });
    expect(preview.ticketId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(preview.manifest.id).toBe('com.sulla.chat-drawer');

    const replacement = await fixtures.zip(fixtures.files(fixtures.manifest({ version: '2.0.0' })));
    const replacementListing = publisher.signedListing(replacement, { slug: 'chat-drawer', version: '2.0.0' });
    marketplace.replace({ kind: 'plugin', version: '2.0.0', manifest: replacementListing as any }, replacement);
    expect(marketplace.downloads).toBe(1);

    const result = await installer.install(preview.ticketId);
    expect(result).toMatchObject({ id: 'com.sulla.chat-drawer', version: '1.0.0', alreadyInstalled: false });
    expect(fs.readFileSync(path.join(root, 'com.sulla.chat-drawer', '1.0.0', 'js', 'app.js'), 'utf8')).toBe('console.log(1)');
    expect((await store.grants('com.sulla.chat-drawer'))?.permHash).toBe(preview.permHash);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: permissions — an update closes the old plugin before replacing its active version.
  it('closes the old version before persisting an update', async() => {
    const { installer, store, marketplace } = await setup();
    const first = await installer.preview('tpl-1');
    await installer.install(first.ticketId);
    const bundle = await fixtures.zip(fixtures.files(fixtures.manifest({ version: '2.0.0' })));
    marketplace.replace({ kind: 'plugin', version: '2.0.0', manifest: publisher.signedListing(bundle, { slug: 'chat-drawer', version: '2.0.0' }) as any }, bundle);
    const update = await installer.preview('tpl-1');
    const order: string[] = [];
    const persist = store.install.bind(store);
    vi.spyOn(store, 'install').mockImplementation(async input => { order.push('persist'); return persist(input) });
    await installer.install(update.ticketId, id => order.push(`close:${ id }`));
    expect(order).toEqual(['close:com.sulla.chat-drawer', 'persist']);
    expect((await store.get('com.sulla.chat-drawer'))?.version).toBe('2.0.0');
  });

  // risk: permissions — a preview token is single-use and cannot be borrowed from another installer.
  it('refuses an unknown, cross-installer, or replayed preview ticket', async() => {
    const first = await setup();
    const second = await setup();
    const preview = await first.installer.preview('tpl-1');
    const otherPreview = await second.installer.preview('tpl-1');
    await expect(first.installer.install(otherPreview.ticketId)).rejects.toMatchObject({ code: 'consent_mismatch' });
    await expect(first.installer.install('unknown-ticket')).rejects.toMatchObject({ code: 'consent_mismatch' });
    await first.installer.install(preview.ticketId);
    await expect(first.installer.install(preview.ticketId)).rejects.toMatchObject({ code: 'consent_mismatch' });
    expect(await first.store.list()).toHaveLength(1);
  });

  // risk: permissions — consent expires after ten minutes; an expired ticket cannot install.
  it('expires the one-use ticket and cleans the staged package', async() => {
    const clock = new FakeClock();
    const { installer, store, tmpRoot } = await setup({ clock });
    const preview = await installer.preview('tpl-1');
    expect(fs.readdirSync(tmpRoot)).toHaveLength(1);
    clock.advance(10 * 60 * 1000 + 1);
    await expect(installer.install(preview.ticketId)).rejects.toMatchObject({ code: 'consent_mismatch' });
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: permissions — a ticket cannot install a staged package whose bytes changed after preview.
  it('refuses a locally modified staged artifact before it reaches the store', async() => {
    const { installer, store, tmpRoot } = await setup();
    const preview = await installer.preview('tpl-1');
    const stageRoot = path.join(tmpRoot, fs.readdirSync(tmpRoot)[0], 'staged');
    fs.writeFileSync(path.join(stageRoot, 'js', 'app.js'), 'console.log("tampered")');
    await expect(installer.install(preview.ticketId)).rejects.toMatchObject({ code: 'integrity_mismatch' });
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: permissions — missing preview consent must not install anything.
  it('refuses a missing ticket before touching the plugin store', async() => {
    const { installer, store, root, tmpRoot } = await setup();
    await expect(installer.install('')).rejects.toMatchObject({ code: 'consent_mismatch' });
    expect(await store.list()).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  // risk: policy — unsigned plugins never install, even with matching consent.
  it('refuses an unsigned listing and stores nothing', async() => {
    const { installer, store, tmpRoot } = await setup({ signed: false });
    await expect(installer.preview('tpl-1')).rejects.toMatchObject({ code: 'untrusted_signature' });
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
