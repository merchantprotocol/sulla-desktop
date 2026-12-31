// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { IntegrationPanelFrameNavigationGuard } from '@pkg/main/IntegrationPanelFrameNavigationGuard';
import { INTEGRATION_PANEL_DATA_URL_MARKER, INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';

const source = `data:text/html;charset=utf-8,panel${ INTEGRATION_PANEL_DATA_URL_MARKER }`;

class FakeWebContents extends EventEmitter {
  readonly setWebRTCIPHandlingPolicy = vi.fn();
  readonly setWindowOpenHandler = vi.fn();
  constructor(readonly session: object = {}) { super(); }
  getURL(): string { return ''; }
}

function attach(guestSession?: object) {
  const panelSession = {};
  const host = new FakeWebContents();
  new IntegrationPanelFrameNavigationGuard(panelSession as never).attach(host as never);
  const guest = new FakeWebContents(guestSession ?? panelSession);
  host.emit('will-attach-webview', {}, {}, { partition: INTEGRATION_PANEL_GUEST_PARTITION, src: source });
  host.emit('did-attach-webview', {}, guest);
  return { host, guest };
}

function navigate(guest: FakeWebContents, url: string, isMainFrame: boolean): boolean {
  const preventDefault = vi.fn();
  guest.emit('will-frame-navigate', { url, isMainFrame, preventDefault });
  return preventDefault.mock.calls.length > 0;
}

describe('IntegrationPanelFrameNavigationGuard', () => {
  // Story: a person's own links and other app views keep working while a plugin panel is contained
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: the panel guard changing popup or network handling on the host page or on an unrelated webview
  it('guards only guests in the panel session and leaves the host and other webviews alone', () => {
    const { host, guest } = attach({});
    for (const contents of [host, guest]) {
      expect(contents.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
      expect(contents.setWindowOpenHandler).not.toHaveBeenCalled();
    }
    expect(navigate(guest, 'https://example.com', true)).toBe(false);
    expect(attach().host.setWindowOpenHandler).not.toHaveBeenCalled();
    expect(attach().host.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
  });

  // Story: a plugin's panel cannot open popups, navigate away or leak the machine's network address
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: a guest popup, an external or repeat navigation, a redirect or direct WebRTC UDP getting through
  it('contains the panel guest to its initial document', () => {
    const { guest } = attach();
    expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    expect(guest.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.com' })).toEqual({ action: 'deny' });

    expect(navigate(guest, source, true)).toBe(false);
    expect(navigate(guest, 'about:srcdoc', false)).toBe(false);
    expect(navigate(guest, 'about:blank', false)).toBe(false);

    for (const url of [source, 'https://example.com', 'app://./index.html', 'file:///etc/passwd', 'about:blank']) {
      expect(navigate(guest, url, true), url).toBe(true);
    }
    for (const url of ['https://example.com', 'app://./index.html', source]) {
      expect(navigate(guest, url, false), url).toBe(true);
    }
    const preventDefault = vi.fn();
    guest.emit('will-redirect', { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});
