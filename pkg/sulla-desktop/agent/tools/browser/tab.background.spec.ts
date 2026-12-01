// SPDX-License-Identifier: GPL-2.0-or-later
// browser/tab active:false must stay in the background end to end: schema
// parsing (BaseTool.parseInput), the tab worker, the real TabRegistry and the
// browser/list label. Only the native view layer is faked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  return { send, driven: [] as string[], window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), setAgentViewport: vi.fn(),
  getWebContents: () => ({ loadURL: () => Promise.resolve() }), getOwnerWindow: () => ports.window,
}) } }));
vi.mock('@pkg/main/browserTabs/GuestBridge', () => ({ GuestBridge: class {
  // Records which tab a tool actually drove.
  constructor(_wc: unknown, readonly assetId: string) { ports.driven.push(assetId) }
  click() { return Promise.resolve(true) }
  setValue() { return Promise.resolve(true) }
  getPageTitle() { return Promise.resolve('Synthetic') }
  getPageUrl() { return Promise.resolve('https://example.test/') }
  execInPage() { return Promise.resolve(null) }
  getPageText() { return Promise.resolve('') }
} }));

import { tabRegistry, type TabOwner } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';
import { ClickElementWorker } from './click';
import { SetFieldWorker } from './fill';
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

/** An agent running in its own thread (null: no session), optionally bound to a graph owner. */
class AgentProbe {
  constructor(private readonly threadId: string | null, private readonly owner?: TabOwner) {}
  private bind<T extends { setState(state: any): void }>(tool: T): T {
    tool.setState({ metadata: this.threadId === null ? {} : { threadId: this.threadId } });
    return tool;
  }

  openTab(assetId: string, active: unknown = false) {
    const worker = this.bind(new ParsedTabWorker());
    if (this.owner) worker.setTabOwner(this.owner);
    return worker.run({ action: 'upsert', assetId, url: `https://example.test/${ assetId }`, active });
  }

  closeTab(assetId: string) {
    const worker = this.bind(new ParsedTabWorker());
    if (this.owner) worker.setTabOwner(this.owner);
    return worker.run({ action: 'remove', assetId });
  }

  /** browser/click with no assetId; returns the tab it drove, or null if refused. */
  async clickWithoutAssetId(): Promise<string | null> {
    ports.driven.length = 0;
    const result = await this.bind(new ClickProbe()).run({ handle: '@btn-go' });
    return result.successBoolean ? ports.driven[0] ?? null : null;
  }

  async fillWithoutAssetId(): Promise<string | null> {
    ports.driven.length = 0;
    const result = await this.bind(new FillProbe()).run({ handle: '@field-q', value: 'x' });
    return result.successBoolean ? ports.driven[0] ?? null : null;
  }
}
class ClickProbe extends ClickElementWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input) }
}
class FillProbe extends SetFieldWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input) }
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

describe('browser tools without an assetId act on the caller\'s own tab', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    // The human is logged in somewhere and looking at it.
    tabRegistry.open({ assetId: 'human', url: 'https://bank.test/', origin: 'user' });
    ports.send.mockClear();
  });

  it('click and fill land on the agent\'s background tab, never the human tab', async() => {
    // risk: agent clicks/types into the human's logged-in page
    const agent = new AgentProbe('agent-a');
    await agent.openTab('a-tab', false);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await agent.clickWithoutAssetId()).toBe('a-tab');
    expect(await agent.fillWithoutAssetId()).toBe('a-tab');
  });

  it('follows the tab the caller most recently opened or navigated', async() => {
    // risk: acting on a stale tab after the agent moved on
    const agent = new AgentProbe('agent-a');
    await agent.openTab('first');
    await agent.openTab('second');
    expect(await agent.clickWithoutAssetId()).toBe('second');
    await agent.openTab('first'); // navigate back to the first tab
    expect(await agent.clickWithoutAssetId()).toBe('first');
  });

  it('never resolves to another agent\'s tab through the fallback', async() => {
    // risk: one agent drives another agent's session
    const a = new AgentProbe('agent-a');
    const b = new AgentProbe('agent-b');
    await a.openTab('a-tab');
    await b.openTab('b-tab');
    expect(await a.clickWithoutAssetId()).toBe('a-tab');
    expect(await b.clickWithoutAssetId()).toBe('b-tab');

    await a.closeTab('a-tab');
    expect(await a.clickWithoutAssetId()).toBe('human');
    tabRegistry.close('human');
    // Only agent B's tab is left: A must be refused, not handed B's tab.
    expect(await a.clickWithoutAssetId()).toBeNull();
    expect(await b.clickWithoutAssetId()).toBe('b-tab');
  });

  it('never falls back onto another graph session\'s owned active tab', async() => {
    // risk: tenant isolation between scheduled graph sessions
    const graph = new AgentProbe('graph-thread', { kind: 'graph', sessionId: 'one' });
    await graph.openTab('graph-tab', true);
    expect(tabRegistry.getActiveAssetId()).toBe('graph-tab');
    const other = new AgentProbe('agent-a');
    expect(await other.clickWithoutAssetId()).toBeNull();
  });

  it('never falls back onto any tab another caller opened, not just its latest', async() => {
    // risk: agent B drives agent A's logged-in session through A's older active tab
    const a = new AgentProbe('agent-a');
    await a.openTab('x', true);
    await a.openTab('y', false);
    expect(tabRegistry.getActiveAssetId()).toBe('x');
    tabRegistry.close('human');
    const b = new AgentProbe('agent-b');
    expect(await b.clickWithoutAssetId()).toBeNull();
    expect(await b.fillWithoutAssetId()).toBeNull();
    expect(await a.clickWithoutAssetId()).toBe('y');
  });

  it('sessionless callers do not share one remembered tab', async() => {
    // risk: two callers without a session act inside each other's background tab
    const a = new AgentProbe(null);
    const b = new AgentProbe(null);
    await a.openTab('anon-tab', false);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await b.clickWithoutAssetId()).toBe('human');
    expect(await b.fillWithoutAssetId()).toBe('human');
  });

  it('falls back to the active tab once the caller\'s own tab is closed', async() => {
    // risk: agent loses its default target and errors instead of using the active tab
    const agent = new AgentProbe('agent-a');
    await agent.openTab('a-tab');
    tabRegistry.open({ assetId: 'other-human', url: 'https://other.test/', origin: 'user' });
    await agent.closeTab('a-tab');
    expect(tabRegistry.get('a-tab')).toBeNull();
    // Another agent reuses the closed id before this agent calls again: the
    // tab is theirs now, so this agent falls back to the active tab.
    await new AgentProbe('agent-b').openTab('a-tab');
    expect(await agent.clickWithoutAssetId()).toBe('other-human');
    expect(await agent.fillWithoutAssetId()).toBe('other-human');
  });
});

describe('closing the active tab', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
  });

  it('hands active to the human\'s most recent tab, never a background agent tab', async() => {
    // risk: a hidden agent page is shown to the human after they close a tab
    await new AgentProbe('agent-a').openTab('bg', false);
    tabRegistry.open({ assetId: 'u1', url: 'https://one.test/', origin: 'user' });
    tabRegistry.open({ assetId: 'u2', url: 'https://two.test/', origin: 'user' });
    tabRegistry.close('u2');
    expect(tabRegistry.getActiveAssetId()).toBe('u1');
    tabRegistry.close('u1');
    expect(tabRegistry.getActiveAssetId()).toBeNull();
  });
});
