// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The Chat Drawer plugin's package must pass the SDK validator (what `sulla-plugin pack` and the
// marketplace run) and Desktop's own install-time validator, and ask for exactly the read +
// navigate permissions it needs: no storage, no network, nothing that writes.
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PluginDirectoryValidator } from '../../../../../../packages/plugin-sdk/src/manifest/PluginDirectoryValidator';
import { PluginPackageTree } from '../../../../../../packages/plugin-sdk/src/manifest/PluginPackageTree';

import { PluginManifestValidator } from '@pkg/main/plugins/PluginManifestValidator';

const packageDir = path.resolve(__dirname, '../../../../../../plugins/chat-drawer/package');
const EXPECTED_PERMISSIONS = ['chat.agents.read', 'chat.results.read', 'chat.decisions.read', 'chat.files.read', 'chat.artifacts.read', 'chat.navigate'];

describe('Chat Drawer plugin manifest', () => {
  it('passes the SDK validator with exactly the six read + navigate permissions and no network', async() => {
    // risk: policy — the package the marketplace signs must be valid and least-privilege
    const report = await new PluginDirectoryValidator().validate(packageDir);
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.manifest!.id).toBe('com.sulla.chat-drawer');
    expect(report.manifest!.version).toBe('1.0.0');
    expect([...report.manifest!.permissions].sort()).toEqual([...EXPECTED_PERMISSIONS].sort());
    expect(report.manifest!.network?.origins ?? []).toEqual([]);
  });

  it('is accepted by Desktop\'s install-time validator with the header action opening the side panel', async() => {
    // risk: CRUD — a manifest the SDK accepts but Desktop refuses could never be installed
    const raw = JSON.parse(fs.readFileSync(path.join(packageDir, 'sulla-plugin.json'), 'utf8'));
    const listing = await new PluginPackageTree().list(packageDir);
    const files = new Set(listing.files);
    const manifest = new PluginManifestValidator('1.0.0').validate(raw, files);

    expect(manifest.permissions).not.toContain('storage');
    expect(manifest.permissions).not.toContain('network');
    expect(Object.keys(manifest.contributions).sort()).toEqual(['chat_header_action', 'chat_side_panel']);
    expect(manifest.contributions.chat_header_action).toMatchObject({ opens: 'chat_side_panel', icon: 'icon.svg' });
    expect(manifest.contributions.chat_side_panel).toMatchObject({ entry: 'panel.html' });
  });

  it('never loads anything from the network: no remote script, style or fetch in the package sources', () => {
    // risk: security — the drawer declares no network origins, so it must not depend on any
    const sources = ['panel.html', ...fs.readdirSync(path.join(packageDir, 'js')).map(file => `js/${ file }`)];
    for (const file of sources) {
      const text = fs.readFileSync(path.join(packageDir, file), 'utf8');
      expect(text, file).not.toMatch(/https?:\/\/(?!sulladesktop\.com)/);
      expect(text, file).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|innerHTML|insertAdjacentHTML|eval\(/);
    }
  });
});
