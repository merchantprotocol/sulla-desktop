// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const window = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const chrome = {
    tabs: {
      get: vi.fn(async() => ({ title: 'Synthetic', url: 'https://own.test/', status: 'complete' })),
      update: vi.fn(async() => null),
      remove: vi.fn(async() => undefined),
      query: vi.fn(async() => []),
      create: vi.fn(async() => ({ id: 'hidden-own', url: 'https://own.test/' })),
    },
    scripting: { executeScript: vi.fn(async() => [{ result: 'Synthetic content' }]) },
    captureHiddenTabScreenshot: vi.fn(async() => null),
  };
  return { window, chrome };
});

vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), setAgentViewport: vi.fn(),
  getWebContents: () => ({ loadURL: () => Promise.resolve() }), getOwnerWindow: () => ports.window,
}) } }));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => ports.chrome }));
vi.mock('./screenshot_store', () => ({ saveScreenshot: vi.fn() }));
vi.mock('@pkg/main/browserTabs/GuestBridge', () => ({ GuestBridge: class {
  async getPageTitle() { return 'Synthetic title'; }
  async getPageText() { return 'Safe synthetic content'; }
  async getPageUrl() { return 'https://own.test/'; }
} }));

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { BackgroundBrowseWorker } from './background_browse';

class BackgroundBrowseProbe extends BackgroundBrowseWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input) }
}

describe('background_browse cannot use visible tabs outside the caller scope', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabRegistry.open({ assetId: 'human-private', url: 'https://human-bank.test/private', origin: 'user' });
    tabRegistry.open({ assetId: 'agent-a-own', url: 'https://agent-a.test/', origin: 'agent', caller: new TabCaller('agent-a') });
    tabRegistry.open({ assetId: 'agent-b-private', url: 'https://agent-b-secret.test/', origin: 'agent', caller: new TabCaller('agent-b') });
    vi.clearAllMocks();
  });

  it.each(['human-private', 'agent-b-private'])('refuses visible tab %s before ChromeApi reads it', async(tabId) => {
    // risk: a known exact ID bypasses browser/list and resolve_bridge isolation
    const worker = new BackgroundBrowseProbe();
    worker.setState({ metadata: { threadId: 'agent-a' } });

    const result = await worker.run({ action: 'read', tabId });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).not.toContain('human-bank.test');
    expect(result.responseString).not.toContain('agent-b-secret.test');
    expect(ports.chrome.tabs.get).not.toHaveBeenCalled();
  });

  it('allows the same caller to read its own tab through the redacting bridge', async() => {
    // risk: a security boundary breaks allowed in-app browser work
    const worker = new BackgroundBrowseProbe();
    worker.setState({ metadata: { threadId: 'agent-a' } });

    const result = await worker.run({ action: 'read', tabId: 'agent-a-own' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('Safe synthetic content');
    expect(ports.chrome.tabs.get).toHaveBeenCalledWith('agent-a-own', expect.any(TabCaller));
    expect(ports.chrome.scripting.executeScript).not.toHaveBeenCalled();
  });
});
