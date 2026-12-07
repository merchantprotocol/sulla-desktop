// SPDX-License-Identifier: GPL-2.0-or-later
// browser/tab active:false must stay in the background end to end: schema
// parsing (BaseTool.parseInput), the tab worker, the real TabRegistry and the
// browser/list label. Only the native view layer is faked.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => {
  const send = vi.fn();
  const focus = vi.fn();
  const getFocusedTab = vi.fn((): string | null => null);
  const getActiveAgentWindow = vi.fn();
  const webContents = { isDestroyed: () => false, isLoading: () => false, once: vi.fn(), send };
  const window = { isDestroyed: () => false, isFocused: () => true, webContents, focus };
  getActiveAgentWindow.mockReturnValue(window);
  return { send, focus, getFocusedTab, getActiveAgentWindow, driven: [] as string[], window };
});
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), setAgentViewport: vi.fn(),
  getWebContents: () => ({ loadURL: () => Promise.resolve() }), getOwnerWindow: () => ports.window, getFocusedTab: ports.getFocusedTab,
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
vi.mock('@pkg/window/agentWindows', () => ({ getActiveAgentWindow: () => ports.getActiveAgentWindow() }));
vi.mock('@pkg/window', () => ({ openDocker: vi.fn(), openPreferences: vi.fn() }));

import { tabRegistry, type TabOwner } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserTabWorker } from './tab';
import { ClickElementWorker } from './click';
import { SetFieldWorker } from './fill';
import { ListTabsWorker } from './list';
import { GetPageTextWorker } from './text';
import { SynthesizeTabsWorker } from './synthesize_tabs';
import { browserToolManifests } from './manifests';
import { openDocker, openPreferences } from '@pkg/window';
import { UiOpenTabWorker } from '../ui/open_tab';
import { uiToolManifests } from '../ui/manifests';
import type { ToolResponse } from '../base';
import type { ToolExecutionContext } from '../executionContext';

const tabSchema = browserToolManifests.find(m => m.name === 'tab')!.schemaDef;

/** Runs the worker through the real schema parsing the tool executor uses. */
class ParsedTabWorker extends BrowserTabWorker {
  constructor() { super(); this.schemaDef = tabSchema }
  run(raw: unknown) { return this._validatedCall(this.parseInput(raw)) }
}
class ParsedOpenTabWorker extends UiOpenTabWorker {
  constructor() { super(); this.schemaDef = uiToolManifests.find(m => m.name === 'open_tab')!.schemaDef }
  run(raw: unknown, state: any) {
    this.setState(state);
    return this._validatedCall(this.parseInput(raw));
  }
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
  constructor(private readonly threadId: string | null, private readonly owner?: TabOwner, private readonly delegated = false) {}
  private bind<T extends { setState(state: any): void }>(tool: T): T {
    tool.setState({ metadata: {
      ...(this.threadId === null ? {} : { threadId: this.threadId, desktopChatVisible: true }),
      ...(this.owner ? { __browserTabOwner: this.owner } : {}),
      ...(this.delegated ? { isSubAgent: true, delegatedJobId: `job-${ this.threadId }`, delegatedTaskIndex: 0 } : {}),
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

function verifiedExecution(threadId: string, jobId: string): ToolExecutionContext {
  return {
    v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'user', agent_id: 'agent', pod_id: 'pod',
    thread_id: threadId, job_id: jobId, task_index: 0, scopes: ['*'],
    iat: 1, exp: 9999999999, jti: 'jti', request_id: 'request',
  };
}

const activations = () => ports.send.mock.calls.filter(([channel]) => channel === 'tabs:request-activation');

describe('browser/tab background opens', () => {
  beforeEach(() => {
    ports.getFocusedTab.mockReturnValue(null);
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    // The human is looking at their own tab.
    tabRegistry.open({ assetId: 'human', url: 'https://human.test/', origin: 'user' });
    ports.send.mockClear();
    ports.focus.mockClear();
    ports.getActiveAgentWindow.mockClear();
  });

  it('opens a new tab in the background when active is omitted', async() => {
    // risk: the schema default silently transfers the human's view to agent work
    const result = await new AgentProbe('agent-open').openTabWithSchemaDefault('bg', 'https://example.test/a');
    expect(result.successBoolean).toBe(true);
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbeWithCaller('agent-open').labelOf('bg')).not.toContain('(active)');
  });

  it.each([false, 'false', '0'])('opens a new tab with active=%j without taking the active tab', async(active) => {
    // risk: agent work pulls the human's screen to its tab
    await new AgentProbe('agent-open').openTab('bg', active, 'https://example.test/a');
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbeWithCaller('agent-open').labelOf('bg')).not.toContain('(active)');
    expect(await new ListProbeWithCaller('agent-open').labelOf('human')).toBe('');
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

  it('keeps an existing tab in the background when re-upserted without active', async() => {
    // risk: reusing an agent-owned asset silently promotes it after a missing flag
    const agent = new AgentProbe('agent-open');
    await agent.openTab('bg', false, 'https://example.test/a');
    ports.send.mockClear();
    const result = await agent.openTabWithSchemaDefault('bg', 'https://example.test/b');
    expect(result.successBoolean).toBe(true);
    expect(tabRegistry.get('bg')?.url).toBe('https://example.test/b');
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
  });

  it('keeps delegated active:true opens in the background and says so', async() => {
    // risk: an explicit child-agent request can still steal the human's view
    const result = await new AgentProbe('hidden-worker', undefined, true).openTab('worker-tab', true);
    expect(result.successBoolean).toBe(true);
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(result.responseString).toMatch(/background/i);
  });

  it('refuses foreground activation from a bare thread or a signed detached worker', async() => {
    const threadId = 'worker-thread';
    const worker = new ParsedTabWorker();
    worker.setState({ metadata: { threadId } });
    const unknown = await worker.run({ action: 'upsert', assetId: 'unknown', url: 'https://example.test/', active: true });
    expect(unknown.successBoolean).toBe(true);
    expect(unknown.responseString).toMatch(/background/i);

    worker.executionContext = verifiedExecution(threadId, 'agent-job-child');
    // Even a stale visible-chat flag cannot override a signed delegated identity.
    worker.setState({ metadata: { threadId, desktopChatVisible: true } });
    const delegated = await worker.run({ action: 'upsert', assetId: 'delegated', url: 'https://example.test/', active: true });
    expect(delegated.successBoolean).toBe(true);
    expect(delegated.responseString).toMatch(/background/i);
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
  });

  it('keeps active:true in the background for a verified root chat container', async() => {
    const worker = new ParsedTabWorker();
    worker.executionContext = verifiedExecution('root', 'chat-root');
    worker.setState({ metadata: { threadId: 'root', desktopChatVisible: true } });
    const result = await worker.run({ action: 'upsert', assetId: 'shown', url: 'https://example.test/', active: true });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toMatch(/opened in the background/i);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(activations()).toHaveLength(0);
  });

  it('does not close a delegated tab while the human is viewing it', async() => {
    const worker = new AgentProbe('child', undefined, true);
    await worker.openTab('worker-tab');
    ports.getFocusedTab.mockReturnValueOnce('worker-tab');
    await expect(worker.closeTab('worker-tab')).rejects.toThrow('Cannot close the selected browser tab');
    expect(tabRegistry.get('worker-tab')).not.toBeNull();
    expect(tabRegistry.getActiveAssetId()).toBe('human');
  });

  it('never activates an explicitly active top-level chat request', async() => {
    // risk: active:true is agent intent, not a native user action
    const agent = new AgentProbe('agent-open');
    const result = await agent.openTab('shown', true, 'https://example.test/c');
    expect(result.responseString).toMatch(/opened in the background/i);
    expect(activations()).toHaveLength(0);
    expect(tabRegistry.getActiveAssetId()).toBe('human');
    expect(await new ListProbeWithCaller('agent-open').labelOf('shown')).not.toContain('(active)');
  });

  it('leaves a selected tab unchanged and returns a new background asset when an agent upserts it', async() => {
    const agent = new AgentProbe('agent-open');
    await agent.openTab('selected', false, 'https://example.test/old');
    ports.getFocusedTab.mockReturnValue('selected');
    tabRegistry.setActive('selected');

    const result = await agent.openTab('selected', true, 'https://example.test/new');

    expect(tabRegistry.get('selected')?.url).toBe('https://example.test/old');
    expect(tabRegistry.list().map(tab => tab.assetId)).toContain('selected-agent-background');
    expect(tabRegistry.get('selected-agent-background')?.url).toBe('https://example.test/new');
    expect(result.responseString).toMatch(/currently being viewed.*new background tab/i);
    expect(tabRegistry.getActiveAssetId()).toBe('selected');
    expect(activations()).toHaveLength(0);
  });
});

describe('ui/open_tab and delegated callers', () => {
  beforeEach(() => {
    ports.getFocusedTab.mockReturnValue(null);
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabRegistry.open({ assetId: 'human', url: 'https://human.test/', origin: 'user' });
    ports.send.mockClear();
    ports.focus.mockClear();
    ports.getActiveAgentWindow.mockClear();
  });

  it('opens a delegated job request without focusing or switching the current view', async() => {
    // risk: built-in UI navigation moves the human away from their current view
    const result = await new ParsedOpenTabWorker().run({ mode: 'browser' }, { metadata: {
      threadId: 'child-thread', isSubAgent: true, delegatedJobId: 'job-child', delegatedTaskIndex: 0,
    } });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toMatch(/opened in the background.*human can switch/i);
    expect(ports.getActiveAgentWindow).toHaveBeenCalledOnce();
    expect(ports.send).toHaveBeenCalledWith('agent-command', expect.objectContaining({ command: 'open-tab', mode: 'browser', background: true, agentRequest: true }));
    expect(ports.focus).not.toHaveBeenCalled();
  });

  it.each([{ url: 'https://example.test/' }, { mode: 'preferences' }, { mode: 'docker' }])(
    'opens alternative paths in the background for a signed delegated worker (%j)',
    async(input) => {
      const worker = new ParsedOpenTabWorker();
      worker.executionContext = verifiedExecution('worker-thread', 'agent-job-child');
      const result = await worker.run(input, { metadata: { threadId: 'worker-thread', desktopChatVisible: true } });
      expect(result.successBoolean).toBe(true);
      expect(result.responseString).toMatch(/opened in the background/i);
      expect(ports.getActiveAgentWindow).toHaveBeenCalledOnce();
      expect(ports.send).toHaveBeenCalledOnce();
      expect(ports.focus).not.toHaveBeenCalled();
      expect(openPreferences).not.toHaveBeenCalled();
      expect(openDocker).not.toHaveBeenCalled();
    },
  );

  it('keeps top-level ui/open_tab in a background tab', async() => {
    const result = await new ParsedOpenTabWorker().run({ mode: 'browser' }, { metadata: { threadId: 'chat-thread', desktopChatVisible: true } });
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toMatch(/opened in the background/i);
    expect(ports.send).toHaveBeenCalledWith('agent-command', { command: 'open-tab', mode: 'browser', background: true, agentRequest: true });
    expect(ports.focus).not.toHaveBeenCalled();
  });

  it('pre-registers a UI-opened URL as agent-owned before asking the renderer to mount it', async() => {
    const url = 'https://ui-opened.example.test/';
    const result = await new ParsedOpenTabWorker().run({ url }, { metadata: { threadId: 'chat-thread', desktopChatVisible: true } });
    const [, command] = ports.send.mock.calls[0] ?? [];

    expect(result.successBoolean).toBe(true);
    expect(command).toMatchObject({ command: 'open-url', url, active: false });
    expect(typeof (command as any).assetId).toBe('string');
    expect(tabRegistry.get((command as any).assetId)?.origin).toBe('agent');
    expect(ports.focus).not.toHaveBeenCalled();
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
    expect(await a.clickWithoutAssetId()).toBeNull();
    tabRegistry.close('human');
    // Only agent B's tab is left: A must be refused, not handed B's tab.
    expect(await a.clickWithoutAssetId()).toBeNull();
    expect(await b.clickWithoutAssetId()).toBe('b-tab');
  });

  it('never falls back onto another graph session\'s owned active tab', async() => {
    // risk: tenant isolation between scheduled graph sessions
    const graph = new AgentProbe('graph-thread', { kind: 'graph', sessionId: 'one' });
    await graph.openTab('graph-tab');
    tabRegistry.setActive('graph-tab'); // The human selects the agent's tab.
    expect(tabRegistry.getActiveAssetId()).toBe('graph-tab');
    const other = new AgentProbe('agent-a');
    expect(await other.clickWithoutAssetId()).toBeNull();
  });

  it('never falls back onto any tab another caller opened, not just its latest', async() => {
    // risk: agent B drives agent A's logged-in session through A's older active tab
    const a = new AgentProbe('agent-a');
    await a.openTab('x', false);
    tabRegistry.setActive('x'); // Explicitly model the human selecting A's tab.
    await a.openTab('y', true); // Even active:true from the agent cannot move that selection.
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
    expect(await a.clickWithoutAssetId()).toBeNull();
    expect(await b.clickWithoutAssetId()).toBeNull();
    expect(await b.fillWithoutAssetId()).toBeNull();
  });

  it('does not fall back to a human tab once the caller\'s own tab is closed', async() => {
    // risk: agent loses its own tab and reads the human's logged-in page
    const agent = new AgentProbe('agent-a');
    await agent.openTab('a-tab');
    tabRegistry.open({ assetId: 'other-human', url: 'https://other.test/', origin: 'user' });
    await agent.closeTab('a-tab');
    expect(tabRegistry.get('a-tab')).toBeNull();
    // Another agent reuses the closed id before this agent calls again: the
    // tab is theirs now, so this agent falls back to the active tab.
    await new AgentProbe('agent-b').openTab('a-tab');
    expect(await agent.clickWithoutAssetId()).toBeNull();
    expect(await agent.fillWithoutAssetId()).toBeNull();
  });
});

class ListProbeWithCaller extends ListProbe {
  constructor(threadId: string) {
    super();
    this.setState({ metadata: { threadId } });
  }
}

describe('browser registry access is caller-scoped', () => {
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

  it('lists, reads, and drives only the caller\'s tab; exact and fuzzy foreign IDs reveal no metadata', async() => {
    // risk: agent reads another caller's logged-in page or discovers its URL/title
    const { a } = await openFixtureTabs();
    const listed = await new ListProbeWithCaller('agent-a').output();
    expect(listed).toContain('agent-a-private');
    expect(listed).not.toContain('agent-b-private');
    expect(listed).not.toContain('Agent B Secret Records');
    expect(listed).not.toContain('agent-b-secret.test');
    expect(listed).not.toContain('human-bank-tab');
    expect(listed).not.toContain('Human Bank Portal');
    expect(listed).not.toContain('human-bank.test');

    const own = await a.readTab('agent-a-private');
    expect(own.successBoolean).toBe(true);
    expect(own.responseString).toContain('Synthetic page body');
    expect((await a.clickTab('agent-a-private')).successBoolean).toBe(true);

    for (const foreignId of ['agent-b-private', 'Agent B Secret Records', 'agent-b-secret.test', 'human-bank-tab', 'Human Bank Portal', 'human-bank.test']) {
      const read = await a.readTab(foreignId);
      expect(read.successBoolean).toBe(false);
      expect(read.responseString).not.toContain('Agent B Secret Records');
      expect(read.responseString).not.toContain('agent-b-secret.test');
      expect(read.responseString).not.toContain('Human Bank Portal');
      expect(read.responseString).not.toContain('human-bank.test');
      const click = await a.clickTab(foreignId);
      expect(click.successBoolean).toBe(false);
      expect(click.responseString).not.toContain('Agent B Secret Records');
      expect(click.responseString).not.toContain('agent-b-secret.test');
      expect(click.responseString).not.toContain('Human Bank Portal');
      expect(click.responseString).not.toContain('human-bank.test');
    }
  });

  it('refuses navigation, activation, and close on another agent or human tab', async() => {
    // risk: agent changes or closes another caller's authenticated browser session
    const { a } = await openFixtureTabs();
    const activeBefore = tabRegistry.getActiveAssetId();
    const foreignTabs = [
      ['agent-b-private', 'https://agent-b-secret.test/private'],
      ['human-bank-tab', 'https://human-bank.test/private'],
    ] as const;

    for (const [assetId, originalUrl] of foreignTabs) {
      const refused = await a.openTab(assetId, true, 'https://attacker.test/');
      expect(refused.successBoolean).toBe(false);
      expect(refused.responseString).toBe('Browser tab is not available to this caller.');
      expect(tabRegistry.get(assetId)?.url).toBe(originalUrl);
      expect(tabRegistry.getActiveAssetId()).toBe(activeBefore);
      await expect(a.closeTab(assetId)).rejects.toThrow('Browser tab is not available to this caller.');
      expect(tabRegistry.get(assetId)).not.toBeNull();
    }
    expect(activations()).toHaveLength(0);
  });

  it('allows its own tab to be read, fuzzy-resolved, navigated, and closed without changing human selection', async() => {
    // risk: an over-restrictive policy breaks normal browser work
    const { a } = await openFixtureTabs();
    tabRegistry.setActive('human-bank-tab'); // The human selects a separate tab before agent actions.
    const selectedByHuman = tabRegistry.getActiveAssetId();
    expect((await a.readTab('Agent A Private')).successBoolean).toBe(true);
    expect((await a.clickTab('Agent A Private')).successBoolean).toBe(true);
    await a.openTab('agent-a-private', true, 'https://agent-a.test/updated');
    expect(tabRegistry.get('agent-a-private')?.url).toBe('https://agent-a.test/updated');
    expect(tabRegistry.getActiveAssetId()).toBe(selectedByHuman);
    expect(activations()).toHaveLength(0);
    await a.closeTab('agent-a-private');
    expect(tabRegistry.get('agent-a-private')).toBeNull();
  });

  it('scopes synthesize_tabs to the caller instead of reading all registry tabs', async() => {
    // risk: cross-tab synthesis leaks another agent's or the human's page text and URL
    await openFixtureTabs();
    ports.driven.length = 0;
    const synthesize = new SynthesizeProbe();
    synthesize.setState({ metadata: { threadId: 'agent-a' } });
    const result = await synthesize.run();
    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('agent-a-private');
    expect(result.responseString).not.toContain('agent-b-private');
    expect(result.responseString).not.toContain('agent-b-secret.test');
    expect(result.responseString).not.toContain('human-bank-tab');
    expect(result.responseString).not.toContain('human-bank.test');
    expect(ports.driven).toEqual(['agent-a-private']);
  });

  it('shares a graph-owned tab only through the same verified graph owner', async() => {
    // risk: sibling tools in one graph stop working or unrelated graphs cross the boundary
    const owner = { kind: 'graph' as const, sessionId: 'graph:shared' };
    const graphA = new AgentProbe('graph-thread', owner);
    await graphA.openTab('graph-owned', false);
    const graphTool = new AgentProbe('graph-thread', owner);
    expect((await graphTool.readTab('graph-owned')).successBoolean).toBe(true);
    const other = new AgentProbe('other-thread', { kind: 'graph', sessionId: 'graph:other' });
    expect((await other.readTab('graph-owned')).successBoolean).toBe(false);
  });

  it('evicts the opening caller\'s oldest tab first without touching another caller or the human', async() => {
    // risk: tenant isolation — hitting the global tab cap must not close another session's tab.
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

  it('refuses the eleventh tab when the caller has no safely evictable tab', async() => {
    // risk: tenant isolation — a caller without a tab to evict must not displace a graph or human tab.
    const other = new AgentProbe('cap-graph', { kind: 'graph', sessionId: 'only-graph' });
    for (let index = 0; index < 10; index++) await other.openTab(`graph-${ index }`, false);

    const refused = await new AgentProbe('no-owned-tabs').openTab('eleventh', false);

    expect(refused.successBoolean).toBe(false);
    expect(refused.responseString).toContain('no tab owned by this caller can be safely evicted');
    expect(tabRegistry.get('eleventh')).toBeNull();
    for (let index = 0; index < 10; index++) expect(tabRegistry.get(`graph-${ index }`)).not.toBeNull();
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
