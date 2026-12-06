// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListScreensWorker } from '../../../tools/capture/list_screens';
import { ScreenshotWorker } from '../../../tools/capture/screenshot';
import { RecorderStartWorker } from '../../../tools/capture/recorder_start';
import { CredentialFilledBrowserSurfaces } from '../../../../main/browserTabs/CredentialFilledBrowserSurfaces';
import { CredentialCaptureGate } from '../../../../main/browserTabs/CredentialCaptureGate';
import { CredentialFilledWindowProtection } from '../../../../main/browserTabs/CredentialFilledWindowProtection';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { CaptureStudioDisplayMediaPolicy } from '../../../../main/CaptureStudioDisplayMediaPolicy';
import { callCaptureStudio, registerCaptureStudioRpc } from '../../../../main/captureStudioRpc';
import { registerCaptureStudioTracking } from '../../../../main/captureStudioTracking';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/WebsiteLoginAutofillHandler';

const edge = vi.hoisted(() => ({
  ipc: null as EventEmitter | null,
  handle: vi.fn(),
  exec: vi.fn(),
  openStudio: vi.fn(),
  getSources: vi.fn(),
  tabs: [] as SyntheticTab[],
  home: '',
}));

vi.mock('electron', async() => {
  edge.ipc = new (await import('node:events')).EventEmitter();
  return {
    ipcMain: Object.assign(edge.ipc, { handle: edge.handle }),
    webContents: { getAllWebContents: () => edge.tabs },
    BrowserWindow: { getAllWindows: () => [] },
    desktopCapturer: { getSources: edge.getSources },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getPrimaryDisplay: () => ({ size: { width: 10, height: 10 } }) },
  };
});
vi.mock('child_process', async(importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), exec: edge.exec }));
vi.mock('@pkg/window', () => ({ openCaptureStudio: edge.openStudio }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn() }, sulla: { log: vi.fn() } } }));
vi.mock('@pkg/utils/screenRecordingPermission', () => ({
  ScreenRecordingPermission: class { blockedReason() { return ''; } },
}));
vi.mock('@pkg/agent/utils/sullaPaths', () => ({ resolveSullaHomeDir: () => edge.home }));

class SyntheticTab extends EventEmitter {
  destroyed = false;
  isDestroyed() { return this.destroyed; }
  getURL() { return 'https://example.test/login'; }
  close() { this.destroyed = true; this.emit('destroyed'); }
}

class SyntheticRecorder extends SyntheticTab {
  readonly id = 100;
  mainFrame = {};
  readonly send = vi.fn();
  register() { edge.ipc!.emit('capture-studio:rpc-register', { sender: this, senderFrame: this.mainFrame }); }
  reply(started: boolean) {
    const { rpcId } = this.send.mock.lastCall![1];
    edge.ipc!.emit('capture-studio:rpc-reply', { sender: this, senderFrame: this.mainFrame }, { rpcId, ok: true, result: { started, sessionDir: '/synthetic/recording' } });
  }
  reportRecording(recording: boolean) {
    edge.ipc!.emit('capture-studio:recording-state', { sender: this, senderFrame: this.mainFrame }, { recording });
  }
  stop() { this.reportRecording(false); }
}

const pixels = Buffer.from('synthetic thumbnail');
const sources = (id = 'screen:0') => [{
  id, name: 'Synthetic display', thumbnail: { toDataURL: () => 'synthetic thumbnail URL', toPNG: () => pixels, getSize: () => ({ width: 10, height: 10 }) },
}];

function fillTab() {
  const tab = new SyntheticTab();
  edge.tabs.push(tab);
  CredentialFilledDocumentGuard.forWebContents(tab as any).markCredentialFilled();
  return tab;
}

const input = { accountId: 'synthetic-account', tabId: 'synthetic-tab', agentId: 'synthetic-agent' };
const deniedFill = { allowed: false, filled: false, accountNameSafe: false, reason: 'screen_recording_active' };

describe('credential capture interlock', () => {
  let recorder: SyntheticRecorder;

  beforeAll(() => {
    registerCaptureStudioRpc();
    registerCaptureStudioTracking('darwin');
  });
  beforeEach(() => {
    edge.home = mkdtempSync(join(tmpdir(), 'credential-capture-spec-'));
    edge.getSources.mockReset().mockResolvedValue(sources());
    edge.openStudio.mockReset();
    recorder = new SyntheticRecorder();
  });
  afterEach(() => {
    recorder.close();
    edge.tabs = [];
    rmSync(edge.home, { recursive: true });
    vi.useRealTimers();
  });

  it.each(['screen:0', 'window:5'])('refuses %s with a filled tab and captures normally once it closes', async(sourceId) => {
    edge.getSources.mockResolvedValue(sources(sourceId));
    const tab = fillTab();
    const worker = new ScreenshotWorker();
    expect((await worker['_validatedCall']({ sourceId })).successBoolean).toBe(false);
    expect(edge.getSources).not.toHaveBeenCalled();
    tab.close();
    const result = await worker['_validatedCall']({ sourceId });
    expect(result.successBoolean).toBe(true);
    expect(readFileSync((result as any).screenshot.path)).toEqual(pixels);
  });

  it('drops in-flight pixels even when the filled tab closes before capture returns', async() => {
    let complete!: (value: ReturnType<typeof sources>) => void;
    edge.getSources.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const pending = new ScreenshotWorker()['_validatedCall']({});
    fillTab().close();
    complete(sources());
    const result = await pending;
    expect(result.successBoolean).toBe(false);
    expect(result).not.toHaveProperty('screenshot');
    expect(readdirSync(edge.home)).toEqual([]);
  });

  it.each(['before', 'during'])('returns only fixed source labels when a fill occurs %s enumeration', async(when) => {
    const items = [
      { id: 'screen:7', name: 'Synthetic display title' },
      { id: 'window:9', name: 'Synthetic window title' },
      { id: 'screen:15', name: 'Second synthetic display title' },
    ];
    let complete!: (value: typeof items) => void;
    edge.getSources.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const worker = new ListScreensWorker();

    const tab = when === 'before' ? fillTab() : null;
    const pending = worker['_validatedCall']({});
    (tab ?? fillTab()).close();
    complete(items);
    expect(await pending).toEqual({
      successBoolean: true,
      responseString: [
        '3 source(s):\n',
        '- **screen:7** [screen] Screen 1',
        '- **window:9** [window] Window',
        '- **screen:15** [screen] Screen 2',
      ].join('\n'),
    });

    edge.getSources.mockResolvedValueOnce(items);
    const clean = await worker['_validatedCall']({});
    for (const { name } of items) expect(clean.responseString).toContain(name);
  });

  it.each(['before', 'during'])('sends only a protected focus title in camera-only tracking if filled %s lookup', async(when) => {
    vi.useFakeTimers();
    const ipc = (channel: string) => edge.handle.mock.calls.find(([name]) => name === channel)![1]();
    let complete!: (error: null, stdout: string) => void;
    edge.exec.mockReset().mockImplementation((_command, _options, callback) => { complete = callback; });
    const rawTitle = 'Synthetic title | 91,92,93,94';
    const raw = `Synthetic app|${ rawTitle }|1,2,3,4`;
    const protectedInfo = {
      app: 'Synthetic app',
      title: 'Protected window',
      bounds: { x: 1, y: 2, width: 3, height: 4 },
    };
    const tab = when === 'before' ? fillTab() : null;

    recorder.register();
    recorder.reportRecording(true);
    ipc('capture-studio:start-tracking');
    try {
      await vi.advanceTimersByTimeAsync(500);
      if (!tab) fillTab().close();
      complete(null, raw);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.send.mock.calls).toEqual([['capture-studio:window-focus', protectedInfo]]);
      expect(edge.getSources).not.toHaveBeenCalled();

      const stillProtected = tab ?? fillTab();
      await vi.advanceTimersByTimeAsync(500);
      complete(null, raw);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.send).toHaveBeenCalledOnce();

      stillProtected.close();
      await vi.advanceTimersByTimeAsync(500);
      complete(null, raw);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorder.send.mock.lastCall).toEqual(['capture-studio:window-focus', { ...protectedInfo, title: rawTitle }]);
    } finally {
      ipc('capture-studio:stop-tracking');
      recorder.stop();
    }
  });

  function requestStudioSources() {
    const handler = edge.handle.mock.calls.find(([channel]) => channel === 'capture-studio:get-sources')![1];
    return handler();
  }

  it('refuses Capture Studio source thumbnails and selection until the filled tab closes', async() => {
    recorder.register();
    const tab = fillTab();
    const refusal = CredentialCaptureGate.blockedCapture;
    await expect(requestStudioSources()).rejects.toThrow(refusal);
    await expect(callCaptureStudio('screen.set', { sourceId: 'screen:0' })).rejects.toThrow(refusal);
    expect(edge.getSources).not.toHaveBeenCalled();
    expect(recorder.send).not.toHaveBeenCalled();

    tab.close();
    await expect(requestStudioSources()).resolves.toEqual([
      { id: 'screen:0', name: 'Synthetic display', thumbnailDataUrl: 'synthetic thumbnail URL' },
    ]);
    const selected = callCaptureStudio('screen.set', { sourceId: 'screen:0' });
    expect(recorder.send).toHaveBeenCalledWith('capture-studio:rpc', expect.objectContaining({ command: 'screen.set' }));
    recorder.reply(false);
    await selected;
  });

  it('drops Capture Studio thumbnails when a fill overlaps enumeration, even if the tab closes', async() => {
    let complete!: (value: ReturnType<typeof sources>) => void;
    edge.getSources.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const result = requestStudioSources();
    const refused = expect(result).rejects.toThrow(CredentialCaptureGate.blockedCapture);
    fillTab().close();
    complete(sources());
    await refused;
  });

  it('denies the native display-media selection during taint and allows it after close', async() => {
    const session = { setDisplayMediaRequestHandler: vi.fn() };
    new CaptureStudioDisplayMediaPolicy({ getSources: edge.getSources }, new CredentialFilledBrowserSurfaces()).register(session);
    const [handler] = session.setDisplayMediaRequestHandler.mock.lastCall!;
    const callback = vi.fn();

    const tab = fillTab();
    await handler({}, callback);
    expect(callback).toHaveBeenLastCalledWith({});
    expect(edge.getSources).not.toHaveBeenCalled();

    tab.close();
    let complete!: (value: ReturnType<typeof sources>) => void;
    edge.getSources.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const requesting = handler({}, callback);
    fillTab().close();
    complete(sources());
    await requesting;
    expect(callback).toHaveBeenLastCalledWith({});

    const cleanSources = sources();
    edge.getSources.mockResolvedValueOnce(cleanSources);
    await handler({}, callback);
    expect(callback).toHaveBeenLastCalledWith({ video: cleanSources[0], audio: 'loopback', enableLocalEcho: false });
  });

  it('blocks fills for a UI-reported recording even when another document becomes the RPC target', () => {
    const gate = CredentialCaptureGate.processWide();
    const other = new SyntheticRecorder();
    try {
      recorder.register();
      other.register();
      recorder.reportRecording(true);
      expect(gate.canStartFill()).toBe(false);
      recorder.stop();
      expect(gate.canStartFill()).toBe(true);
      other.reportRecording(true);
      expect(gate.canStartFill()).toBe(false);
      other.emit('did-navigate');
      expect(gate.canStartFill()).toBe(true);
    } finally {
      other.close();
    }
  });

  it('refuses agent recorder start on a tainted tab without opening Capture Studio', async() => {
    fillTab();
    expect((await new RecorderStartWorker()['_validatedCall']({ screen: 'auto' })).successBoolean).toBe(false);
    expect(edge.openStudio).not.toHaveBeenCalled();
  });

  it('rechecks taint before dispatch if a fill occurs while Capture Studio is opening', async() => {
    vi.useFakeTimers();
    const starting = new RecorderStartWorker()['_validatedCall']({ screen: 'auto' });
    expect(edge.openStudio).toHaveBeenCalledOnce();
    fillTab();
    recorder.register();
    expect((await starting).successBoolean).toBe(false);
    expect(recorder.send).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
  });

  it.each(['https', 'http'])('protects the window synchronously before a %s fill and until the last tainted guest is destroyed', async(scheme) => {
    const tab = new SyntheticTab();
    vi.spyOn(tab, 'getURL').mockReturnValue(`${ scheme }://example.test/login`);
    Object.assign(tab, { executeJavaScriptInIsolatedWorld: vi.fn() });
    const popup = new SyntheticTab();
    const popupWindow = { isDestroyed: () => false, setContentProtection: vi.fn() };
    const window = { isDestroyed: () => false, setContentProtection: vi.fn() };
    const secondTab = new SyntheticTab();
    const protection = new CredentialFilledWindowProtection();
    protection.bind(tab as any, window as any);
    protection.bind(secondTab as any, window as any);
    CredentialFilledDocumentGuard.forWebContents(popup as any).inheritCredentialTaintFrom(CredentialFilledDocumentGuard.forWebContents(tab as any));
    protection.bind(popup as any, popupWindow as any);

    const verifyProtection = vi.fn(() => {
      expect(window.setContentProtection.mock.calls).toEqual([[true]]);
      expect(popupWindow.setContentProtection.mock.calls).toEqual([[true]]);
    });
    const executeJavaScript = vi.fn()
      .mockResolvedValueOnce({ kty: 'RSA', alg: 'RSA-OAEP-256', n: 'AQ', e: 'AQAB' })
      .mockImplementation(async() => { verifyProtection(); return true });
    const values: Record<string, string> = { website_url: tab.getURL(), llm_access: 'autofill', agents: JSON.stringify([input.agentId]) };
    const handler = new WebsiteLoginAutofillHandler(
      () => ({
        initialize: async() => {},
        getIntegrationValue: async(integrationId, property, accountId) => ({ integration_id: integrationId, property, account_id: accountId ?? '', value: values[property] } as any),
      }),
      { getWebContents: () => tab as any, executeJavaScript, wakeView: vi.fn() },
      () => true, undefined,
      () => ({ prepareWebsiteLoginFill: async() => ({ version: 1, encryptedKey: 'AA', iv: 'AA', ciphertext: 'AA', accountNameSafe: true }) }),
      undefined, undefined,
      { fill: async() => { verifyProtection(); return 'filled' } } as any,
      async() => ({ publicJwk: () => ({}), open: () => ({ username: 'synthetic', password: 'synthetic' }), dispose: vi.fn() } as any),
    );
    expect(await handler.handle(input)).toMatchObject({ filled: true });
    expect(verifyProtection).toHaveBeenCalledOnce();
    CredentialFilledDocumentGuard.forWebContents(secondTab as any).markCredentialFilled();
    tab.emit('did-navigate');
    expect(window.setContentProtection.mock.calls).toEqual([[true]]);
    tab.close();
    expect(window.setContentProtection.mock.calls).toEqual([[true]]);
    secondTab.close();
    expect(window.setContentProtection.mock.calls).toEqual([[true], [false]]);
    expect(popupWindow.setContentProtection.mock.calls).toEqual([[true]]);
    popup.close();
    expect(popupWindow.setContentProtection.mock.calls).toEqual([[true], [false]]);
  });

  it('blocks fills during recorder startup and while recording, then resumes them after stop', async() => {
    recorder.register();
    const initialize = vi.fn(async() => {});
    const handler = new WebsiteLoginAutofillHandler(
      () => ({ initialize, getIntegrationValue: async() => null }),
      {} as any, () => true,
    );
    const starting = new RecorderStartWorker()['_validatedCall']({ screen: 'auto' });
    expect(recorder.send).toHaveBeenCalledOnce();
    expect(await handler.handle(input)).toEqual(deniedFill);
    recorder.reply(true);
    expect((await starting).successBoolean).toBe(true);
    expect(await handler.handle(input)).toEqual(deniedFill);
    expect(initialize).not.toHaveBeenCalled();
    recorder.stop();
    expect(await handler.handle(input)).toMatchObject({ reason: 'missing_url' });
    expect(initialize).toHaveBeenCalledOnce();
  });

  it('does not send a prepared fill to the page if recording starts during broker work', async() => {
    recorder.register();
    const tab = new SyntheticTab();
    const executeJavaScript = vi.fn()
      .mockResolvedValueOnce({ kty: 'RSA', alg: 'RSA-OAEP-256', n: 'AQ', e: 'AQAB' })
      .mockResolvedValue(true);
    let starting: ReturnType<typeof callCaptureStudio> | undefined;
    const values: Record<string, string> = { website_url: tab.getURL(), llm_access: 'autofill', agents: JSON.stringify([input.agentId]) };
    const handler = new WebsiteLoginAutofillHandler(
      () => ({
        initialize: async() => {},
        getIntegrationValue: async(integrationId, property, accountId) => ({ integration_id: integrationId, property, account_id: accountId ?? '', value: values[property] } as any),
      }),
      { getWebContents: () => tab as any, executeJavaScript, wakeView: vi.fn() },
      () => true, undefined,
      () => ({
        prepareWebsiteLoginFill: async() => {
          starting = callCaptureStudio('recorder.start');
          recorder.reply(true);
          return { version: 1, encryptedKey: 'AA', iv: 'AA', ciphertext: 'AA', accountNameSafe: true };
        },
      }),
    );
    expect(await handler.handle(input)).toEqual(deniedFill);
    await starting;
    expect(recorder.send).toHaveBeenCalledOnce();
    // Only page key creation and cleanup ran, not the script that applies the fill.
    expect(executeJavaScript).toHaveBeenCalledTimes(2);
    expect(executeJavaScript.mock.lastCall![1]).toMatch(/^delete window/);
    expect(CredentialFilledDocumentGuard.isTainted(tab as any)).toBe(false);
  });

  it.each(['did-navigate', 'render-process-gone'])('releases a timed-out start on %s without destroying the WebContents', async(event) => {
    vi.useFakeTimers();
    recorder.register();
    const gate = CredentialCaptureGate.processWide();
    const starting = callCaptureStudio('recorder.start', {}, { timeoutMs: 10 });
    const timedOut = expect(starting).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(11);
    await timedOut;
    expect(gate.canStartFill()).toBe(false);

    recorder.emit('did-navigate-in-page');
    expect(gate.canStartFill()).toBe(false);
    recorder.emit(event);
    expect(recorder.isDestroyed()).toBe(false);
    expect(gate.canStartFill()).toBe(true);
    recorder.register();
    recorder.reply(true); // Old RPC ID must not restore the lease in the new document.
    expect(gate.canStartFill()).toBe(true);
  });

  it('does not unblock a fill when a dispatched recorder start times out', async() => {
    vi.useFakeTimers();
    recorder.register();
    const handler = new WebsiteLoginAutofillHandler(
      () => ({ initialize: async() => {}, getIntegrationValue: async() => null }),
      {} as any, () => true,
    );
    const starting = callCaptureStudio('recorder.start', {}, { timeoutMs: 10 });
    const timedOut = expect(starting).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(11);
    await timedOut;
    expect(await handler.handle(input)).toEqual(deniedFill);
    recorder.reply(true);
    expect(await handler.handle(input)).toEqual(deniedFill);
    recorder.close();
    expect(await handler.handle(input)).toMatchObject({ reason: 'missing_url' });
  });
});
