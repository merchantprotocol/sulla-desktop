// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reloadExtensionHooks } from '../../../extensions/ExtensionLoader';
import { extensionUI } from '../../../extensions/ExtensionUIRegistry';
import { IntegrationPanelDocumentReader } from '../../../extensions/IntegrationPanelDocumentReader';
import { isValidIntegrationPanelEntry, validateExtensionContract } from '../../../extensions/manifest';

vi.mock('../../../tools/function/function_run', () => ({ runFunctionStructured: vi.fn() }));
vi.mock('../../../database/models/MarketplaceArtifactModel', () => ({ FunctionDefinitionModel: { list: vi.fn() } }));

const panel = { slot: 'integration_panel', id: 'repos', label: 'Repos', component: 'ui/panel.html', integration: 'slack' };

describe('integration_panel manifest contributions', () => {
  it('accepts a relative html file for a named integration and rejects escapes', () => {
    expect(isValidIntegrationPanelEntry(panel)).toBe(true);
    for (const component of ['../x.html', '/abs.html', 'a//b.html', 'https://evil.test/x.html', 'panel.js', 'a\\b.html']) {
      expect(isValidIntegrationPanelEntry({ ...panel, component })).toBe(false);
    }
    expect(isValidIntegrationPanelEntry({ ...panel, integration: '' })).toBe(false);
  });

  it('reports bad ui entries during validation', () => {
    expect(validateExtensionContract({ sullaApi: '^1.0.0', ui: [panel] })).toEqual([]);
    expect(validateExtensionContract({ sullaApi: '^1.0.0', ui: [{ ...panel, integration: undefined }, { slot: 'nope', id: 'x', label: 'X', component: 'c' }] })).toEqual([
      expect.stringContaining('integration_panel needs "integration"'),
      expect.stringContaining('unknown slot "nope"'),
    ]);
  });

  it('registers valid integration panels from installed functions and skips invalid ones', async() => {
    await reloadExtensionHooks({
      registry:             { replaceAll: vi.fn() },
      listEnabledFunctions: async() => [{ slug: 'repo-map', manifest: { ui: [panel, { ...panel, id: 'bad', component: '../escape.html' }, { slot: 'settings_tab', id: 's', label: 'S', component: 'c' }] } }] as any,
    });
    expect(extensionUI.list('integration_panel')).toEqual([expect.objectContaining({ extensionId: 'function:repo-map', id: 'repos', integration: 'slack' })]);
    expect(extensionUI.list('settings_tab')).toHaveLength(1);
    extensionUI.clear();
  });
});

describe('IntegrationPanelDocumentReader', () => {
  let root: string;
  const listUi = () => [{ extensionId: 'function:repo-map', ...panel } as any];

  beforeEach(async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'integration-panel-'));
    await fs.mkdir(path.join(root, 'repo-map', 'ui'), { recursive: true });
    await fs.writeFile(path.join(root, 'repo-map', 'ui', 'panel.html'), '<!DOCTYPE html><p>Repos</p>');
  });
  afterEach(async() => fs.rm(root, { recursive: true, force: true }));

  it('returns the panel with a no-network policy first', async() => {
    const result = await new IntegrationPanelDocumentReader({ functionsDirs: [root], listUi }).read('function:repo-map', 'repos');
    expect(result).toEqual({ ok: true, html: `<!doctype html><meta http-equiv="Content-Security-Policy" content="${ IntegrationPanelDocumentReader.CONTENT_SECURITY_POLICY }"><p>Repos</p>` });
    expect(IntegrationPanelDocumentReader.CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
  });

  it('refuses panels that are not registered or symlink out of the plugin folder', async() => {
    const reader = new IntegrationPanelDocumentReader({ functionsDirs: [root], listUi });
    expect(await reader.read('function:repo-map', 'other')).toEqual({ ok: false, error: 'This panel is not installed.' });
    await fs.writeFile(path.join(root, 'secret.html'), 'secret');
    await fs.rm(path.join(root, 'repo-map', 'ui', 'panel.html'));
    await fs.symlink(path.join(root, 'secret.html'), path.join(root, 'repo-map', 'ui', 'panel.html'));
    expect(await reader.read('function:repo-map', 'repos')).toEqual({ ok: false, error: 'The panel file must stay inside the plugin folder.' });
  });
});
