// SPDX-License-Identifier: GPL-2.0-or-later
// browser/tab active:false must stay in the background end to end: schema
// parsing (BaseTool.parseInput), the tab worker, the real TabRegistry and the
// browser/list label. Only the native view layer is faked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  return { send, window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), setAgentViewport: vi.fn(),
  getWebContents: () => ({ loadURL: () => Promise.resolve() }), getOwnerWindow: () => ports.window,
}) } }));
vi.mock('@pkg/main/browserTabs/GuestBridge', () => ({ GuestBridge: class {
  getPageTitle() { return Promise.resolve('Synthetic') }
  getPageUrl() { return Promise.resolve('https://example.test/') }
  execInPage() { return Promise.resolve(null) }
  getPageText() { return Promise.resolve('') }
} }));

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';
import { ListTabsWorker } from './list';
import { browserToolManifests } from './manifests';

const tabSchema = browserToolManifests.find(m => m.name === 'tab')!.schemaDef;

/** Runs the worker through the real schema parsing the tool executor uses. */
class ParsedTabWorker extends BrowserTabWorker {
  constructor() { super(); this.schemaDef = tabSchema }
  run(raw: unknown) { return this._validatedCall(this.parseInput(raw)) }
}
class ListProbe extends ListTabsWorker {
  async labelOf(assetId: string): Promise<string> {
    const { responseString } = await this._validatedCall({});
    return responseString.split('\n').find(line => line.includes(`**${ assetId }**`)) ?? '';
  }
}

const activations = () => ports.send.mock.calls.filter(([channel]) => channel === 'tabs:request-activation');

describe('browser/tab background opens', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    // The human is looking at their own tab.
    tabRegistry.open({ assetId: 'human', url: 'https://human.test/', origin: 'user' });
    ports.send.mockClear();
  });

  it.each([false, 'false'])('opens a new tab with active=%j without taking the active tab', async(active) => {
    // risk: agent work pulls the human's screen to its tab
    await new ParsedTabWorker().run({ action: 'upsert', assetId: 'bg', url: 'https://example.test/a', active });
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbe().labelOf('bg')).not.toContain('(active)');
    expect(await new ListProbe().labelOf('human')).toContain('(active)');
  });

  it('navigates an existing background tab with active=false without taking the active tab', async() => {
    // risk: re-navigating an agent tab re-activates it over the human's tab
    const worker = new ParsedTabWorker();
    await worker.run({ action: 'upsert', assetId: 'bg', url: 'https://example.test/a', active: false });
    await worker.run({ action: 'upsert', assetId: 'bg', url: 'https://example.test/b', active: false });
    expect(tabRegistry.get('bg')?.url).toBe('https://example.test/b');
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbe().labelOf('bg')).not.toContain('(active)');
  });

  it.each([true, undefined])('keeps activating when active=%j (explicit or schema default)', async(active) => {
    // risk: an explicit visible request silently stays hidden
    await new ParsedTabWorker().run({ action: 'upsert', assetId: 'shown', url: 'https://example.test/c', active });
    expect(activations()).toHaveLength(1);
    expect(activations()[0][1]).toMatchObject({ assetId: 'shown' });
    expect(tabRegistry.getActiveAssetId()).toBe('shown');
    expect(await new ListProbe().labelOf('shown')).toContain('(active)');
  });
});
