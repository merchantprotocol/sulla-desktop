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
  getReaderContent() { return Promise.resolve({ content: 'Synthetic page body' }) }
  getScrollInfo() { return Promise.resolve({ percent: 100, moreBelow: false }) }
  getPageHtml() { return Promise.resolve('') }
  getDehydratedSnapshot() { return Promise.resolve({ tree: 'Synthetic snapshot', stats: {} }) }
  execInPage() { return Promise.resolve(null) }
  getPageText() { return Promise.resolve('Synthetic page body') }
} }));

import { tabRegistry, type TabOwner } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';
import { ClickElementWorker } from './click';
import { SetFieldWorker } from './fill';
import { ListTabsWorker } from './list';
import { GetPageTextWorker } from './text';
import { SynthesizeTabsWorker } from './synthesize_tabs';
import { browserToolManifests } from './manifests';
import type { ToolResponse } from '../base';

const tabSchema = browserToolManifests.find(m => m.name === 'tab')!.schemaDef;

/** Runs the worker through the real schema parsing the tool executor uses. */
class ParsedTabWorker extends BrowserTabWorker {
  constructor() { super(); this.schemaDef = tabSchema }
  run(raw: unknown) { return this._validatedCall(this.parseInput(raw)) }
}
class ListProbe extends ListTabsWorker {
  async output() { return (await this._validatedCall({})).responseString }
  async labelOf(assetId: string): Promise<string> {
    const { responseString } = await this._validatedCall({});
    return responseString.split('\n').find(line => line.includes(`**${ assetId }**`)) ?? '';
  }
}
class TextProbe extends GetPageTextWorker {
  run(input: Record<string, unknown>) { return this._validatedCall(input) }
}
class SynthesizeProbe extends SynthesizeTabsWorker {
  run(input: Record<string, unknown> = {}) { return this._validatedCall(input) }
}

/** An agent running in its own thread (null: no session), optionally bound to a graph owner. */
class AgentProbe {
  constructor(private readonly threadId: string | null, private readonly owner?: TabOwner) {}
  private bind<T extends { setState(state: any): void }>(tool: T): T {
    tool.setState({ metadata: {
      ...(this.threadId === null ? {} : { threadId: this.threadId }),
      ...(this.owner ? { __browserTabOwner: this.owner } : {}),
    } });
    return tool;
  }

  openTab(assetId: string, active: unknown = false, url = `https://example.test/${ assetId }`) {
    const worker = this.bind(new ParsedTabWorker());
    if (this.owner) worker.setTabOwner(this.owner);
    return worker.run({ action: 'upsert', assetId, url, active });
  }

  openTabWithSchemaDefault(assetId: string, url = `https://example.test/${ assetId }`) {
    const worker = this.bind(new ParsedTabWorker());
    if (this.owner) worker.setTabOwner(this.owner);
    return worker.run({ action: 'upsert', assetId, url });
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

  async clickTab(assetId: string): Promise<ToolResponse> {
    ports.driven.length = 0;
    return this.bind(new ClickProbe()).run({ handle: '@btn-go', assetId });
  }

  async readTab(assetId: string): Promise<ToolResponse> {
    ports.driven.length = 0;
    return this.bind(new TextProbe()).run({ assetId });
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
    await new AgentProbe('agent-open').openTab('bg', active, 'https://example.test/a');
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbeWithCaller('agent-open').labelOf('bg')).not.toContain('(active)');
    expect(await new ListProbeWithCaller('agent-open').labelOf('human')).toContain('human');
  });

  it('navigates an existing background tab with active=false without taking the active tab', async() => {
    // risk: re-navigating an agent tab re-activates it over the human's tab
    const worker = new AgentProbe('agent-open');
    await worker.openTab('bg', false, 'https://example.test/a');
    await worker.openTab('bg', false, 'https://example.test/b');
    expect(tabRegistry.get('bg')?.url).toBe('https://example.test/b');
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbeWithCaller('agent-open').labelOf('bg')).not.toContain('(active)');
  });

  it.each([true, undefined])('keeps activating when active=%j (explicit or schema default)', async(active) => {
    // risk: an explicit visible request silently stays hidden
    const agent = new AgentProbe('agent-open');
    if (active === undefined) await agent.openTabWithSchemaDefault('shown', 'https://example.test/c');
    else await agent.openTab('shown', active, 'https://example.test/c');
    expect(activations()).toHaveLength(1);
    expect(activations()[0][1]).toMatchObject({ assetId: 'shown' });
    expect(tabRegistry.getActiveAssetId()).toBe('shown');
    expect(await new ListProbeWithCaller('agent-open').labelOf('shown')).toContain('(active)');
  });
});

describe('browser tools prefer the caller\'s last tab but share global fallback tabs', () => {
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
    expect(await agent.clickWithoutAssetId()).toBe('other-human');
    expect(await agent.fillWithoutAssetId()).toBe('other-human');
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

  it('falls back to the sole remaining tab even when another agent opened it', async() => {
    // risk: one agent drives another agent's session
    const a = new AgentProbe('agent-a');
    const b = new AgentProbe('agent-b');
    await a.openTab('a-tab');
    await b.openTab('b-tab');
    expect(await a.clickWithoutAssetId()).toBe('a-tab');
    expect(await b.clickWithoutAssetId()).toBe('b-tab');

    await a.closeTab('a-tab');
    expect(await a.clickWithoutAssetId()).toBeNull();
    tabRegistry.close('human');
    // Only B's tab is left after the active human tab closes.
    expect(await a.clickWithoutAssetId()).toBe('b-tab');
    expect(await b.clickWithoutAssetId()).toBe('b-tab');
  });

  it('uses the active graph tab when the caller has no remembered tab', async() => {
    // risk: tenant isolation between scheduled graph sessions
    const graph = new AgentProbe('graph-thread', { kind: 'graph', sessionId: 'one' });
    await graph.openTab('graph-tab', true);
    expect(tabRegistry.getActiveAssetId()).toBe('graph-tab');
    const other = new AgentProbe('agent-a');
    expect(await other.clickWithoutAssetId()).toBe('graph-tab');
  });

  it('uses the global active tab if the caller has no remembered tab', async() => {
    // risk: agent B drives agent A's logged-in session through A's older active tab
    const a = new AgentProbe('agent-a');
    await a.openTab('x', true);
    await a.openTab('y', false);
    expect(tabRegistry.getActiveAssetId()).toBe('x');
    tabRegistry.close('human');
    const b = new AgentProbe('agent-b');
    expect(await b.clickWithoutAssetId()).toBe('x');
    expect(await b.fillWithoutAssetId()).toBe('x');
    expect(await a.clickWithoutAssetId()).toBe('y');
  });

  it('sessionless callers can use the shared active tab and explicit tab IDs', async() => {
    // risk: two callers without a session act inside each other's background tab
    const a = new AgentProbe(null);
    const b = new AgentProbe(null);
    await a.openTab('anon-tab', false);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await a.clickWithoutAssetId()).toBe('human');
    expect(await b.clickWithoutAssetId()).toBe('human');
    expect(await b.clickTab('anon-tab')).toMatchObject({ successBoolean: true });
  });

  it('uses the active tab after the caller\'s remembered tab is closed', async() => {
    // risk: a caller scope blocks continued work in the active human tab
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

class ListProbeWithCaller extends ListProbe {
  constructor(threadId: string) {
    super();
    this.setState({ metadata: { threadId } });
  }
}

describe('browser registry operations are available across callers', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabRegistry.open({ assetId: 'human-bank-tab', title: 'Human Bank Portal', url: 'https://human-bank.test/private', origin: 'user' });
    ports.send.mockClear();
    ports.driven.length = 0;
  });

  async function openFixtureTabs() {
    const a = new AgentProbe('agent-a');
    const b = new AgentProbe('agent-b');
    await a.openTab('agent-a-private', false, 'https://agent-a.test/own');
    await b.openTab('agent-b-private', false, 'https://agent-b-secret.test/private');
    // The fixture's mock navigation does not emit the normal load-complete event.
    tabRegistry.updateMeta('agent-a-private', { isLoading: false });
    tabRegistry.updateMeta('agent-b-private', { title: 'Agent B Secret Records', isLoading: false });
    return { a, b };
  }

  it('lists, reads, and drives open tabs by exact ID across callers', async() => {
    // risk: agent reads another caller's logged-in page or discovers its URL/title
    const { a } = await openFixtureTabs();
    const listed = await new ListProbeWithCaller('agent-a').output();
    expect(listed).toContain('agent-a-private');
    expect(listed).toContain('agent-b-private');
    expect(listed).toContain('Agent B Secret Records');
    expect(listed).toContain('agent-b-secret.test');
    expect(listed).toContain('human-bank-tab');
    expect(listed).toContain('Human Bank Portal');
    expect(listed).toContain('human-bank.test');

    const own = await a.readTab('agent-a-private');
    expect(own.successBoolean).toBe(true);
    expect(own.responseString).toContain('Synthetic page body');
    expect((await a.clickTab('agent-a-private')).successBoolean).toBe(true);

    for (const sharedId of ['agent-b-private', 'human-bank-tab']) {
      const read = await a.readTab(sharedId);
      expect(read.successBoolean).toBe(true);
      expect(read.responseString).toContain('Synthetic page body');
      expect((await a.clickTab(sharedId)).successBoolean).toBe(true);
    }
  });

  it('allows navigation, activation, and close on an existing tab across callers', async() => {
    // risk: an obsolete caller scope prevents the agent from continuing its browser task
    const { a } = await openFixtureTabs();
    const moved = await a.openTab('agent-b-private', true, 'https://agent-a.test/continued');
    expect(moved.successBoolean).toBe(true);
    expect(tabRegistry.get('agent-b-private')?.url).toBe('https://agent-a.test/continued');
    expect(tabRegistry.getActiveAssetId()).toBe('agent-b-private');
    expect(activations()).toHaveLength(1);
    await a.closeTab('agent-b-private');
    expect(tabRegistry.get('agent-b-private')).toBeNull();
  });

  it('allows its own tab to be read, fuzzy-resolved, navigated, activated, and closed', async() => {
    // risk: an over-restrictive policy breaks normal browser work
    const { a } = await openFixtureTabs();
    expect((await a.readTab('Agent A Private')).successBoolean).toBe(true);
    expect((await a.clickTab('Agent A Private')).successBoolean).toBe(true);
    await a.openTab('agent-a-private', true, 'https://agent-a.test/updated');
    expect(tabRegistry.get('agent-a-private')?.url).toBe('https://agent-a.test/updated');
    expect(tabRegistry.getActiveAssetId()).toBe('agent-a-private');
    expect(activations()).toHaveLength(1);
    await a.closeTab('agent-a-private');
    expect(tabRegistry.get('agent-a-private')).toBeNull();
  });

  it('synthesizes text from every open tab regardless of caller', async() => {
    // risk: caller scoping prevents contextual understanding of open browser pages
    await openFixtureTabs();
    ports.driven.length = 0;
    const synthesize = new SynthesizeProbe();
    synthesize.setState({ metadata: { threadId: 'agent-a' } });
    const result = await synthesize.run();
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('agent-a-private');
    expect(result.responseString).toContain('agent-b-private');
    expect(result.responseString).toContain('agent-b-secret.test');
    expect(result.responseString).toContain('human-bank-tab');
    expect(result.responseString).toContain('human-bank.test');
    expect(ports.driven).toEqual(['human-bank-tab', 'agent-a-private', 'agent-b-private']);
  });

  it('lets any caller continue work in a graph-owned tab', async() => {
    // risk: graph-session scoping blocks follow-up work in an already-open tab
    const owner = { kind: 'graph' as const, sessionId: 'graph:shared' };
    const graphA = new AgentProbe('graph-thread', owner);
    await graphA.openTab('graph-owned', false);
    const graphTool = new AgentProbe('graph-thread', owner);
    expect((await graphTool.readTab('graph-owned')).successBoolean).toBe(true);
    const other = new AgentProbe('other-thread', { kind: 'graph', sessionId: 'graph:other' });
    expect((await other.readTab('graph-owned')).successBoolean).toBe(true);
  });

  it('evicts the globally oldest agent tab when the cap is reached', async() => {
    // risk: the global tab cap becomes unusable if oldest tabs from another caller cannot be evicted.
    const caller = new AgentProbe('cap-owner');
    const other = new AgentProbe('cap-other', { kind: 'graph', sessionId: 'other-graph' });
    await caller.openTab('own-oldest', false);
    await caller.openTab('own-newer', false);
    for (let index = 0; index < 8; index++) await other.openTab(`other-${ index }`, false);
    tabRegistry.get('own-oldest')!.lastAccessedAt = 1;
    tabRegistry.get('own-newer')!.lastAccessedAt = 2;

    const opened = await caller.openTab('own-latest', false);

    expect(opened.successBoolean).toBe(true);
    expect(tabRegistry.get('own-oldest')).toBeNull();
    expect(tabRegistry.get('own-newer')).not.toBeNull();
    expect(tabRegistry.get('own-latest')).not.toBeNull();
    for (let index = 0; index < 8; index++) expect(tabRegistry.get(`other-${ index }`)).not.toBeNull();
    expect(tabRegistry.get('human-bank-tab')).not.toBeNull();
  });

  it('keeps the global agent-tab cap by evicting the oldest tab for any caller', async() => {
    // risk: the global cap refuses work when another caller created the oldest tab.
    const other = new AgentProbe('cap-graph', { kind: 'graph', sessionId: 'only-graph' });
    for (let index = 0; index < 10; index++) await other.openTab(`graph-${ index }`, false);
    tabRegistry.get('graph-0')!.lastAccessedAt = 1;

    const opened = await new AgentProbe('no-owned-tabs').openTab('eleventh', false);

    expect(opened.successBoolean).toBe(true);
    expect(tabRegistry.get('eleventh')).not.toBeNull();
    expect(tabRegistry.get('graph-0')).toBeNull();
    for (let index = 1; index < 10; index++) expect(tabRegistry.get(`graph-${ index }`)).not.toBeNull();
    expect(tabRegistry.get('human-bank-tab')).not.toBeNull();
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
