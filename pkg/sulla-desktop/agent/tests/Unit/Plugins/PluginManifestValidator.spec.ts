// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { PluginTestFixtures } from './PluginTestFixtures';

import { PluginManifestValidator } from '@pkg/main/plugins/PluginManifestValidator';
import { PluginPermissionHasher } from '@pkg/main/plugins/PluginPermissionHasher';

const fixtures = new PluginTestFixtures();
const files = new Set(Object.keys(fixtures.files()));
const validator = new PluginManifestValidator('1.0.0');

function rejects(overrides: Record<string, unknown>, message: RegExp, fileSet: ReadonlySet<string> = files): void {
  expect(() => validator.validate(fixtures.manifest(overrides), fileSet)).toThrow(message);
}

describe('PluginManifestValidator', () => {
  // risk: policy — a valid contract-v1 manifest must load with every declared slot and permission intact.
  it('accepts a valid manifest and returns its slots, permissions and network origins', () => {
    const manifest = validator.validate(fixtures.manifest({
      permissions: ['chat.agents.read', 'network'],
      network:     { origins: ['https://api.example.com'] },
    }), files);

    expect(manifest.id).toBe('com.sulla.chat-drawer');
    expect(manifest.permissions).toEqual(['chat.agents.read', 'network']);
    expect(manifest.network.origins).toEqual(['https://api.example.com']);
    expect(manifest.contributions.chat_side_panel).toEqual({ title: 'Chat drawer', entry: 'panel.html', defaultWidth: 360 });
    expect(manifest.contributions.chat_header_action?.opens).toBe('chat_side_panel');
  });

  // risk: policy — every rejection rule from contract v1.
  it.each([
    ['an unknown contribution slot', { contributions: { toolbar_button: { title: 'x', entry: 'panel.html' } } }, /unknown contribution slot "toolbar_button"/],
    ['an unknown permission', { permissions: ['chat.agents.read', 'vault.read'] }, /unknown permission "vault.read"/],
    ['a slot whose entry file is missing', { contributions: { settings_page: { title: 'S', entry: 'missing.html' } } }, /settings_page.entry "missing.html" is missing/],
    ['a bad id', { id: 'Com.Sulla/Drawer' }, /id "Com.Sulla\/Drawer" must match/],
    ['a too-short id', { id: 'ab' }, /must match/],
    ['a non-semver version', { version: '1.0' }, /version "1.0" is not a valid semver/],
    ['a bad sullaApi range', { sullaApi: 'banana' }, /sullaApi "banana" is not a valid semver range/],
    ['a sullaApi range this app does not satisfy', { sullaApi: '^2.0.0' }, /does not include this app's plugin API 1.0.0/],
    ['network origins without the network permission', { network: { origins: ['https://api.example.com'] } }, /requires the "network" permission/],
    ['a non-https network origin', { permissions: ['network'], network: { origins: ['http://api.example.com'] } }, /must use https/],
    ['a network origin with a path', { permissions: ['network'], network: { origins: ['https://api.example.com/v1'] } }, /must be a bare origin/],
    ['an entry that traverses out of the package', { contributions: { settings_page: { title: 'S', entry: '../panel.html' } } }, /must be a relative path inside the package/],
    ['an absolute entry path', { contributions: { settings_page: { title: 'S', entry: '/etc/panel.html' } } }, /must be a relative path inside the package/],
    ['no contributions at all', { contributions: {} }, /at least one slot/],
    ['a header action without the panel it opens', { contributions: { chat_header_action: { title: 'x', opens: 'chat_side_panel' } } }, /chat_side_panel, which is not declared/],
    ['a duplicated permission', { permissions: ['storage', 'storage'] }, /listed twice/],
    ['the wrong apiVersion', { apiVersion: 'sulla/v1' }, /apiVersion must be "sulla-plugin\/v1"/],
    ['an unknown top-level field', { executable: 'run.sh' }, /unknown manifest field "executable"/],
    ['a non-html entry', { contributions: { settings_page: { title: 'S', entry: 'js/app.js' } } }, /must be an .html file/],
  ])('rejects %s', (_label, overrides, message) => {
    rejects(overrides as Record<string, unknown>, message);
  });

  // risk: policy — an icon must ship in the package, so a plugin can't point the host UI at outside files.
  it('rejects an icon that is not in the package', () => {
    rejects({ icon: 'logo.png' }, /icon "logo.png" is missing from the package/);
  });
});

describe('PluginPermissionHasher', () => {
  const hasher = new PluginPermissionHasher();

  // risk: business logic — consent binds to the exact permission set, ignoring order only.
  it('is order-insensitive but changes when a permission or network origin is added', () => {
    const base = { permissions: ['chat.agents.read', 'chat.navigate'] as any, network: { origins: [] } };
    const reordered = { permissions: ['chat.navigate', 'chat.agents.read'] as any, network: { origins: [] } };
    const widened = { permissions: ['chat.agents.read', 'chat.navigate', 'storage'] as any, network: { origins: [] } };
    const withOrigin = { permissions: ['chat.agents.read', 'chat.navigate', 'network'] as any, network: { origins: ['https://a.example.com'] } };
    const otherOrigin = { permissions: ['chat.agents.read', 'chat.navigate', 'network'] as any, network: { origins: ['https://b.example.com'] } };

    expect(hasher.hash(reordered)).toBe(hasher.hash(base));
    expect(hasher.hash(widened)).not.toBe(hasher.hash(base));
    expect(hasher.hash(withOrigin)).not.toBe(hasher.hash(otherOrigin));
    expect(hasher.hash(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
