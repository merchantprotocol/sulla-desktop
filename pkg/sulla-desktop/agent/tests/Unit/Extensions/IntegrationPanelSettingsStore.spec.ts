// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// risk: a plugin panel must only ever read and write its own namespaced settings key.

import { describe, expect, it } from 'vitest';

import { IntegrationPanelSettingsStore } from '../../../extensions/IntegrationPanelSettingsStore';

import type { ExtensionUIContribution } from '../../../extensions/ExtensionUIRegistry';

const panel: ExtensionUIContribution = { extensionId: 'function:repo-map', slot: 'integration_panel', id: 'repos', label: 'Repos', component: 'ui/panel.html', integration: 'slack' };
const ref = { extensionId: 'function:repo-map', integrationId: 'slack', panelId: 'repos' };

function makeStore(maxBytes?: number, registeredPanel: ExtensionUIContribution = panel) {
  const data = new Map<string, unknown>();
  const store = new IntegrationPanelSettingsStore({
    listUi:   () => [registeredPanel, { ...panel, slot: 'settings_tab', id: 'other' }],
    settings: { get: async(key, fallback) => data.has(key) ? data.get(key) : fallback, set: async(key, value) => { data.set(key, value) } },
    maxBytes,
  });
  return { store, data };
}

describe('IntegrationPanelSettingsStore', () => {
  it('round-trips values under the fixed namespaced key', async() => {
    const { store, data } = makeStore();
    expect(await store.get(ref)).toEqual({ ok: true, values: {} });
    const values = { repos: ['praxeic/sulla-desktop'], enabled: true, limit: 3, note: null, nested: { a: [1, 'b'] } };
    expect(await store.set(ref, values)).toEqual({ ok: true, values });
    expect([...data.keys()]).toEqual(['extensions.function:repo-map.integrations.slack.repos']);
    expect(await store.get(ref)).toEqual({ ok: true, values });
  });

  it('accepts dots in registered identity segments', async() => {
    const dottedPanel: ExtensionUIContribution = {
      ...panel,
      extensionId: 'function:repo.map',
      integration: 'slack.routing',
      id: 'repos.v2',
    };
    const dottedRef = { extensionId: dottedPanel.extensionId, integrationId: dottedPanel.integration!, panelId: dottedPanel.id };
    const { store, data } = makeStore(undefined, dottedPanel);

    expect(await store.set(dottedRef, { enabled: true })).toEqual({ ok: true, values: { enabled: true } });
    expect([...data.keys()]).toEqual(['extensions.function:repo.map.integrations.slack.routing.repos.v2']);
  });

  it('cannot escape its key: unregistered panels and unsafe ids are refused and nothing is written', async() => {
    const { store, data } = makeStore();
    const attempts = [
      { ...ref, panelId: 'repos.x' },
      { ...ref, panelId: '../channels' },
      { ...ref, integrationId: 'clerk' },
      { ...ref, extensionId: 'function:other' },
      { ...ref, panelId: 'other' },
      { extensionId: 'function:repo-map', integrationId: 'slack.routing', panelId: 'repos' },
      { ...ref, panelId: '' },
    ];
    for (const attempt of attempts) {
      expect(store.keyFor(attempt)).toBeNull();
      expect((await store.set(attempt, { a: 1 })).ok).toBe(false);
      expect((await store.get(attempt)).ok).toBe(false);
    }
    expect(data.size).toBe(0);
  });

  it('enforces the 64 KB cap', async() => {
    const { store, data } = makeStore();
    expect(IntegrationPanelSettingsStore.MAX_BYTES).toBe(64 * 1024);
    expect((await store.set(ref, { blob: 'x'.repeat(64 * 1024) })).ok).toBe(false);
    expect((await store.set(ref, { blob: 'x'.repeat(60 * 1024) })).ok).toBe(true);
    expect(JSON.stringify(data.values().next().value).length).toBeLessThan(64 * 1024);
  });

  it('rejects anything that is not plain JSON', async() => {
    const { store, data } = makeStore();
    const deep: any = {}; let cursor = deep;
    for (let i = 0; i < 40; i++) { cursor.next = {}; cursor = cursor.next }
    for (const bad of [null, [], 'text', 3, { d: new Date() }, { f: () => 1 }, { n: Number.NaN }, { i: Infinity }, { u: undefined }, { m: new Map() }, { b: BigInt(1) }, deep]) {
      expect((await store.set(ref, bad)).ok).toBe(false);
    }
    expect((await store.set(ref, JSON.parse('{"__proto__":{"polluted":true}}'))).ok).toBe(false);
    expect(data.size).toBe(0);
  });

  it('returns empty values when the stored value is not a valid object', async() => {
    const { store, data } = makeStore();
    data.set('extensions.function:repo-map.integrations.slack.repos', 'corrupt');
    expect(await store.get(ref)).toEqual({ ok: true, values: {} });
  });
});
