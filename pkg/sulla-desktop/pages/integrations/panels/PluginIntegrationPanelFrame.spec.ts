// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import PluginIntegrationPanelFrame from './PluginIntegrationPanelFrame.vue';

import { INTEGRATION_PANEL_FRAME_NAME } from '@pkg/agent/extensions/IntegrationPanelFrameContract';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ ok: true, html: '<p>panel</p>' })) } }));
vi.mock('@pkg/composables/useTheme', async() => {
  const { ref } = await import('vue');
  return { useTheme: () => ({ isDark: ref(false) }) };
});

describe('PluginIntegrationPanelFrame', () => {
  // Story: a person can open a plugin's integration panel without it opening popups or taking over the app
  // Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
  // Catches: a panel frame that gains popup, host-navigation or host-origin rights, or loses the name the navigation guard tracks
  // The sandbox is what blocks popups: Electron's window-open handler gets no frame to identify.
  it('hosts the plugin document in a sandbox without popup, navigation or origin rights', async() => {
    const wrapper = mount(PluginIntegrationPanelFrame, { props: { extensionId: 'function:repo-map', panelId: 'repos', title: 'Repos', integrationId: 'slack' } });
    await flushPromises();
    const frame = wrapper.get('iframe');
    const sandbox = frame.attributes('sandbox');
    expect(sandbox).toBeDefined();
    expect(sandbox!.split(/\s+/).filter(token => /^allow-(popups|top-navigation|same-origin)/.test(token))).toEqual([]);
    expect(frame.attributes('name')).toBe(INTEGRATION_PANEL_FRAME_NAME);
    wrapper.unmount();
  });
});
