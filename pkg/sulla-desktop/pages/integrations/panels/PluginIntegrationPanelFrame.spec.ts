// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import PluginIntegrationPanelFrame from './PluginIntegrationPanelFrame.vue';

import { INTEGRATION_PANEL_DATA_URL_MARKER, INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';

const invoke = vi.hoisted(() => vi.fn(async(channel: string, ..._args: unknown[]) => channel === 'extensions-ui:panel-document'
  ? { ok: true, html: '<p>panel</p>' }
  : { ok: true, values: { channel: 'general' } }));

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke } }));
vi.mock('@pkg/composables/useTheme', async() => {
  const { ref } = await import('vue');
  return { useTheme: () => ({ isDark: ref(false) }) };
});

const props = { extensionId: 'function:repo-map', panelId: 'repos', title: 'Repos', integrationId: 'slack' };

async function mountFrame() {
  const wrapper = mount(PluginIntegrationPanelFrame, { props });
  await flushPromises();
  return wrapper;
}

describe('PluginIntegrationPanelFrame', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: a person can open a plugin's integration panel without it getting Node, app or host-page access
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: a panel rendered inside the privileged renderer, or in a guest with Node, preload, popups or web security off
  it('hosts the plugin document in a dedicated, locked-down webview guest', async() => {
    const wrapper = await mountFrame();
    expect(wrapper.find('iframe').exists()).toBe(false);
    const guest = wrapper.get('webview');
    expect(guest.attributes('partition')).toBe(INTEGRATION_PANEL_GUEST_PARTITION);
    expect(guest.attributes('partition')).not.toMatch(/^persist:/);
    const preferences = guest.attributes('webpreferences')!.split(',');
    expect(preferences).toEqual(expect.arrayContaining([
      'nodeIntegration=no', 'contextIsolation=yes', 'sandbox=yes', 'webSecurity=yes', 'disablePopups=yes',
      'nodeIntegrationInSubFrames=no', 'allowRunningInsecureContent=no', 'webviewTag=no',
    ]));
    for (const attribute of ['preload', 'allowpopups', 'nodeintegration', 'disablewebsecurity']) {
      expect(guest.attributes(attribute), attribute).toBeUndefined();
    }
    expect(guest.attributes('src')).toMatch(/^data:text\/html[;,]/);
    expect(guest.attributes('src')!.endsWith(INTEGRATION_PANEL_DATA_URL_MARKER)).toBe(true);
    wrapper.unmount();
  });

  // Story: a plugin's integration panel still gets the theme, can resize itself and can read and save its own settings
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: a moved panel whose theme, resize or settings messages no longer reach it or the host
  it('carries the theme, resize and settings messages between the panel and Sulla', async() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const wrapper = await mountFrame();
    const element = wrapper.get('webview').element as any;
    const source = element.getAttribute('src') as string;
    const shell = decodeURIComponent(source.slice(source.indexOf(',') + 1, source.lastIndexOf('#')));
    const dom = new JSDOM(shell, { runScripts: 'dangerously' });
    const frame = dom.window.document.querySelector('iframe')!;
    const panel = frame.contentWindow as any;
    const received = vi.fn();
    panel.postMessage = received;
    frame.dispatchEvent(new dom.window.Event('load'));
    element.executeJavaScript = async(code: string) => dom.window.eval(code);
    const say = (data: unknown) => {
      const event = new dom.window.MessageEvent('message', { data });
      Object.defineProperty(event, 'source', { value: panel });
      dom.window.dispatchEvent(event);
    };

    element.dispatchEvent(new Event('dom-ready'));
    await flushPromises();
    expect(received).toHaveBeenCalledWith({ type: 'sulla-integration-panel:init', integrationId: 'slack', isDark: false }, '*');

    const ref = { extensionId: 'function:repo-map', integrationId: 'slack', panelId: 'repos' };
    say({ type: 'sulla-integration-panel:resize', height: 720 });
    say({ type: 'sulla-integration-panel:set-settings', values: { channel: 'general' } });
    say({ type: 'sulla-integration-panel:get-settings' });
    await vi.advanceTimersByTimeAsync(150);
    await flushPromises();

    expect(wrapper.get('webview').attributes('style')).toContain('height: 720px');
    expect(invoke).toHaveBeenCalledWith('extensions-ui:panel-settings-set', ref, { channel: 'general' });
    expect(invoke).toHaveBeenCalledWith('extensions-ui:panel-settings-get', ref);
    expect(received).toHaveBeenCalledWith({ type: 'sulla-integration-panel:settings', values: { channel: 'general' } }, '*');

    // A blocked navigation (Electron reports it as aborted, -3) must not leave the panel deaf.
    element.dispatchEvent(Object.assign(new Event('did-start-navigation'), { isMainFrame: true, isInPlace: false }));
    element.dispatchEvent(Object.assign(new Event('did-fail-load'), { isMainFrame: true, errorCode: -3 }));
    say({ type: 'sulla-integration-panel:resize', height: 640 });
    await vi.advanceTimersByTimeAsync(150);
    await flushPromises();
    expect(wrapper.get('webview').attributes('style')).toContain('height: 640px');
    wrapper.unmount();
    dom.window.close();
  });
});
