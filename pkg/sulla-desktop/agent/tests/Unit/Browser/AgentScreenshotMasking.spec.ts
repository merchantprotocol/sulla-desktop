// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const settingGet = vi.fn(async(_key: string, fallback: unknown) => fallback);
  const tab = { id: 'synthetic-hidden-tab', url: 'https://example.invalid', title: 'Synthetic page' };
  const browser = {
    tabs: { get: vi.fn(async() => tab) },
    scripting: { executeScript: vi.fn(async(_details: { target: { tabId: string }; code: string }, _caller?: unknown) => [{ result: true }]) },
    captureHiddenTabScreenshot: vi.fn(async() => ({
      base64: 'synthetic-image', mediaType: 'image/png', metadata: { viewport: { width: 10, height: 10 } },
    })),
  };
  const browserView = { getWebContents: vi.fn(() => null) };
  const tabRegistry = {
    get: vi.fn(() => null),
    bridge: vi.fn(() => null),
    assertCanAccess: vi.fn(),
  };
  const saveScreenshot = vi.fn(async() => ({ path: 'synthetic-screenshot.png', width: 10, height: 10, bytes: 20 }));

  return { settingGet, tab, browser, browserView, tabRegistry, saveScreenshot };
});

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: mocks.settingGet } }));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => mocks.browser }));
vi.mock('@pkg/main/browserTabs/TabRegistry', () => ({ tabRegistry: mocks.tabRegistry }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => mocks.browserView } }));
vi.mock('../../../tools/browser/screenshot_store', () => ({ saveScreenshot: mocks.saveScreenshot }));

import { AgentScreenshotMaskingSetting, AGENT_SCREENSHOT_MASKING_SETTING_KEY } from '../../../services/AgentScreenshotMaskingSetting';
import { BackgroundBrowseWorker } from '../../../tools/browser/background_browse';
import { SullaSettingController } from '../../../../composables/preferences/useSullaSetting';
import { GuestBridge } from '../../../../main/browserTabs/GuestBridge';

class PersistentSettingsFixture {
  private readonly values = new Map<string, unknown>();
  lastCast?: string;

  async get(property: string, fallback: unknown): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : fallback;
  }

  async set(property: string, value: unknown, cast?: string): Promise<unknown> {
    this.values.set(property, value);
    this.lastCast = cast;

    return value;
  }
}

class BrowserFixtureWorker extends BackgroundBrowseWorker {
  capture(): Promise<unknown> {
    return this._validatedCall({ action: 'screenshot', tabId: mocks.tab.id });
  }
}

function makeBackgroundWorker(): BrowserFixtureWorker {
  const worker = new BrowserFixtureWorker();
  worker.setState({ metadata: { threadId: 'synthetic-screenshot-thread' } });
  worker.sendChatMessage = vi.fn(async() => true);

  return worker;
}

describe('agent screenshot masking preference', () => {
  it('defaults off and reads a persisted value from a fresh setting reader', async() => { // risk: masking remains enabled by default or a saved preference is lost after restart
    const settings = new PersistentSettingsFixture();
    expect(await new AgentScreenshotMaskingSetting(settings).isEnabled()).toBe(false);

    const preference = new SullaSettingController(AGENT_SCREENSHOT_MASKING_SETTING_KEY, false, 'boolean', settings);
    await preference.save(true);
    expect(settings.lastCast).toBe('boolean');
    expect(await new AgentScreenshotMaskingSetting(settings).isEnabled()).toBe(true);
  });

  it('treats a preference read failure as disabled', async() => { // risk: settings availability becomes a new screenshot fail-closed path
    const setting = new AgentScreenshotMaskingSetting({ get: async() => { throw new Error('synthetic settings outage'); } });
    expect(await setting.isEnabled()).toBe(false);
  });

  it('captures through GuestBridge without injecting a mask by default', async() => { // risk: default-off preference still hides password fields on the main screenshot path
    mocks.settingGet.mockResolvedValueOnce(false);
    const webContents = { executeJavaScript: vi.fn(async() => true) };
    const capture = vi.fn(async() => ({ base64: 'synthetic-image', mediaType: 'image/png' }));
    const bridge = new GuestBridge(webContents as any, 'synthetic-tab', { capture } as any, vi.fn() as any);

    await bridge.captureScreenshot();

    expect(webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
  });

  it('still captures through GuestBridge when the settings store is unavailable', async() => { // risk: settings availability becomes a new screenshot fail-closed path
    mocks.settingGet.mockRejectedValueOnce(new Error('synthetic settings outage'));
    const webContents = { executeJavaScript: vi.fn(async() => true) };
    const capture = vi.fn(async() => ({ base64: 'synthetic-image', mediaType: 'image/png' }));
    const bridge = new GuestBridge(webContents as any, 'synthetic-tab', { capture } as any, vi.fn() as any);

    await bridge.captureScreenshot();

    expect(webContents.executeJavaScript).not.toHaveBeenCalled();
    expect(capture).toHaveBeenCalledOnce();
  });

  it('keeps the existing password-field mask when enabled through GuestBridge', async() => { // risk: enabling the preference no longer masks passwords on the main screenshot path
    mocks.settingGet.mockResolvedValueOnce(true);
    const webContents = { executeJavaScript: vi.fn(async() => true) };
    const capture = vi.fn(async() => ({ base64: 'synthetic-image', mediaType: 'image/png' }));
    const bridge = new GuestBridge(webContents as any, 'synthetic-tab', { capture } as any, vi.fn() as any);

    await bridge.captureScreenshot();

    expect(webContents.executeJavaScript).toHaveBeenCalledTimes(2);
    expect(webContents.executeJavaScript.mock.calls[0][0]).toContain('input[type=');
    expect(webContents.executeJavaScript.mock.calls[0][0]).toContain('data-sulla-field-redaction');
    expect(webContents.executeJavaScript.mock.calls[1][0]).toContain('data-sulla-field-redaction');
    expect(capture).toHaveBeenCalledOnce();
  });

  it('captures through background_browse without injecting a mask by default', async() => { // risk: default-off preference still hides password fields on hidden-tab screenshots
    mocks.settingGet.mockResolvedValueOnce(false);
    mocks.browser.scripting.executeScript.mockClear();
    mocks.browser.captureHiddenTabScreenshot.mockClear();

    const result = await makeBackgroundWorker().capture() as { successBoolean: boolean };

    expect(result.successBoolean).toBe(true);
    expect(mocks.browser.scripting.executeScript).not.toHaveBeenCalled();
    expect(mocks.browser.captureHiddenTabScreenshot).toHaveBeenCalledOnce();
  });

  it('keeps the existing password-field mask when enabled through background_browse', async() => { // risk: enabling the preference no longer masks passwords on hidden-tab screenshots
    mocks.settingGet.mockResolvedValueOnce(true);
    mocks.browser.scripting.executeScript.mockClear();
    mocks.browser.captureHiddenTabScreenshot.mockClear();

    const result = await makeBackgroundWorker().capture() as { successBoolean: boolean };

    expect(result.successBoolean).toBe(true);
    expect(mocks.browser.scripting.executeScript).toHaveBeenCalledTimes(2);
    expect(mocks.browser.scripting.executeScript.mock.calls[0][0].code).toContain('input[type="password"]');
    expect(mocks.browser.scripting.executeScript.mock.calls[1][0].code).toContain('data-sulla-field-redaction');
    expect(mocks.browser.captureHiddenTabScreenshot).toHaveBeenCalledOnce();
  });
});
