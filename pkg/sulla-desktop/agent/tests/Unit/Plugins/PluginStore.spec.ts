// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { PluginTestFixtures } from './PluginTestFixtures';

import { PluginManifestValidator } from '@pkg/main/plugins/PluginManifestValidator';
import { PluginPermissionHasher } from '@pkg/main/plugins/PluginPermissionHasher';
import { PluginStore, type PluginPartitionCleaner } from '@pkg/main/plugins/PluginStore';
import type { PluginManifest } from '@pkg/shared/plugins/PluginManifest';

class RecordingPartitionCleaner implements PluginPartitionCleaner {
  readonly cleaned: string[] = [];
  async clean(pluginId: string): Promise<void> { this.cleaned.push(pluginId) }
}

const fixtures = new PluginTestFixtures();
const hasher = new PluginPermissionHasher();
const validator = new PluginManifestValidator('1.0.0');

afterEach(() => fixtures.cleanup());

function setup() {
  const root = fixtures.tempDir('plugin-store-');
  const partitions = new RecordingPartitionCleaner();
  return { root, partitions, store: new PluginStore(root, partitions) };
}

function packageFor(version: string, overrides: Record<string, unknown> = {}): { manifest: PluginManifest; sourceDir: string } {
  const raw = fixtures.manifest({ version, ...overrides });
  const files = fixtures.files(raw);
  return { manifest: validator.validate(raw, new Set(Object.keys(files))), sourceDir: fixtures.writeDir(files) };
}

function consent(manifest: PluginManifest) {
  return { permHash: hasher.hash(manifest), permissions: [...manifest.permissions] };
}

async function install(store: PluginStore, version: string) {
  const pkg = packageFor(version);
  return store.install({ ...pkg, grants: consent(pkg.manifest) });
}

describe('PluginStore', () => {
  // risk: CRUD + data accuracy — install writes the exact files read-only and records state.json.
  it('installs files read-only under <root>/<id>/<version>/ and records enabled, active version and grants', async() => {
    const { root, store } = setup();
    const result = await install(store, '1.0.0');

    expect(result).toEqual({ id: 'com.sulla.chat-drawer', version: '1.0.0', alreadyInstalled: false, previousVersion: null });
    const dir = path.join(root, 'com.sulla.chat-drawer', '1.0.0');
    expect(fs.readFileSync(path.join(dir, 'panel.html'), 'utf8')).toBe('<html>panel</html>');
    expect(fs.statSync(path.join(dir, 'panel.html')).mode & 0o777).toBe(0o444);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o555);

    const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'));
    expect(state.plugins['com.sulla.chat-drawer']).toMatchObject({
      enabled: true, activeVersion: '1.0.0', previousVersion: null,
      grants:  { permHash: expect.stringMatching(/^sha256:/), permissions: ['chat.agents.read', 'chat.results.read', 'chat.navigate'] },
    });
    const listed = await store.list();
    expect(listed.map(item => [item.id, item.version, item.enabled])).toEqual([['com.sulla.chat-drawer', '1.0.0', true]]);
  });

  // risk: CRUD — the same id+version twice is a no-op success that changes nothing.
  it('treats re-installing the same id and version as a no-op', async() => {
    const { root, store } = setup();
    await install(store, '1.0.0');
    const before = fs.readFileSync(path.join(root, 'state.json'), 'utf8');
    await store.setEnabled('com.sulla.chat-drawer', false);
    const disabledState = fs.readFileSync(path.join(root, 'state.json'), 'utf8');

    const again = await install(store, '1.0.0');

    expect(again.alreadyInstalled).toBe(true);
    expect(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).toBe(disabledState);
    expect(before).not.toBe(disabledState);
  });

  // risk: business logic — an update keeps exactly one previous version for rollback and prunes older ones.
  it('keeps the previous version on update and removes anything older', async() => {
    const { root, store } = setup();
    await install(store, '1.0.0');
    await install(store, '1.1.0');
    const third = await install(store, '1.2.0');

    expect(third.previousVersion).toBe('1.1.0');
    const versions = fs.readdirSync(path.join(root, 'com.sulla.chat-drawer')).sort();
    expect(versions).toEqual(['1.1.0', '1.2.0']);
    expect((await store.get('com.sulla.chat-drawer'))?.previousVersion).toBe('1.1.0');
  });

  // risk: policy — the store itself refuses grants that don't match the manifest's permission hash.
  it('refuses an install whose consent hash does not match the manifest permissions', async() => {
    const { root, store } = setup();
    const pkg = packageFor('1.0.0');
    await expect(store.install({ ...pkg, grants: { permHash: 'sha256:stale', permissions: [] } })).rejects.toMatchObject({ code: 'consent_mismatch' });
    expect(fs.existsSync(path.join(root, 'com.sulla.chat-drawer'))).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  // risk: CRUD — enable/disable persists and load() honours it.
  it('enables and disables a plugin, and load() returns nothing while disabled', async() => {
    const { store } = setup();
    await install(store, '1.0.0');

    expect((await store.setEnabled('com.sulla.chat-drawer', false)).enabled).toBe(false);
    expect(await store.load('com.sulla.chat-drawer')).toBeNull();
    expect((await store.setEnabled('com.sulla.chat-drawer', true)).enabled).toBe(true);
    const loaded = await store.load('com.sulla.chat-drawer');
    expect(loaded?.version).toBe('1.0.0');
    expect(loaded?.manifest.contributions.chat_side_panel?.entry).toBe('panel.html');
  });

  // risk: data accuracy — a tampered installed file is detected at load, disables the plugin and reports why.
  it('detects tampering at load, disables the plugin and refuses to re-enable it', async() => {
    const { root, store } = setup();
    await install(store, '1.0.0');
    const dir = path.join(root, 'com.sulla.chat-drawer', '1.0.0');
    fixtures.makeWritable(dir);
    fs.writeFileSync(path.join(dir, 'panel.html'), '<script>steal()</script>');

    expect(await store.load('com.sulla.chat-drawer')).toBeNull();
    const item = await store.get('com.sulla.chat-drawer');
    expect(item?.enabled).toBe(false);
    expect(item?.integrityError).toMatch(/changed or removed after install/);
    await expect(store.setEnabled('com.sulla.chat-drawer', true)).rejects.toMatchObject({ code: 'integrity_mismatch' });
  });

  // risk: data accuracy — an added file counts as tampering too.
  it('detects an added file as tampering', async() => {
    const { root, store } = setup();
    await install(store, '1.0.0');
    const dir = path.join(root, 'com.sulla.chat-drawer', '1.0.0');
    fixtures.makeWritable(dir);
    fs.writeFileSync(path.join(dir, 'extra.js'), 'evil()');
    expect(await store.load('com.sulla.chat-drawer')).toBeNull();
  });

  // risk: CRUD + irreversible side effect — uninstall removes every version, the grants and the partition.
  it('uninstalls every version, the state entry with its grants, and cleans the session partition', async() => {
    const { root, partitions, store } = setup();
    await install(store, '1.0.0');
    await install(store, '1.1.0');

    await store.uninstall('com.sulla.chat-drawer');

    expect(fs.existsSync(path.join(root, 'com.sulla.chat-drawer'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).plugins).toEqual({});
    expect(await store.get('com.sulla.chat-drawer')).toBeNull();
    expect(partitions.cleaned).toEqual(['com.sulla.chat-drawer']);
    await expect(store.grants('com.sulla.chat-drawer')).rejects.toMatchObject({ code: 'not_installed' });
  });

  // risk: permissions — revoking one permission removes only that one from the stored grant.
  it('revokes a single permission from the grant', async() => {
    const { store } = setup();
    await install(store, '1.0.0');
    const grants = await store.revokePermission('com.sulla.chat-drawer', 'chat.navigate');
    expect(grants?.permissions).toEqual(['chat.agents.read', 'chat.results.read']);
    expect((await store.grants('com.sulla.chat-drawer'))?.permissions).toEqual(['chat.agents.read', 'chat.results.read']);
  });

  // risk: policy — ids from callers can't be used to escape the plugins dir.
  it('rejects ids that are not valid plugin ids before touching the disk', async() => {
    const { store } = setup();
    await expect(store.uninstall('../../etc')).rejects.toMatchObject({ code: 'invalid_state' });
  });
});
