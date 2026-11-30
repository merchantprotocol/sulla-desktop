// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { InlineHtmlPreviewSessionPolicy } from '@pkg/main/InlineHtmlPreviewSessionPolicy';

const PANE = 'sulla-chat-pane-web';
const INLINE = 'sulla-inline-html-preview';

class FakeSession extends EventEmitter {
  beforeRequest?: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void;
  permissionRequestHandler?: (...args: any[]) => void;
  permissionCheckHandler?: (...args: any[]) => boolean;
  readonly webRequest = {
    onBeforeRequest: vi.fn((_filter: unknown, listener: typeof this.beforeRequest) => { this.beforeRequest = listener }),
  };
  readonly resolveHost = vi.fn(async(host: string) => ({ endpoints: [{ address: host.includes('intranet') ? '10.1.2.3' : '93.184.216.34', family: 'ipv4' as const }] }));
  readonly setPermissionRequestHandler = vi.fn((handler: typeof this.permissionRequestHandler) => { this.permissionRequestHandler = handler });
  readonly setPermissionCheckHandler = vi.fn((handler: typeof this.permissionCheckHandler) => { this.permissionCheckHandler = handler });
}

class FakeWebContents extends EventEmitter {
  openHandler?: (details: { url: string }) => { action: string };
  readonly stop = vi.fn();
  readonly setWebRTCIPHandlingPolicy = vi.fn();
  constructor(readonly session: FakeSession, private readonly type = 'window') { super() }
  setWindowOpenHandler(handler: typeof this.openHandler): void { this.openHandler = handler }
  getType(): string { return this.type }
}

/** Both production policies on one app, as SullaFilesIpcProvider installs them. */
function installBoth(now: () => number = () => 1_000) {
  const app = new EventEmitter();
  const paneSession = new FakeSession();
  const inlineSession = new FakeSession();
  const openUrl = vi.fn();
  const logger = { warn: vi.fn() };
  new InlineHtmlPreviewSessionPolicy(inlineSession as never, app as never, openUrl, () => true, INLINE, logger, now).install();
  // The capability check says "allowed" on purpose: the pane partition must refuse Files capability URLs regardless.
  new InlineHtmlPreviewSessionPolicy(paneSession as never, app as never, openUrl, () => true, PANE, logger, now, InlineHtmlPreviewSessionPolicy.PUBLIC_WEB).install();
  const host = new FakeWebContents(new FakeSession());
  app.emit('web-contents-created', {}, host);
  const guest = new FakeWebContents(paneSession, 'webview');
  app.emit('web-contents-created', {}, guest);
  return { app, host, guest, paneSession, openUrl, logger };
}

function attach(host: FakeWebContents, params: Record<string, unknown>, preferences: Record<string, unknown> = {}) {
  const preventDefault = vi.fn();
  host.emit('will-attach-webview', { preventDefault }, preferences, params);
  return { preventDefault, preferences, params };
}

async function request(session: FakeSession, url: string): Promise<{ cancel: boolean }> {
  return new Promise(resolve => session.beforeRequest!({ url }, resolve));
}

describe('chat pane web partition policy', () => {
  it('attaches public pages and the blank recovery guest without either policy vetoing them, pinned to isolated preferences', () => {
    // risk: a silently vetoed pane guest (blank pane), or a pane guest running with Node/preload
    const { host, logger } = installBoth();
    for (const src of ['https://github.com/', 'https://example.com/', 'about:blank']) {
      const { preventDefault, preferences, params } = attach(host, { partition: PANE, src, allowpopups: true }, { partition: PANE, disablePopups: false });
      expect(preventDefault).not.toHaveBeenCalled();
      expect(preferences).toMatchObject({ partition: PANE, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, disablePopups: false });
      expect(params.webpreferences).toContain('sandbox=yes');
    }
    expect(logger.warn).not.toHaveBeenCalled();

    // The inline preview guest still attaches exactly as before.
    const inline = attach(host, { partition: INLINE, src: 'data:text/html,<p>preview</p>' }, { partition: INLINE, disablePopups: true });
    expect(inline.preventDefault).not.toHaveBeenCalled();
    expect(inline.preferences).toMatchObject({ partition: INLINE, disablePopups: true });
  });

  it('refuses pane guests with weakened preferences, a preload, or a non-web first document', () => {
    // risk: Node or a preload inside a browsed page; local documents loaded as the pane page
    const { host, logger } = installBoth();
    const weakened = attach(host, { partition: PANE, src: 'https://example.com/', preload: 'file:///evil.js' }, { partition: PANE, nodeIntegration: true, sandbox: false, contextIsolation: false });
    expect(weakened.preventDefault).toHaveBeenCalledOnce();
    expect(weakened.preferences).toMatchObject({ nodeIntegration: false, sandbox: true, contextIsolation: true });
    expect(weakened.preferences.preload).toBeUndefined();
    expect(weakened.params.preload).toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('[ChatPaneWeb] rejected webview attachment'));

    for (const src of ['file:///etc/passwd', 'app://./index.html', 'data:text/html,<script>1</script>', 'https://user:pw@example.com/']) {
      expect(attach(host, { partition: PANE, src }).preventDefault).toHaveBeenCalledOnce();
    }
  });

  it('lets the page navigate only to http(s) top-level addresses', () => {
    // risk: the browsed page steering the guest to app:, file: or data: documents
    const { guest } = installBoth();
    const allowed = vi.fn();
    guest.emit('will-navigate', { preventDefault: allowed }, 'https://github.com/login');
    expect(allowed).not.toHaveBeenCalled();
    for (const url of ['app://./index.html', 'file:///Users/me/secret.txt', 'data:text/html,hi', 'javascript:alert(1)', 'sulla-files-preview://grant/x']) {
      const prevented = vi.fn();
      guest.emit('will-navigate', { preventDefault: prevented }, url);
      expect(prevented).toHaveBeenCalled(); // (the inline policy also refuses preview-intent URLs in other webviews)
    }
    guest.emit('did-start-navigation', {}, 'file:///etc/hosts', false, true);
    expect(guest.stop).toHaveBeenCalledOnce();
    guest.emit('did-start-navigation', {}, 'file:///etc/hosts', false, false); // a subframe: blocked per request instead
    guest.emit('did-start-navigation', {}, 'https://example.com/', false, true);
    guest.emit('did-start-navigation', {}, 'about:blank', false, true);
    expect(guest.stop).toHaveBeenCalledOnce();
  });

  it('never opens a window: popups without a click are denied, a clicked popup becomes an in-app tab', async() => {
    // risk: popup spam / a new BrowserWindow from a browsed site
    const now = 1_000;
    const { guest, openUrl } = installBoth(() => now);
    expect(guest.openHandler!({ url: 'https://ads.example.net/' })).toEqual({ action: 'deny' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(openUrl).not.toHaveBeenCalled();

    guest.emit('input-event', {}, { type: 'mouseUp' });
    expect(guest.openHandler!({ url: 'https://docs.example.com/' })).toEqual({ action: 'deny' });
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://docs.example.com/'));
    expect(openUrl).toHaveBeenCalledOnce();
  });

  it('blocks private-network, local and Files capability requests, including redirects, but loads public sites', async() => {
    // risk: a public page reaching the user's LAN, localhost services, or Files capability URLs
    const { paneSession } = installBoth();
    expect(await request(paneSession, 'https://github.com/')).toEqual({ cancel: false });
    expect(await request(paneSession, 'wss://live.example.com/socket')).toEqual({ cancel: false });
    for (const url of ['http://192.168.1.1/', 'http://127.0.0.1:3000/', 'http://localhost/', 'https://intranet.example.com/', 'file:///etc/passwd', 'app://./index.html', 'sulla-files-preview://grant/file']) {
      expect(await request(paneSession, url)).toEqual({ cancel: true });
    }
  });

  it('cancels downloads and denies every permission in the pane partition', () => {
    // risk: drive-by downloads and camera/location prompts from browsed pages
    const { paneSession, guest } = installBoth();
    const preventDefault = vi.fn();
    paneSession.emit('will-download', { preventDefault }, {}, guest);
    expect(preventDefault).toHaveBeenCalledOnce();
    const callback = vi.fn();
    paneSession.permissionRequestHandler!(guest, 'media', callback, {});
    expect(callback).toHaveBeenCalledWith(false);
    expect(paneSession.permissionCheckHandler!(guest, 'geolocation', '', {})).toBe(false);
    expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
  });
});
