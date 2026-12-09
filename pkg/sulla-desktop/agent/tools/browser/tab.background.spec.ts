// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sessionPorts = vi.hoisted(() => {
  const sessions = new Map<string, { sessionId: string; assetId: string }>();
  const bridge = {
    click: vi.fn(async() => true),
    getPageTitle: vi.fn(async() => 'Example'),
    getPageUrl: vi.fn(async() => 'https://example.test/'),
    getDehydratedSnapshot: vi.fn(async() => ({ tree: 'Page snapshot', stats: {} })),
    getPageText: vi.fn(async() => 'Example body'),
  };
  return {
    sessions,
    bridge,
    openOrNavigate: vi.fn(async({ caller, assetId }: any) => {
      const key = `${ caller.key }|${ assetId }`;
      let session = sessions.get(key);
      if (!session) {
        session = { sessionId: `inline-${ sessions.size + 1 }`, assetId };
        sessions.set(key, session);
      }
      return { snapshot: { sessionId: session.sessionId, status: 'loading' }, assetId };
    }),
    bridgeForCaller: vi.fn(async(caller: any, assetId?: string) => {
      const match = [...sessions.entries()].find(([key, session]) => key.startsWith(`${ caller.key }|`) && (!assetId || session.assetId === assetId));
      return match ? { bridge, sessionId: match[1].sessionId, assetId: match[1].assetId } : { error: 'No inline browser session is available to this caller.' };
    }),
    runAction: vi.fn(async(_sessionId: string, _action: string, operation: () => Promise<unknown>) => operation()),
    closeForCaller: vi.fn(async() => ({ closed: true, response: 'Closed browser session.' })),
    needsHuman: vi.fn(async() => ({ success: true, message: 'Human task saved.' })),
  };
});

vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  HUMAN_CLOSED_BROWSER_MESSAGE: 'The human closed the browser card.',
  inlineBrowserSessionService: sessionPorts,
}));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), getOwnerWindow: () => null,
}) } }));

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';
import { ClickElementWorker } from './click';

class TabProbe extends BrowserTabWorker {
  run(input: unknown) { return this._validatedCall(input); }
}
class ClickProbe extends ClickElementWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input); }
}

describe('agent browser tools use inline sessions without tab activation', () => {
  beforeEach(() => {
    sessionPorts.sessions.clear();
    sessionPorts.openOrNavigate.mockClear();
    sessionPorts.bridgeForCaller.mockClear();
    sessionPorts.runAction.mockClear();
    sessionPorts.bridge.click.mockClear();
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabRegistry.open({ assetId: 'human-tab', url: 'https://human.example.test/', origin: 'user' });
  });

  it('keeps a human tab selected across 25 upsert-and-click calls, even when agents send active:true', async() => {
    // risk: a repeated browser call steals the human's selected tab or drives their authenticated page.
    const selectedBefore = tabRegistry.getActiveAssetId();
    const activation = vi.spyOn(tabRegistry, 'requestActivation');
    const tab = new TabProbe();
    const click = new ClickProbe();
    tab.setState({ metadata: { threadId: 'agent-thread', agentId: 'worker', wsChannel: 'sulla-desktop' } });
    click.setState({ metadata: { threadId: 'agent-thread', agentId: 'worker', wsChannel: 'sulla-desktop' } });

    for (let index = 0; index < 25; index++) {
      const opened = await tab.run({ action: 'upsert', assetId: 'agent-session', url: `https://example.test/${ index }`, active: true });
      expect(opened.successBoolean).toBe(true);
      const clicked = await click.run({ handle: '@btn-next', assetId: 'agent-session' });
      expect(clicked.successBoolean).toBe(true);
    }

    expect(sessionPorts.openOrNavigate).toHaveBeenCalledTimes(25);
    expect(sessionPorts.bridge.click).toHaveBeenCalledTimes(25);
    expect(activation).not.toHaveBeenCalled();
    expect(tabRegistry.getActiveAssetId()).toBe(selectedBefore);
    expect(tabRegistry.get('human-tab')?.url).toBe('https://human.example.test/');
    expect(tabRegistry.list().filter(record => record.origin === 'agent')).toHaveLength(0);
  });
});
