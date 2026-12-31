// SPDX-License-Identifier: GPL-2.0-or-later
import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';
import { InlineHtmlPreviewSessionPolicy } from './InlineHtmlPreviewSessionPolicy';

import { INTEGRATION_PANEL_DATA_URL_MARKER, INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';

class FakeSession extends EventEmitter {
  constructor() { super(); }
  beforeRequest?: (details: { url: string }, callback: (response: { cancel: boolean }) => void) => void;
  permissionRequestHandler?: (...args: any[]) => void;
  permissionCheckHandler?: (...args: any[]) => boolean;
  readonly webRequest = {
    onBeforeRequest: vi.fn((_filter: unknown, listener: typeof this.beforeRequest) => { this.beforeRequest = listener; }),
  };
  readonly resolveHost = vi.fn(async() => ({ endpoints: [{ address: '93.184.216.34', family: 'ipv4' as const }] }));
  readonly setPermissionRequestHandler = vi.fn((handler: typeof this.permissionRequestHandler) => { this.permissionRequestHandler = handler; });
  readonly setPermissionCheckHandler = vi.fn((handler: typeof this.permissionCheckHandler) => { this.permissionCheckHandler = handler; });
}

class FakeWebContents extends EventEmitter {
  openHandler?: (details: { url: string }) => { action: string };
  readonly stop = vi.fn();
  readonly setWebRTCIPHandlingPolicy = vi.fn();
  constructor(readonly session: FakeSession, private readonly type = 'window') { super(); }
  setWindowOpenHandler(handler: typeof this.openHandler): void { this.openHandler = handler; }
  getType(): string { return this.type; }
}

function createPolicy(now: () => number = () => 1_000): {
  app: EventEmitter;
  session: FakeSession;
  guest: FakeWebContents;
  openUrl: ReturnType<typeof vi.fn>;
  logger: { warn: ReturnType<typeof vi.fn> };
} {
  const app = new EventEmitter();
  const session = new FakeSession();
  const openUrl = vi.fn();
  const logger = { warn: vi.fn() };
  const policy = new InlineHtmlPreviewSessionPolicy(
    session as never,
    app as never,
    openUrl,
    url => url.protocol === 'sulla-files-preview:' && url.hostname === 'valid-token',
    'sulla-inline-html-preview',
    logger,
    now,
  );
  policy.install();
  const guest = new FakeWebContents(session);
  app.emit('web-contents-created', {}, guest);
  return { app, session, guest, openUrl, logger };
}

async function request(session: FakeSession, url: string): Promise<{ cancel: boolean }> {
  return new Promise(resolve => session.beforeRequest!({ url }, resolve));
}

describe('InlineHtmlPreviewSessionPolicy', () => {
  // risk: external navigation and tab flooding — every popup is denied, only public HTTP(S) links reach the app's tab opener, and bursts are capped.
  it('denies popups and routes rate-limited public HTTP(S) destinations through the Sulla tab opener', async() => {
    let now = 1_000;
    const { guest, openUrl } = createPolicy(() => now);

    guest.emit('input-event', {}, { type: 'mouseUp' });
    expect(guest.openHandler!({ url: 'https://example.com/docs' })).toEqual({ action: 'deny' });
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://example.com/docs'));
    guest.emit('input-event', {}, { type: 'mouseUp' });
    expect(guest.openHandler!({ url: 'app://./index.html' })).toEqual({ action: 'deny' });
    guest.emit('input-event', {}, { type: 'mouseUp' });
    expect(guest.openHandler!({ url: 'file:///Users/example/secret.txt' })).toEqual({ action: 'deny' });
    expect(openUrl).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 6; index++) {
      guest.emit('input-event', {}, { type: 'mouseUp' });
      guest.openHandler!({ url: `https://example.com/${index}` });
    }
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(5));
    expect(openUrl).not.toHaveBeenCalledWith('https://example.com/5');

    now += 60_001;
    guest.emit('input-event', {}, { type: 'mouseUp' });
    guest.openHandler!({ url: 'http://example.org/' });
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith('http://example.org/'));
  });

  // risk: app escape — a preview cannot navigate the app window to app:// or file://, and public links are rerouted instead of navigating the guest.
  it('blocks navigation away from the preview document and routes only public web links', async() => {
    const { guest, openUrl } = createPolicy();
    const preventDefault = vi.fn();
    guest.emit('will-navigate', { preventDefault }, 'app://./index.html');
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(openUrl).not.toHaveBeenCalled();

    const externalPreventDefault = vi.fn();
    guest.emit('input-event', {}, { type: 'mouseUp' });
    guest.emit('will-navigate', { preventDefault: externalPreventDefault }, 'https://example.com/page');
    expect(externalPreventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith('https://example.com/page'));
  });

  // risk: unsolicited external navigation — onload redirects and timer-driven popups must not open tabs; one real click routes at most once.
  it('drops onload and timer link attempts, then routes a click-initiated external navigation only once', async() => {
    let now = 1_000;
    const { guest, openUrl } = createPolicy(() => now);
    const onloadPreventDefault = vi.fn();
    guest.emit('will-navigate', { preventDefault: onloadPreventDefault }, 'https://example.com/onload-redirect');
    expect(onloadPreventDefault).toHaveBeenCalledOnce();
    for (let index = 0; index < 8; index++) guest.openHandler!({ url: `https://example.com/timer-${index}` });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(openUrl).not.toHaveBeenCalled();

    guest.emit('input-event', {}, { type: 'mouseUp' });
    now += 1_001;
    guest.emit('will-navigate', { preventDefault: vi.fn() }, 'https://example.com/stale-click');
    guest.emit('input-event', {}, { type: 'mouseUp' });
    const clickNavigationPreventDefault = vi.fn();
    guest.emit('will-navigate', { preventDefault: clickNavigationPreventDefault }, 'https://example.com/click');
    guest.openHandler!({ url: 'https://example.com/click' });
    expect(clickNavigationPreventDefault).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(1));
    expect(openUrl).toHaveBeenCalledWith('https://example.com/click');

    guest.emit('input-event', {}, { type: 'keyDown' });
    guest.emit('will-navigate', { preventDefault: vi.fn() }, 'https://example.com/keyboard');
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledTimes(2));
    expect(openUrl).toHaveBeenLastCalledWith('https://example.com/keyboard');
  });

  // risk: permission escalation — every permission request and permission check in the guest session is refused.
  it('denies every session permission request and check', () => {
    const { session, guest } = createPolicy();
    const callback = vi.fn();
    session.permissionRequestHandler!(guest, 'geolocation', callback, {});
    expect(callback).toHaveBeenCalledWith(false);
    expect(session.permissionCheckHandler!(guest, 'media', '', {})).toBe(false);
  });

  // risk: chat availability and network privacy — HTML cannot spawn downloads or expose non-proxied WebRTC UDP addresses.
  it('cancels session downloads and applies the WebRTC policy only to preview-session contents', () => {
    const { app, session, guest } = createPolicy();
    const nonPreviewWebview = new FakeWebContents(new FakeSession(), 'webview');
    app.emit('web-contents-created', {}, nonPreviewWebview);
    const preventDefault = vi.fn();

    session.emit('will-download', { preventDefault }, {}, guest);

    expect(preventDefault).toHaveBeenCalledOnce();
    expect(guest.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp');
    expect(nonPreviewWebview.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled();
  });

  // risk: local service and file access — requests to private, loopback, link-local, app and file targets are blocked; only active Files capability origins are allowed.
  it('blocks private-network requests and app/file URLs while allowing the active capability origin', async() => {
    const { session } = createPolicy();
    session.resolveHost.mockResolvedValueOnce({ endpoints: [{ address: '192.168.1.17', family: 'ipv4' as const }] });
    expect(await request(session, 'http://127.0.0.1:4312/')).toEqual({ cancel: true });
    expect(await request(session, 'http://[::ffff:7f00:1]:4312/')).toEqual({ cancel: true });
    expect(await request(session, 'http://[64:ff9b::7f00:1]/')).toEqual({ cancel: true });
    expect(await request(session, 'https://169.254.169.254/latest/meta-data/')).toEqual({ cancel: true });
    expect(await request(session, 'http://files.internal.example/')).toEqual({ cancel: true });
    expect(session.resolveHost).toHaveBeenCalledWith('files.internal.example', { source: 'system', cacheUsage: 'allowed' });
    expect(await request(session, 'app://example.com/index.html')).toEqual({ cancel: true });
    expect(await request(session, 'file://example.com/Users/example/secret.txt')).toEqual({ cancel: true });
    expect(await request(session, 'app://./index.html')).toEqual({ cancel: true });
    expect(await request(session, 'file:///Users/example/secret.txt')).toEqual({ cancel: true });
    expect(await request(session, 'sulla-files-preview://valid-token/Projects/synthetic/style.css')).toEqual({ cancel: false });
    expect(await request(session, 'sulla-files-preview://expired-token/Projects/synthetic/style.css')).toEqual({ cancel: true });
    expect(await request(session, 'https://example.com/style.css')).toEqual({ cancel: false });
  });

  // risk: local service access — loopback, unspecified, RFC1918, unique-local and link-local destinations are denied for HTTP and WebSocket requests.
  it('blocks private IPv4, IPv6, localhost, ws, and wss destinations', async() => {
    const { session } = createPolicy();
    const blockedUrls = [
      'http://[::1]:4312/',
      'http://0.0.0.0:4312/',
      'http://10.255.255.255:4312/',
      'http://172.16.0.1:4312/',
      'http://172.31.255.254:4312/',
      'http://[fc00::1]:4312/',
      'http://[fe80::1]:4312/',
      'http://localhost:4312/',
      'ws://localhost:4312/socket',
      'wss://[::1]:4312/socket',
    ];

    for (const url of blockedUrls) expect(await request(session, url), url).toEqual({ cancel: true });
    expect(await request(session, 'http://172.32.0.1:4312/')).toEqual({ cancel: false });
  });

  // risk: guest renderer compromise — a weakened webview cannot attach, and an accepted guest gets dialogs disabled with no preload or popup privilege.
  it('rejects weakened webview preferences and pins the isolated guest settings', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);
    const prevented = vi.fn();
    const weakened = {
      partition: 'sulla-inline-html-preview',
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      disableDialogs: false,
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: true,
      preload: '/tmp/untrusted-preload.js',
    };
    const params: Record<string, string> = { partition: 'sulla-inline-html-preview', src: 'data:text/html,<script>run()</script>', allowpopups: '' };
    host.emit('will-attach-webview', { preventDefault: prevented }, weakened, params);

    expect(prevented).toHaveBeenCalledOnce();
    expect(weakened).toMatchObject({
      partition: 'sulla-inline-html-preview', nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true, disableDialogs: true, allowRunningInsecureContent: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, devTools: false,
    });
    expect(weakened.preload).toBeUndefined();
    expect(params.allowpopups).toBeUndefined();
    expect(params.webpreferences).toContain('disableDialogs=yes');
    expect(params.webpreferences).toContain('nodeIntegrationInSubFrames=no');
    expect(params.webpreferences).toContain('nodeIntegrationInWorker=no');
  });

  // risk: popup escape — even an otherwise secure webview cannot attach with the allowpopups attribute.
  it('rejects a popup-enabled webview even when the other preferences are safe', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);
    const prevented = vi.fn();
    const secure = { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true };
    host.emit('will-attach-webview', { preventDefault: prevented }, secure, {
      partition: 'sulla-inline-html-preview',
      src: 'data:text/html,<p>preview</p>',
      allowpopups: '',
    });

    expect(prevented).toHaveBeenCalledOnce();
  });

  // risk: renderer isolation — Electron 40 passes allowpopups:false even when popups are disabled; a safe preview guest must still attach.
  it('allows the Electron 40 false-popup shape and pins safe preferences on the attached guest', () => {
    const { guest, logger } = createPolicy();
    const prevented = vi.fn();
    const preferences = {
      partition: 'sulla-inline-html-preview',
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      disableDialogs: true,
      disablePopups: true,
      experimentalFeatures: true,
      plugins: true,
      enableBlinkFeatures: 'WebAssembly',
      navigateOnDragDrop: true,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: false,
      preload: '',
    };
    const params: Record<string, unknown> = {
      partition: 'sulla-inline-html-preview',
      src: 'data:text/html,<p>preview</p>',
      allowpopups: false,
      preload: '',
    };

    guest.emit('will-attach-webview', { preventDefault: prevented }, preferences, params);

    expect(prevented).not.toHaveBeenCalled();
    expect(preferences).toMatchObject({
      partition: 'sulla-inline-html-preview', sandbox: true, contextIsolation: true,
      disablePopups: true, experimentalFeatures: false, plugins: false, enableBlinkFeatures: '', navigateOnDragDrop: false,
    });
    expect(preferences.preload).toBeUndefined();
    expect(params.allowpopups).toBeUndefined();
    expect(params.partition).toBe('sulla-inline-html-preview');
    expect(params.webpreferences).toContain('disablePopups=yes');
    expect(params.webpreferences).toContain('plugins=no');
    expect(params.webpreferences).toContain('enableBlinkFeatures=');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // risk: popup escape — a genuinely enabled allowpopups attribute is rejected even with otherwise safe preferences.
  it('rejects allowpopups:true', () => {
    const { guest } = createPolicy();
    const prevented = vi.fn();

    guest.emit('will-attach-webview', { preventDefault: prevented }, {
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true, disablePopups: true,
    }, {
      partition: 'sulla-inline-html-preview',
      src: 'data:text/html,<p>preview</p>',
      allowpopups: true,
    });

    expect(prevented).toHaveBeenCalledOnce();
  });

  // risk: popup escape — disablePopups:false cannot create a guest whose window.open capability is enabled.
  it('rejects preferences that explicitly leave popups enabled', () => {
    const { guest } = createPolicy();
    const prevented = vi.fn();

    guest.emit('will-attach-webview', { preventDefault: prevented }, {
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true, disablePopups: false,
    }, {
      partition: 'sulla-inline-html-preview',
      src: 'data:text/html,<p>preview</p>',
      allowpopups: false,
    });

    expect(prevented).toHaveBeenCalledOnce();
  });

  // risk: renderer isolation — a malformed non-boolean popup preference cannot create a guest that may permit popups.
  it('rejects non-boolean disablePopups preferences', () => {
    const { guest, logger } = createPolicy();
    const prevented = vi.fn();

    guest.emit('will-attach-webview', { preventDefault: prevented }, {
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true, disablePopups: '',
    }, {
      partition: 'sulla-inline-html-preview',
      src: 'data:text/html,<p>preview</p>',
      allowpopups: false,
    });

    expect(prevented).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failed checks=["disablePopups"]'));
  });

  // risk: sensitive log disclosure — attachment diagnostics identify failed checks without recording source URLs or preview content.
  it('logs one source-free line with all failed checks when rejecting a preview guest', () => {
    const { guest, logger } = createPolicy();
    const prevented = vi.fn();
    const src = 'data:text/html,<p>private-preview-content</p>';

    guest.emit('will-attach-webview', { preventDefault: prevented }, {
      nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true, disablePopups: true,
    }, {
      partition: 'persist:default',
      src,
      allowpopups: true,
    });

    expect(prevented).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const line = logger.warn.mock.calls[0][0] as string;
    expect(line).toContain('failed checks=["partition","allowpopups"]');
    expect(line).not.toContain(src);
    expect(line).not.toContain('private-preview-content');
  });

  // risk: chat availability — even pages that call alert(), confirm(), or prompt() must never open modal dialogs over the chat.
  it('pins JavaScript dialogs off in the guest before the page can execute', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);
    const preferences = { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true };
    const params: Record<string, string> = { partition: 'sulla-inline-html-preview', src: 'data:text/html,<script>alert(1);confirm(1);prompt(1)</script>' };

    host.emit('will-attach-webview', { preventDefault: vi.fn() }, preferences, params);

    expect(preferences).toMatchObject({ disableDialogs: true });
    expect(params.webpreferences).toContain('disableDialogs=yes');
    expect(params.allowpopups).toBeUndefined();
  });

  // risk: renderer escape — the preview session must never be reused for a guest assigned to another partition.
  it('rejects webviews that request any partition other than the dedicated in-memory partition', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);
    const prevented = vi.fn();

    host.emit('will-attach-webview', { preventDefault: prevented }, {}, {
      partition: 'persist:default',
      src: 'data:text/html,<p>untrusted</p>',
    });

    expect(prevented).toHaveBeenCalledOnce();
  });

  // risk: renderer isolation — direct data SVG/XHTML and Files capability sources cannot attach to a non-preview partition.
  it('treats active preview URL schemes and executable data document types as preview intents at attach', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);

    for (const src of [
      'data:image/svg+xml,<svg></svg>',
      'data:image/svg+xml;charset=utf-8,<svg></svg>',
      'data:application/xhtml+xml,<html></html>',
      'sulla-files-preview://valid-token/Projects/x.html',
    ]) {
      const preventDefault = vi.fn();
      host.emit('will-attach-webview', { preventDefault }, {}, { partition: 'persist:default', src });
      expect(preventDefault, src).toHaveBeenCalledOnce();
    }
  });

  // risk: app webview regression — the preview policy must not disable or rewrite unrelated trusted app guests.
  it('leaves unrelated app webviews outside the preview partition untouched', () => {
    const { app, session } = createPolicy();
    const host = new FakeWebContents(session);
    app.emit('web-contents-created', {}, host);
    const prevented = vi.fn();
    const preferences = { nodeIntegration: true, contextIsolation: false, webSecurity: false };
    const params = { partition: 'persist:agent-assets', src: 'https://assets.example.test/preview' };

    host.emit('will-attach-webview', { preventDefault: prevented }, preferences, params);

    expect(prevented).not.toHaveBeenCalled();
    expect(preferences).toEqual({ nodeIntegration: true, contextIsolation: false, webSecurity: false });
    expect(params).toEqual({ partition: 'persist:agent-assets', src: 'https://assets.example.test/preview' });
  });

  // risk: renderer isolation — a reused unrelated guest cannot navigate itself into a Files capability or executable data document.
  it('blocks an unrelated webview navigating to a preview intent before and after navigation starts', () => {
    const { app, session } = createPolicy();
    const otherSession = new FakeSession();
    const guest = new FakeWebContents(otherSession, 'webview');
    app.emit('web-contents-created', {}, guest);

    for (const url of [
      'data:text/html,<script>escape()</script>',
      'data:image/svg+xml,<svg></svg>',
      'data:application/xhtml+xml,<html></html>',
      'sulla-files-preview://valid-token/index.html',
    ]) {
      const preventDefault = vi.fn();
      guest.emit('will-navigate', { preventDefault }, url);
      expect(preventDefault).toHaveBeenCalledOnce();
      guest.emit('did-start-navigation', {}, url, false, true);
    }

    expect(guest.stop).toHaveBeenCalledTimes(4);
    guest.emit('did-start-navigation', {}, 'https://example.com/', false, true);
    expect(guest.stop).toHaveBeenCalledTimes(4);
  });
});

/** Both guest policies on one app, as Sulla installs them. */
function createPanelPolicies() {
  const preview = createPolicy();
  const session = new FakeSession();
  const openUrl = vi.fn();
  new InlineHtmlPreviewSessionPolicy(
    session as never,
    preview.app as never,
    openUrl,
    () => false,
    INTEGRATION_PANEL_GUEST_PARTITION,
    { warn: vi.fn() },
    undefined,
    InlineHtmlPreviewSessionPolicy.INTEGRATION_PANEL,
  ).install();
  const host = new FakeWebContents(new FakeSession());
  preview.app.emit('web-contents-created', {}, host);
  const guest = new FakeWebContents(session, 'webview');
  preview.app.emit('web-contents-created', {}, guest);
  return { app: preview.app, session, openUrl, host, guest };
}

const panelSource = `data:text/html;charset=utf-8,panel${ INTEGRATION_PANEL_DATA_URL_MARKER }`;

function attachGuest(host: FakeWebContents, partition: string, src: string, extra: Record<string, unknown> = {}) {
  const preventDefault = vi.fn();
  const preferences: Record<string, unknown> = {
    nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, disableDialogs: true, disablePopups: true, ...extra,
  };
  const params: Record<string, string> = { partition, src };
  host.emit('will-attach-webview', { preventDefault }, preferences, params);
  return { rejected: preventDefault.mock.calls.length > 0, preferences, params };
}

describe('InlineHtmlPreviewSessionPolicy · integration panel guests', () => {
  // Story: a person can open a plugin's integration panel and the chat HTML preview side by side
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: either policy rejecting the other's guest, so panels or previews never load
  it('attaches the panel guest and the HTML preview guest under their own policies', () => {
    const { host } = createPanelPolicies();
    const panel = attachGuest(host, INTEGRATION_PANEL_GUEST_PARTITION, panelSource);
    expect(panel.rejected).toBe(false);
    expect(panel.preferences).toMatchObject({
      partition: INTEGRATION_PANEL_GUEST_PARTITION, nodeIntegration: false, contextIsolation: true,
      sandbox: true, webSecurity: true, disablePopups: true, webviewTag: false,
    });
    expect(panel.preferences.preload).toBeUndefined();

    const preview = attachGuest(host, 'sulla-inline-html-preview', 'data:text/html,<p>preview</p>');
    expect(preview.rejected).toBe(false);
    expect(preview.preferences.partition).toBe('sulla-inline-html-preview');
  });

  // Story: a plugin's panel only ever runs as a locked-down guest of the panel document
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: a preload, weakened preferences, another source or another session being accepted for a panel
  it('rejects weakened or foreign panel attachments and strips preloads', () => {
    const { host } = createPanelPolicies();
    const preload = attachGuest(host, INTEGRATION_PANEL_GUEST_PARTITION, panelSource, { preload: '/tmp/x.js', nodeIntegration: true });
    expect(preload.rejected).toBe(true);
    expect(preload.preferences.preload).toBeUndefined();
    expect(preload.preferences.nodeIntegration).toBe(false);
    for (const src of [
      'data:text/html,<p>unmarked</p>',
      `https://example.com/${ INTEGRATION_PANEL_DATA_URL_MARKER }`,
      'about:blank',
    ]) {
      expect(attachGuest(host, INTEGRATION_PANEL_GUEST_PARTITION, src).rejected, src).toBe(true);
    }
    expect(attachGuest(host, 'persist:default', panelSource).rejected).toBe(true);
    expect(attachGuest(host, 'sulla-inline-html-preview', panelSource).rejected).toBe(true);
  });

  // Story: a plugin's panel cannot use the network, the camera or downloads, open popups or leave its document
// Asked: 2026-12-30 · Source: Slack factory brief, plugin panel containment
// Catches: a panel request, permission, download, popup, redirect or navigation getting through
  it('denies network, permissions, downloads, popups and navigation in the panel session', async() => {
    const { session, guest, openUrl } = createPanelPolicies();
    for (const url of ['https://example.com/a', 'http://127.0.0.1/', 'wss://example.com/s', 'file:///etc/passwd', 'app://./index.html', 'sulla-files-preview://valid-token/x', 'blob:null/1']) {
      expect(await request(session, url), url).toEqual({ cancel: true });
    }
    expect(await request(session, panelSource)).toEqual({ cancel: false });

    const permission = vi.fn();
    session.permissionRequestHandler!(guest, 'media', permission, {});
    expect(permission).toHaveBeenCalledWith(false);
    expect(session.permissionCheckHandler!(guest, 'media', '', {})).toBe(false);
    const download = vi.fn();
    session.emit('will-download', { preventDefault: download }, {}, guest);
    expect(download).toHaveBeenCalledOnce();

    guest.emit('input-event', {}, { type: 'mouseUp' });
    expect(guest.openHandler!({ url: 'https://example.com' })).toEqual({ action: 'deny' });
    for (const event of ['will-navigate', 'will-redirect']) {
      const preventDefault = vi.fn();
      guest.emit(event, { preventDefault }, 'https://example.com/');
      expect(preventDefault, event).toHaveBeenCalledOnce();
    }
    guest.emit('did-start-navigation', {}, 'https://example.com/', false, true);
    expect(guest.stop).toHaveBeenCalledOnce();
    expect(openUrl).not.toHaveBeenCalled();
  });
});
