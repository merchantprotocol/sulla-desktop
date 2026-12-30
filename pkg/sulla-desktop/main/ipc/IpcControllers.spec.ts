// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Characterization specs for the main-process IpcController classes: each
// registers the same channel names as the old init*Ipc() functions and
// delegates to its injected collaborators with the same return shapes.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('../../agent/integrations/packageLoader', () => ({ setIntegrationGrant: vi.fn() }));
vi.mock('../../agent/database/models/MarketplaceArtifactModel', () => ({ FunctionDefinitionModel: { list: vi.fn() }, IntegrationDefinitionModel: { list: vi.fn() } }));
vi.mock('../../agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));
vi.mock('../../agent/extensions/HookRegistry', () => ({
  EXTENSION_HOOKS: { beforeSend: {} },
  isExtensionPermissionHookName: (value: unknown) => typeof value === 'string' && ['beforeSend', 'theme_contributions', 'on_theme_availability_changed'].includes(value),
  listExtensionHookAuditEvents: vi.fn(() => []),
  revokeAllExtensionHookGrants: vi.fn(),
  setExtensionHookGrant: vi.fn(),
}));
vi.mock('../../agent/extensions/ExtensionUIRegistry', () => ({ extensionUI: { list: vi.fn(() => []) } }));

import { IpcMessageBus } from '../../agent/services/IpcMessageBus';
import { FunctionDefinitionModel, IntegrationDefinitionModel } from '../../agent/database/models/MarketplaceArtifactModel';
import { SullaSettingsModel } from '../../agent/database/models/SullaSettingsModel';
import { revokeAllExtensionHookGrants, setExtensionHookGrant } from '../../agent/extensions/HookRegistry';
import { AgentTabContractIpcController } from '../agentTabContractIpc';
import { BookmarksIpcController } from '../bookmarksIpc';
import { TabsIpcController } from '../browserTabs/tabsIpc';
import { ChatArtifactsIpcController } from '../chatArtifactsIpc';
import { ChatHeartbeatIpcController } from '../chatHeartbeatIpc';
import { HeartbeatAdminIpcController } from '../heartbeatAdminIpc';
import { ChatMessagesIpcController } from '../chatMessagesIpc';
import { ConversationMessagesIpcController } from '../conversationMessagesIpc';
import { DashboardPromptBridgeGuard } from '../dashboard/DashboardPromptBridgeGuard';
import { DashboardPromptBridgeIpc } from '../dashboard/DashboardPromptBridgeIpc';
import { ExtensionUiIpcController } from '../extensionUiIpc';
import { IntegrationGrantIpcController } from '../integrationGrantIpc';
import { MessageBusIpcController } from '../messageBusIpc';
import { ModelDefaultsIpcController } from '../modelDefaultsIpc';
import { ModelRoutingIpcController } from '../modelRoutingIpc';
import { SullaBundleIpcController } from '../sullaBundleEvents';
import { SullaPatchIpcController } from '../sullaPatchEvents';
import { SupportSessionCloudClient, SupportSessionIpcController } from '../supportSessionIpc';
import { UsageIpcController } from '../usageEvents';

class FakeIpc {
  readonly handlers = new Map<string, (...args: any[]) => any>();
  readonly listeners = new Map<string, (...args: any[]) => any>();
  readonly removed: string[] = [];
  handle(channel: string, fn: (...args: any[]) => any) {
    if (this.handlers.has(channel)) throw new Error(`duplicate handler ${ channel }`);
    this.handlers.set(channel, fn);
  }

  on(channel: string, fn: (...args: any[]) => any) { this.listeners.set(channel, fn) }
  removeHandler(channel: string) { this.removed.push(channel); this.handlers.delete(channel) }
  invoke(channel: string, ...args: any[]) {
    const fn = this.handlers.get(channel);
    if (!fn) throw new Error(`no handler ${ channel }`);

    return fn(...args);
  }
}

const log = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
const guard = { run: (_label: string, read: () => Promise<any>) => read() };

describe('IpcController channel registration', () => {
  const cases: [string, (ipc: FakeIpc) => { register(): void }, string[]][] = [
    ['integration grants', ipc => new IntegrationGrantIpcController(ipc, { setGrant: vi.fn(), refreshCatalog: vi.fn() }), ['integration-grants:grant', 'integration-grants:revoke']],
    ['agent tab contract', ipc => new AgentTabContractIpcController(ipc, { acknowledgeReady: vi.fn(), snapshot: vi.fn() }), ['agent-tab:closed', 'agent-tab:ready']],
    ['model defaults', ipc => new ModelDefaultsIpcController(ipc, { state: vi.fn(), set: vi.fn(), reset: vi.fn() }), ['model-defaults:get', 'model-defaults:set', 'model-defaults:reset']],
    ['support sessions', ipc => new SupportSessionIpcController(ipc, new SupportSessionCloudClient(vi.fn())), ['support-session:get', 'support-session:events', 'support-session:end', 'support-session:extend', 'support-session:verify-rpc', 'support-session:presence']],
    ['conversation messages', ipc => new ConversationMessagesIpcController(ipc, { appendMany: vi.fn(), list: vi.fn(), count: vi.fn() }, log), ['conversation-messages:append', 'conversation-messages:list', 'conversation-messages:count']],
    ['tabs', ipc => new TabsIpcController(ipc, { list: vi.fn(), getActiveAssetId: vi.fn(), open: vi.fn(), close: vi.fn(), setActive: vi.fn(), onChange: vi.fn() }, { allWebContents: () => [], browserSession: () => null, send: vi.fn() }), ['tabs:list', 'tabs:active', 'tabs:open', 'tabs:close', 'tabs:setActive']],
    ['model routing', ipc => new ModelRoutingIpcController(ipc, { router: { onStatusChange: vi.fn() } as any, recommendedState: vi.fn(), listAgents: vi.fn(), onIntegrationValueChange: vi.fn(), broadcast: vi.fn() }), ['model-routing:preview', 'chat-workflow:outcomes', 'chat-workflow:history', 'chat-workflow:get', 'chat-workflow:save', 'chat-workflow:execution', 'model-routing:get', 'model-routing:set', 'model-routing:reset', 'model-routing:worker-set', 'model-routing:refresh', 'model-routing:cli-check', 'model-routing:cli-update']],
    ['chat heartbeat', ipc => new ChatHeartbeatIpcController(ipc, () => ({}) as any, async() => ({ channel: 'sulla-desktop' })), ['chat-heartbeat:register', 'chat-heartbeat:set', 'chat-heartbeat:unregister']],
    ['heartbeat admin', ipc => new HeartbeatAdminIpcController(ipc, () => ({ listActive: vi.fn(), turnOff: vi.fn(), onChange: vi.fn() }), vi.fn()), ['heartbeats-admin:list', 'heartbeats-admin:turn-off']],
    ['extension ui', ipc => new ExtensionUiIpcController(ipc, { readGuard: guard as any, onHookAudit: vi.fn(async() => undefined), broadcast: vi.fn() }), ['extensions-ui:list', 'extensions-ui:panel-document', 'extensions-ui:panel-settings-get', 'extensions-ui:panel-settings-set', 'extension-permissions:local', 'extension-permissions:list', 'extension-permissions:audit', 'extension-permissions:set-hook', 'extension-permissions:revoke-all', 'extension-permissions:set-rail-hidden']],
    ['chat messages', ipc => new ChatMessagesIpcController(ipc, { saveThreadDelta: vi.fn(), loadThreadState: vi.fn(), loadThreadStatePage: vi.fn(), loadMessagesBefore: vi.fn(), deleteThreadState: vi.fn(), deleteMessages: vi.fn(), getMessageCount: vi.fn() }, log), ['chat-messages:save', 'chat-messages:load', 'chat-messages:tool-payload', 'chat-messages:load-before', 'chat-messages:delete', 'chat-messages:delete-messages', 'chat-messages:message-count']],
    ['chat artifacts', ipc => new ChatArtifactsIpcController(ipc, { service: () => ({}) as any, readGuard: guard as any, getArtifactById: vi.fn(), getHistoryByThread: vi.fn() }), ['chat-artifacts:list', 'chat-artifacts:get', 'chat-artifacts:open-file', 'chat-artifacts:get-by-id', 'chat-artifacts:save', 'chat-artifacts:close', 'chat-artifacts:focus', 'chat-artifacts:reopen', 'chat-artifacts:retry-files-registration']],
    ['bookmarks', ipc => new BookmarksIpcController(ipc, { bookmarks: {} as any, configureArtifactSync: vi.fn(), listDockerLinks: vi.fn(), isAppWindow: () => true }), ['bookmarks:list', 'bookmarks:create', 'bookmarks:update', 'bookmarks:delete', 'bookmarks:move', 'bookmarks:reorder-pinned', 'bookmarks:docker-links']],
    ['dashboard prompt bridge', ipc => new DashboardPromptBridgeIpc(ipc, new DashboardPromptBridgeGuard(), { isAppWindow: () => true, resolveOwnerWindow: () => null }), ['dashboard-action:mark-ready', 'dashboard-action:send-prompt']],
    ['message bus', ipc => new MessageBusIpcController(ipc, { bus: () => ({ dispatch: vi.fn(), setOutboundListener: vi.fn() }), allWebContents: () => [], send: vi.fn(), log: vi.fn() }), ['message-bus:connect']],
    ['usage', ipc => new UsageIpcController(ipc, { summary: vi.fn(), agentThreadSummary: vi.fn(), activeContractorId: vi.fn() }), ['usage:summary', 'usage:agent-thread-summary']],
    ['bundles', ipc => new SullaBundleIpcController(ipc, { install: vi.fn(), publish: vi.fn() }, log), ['bundles-install-from-marketplace', 'bundles-publish', 'bundles-publish-bulk-from-dir']],
    ['patch revert', ipc => new SullaPatchIpcController(ipc, { readFile: vi.fn(), writeFile: vi.fn() }, log), ['patch:revert']],
  ];

  it.each(cases)('%s registers exactly its original channels', (_name, build, channels) => {
    const ipc = new FakeIpc();
    build(ipc).register();
    expect([...ipc.handlers.keys()]).toEqual(channels);
  });
});

describe('IpcController delegation', () => {
  it('chat messages: loads full tool payloads from the injected durable-log reader', async() => {
    const ipc = new FakeIpc();
    const payload = { toolCallId: 'run-1', result: 'FULL_RESULT' };
    const reader = { load: vi.fn(async() => payload) };
    new ChatMessagesIpcController(ipc, {} as any, log, reader).register();
    expect(await ipc.invoke('chat-messages:tool-payload', {}, { threadId: 'thread-1', toolRunId: 'run-1' })).toEqual({ success: true, data: payload });
    expect(reader.load).toHaveBeenCalledWith('thread-1', 'run-1');
  });

  it('integration grant: grant stores granted permissions then refreshes the catalog; revoke clears them', async() => {
    const ipc = new FakeIpc();
    const store = { setGrant: vi.fn(async() => undefined), refreshCatalog: vi.fn(async() => undefined) };
    new IntegrationGrantIpcController(ipc, store).register();
    await ipc.invoke('integration-grants:grant', {}, { id: 'acme', version: '1.0.0', permissions: ['net'] });
    await ipc.invoke('integration-grants:revoke', {}, { id: 'acme', version: '1.0.0' });
    expect(store.setGrant.mock.calls).toEqual([['acme', '1.0.0', ['net'], true], ['acme', '1.0.0', [], false]]);
    expect(store.refreshCatalog).toHaveBeenCalledTimes(2);
  });

  it('agent tab: blank ids return an empty snapshot without acknowledging', async() => {
    const ipc = new FakeIpc();
    const tabs = { acknowledgeReady: vi.fn(), snapshot: vi.fn(() => ({ messages: [1] })) };
    new AgentTabContractIpcController(ipc, tabs).register();
    expect(await ipc.invoke('agent-tab:ready', {}, { contractId: ' ', threadId: 't' })).toEqual({ messages: [] });
    expect(tabs.acknowledgeReady).not.toHaveBeenCalled();
    expect(await ipc.invoke('agent-tab:ready', {}, { contractId: ' c ', threadId: 't' })).toEqual({ messages: [1] });
    expect(tabs.acknowledgeReady).toHaveBeenCalledWith('c', 't');
  });

  it('model defaults: removes stale handlers first and returns fresh state after set', async() => {
    const ipc = new FakeIpc();
    const defaults = { state: vi.fn(() => 'state'), set: vi.fn(async() => undefined), reset: vi.fn(async() => undefined), broadcast: vi.fn() };
    new ModelDefaultsIpcController(ipc, defaults).register();
    expect(ipc.removed).toEqual(['model-defaults:get', 'model-defaults:set', 'model-defaults:reset']);
    expect(await ipc.invoke('model-defaults:set', {}, null)).toBe('state');
    expect(defaults.set).toHaveBeenCalledWith({});
    expect(defaults.broadcast).toHaveBeenCalledWith('model-defaults:changed', 'state');
    expect(await ipc.invoke('model-defaults:reset', {})).toBe('state');
    expect(defaults.broadcast).toHaveBeenCalledTimes(2);
  });

  it('model defaults: reads persisted settings only after the database starts', async() => {
    const ipc = new FakeIpc();
    let ready!: () => void;
    const startup = new Promise<void>(resolve => { ready = resolve; });
    const state = vi.fn(() => ({ defaults: { chat: { kind: 'agent', agentId: 'account-manager' } } }));
    new ModelDefaultsIpcController(ipc, {
      state, set: vi.fn(), reset: vi.fn(), whenReady: () => startup,
    }).register();

    const pending = ipc.invoke('model-defaults:get', {});
    await Promise.resolve();
    expect(state).not.toHaveBeenCalled();
    ready();
    expect(await pending).toEqual({ defaults: { chat: { kind: 'agent', agentId: 'account-manager' } } });
  });

  it('support session: missing session throws session_not_found (404)', async() => {
    const ipc = new FakeIpc();
    const cloudRequest = vi.fn(async() => ({ ok: true, json: async() => ({ sessions: [{ id: 'a' }] }) }) as any);
    new SupportSessionIpcController(ipc, new SupportSessionCloudClient(cloudRequest)).register();
    expect(await ipc.invoke('support-session:get', {}, 'a')).toEqual({ session: { id: 'a' } });
    await expect(ipc.invoke('support-session:get', {}, 'b')).rejects.toMatchObject({ code: 'session_not_found', status: 404 });
  });

  it('support session: cloud errors carry code and status; end posts the reason', async() => {
    const ipc = new FakeIpc();
    const cloudRequest = vi.fn(async() => ({ ok: false, status: 403, json: async() => ({ error: 'forbidden' }) }) as any);
    const supportLog = vi.fn();
    new SupportSessionIpcController(ipc, new SupportSessionCloudClient(cloudRequest), supportLog).register();
    await expect(ipc.invoke('support-session:end', {}, 'a b')).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    expect(cloudRequest).toHaveBeenCalledWith('POST', '/super-admin/support/sessions/a%20b/end', expect.objectContaining({ body: JSON.stringify({ reason: 'resolved' }) }));
    expect(supportLog).toHaveBeenCalledWith('[support-session] request failed', { channel: 'support-session:end', code: 'forbidden', status: 403 });
  });

  it('conversation messages: store failures return success:false with safe defaults', async() => {
    const ipc = new FakeIpc();
    const store = { appendMany: vi.fn(async() => undefined), list: vi.fn(async() => { throw new Error('db down') }), count: vi.fn(async() => { throw new Error('db down') }) };
    new ConversationMessagesIpcController(ipc, store, log).register();
    expect(await ipc.invoke('conversation-messages:append', {}, { id: 1 })).toEqual({ success: true });
    expect(store.appendMany).toHaveBeenCalledWith([{ id: 1 }]);
    expect(await ipc.invoke('conversation-messages:list', {}, 'c')).toMatchObject({ success: false, data: [] });
    expect(await ipc.invoke('conversation-messages:count', {}, 'c')).toMatchObject({ success: false, data: 0 });
  });

  it('tabs: change broadcast skips browser-session guests', () => {
    const ipc = new FakeIpc();
    let onChange: (tabs: any[]) => void = () => undefined;
    const registry = { list: vi.fn(), getActiveAssetId: vi.fn(), open: vi.fn(), close: vi.fn(), setActive: vi.fn(), onChange: vi.fn((fn) => { onChange = fn }) };
    const browserSession = {} as any;
    const app = { session: {} } as any;
    const guest = { session: browserSession } as any;
    const send = vi.fn();
    new TabsIpcController(ipc, registry, { allWebContents: () => [app, guest], browserSession: () => browserSession, send }).register();
    onChange([{ assetId: 'x' }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(app, 'tabs:change', [{ assetId: 'x' }]);
    ipc.invoke('tabs:open', {}, { assetId: 'a', url: 'https://x', title: 'X' });
    expect(registry.open).toHaveBeenCalledWith({ assetId: 'a', url: 'https://x', title: 'X', origin: 'user' });
  });

  it('rejects Workflow edits from a subframe before reaching settings or routing', async() => {
    const ipc = new FakeIpc();
    const router = { onStatusChange: vi.fn(), getEditableState: vi.fn() } as any;
    new ModelRoutingIpcController(ipc, { router, recommendedState: vi.fn(), listAgents: vi.fn(), onIntegrationValueChange: vi.fn(), broadcast: vi.fn() }).register();
    const mainFrame = {};
    await expect(ipc.invoke('chat-workflow:save', { sender: { mainFrame }, senderFrame: {} }, { threadId: 'chat-one' })).rejects.toThrow('Untrusted Workflow caller');
    expect(router.getEditableState).not.toHaveBeenCalled();
  });

  it('model routing: invalid reset target is refused before touching the router', async() => {
    const ipc = new FakeIpc();
    const router = { getEditableState: vi.fn(async() => ({})), providerInfo: vi.fn(async() => []), catalogReport: vi.fn(async() => ({})), set: vi.fn(), replaceWorkerBinding: vi.fn(), reset: vi.fn(), refreshCatalog: vi.fn(), onStatusChange: vi.fn() };
    new ModelRoutingIpcController(ipc, { router, recommendedState: () => ({}), listAgents: async() => [{ name: 'A', enabled: true, model_choice: { mode: 'class', class: 'Fast' } }], onIntegrationValueChange: vi.fn(), broadcast: vi.fn() }).register();
    await expect(ipc.invoke('model-routing:reset', {}, { section: 'bogus' })).rejects.toThrow('Invalid model routing reset target');
    expect(router.reset).not.toHaveBeenCalled();
  });

  it('model routing: a cold settings page waits for saved choices and its catalog', async() => {
    const ipc = new FakeIpc();
    let markReady!: () => void;
    const startup = new Promise<void>(resolve => { markReady = resolve; });
    const saved = { classes: { coding: [{ provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' }] } };
    const router = { getEditableState: vi.fn(async() => saved), providerInfo: vi.fn(async() => []), catalogReport: vi.fn(async() => ({})), set: vi.fn(), replaceWorkerBinding: vi.fn(), reset: vi.fn(), refreshCatalog: vi.fn(), onStatusChange: vi.fn() };
    new ModelRoutingIpcController(ipc, { router, whenReady: () => startup, recommendedState: vi.fn(), listAgents: async() => [], onIntegrationValueChange: vi.fn(), broadcast: vi.fn() }).register();

    const firstPaint = ipc.invoke('model-routing:get', {});
    await Promise.resolve();
    expect(router.getEditableState).not.toHaveBeenCalled();
    expect(router.providerInfo).not.toHaveBeenCalled();
    markReady();
    await expect(firstPaint).resolves.toMatchObject(saved);
  });

  it('model routing: edits and refreshes during startup wait for saved settings', async() => {
    const ipc = new FakeIpc();
    let markReady!: () => void;
    const startup = new Promise<void>(resolve => { markReady = resolve; });
    const router = { getEditableState: vi.fn(async() => ({})), providerInfo: vi.fn(async() => []), catalogReport: vi.fn(async() => ({})), set: vi.fn(), replaceWorkerBinding: vi.fn(), reset: vi.fn(), refreshCatalog: vi.fn(), onStatusChange: vi.fn() };
    new ModelRoutingIpcController(ipc, { router, whenReady: () => startup, recommendedState: vi.fn(), listAgents: async() => [], onIntegrationValueChange: vi.fn(), broadcast: vi.fn() }).register();

    const patch = { neverUse: [] };
    const edit = ipc.invoke('model-routing:set', {}, patch);
    const refresh = ipc.invoke('model-routing:refresh', {});
    const reset = ipc.invoke('model-routing:reset', {}, { section: 'classes', class: 'coding' });
    await Promise.resolve();
    expect(router.set).not.toHaveBeenCalled();
    expect(router.refreshCatalog).not.toHaveBeenCalled();
    expect(router.reset).not.toHaveBeenCalled();
    markReady();
    await Promise.all([edit, refresh, reset]);
    expect(router.set).toHaveBeenCalledWith(patch);
    expect(router.refreshCatalog).toHaveBeenCalledOnce();
    expect(router.reset).toHaveBeenCalledWith({ section: 'classes', class: 'coding' });
  });

  it('chat heartbeat: register requires a thread id; set reports unregistered threads', async() => {
    const ipc = new FakeIpc();
    const service = { register: vi.fn(async() => 'on'), configure: vi.fn(async() => null), updateBusy: vi.fn(), unregisterFromUi: vi.fn() };
    new ChatHeartbeatIpcController(ipc, () => service as any, async() => ({ channel: 'sulla-desktop' })).register();
    expect(await ipc.invoke('chat-heartbeat:register', {}, { threadId: '  ' })).toEqual({ success: false, error: 'threadId is required' });
    expect(await ipc.invoke('chat-heartbeat:set', { sender: {} }, { threadId: 't', config: {} })).toEqual({ success: false, error: 'chat heartbeat is not registered' });
    expect(ipc.invoke('chat-heartbeat:unregister', { sender: {} }, { threadId: ' t ', viewId: 'view' })).toEqual({ success: true });
    expect(service.configure).not.toHaveBeenCalled();
  });

  // Story: a heartbeat runs 6 h by default and can never run longer than 24 h, whoever sets it
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: the chat UI passing a stale or forged contract, expiry or stop reason past main's cap
  it('chat heartbeat: set from the chat UI passes only interval and message to main', async() => {
    const ipc = new FakeIpc();
    const service = {
      subscribe: vi.fn(() => () => undefined), read: vi.fn(async() => null), configure: vi.fn(async() => null),
    };
    new ChatHeartbeatIpcController(ipc, () => service as any, async() => ({ channel: 'sulla-desktop' })).register();
    const sender = { once: vi.fn(), isDestroyed: () => false, send: vi.fn() };
    expect(await ipc.invoke('chat-heartbeat:register', { sender }, { threadId: 't', viewId: 'v' })).toMatchObject({ success: true });
    await ipc.invoke('chat-heartbeat:set', { sender }, { threadId: 't', config: {
      intervalMinutes: 10, message: 'Check in.', contract: { done: 'x', maxMinutes: 10_000 },
      expiresAt: Date.now() + 100 * 3_600_000, startedAt: 1, stopReason: 'expired', setBy: 'agent',
    } });
    expect(service.configure).toHaveBeenCalledOnce();
    expect((service.configure.mock.calls[0] as unknown[])[1]).toEqual({ intervalMinutes: 10, message: 'Check in.', setBy: 'human' });
  });

  // Story: Jonathon can see every running heartbeat in Live Agents and turn one off with one click
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: Turn off hitting the wrong thread or a silent failure, or the list not refreshing on change
  it('heartbeat admin: lists, turns off with the Live Agents reason, and broadcasts changes', async() => {
    const ipc = new FakeIpc();
    let changed: (() => void) | undefined;
    const port = {
      listActive: vi.fn(async() => [{ threadId: 't1' }] as any),
      turnOff: vi.fn(async() => undefined),
      onChange: vi.fn((listener: () => void) => { changed = listener; return () => undefined }),
    };
    const broadcast = vi.fn();
    new HeartbeatAdminIpcController(ipc, () => port, broadcast).register();
    expect(await ipc.invoke('heartbeats-admin:list', {})).toEqual({ success: true, heartbeats: [{ threadId: 't1' }] });
    expect(await ipc.invoke('heartbeats-admin:turn-off', {}, { threadId: ' t1 ' })).toEqual({ success: true });
    expect(port.turnOff).toHaveBeenCalledWith('t1', 'turned_off_live_agents');
    expect(await ipc.invoke('heartbeats-admin:turn-off', {}, { threadId: '  ' })).toEqual({ success: false, error: 'threadId is required' });
    port.turnOff.mockRejectedValueOnce(new Error('storage offline'));
    expect(await ipc.invoke('heartbeats-admin:turn-off', {}, { threadId: 't1' })).toMatchObject({ success: false, error: expect.stringContaining('storage offline') });
    changed?.();
    expect(broadcast).toHaveBeenCalledWith('heartbeats-admin:changed');
  });

  it('chat artifacts: get-by-id hides deleted histories', async() => {
    const ipc = new FakeIpc();
    new ChatArtifactsIpcController(ipc, { service: () => ({}) as any, readGuard: guard as any, getArtifactById: async() => ({ threadId: 't' }), getHistoryByThread: async() => ({ status: 'deleted' }) }).register();
    expect(await ipc.invoke('chat-artifacts:get-by-id', {}, { artifactId: ' a ' })).toEqual({ threadId: 't', artifact: { threadId: 't' }, history: null });
  });

  it('bookmarks: refuses calls from non-app frames (permissions)', async() => {
    const ipc = new FakeIpc();
    const bookmarks = { list: vi.fn(async() => []) } as any;
    new BookmarksIpcController(ipc, { bookmarks, configureArtifactSync: vi.fn(), listDockerLinks: vi.fn(), isAppWindow: () => true }).register();
    const mainFrame = { url: 'https://evil.example' };
    await expect(ipc.invoke('bookmarks:list', { sender: { mainFrame }, senderFrame: mainFrame })).rejects.toThrow('Only the Desktop application');
    expect(bookmarks.list).not.toHaveBeenCalled();
    const appFrame = { url: 'app://index.html' };
    expect(await ipc.invoke('bookmarks:list', { sender: { mainFrame: appFrame }, senderFrame: appFrame })).toEqual([]);
  });

  // Story: Jonathon can reorder pinned start-page pills and is blocked from pinning folders over IPC so that bookmark ordering stays valid and app-only
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A6, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: bookmarks:reorder-pinned accepting non-arrays or untrusted frames, or bookmarks:create allowing folders to be pinned
  it('bookmarks: validates reorder-pinned and rejects pinning folders over IPC', async() => {
    const ipc = new FakeIpc();
    const bookmarks = {
      list:          vi.fn(async() => []),
      create:        vi.fn(async(input: unknown) => input),
      update:        vi.fn(async() => null),
      remove:        vi.fn(async() => true),
      move:          vi.fn(async() => undefined),
      reorderPinned: vi.fn(async() => undefined),
    };
    new BookmarksIpcController(ipc, { bookmarks, configureArtifactSync: vi.fn(), listDockerLinks: vi.fn(), isAppWindow: () => true }).register();
    const appFrame = { url: 'app://index.html' };
    const appEvent = { sender: { mainFrame: appFrame }, senderFrame: appFrame };
    const evilFrame = { url: 'https://evil.example' };
    const evilEvent = { sender: { mainFrame: evilFrame }, senderFrame: evilFrame };

    await expect(ipc.invoke('bookmarks:reorder-pinned', evilEvent, ['bm_1'])).rejects.toThrow('Only the Desktop application');
    await expect(ipc.invoke('bookmarks:reorder-pinned', appEvent, 'not-an-array')).rejects.toThrow('Pinned bookmark ids must be an array.');
    await ipc.invoke('bookmarks:reorder-pinned', appEvent, ['bm_2', 'bm_1']);
    expect(bookmarks.reorderPinned).toHaveBeenCalledExactlyOnceWith(['bm_2', 'bm_1']);

    await expect(ipc.invoke('bookmarks:create', appEvent, { kind: 'folder', title: 'Pinned Folder', pinned: true })).rejects.toThrow('Folders cannot be pinned');
    await expect(ipc.invoke('bookmarks:create', appEvent, { kind: 'folder', title: 'Pinned Folder', pinnedPosition: 1 })).rejects.toThrow('Folders cannot be pinned');
    expect(bookmarks.create).not.toHaveBeenCalled();
  });

  // Story: Jonathon can click a button in a Sulla Files HTML dashboard to open a chat prompt while untrusted frames are rejected
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: DashboardPromptBridgeIpc allowing untrusted callers or failing to forward gesture-authorized prompts to the owner window
  it('dashboard prompt bridge: rejects untrusted frames and forwards gesture-authorized prompts to the owner window', async() => {
    let now = 10_000;
    const ipc = new FakeIpc();
    const bridgeGuard = new DashboardPromptBridgeGuard(() => now, () => false);
    const sendToOwner = vi.fn();
    const owner = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } } as any;
    const listeners = new Map<string, (...args: any[]) => void>();
    const appFrame = { url: 'app://./agent.html' };
    const sender = {
      mainFrame: appFrame,
      on:        (event: string, listener: (...args: any[]) => void) => { listeners.set(event, listener); },
      once:      vi.fn(),
    } as any;

    new DashboardPromptBridgeIpc(ipc, bridgeGuard, {
      isAppWindow:        () => true,
      resolveOwnerWindow: () => owner,
      attachWebContents:  attach => attach(sender),
      sendToOwner,
    }).register();

    const evilFrame = { url: 'https://evil.example' };
    expect(await ipc.invoke('dashboard-action:send-prompt', { sender: { mainFrame: evilFrame }, senderFrame: evilFrame }, { action: 'send-prompt', prompt: 'hi' })).toEqual({ ok: false, reason: 'untrusted-sender' });

    await ipc.invoke('dashboard-action:mark-ready', { sender, senderFrame: appFrame });
    now += 50;
    listeners.get('input-event')?.({}, { type: 'mouseUp' });
    now += 20;

    expect(await ipc.invoke('dashboard-action:send-prompt', { sender, senderFrame: appFrame }, { action: 'send-prompt', prompt: 'Summarize revenue', mode: 'prefill' })).toEqual({ ok: true });
    expect(sendToOwner).toHaveBeenCalledExactlyOnceWith(owner, 'internal-tab-view:open-workspace-tab', {
      mode:              'chat',
      initialPrompt:     'Summarize revenue',
      initialPromptMode: 'prefill',
    });
  });

  it('message bus: subscriptions are per controller and sends are not echoed to the sender', async() => {
    const ipc = new FakeIpc();
    const bus = new IpcMessageBus();
    const mainHandler = vi.fn();
    bus.onMessage('ch', mainHandler);
    const send = vi.fn();
    const wcs = [{ id: 1 }, { id: 2 }];
    new MessageBusIpcController(ipc, { bus: () => bus, allWebContents: () => wcs, send, log: vi.fn() }).register();
    const sender = (id: number) => ({ sender: { id, once: vi.fn() } });
    ipc.invoke('message-bus:connect', sender(1), 'ch');
    ipc.invoke('message-bus:connect', sender(2), 'ch');

    const rendererMessage = { type: 'x', id: 'renderer-event', timestamp: 1, data: null };
    ipc.listeners.get('message-bus:send')!(sender(1), 'ch', rendererMessage);
    expect(mainHandler).toHaveBeenCalledExactlyOnceWith(rendererMessage);
    expect(send.mock.calls).toEqual([[wcs[1], 'message-bus:message', 'ch', rendererMessage]]);

    mainHandler.mockClear();
    send.mockClear();
    await bus.send('ch', 'raw');
    expect(mainHandler).toHaveBeenCalledExactlyOnceWith({
      type: 'message', data: 'raw', channel: 'ch', id: expect.any(String), timestamp: expect.any(Number),
    });
    const envelope = mainHandler.mock.calls[0][0];
    expect(send.mock.calls).toEqual(wcs.map(wc => [wc, 'message-bus:message', 'ch', envelope]));
  });

  it('usage: falls back to the default profile when no contractor is signed in', async() => {
    const ipc = new FakeIpc();
    const summary = vi.fn(async() => 'ok');
    const agentThreadSummary = vi.fn(async() => ({
      threadId: 'agent-thread', provider: null, turns: 0, inputTokens: 0, freshInputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      estimatedCostUsd: 0, cacheHitRate: 0, newSessions: 0, resumedSessions: 0,
    }));
    new UsageIpcController(ipc, { summary, agentThreadSummary, activeContractorId: async() => { throw new Error('offline') } }).register();
    expect(await ipc.invoke('usage:summary', {}, { hours: 24 })).toBe('ok');
    expect(summary).toHaveBeenCalledWith(24, 'default');
  });

  it('usage: resolves one agent-thread summary through its injected lookup', async() => {
    const ipc = new FakeIpc();
    const summary = {
      threadId: 'agent-thread', provider: null, turns: 0, inputTokens: 0, freshInputTokens: 0,
      cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0,
      estimatedCostUsd: 0, cacheHitRate: 0, newSessions: 0, resumedSessions: 0,
    };
    const agentThreadSummary = vi.fn(async() => summary);
    new UsageIpcController(ipc, { summary: vi.fn(), agentThreadSummary, activeContractorId: vi.fn() }).register();
    expect(await ipc.invoke('usage:agent-thread-summary', {}, 'agent-thread')).toBe(summary);
    expect(agentThreadSummary).toHaveBeenCalledExactlyOnceWith('agent-thread');
  });

  it('bundles: recipes publish by extensionId; install errors return { error }', async() => {
    const ipc = new FakeIpc();
    const marketplace = { install: vi.fn(async() => { throw new Error('boom') }), publish: vi.fn(async() => 'published') };
    new SullaBundleIpcController(ipc, marketplace, log).register();
    expect(await ipc.invoke('bundles-install-from-marketplace', {}, 'tpl')).toEqual({ error: 'boom' });
    expect(await ipc.invoke('bundles-publish', {}, { kind: 'recipe', extensionId: 'r1', slug: 'ignored' })).toBe('published');
    expect(marketplace.publish).toHaveBeenCalledWith({ kind: 'recipe', slug: 'r1', overrides: undefined });
  });

  it('patch revert: refuses to write when the file no longer has the new text (irreversible side effect)', async() => {
    const ipc = new FakeIpc();
    const files = { readFile: vi.fn(async() => 'changed again'), writeFile: vi.fn() };
    new SullaPatchIpcController(ipc, files, log).register();
    expect(await ipc.invoke('patch:revert', {}, { op: 'edit', path: '/f', oldString: 'a', newString: 'b' })).toMatchObject({ ok: false });
    expect(files.writeFile).not.toHaveBeenCalled();
    files.readFile.mockResolvedValueOnce('x b b');
    expect(await ipc.invoke('patch:revert', {}, { op: 'edit', path: '/f', oldString: 'a', newString: 'b' })).toEqual({ ok: true });
    expect(files.writeFile).toHaveBeenCalledWith('/f', 'x a b', 'utf-8');
  });

  it('extension permissions: lists and grants a contribution-only theme through the existing permission IPC', async() => {
    // risk: permissions — the real permission list/set route must expose themes and persist through the availability grant alias.
    const extensionId = 'function:theme-only';
    (FunctionDefinitionModel.list as any).mockResolvedValue([{
      slug: 'theme-only', name: 'Theme only', description: '', version: '1.0.0',
      marketplace_author: null, source_kind: 'user', manifest: { hooks: ['theme_contributions'] },
    }]);
    (IntegrationDefinitionModel.list as any).mockResolvedValue([]);
    (SullaSettingsModel.get as any).mockImplementation(async(key: string) => {
      if (key === 'extensionHookGrants') return { [extensionId]: { on_theme_availability_changed: true } };
      if (key === 'extensionHiddenRailItems') return [];
      return {};
    });
    (setExtensionHookGrant as any).mockResolvedValue(undefined);
    (revokeAllExtensionHookGrants as any).mockResolvedValue(undefined);

    const ipc = new FakeIpc();
    new ExtensionUiIpcController(ipc, {
      readGuard: guard as any,
      onHookAudit: vi.fn(async() => undefined),
      broadcast: vi.fn(),
    }).register();
    const rows = await ipc.invoke('extension-permissions:list', {});

    expect(rows).toEqual([expect.objectContaining({
      extensionId,
      hooks: ['theme_contributions'],
      grants: expect.objectContaining({
        on_theme_availability_changed: true,
        theme_contributions: true,
      }),
    })]);
    await ipc.invoke('extension-permissions:set-hook', {}, { extensionId, hook: 'theme_contributions', granted: true });
    expect(setExtensionHookGrant).toHaveBeenCalledWith(extensionId, 'theme_contributions', true);
    await expect(ipc.invoke('extension-permissions:set-hook', {}, { extensionId, hook: 'not_a_hook', granted: true })).rejects.toThrow('Unknown extension hook: not_a_hook');
    await ipc.invoke('extension-permissions:revoke-all', {}, extensionId);
    expect(revokeAllExtensionHookGrants).toHaveBeenCalledWith(extensionId);
  });
});
