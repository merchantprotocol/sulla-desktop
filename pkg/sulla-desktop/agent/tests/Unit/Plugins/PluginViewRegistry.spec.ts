/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => {
  const handle = vi.fn();
  const browserSession = {};

  return { browserSession, handle, ipcMain: { handle } };
});

vi.mock('electron', () => ({
  default: {
    session: { fromPartition: () => electronMocks.browserSession },
    ipcMain: electronMocks.ipcMain,
  },
  session: { fromPartition: () => electronMocks.browserSession },
  ipcMain: electronMocks.ipcMain,
}));

import { isIpcAllowed } from '@pkg/main/ipcGuestGuard';
import {
  PLUGIN_BRIDGE_CHANNELS, PLUGIN_BRIDGE_LIMITS, PLUGIN_BRIDGE_REVOKED_TOPIC,
  type PluginBridgeResponse, type PluginBridgeTopic,
} from '@pkg/shared/plugins/PluginBridgeProtocol';
import { PluginPartition } from '@pkg/main/plugins/PluginPartition';
import { PluginViewRegistry, PLUGIN_VIEW_STATUS_CHANNEL, type PluginGuestContents, type PluginHostContents, type PluginViewSessions, type PluginViewScheduler } from '@pkg/main/plugins/PluginViewRegistry';
import { PluginLifecycleService } from '@pkg/main/plugins/PluginLifecycleService';
import type { PluginBridgeCall, PluginBridgeHandler, PluginBridgeView } from '@pkg/main/plugins/PluginBridgeHandler';
import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';
import { PluginBridgeHarness, PLUGIN_ID as BRIDGE_PLUGIN_ID } from './PluginBridgeHarness';

const PLUGIN_ID = 'com.sulla.test-plugin';

function failedResponse(responses: PluginBridgeResponse[], id: string): Extract<PluginBridgeResponse, { ok: false }> {
  const response = responses.find(item => item.id === id);
  if (!response || response.ok) throw new Error(`Expected failed response ${ id }`);
  return response;
}

type Listener = (...args: any[]) => void;
type SentMessage = { channel: string; payload: any };

class FakeGuestIpc {
  private readonly listeners = new Map<string, Set<Listener>>();

  on(channel: string, listener: Listener): unknown {
    const listeners = this.listeners.get(channel) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(channel, listeners);

    return this;
  }

  removeListener(channel: string, listener: Listener): unknown {
    this.listeners.get(channel)?.delete(listener);

    return this;
  }

  emit(channel: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(channel) ?? []) listener(...args);
  }
}

class FakeGuest implements PluginGuestContents {
  readonly mainFrame = {};
  readonly ipc = new FakeGuestIpc();
  readonly sent: SentMessage[] = [];
  killed = false;
  destroyed = false;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(readonly session: unknown, readonly hostWebContents: unknown, private readonly type = 'webview') {}

  get id(): number { return 41 }
  getType(): string { return this.type }
  isDestroyed(): boolean { return this.destroyed }
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }
  forcefullyCrashRenderer(): void { this.killed = true }

  on(event: string, listener: Listener): unknown {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);

    return this;
  }

  removeListener(event: string, listener: Listener): unknown {
    this.listeners.get(event)?.delete(listener);

    return this;
  }

  emit(event: string, ...args: unknown[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  request(payload: unknown): void {
    this.ipc.emit(PLUGIN_BRIDGE_CHANNELS.request, { sender: this, senderFrame: this.mainFrame }, payload);
  }

  responses(): PluginBridgeResponse[] {
    return this.sent
      .filter(message => message.channel === PLUGIN_BRIDGE_CHANNELS.response)
      .map(message => message.payload as PluginBridgeResponse);
  }
}

class FakeHost implements PluginHostContents {
  readonly sent: SentMessage[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  destroyed = false;

  isDestroyed(): boolean { return this.destroyed }
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }

  once(event: 'destroyed', listener: Listener): unknown {
    const listeners = this.listeners.get(event) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(event, listeners);

    return this;
  }

  removeListener(event: 'destroyed', listener: Listener): unknown {
    this.listeners.get(event)?.delete(listener);

    return this;
  }

  statuses(): Array<{ viewId: string; pluginId: string; status: string }> {
    return this.sent
      .filter(message => message.channel === PLUGIN_VIEW_STATUS_CHANNEL)
      .map(message => message.payload as { viewId: string; pluginId: string; status: string });
  }
}

class FakeSessions implements PluginViewSessions {
  private readonly pluginIds = new Map<unknown, string>();

  createPluginSession(pluginId = PLUGIN_ID): unknown {
    const session = { partition: PluginPartition.forPlugin(pluginId) };
    const resolved = PluginPartition.pluginIdOf(session.partition);
    if (resolved) this.pluginIds.set(session, resolved);

    return session;
  }

  createOrdinarySession(): unknown { return { partition: 'persist:default' } }
  pluginIdForSession(session: unknown): string | null { return this.pluginIds.get(session) ?? null }
}

class FakeScheduler implements PluginViewScheduler {
  private time = 0;
  private nextId = 0;
  private readonly timers = new Map<number, { due: number; callback: () => void }>();

  now(): number { return this.time }
  setTimeout(callback: () => void, ms: number): unknown {
    const id = ++this.nextId;
    this.timers.set(id, { due: this.time + ms, callback });

    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number) }

  advanceBy(ms: number): void {
    this.time += ms;
    for (const [id, timer] of [...this.timers]) {
      if (timer.due > this.time) continue;
      this.timers.delete(id);
      timer.callback();
    }
  }
}

class FakeHandler implements PluginBridgeHandler {
  readonly calls: PluginBridgeCall[] = [];
  readonly permissionChecks: Array<{ view: PluginBridgeView; topic: PluginBridgeTopic }> = [];
  readonly grants = new Map<PluginBridgeTopic, boolean>();

  handle(call: PluginBridgeCall): unknown {
    this.calls.push(call);

    return { method: call.method };
  }

  isTopicGranted(view: PluginBridgeView, topic: PluginBridgeTopic): boolean {
    this.permissionChecks.push({ view, topic });

    return this.grants.get(topic) ?? true;
  }
}

class RegistryHarness {
  readonly sessions = new FakeSessions();
  readonly handler = new FakeHandler();
  readonly scheduler = new FakeScheduler();
  readonly host = new FakeHost();
  readonly registry = new PluginViewRegistry(this.sessions, this.handler, this.scheduler, { warn: () => undefined }, { current: () => ({ activeVersion: '1.0.0', permissionHash: 'sha256:fixture' }) });

  guest(host: FakeHost = this.host, session: unknown = this.sessions.createPluginSession()): FakeGuest {
    return new FakeGuest(session, host);
  }

  bind(viewId: string, guest: FakeGuest, options: { pluginId?: string; slot?: PluginSlot; threadId?: string; host?: FakeHost } = {}) {
    return this.registry.bind({
      viewId,
      pluginId: options.pluginId ?? PLUGIN_ID,
      slot: options.slot ?? 'chat_side_panel',
      threadId: options.threadId ?? 'thread-1',
      activeVersion: '1.0.0',
      permissionHash: 'sha256:fixture',
      guest,
      host: options.host ?? this.host,
    });
  }

  async settle(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
  }
}

describe('PluginViewRegistry', () => {
  beforeEach(() => electronMocks.handle.mockClear());

  // risk: permissions — only a guest from the matching plugin partition, embedded by this host, binds once.
  it('rejects a non-plugin session, mismatched plugin, wrong host, and duplicate view or guest binding', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();

    expect(() => harness.bind('wrong-plugin', guest, { pluginId: 'com.sulla.other-plugin' })).toThrow(/does not belong/);
    expect(() => harness.bind('wrong-host', guest, { host: new FakeHost() })).toThrow(/not embedded/);
    expect(() => harness.bind('ordinary-session', harness.guest(harness.host, harness.sessions.createOrdinarySession()))).toThrow(/does not belong/);

    harness.bind('bound-view', guest);
    expect(() => harness.bind('bound-view', harness.guest())).toThrow(/already bound/);
    expect(() => harness.bind('second-view', guest)).toThrow(/already bound/);
  });

  // risk: permissions — only a chat side panel receives a chat thread; settings/sidebar views receive none.
  it('enforces slot-specific thread bindings', () => {
    const harness = new RegistryHarness();

    expect(() => harness.bind('panel-without-thread', harness.guest(), { threadId: '' })).toThrow(/threadId does not match/);
    expect(() => harness.bind('settings-with-thread', harness.guest(), { slot: 'settings_page', threadId: 'thread-1' })).toThrow(/threadId does not match/);
    expect(() => harness.bind('sidebar-with-thread', harness.guest(), { slot: 'sidebar_entry', threadId: 'thread-1' })).toThrow(/threadId does not match/);
    expect(harness.bind('settings-global', harness.guest(), { slot: 'settings_page', threadId: '' }).threadId).toBe('');
    expect(harness.bind('sidebar-global', harness.guest(), { slot: 'sidebar_entry', threadId: '' }).threadId).toBe('');
  });

  // risk: permissions — a global plugin view cannot subscribe to chat-only data or bypass bridge payload validation.
  it('returns unavailable for chat subscriptions without a bound thread and rejects malformed params', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('settings-view', guest, { slot: 'settings_page', threadId: '' });

    guest.request({ id: 'sub-1', method: 'bridge.subscribe', params: { topic: 'chat.agents' } });
    guest.request({ id: 'bad-1', method: 'chat.agents.list', params: [] });

    expect(failedResponse(guest.responses(), 'sub-1').error.code).toBe('unavailable');
    expect(failedResponse(guest.responses(), 'bad-1').error.code).toBe('invalid_params');
    expect(harness.registry.subscriptions('settings-view')).toEqual([]);
    expect(harness.handler.calls).toEqual([]);
  });

  // risk: permissions — topics without an active grant cannot be subscribed to.
  it('denies a chat topic subscription when the permission resolver refuses it', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.handler.grants.set('chat.agents', false);
    harness.bind('denied-view', guest);

    guest.request({ id: 'sub-denied', method: 'bridge.subscribe', params: { topic: 'chat.agents' } });

    expect(failedResponse(guest.responses(), 'sub-denied').error.code).toBe('permission_denied');
    expect(harness.registry.subscriptions('denied-view')).toEqual([]);
  });

  // risk: permissions — revocation ends delivery and tells the plugin SDK that the topic was revoked.
  it('drops a revoked subscription and emits bridge.revoked', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('revoked-view', guest);
    guest.request({ id: 'sub-allowed', method: 'bridge.subscribe', params: { topic: 'chat.agents' } });

    expect(harness.registry.subscriptions('revoked-view')).toEqual(['chat.agents']);
    harness.registry.revokeTopic(PLUGIN_ID, 'chat.agents');

    expect(harness.registry.subscriptions('revoked-view')).toEqual([]);
    expect(harness.registry.pushEvent('revoked-view', 'chat.agents', { agents: [] })).toBe(false);
    const events = guest.sent
      .filter(message => message.channel === PLUGIN_BRIDGE_CHANNELS.event)
      .map(message => message.payload);
    expect(events).toEqual([{ topic: PLUGIN_BRIDGE_REVOKED_TOPIC, data: { topic: 'chat.agents' } }]);
  });

  // risk: permissions — revoking an effective grant immediately invalidates existing main-side bindings.
  it('kills an old binding before a request can use a revoked grant', async() => {
    const plugin = new PluginBridgeHarness();
    let registry: PluginViewRegistry | undefined;
    try {
      await plugin.install(['chat.agents.read', 'chat.results.read']);
      const binding = plugin.permissions.current(BRIDGE_PLUGIN_ID)!;
      const sessions = new FakeSessions();
      const host = new FakeHost();
      const guest = new FakeGuest(sessions.createPluginSession(BRIDGE_PLUGIN_ID), host);
      const handler = new FakeHandler();
      registry = new PluginViewRegistry(sessions, handler, new FakeScheduler(), { warn: () => undefined }, plugin.permissions);
      registry.bind({ viewId: 'revoked-binding', pluginId: BRIDGE_PLUGIN_ID, slot: 'chat_side_panel', threadId: 'thread-a', ...binding, guest, host });
      await plugin.permissions.revoke(BRIDGE_PLUGIN_ID, 'chat.agents.read');
      expect(plugin.permissions.current(BRIDGE_PLUGIN_ID)?.permissionHash).not.toBe(binding.permissionHash);
      guest.request({ id: 'stale', method: 'chat.agents.list', params: {} });
      await Promise.resolve();
      await Promise.resolve();
      expect(handler.calls).toEqual([]);
      expect(guest.killed).toBe(true);
    } finally {
      registry?.closePlugin(BRIDGE_PLUGIN_ID);
      plugin.cleanup();
    }
  });

  // risk: permissions — an update closes the old guest and rejects any bind carrying its old version fingerprint.
  it('closes old views and refuses their version-stale bindings after update', async() => {
    const plugin = new PluginBridgeHarness();
    let registry: PluginViewRegistry | undefined;
    try {
      await plugin.install(['chat.agents.read']);
      const oldBinding = plugin.permissions.current(BRIDGE_PLUGIN_ID)!;
      const sessions = new FakeSessions();
      const host = new FakeHost();
      const guest = new FakeGuest(sessions.createPluginSession(BRIDGE_PLUGIN_ID), host);
      const handler = new FakeHandler();
      registry = new PluginViewRegistry(sessions, handler, new FakeScheduler(), { warn: () => undefined }, plugin.permissions);
      registry.bind({ viewId: 'old-version', pluginId: BRIDGE_PLUGIN_ID, slot: 'chat_side_panel', threadId: 'thread-a', ...oldBinding, guest, host });
      const raw = plugin.fixtures.manifest({ version: '2.0.0' });
      const files = plugin.fixtures.files(raw);
      const manifest = plugin.validator.validate(raw, new Set(Object.keys(files)));
      const installer = { preview: async() => { throw new Error('unused') }, install: async(_ticket: string, before?: (id: string) => void) => {
        before?.(BRIDGE_PLUGIN_ID);
        return plugin.store.install({ manifest, sourceDir: plugin.fixtures.writeDir(files), grants: { permHash: plugin.hasher.hash(manifest), permissions: manifest.permissions } });
      } };
      await new PluginLifecycleService(plugin.store, installer, plugin.permissions, registry, { changed: () => undefined }).install('ticket');
      expect(guest.killed).toBe(true);
      expect(plugin.permissions.current(BRIDGE_PLUGIN_ID)?.activeVersion).toBe('2.0.0');
      expect(() => registry!.bind({ viewId: 'stale-rebind', pluginId: BRIDGE_PLUGIN_ID, slot: 'chat_side_panel', threadId: 'thread-a', ...oldBinding, guest: new FakeGuest(guest.session, host), host })).toThrow(/stale/);
      guest.request({ id: 'old-view-request', method: 'chat.agents.list', params: {} });
      await Promise.resolve();
      expect(handler.calls).toEqual([]);
    } finally {
      registry?.closePlugin(BRIDGE_PLUGIN_ID);
      plugin.cleanup();
    }
  });

  // risk: tenant isolation — chat pushes require a source thread and global unfiltered pushes are theme-only.
  it('publishes chat topics only to the bound source thread', async() => {
    const harness = new RegistryHarness();
    const first = harness.guest();
    const second = harness.guest();
    harness.bind('first', first, { threadId: 'thread-a' });
    harness.bind('second', second, { threadId: 'thread-b' });
    for (const topic of ['chat.results', 'host.thread', 'theme']) {
      first.request({ id: `sub-a-${ topic }`, method: 'bridge.subscribe', params: { topic } });
      second.request({ id: `sub-b-${ topic }`, method: 'bridge.subscribe', params: { topic } });
    }
    await harness.settle();

    expect(harness.registry.publish('chat.results', { thread: 'a' })).toBe(0);
    expect(harness.registry.publish('chat.results', { thread: 'a' }, 'thread-a')).toBe(1);
    expect(harness.registry.publish('host.thread', { changed: true })).toBe(0);
    expect(harness.registry.publish('theme', { mode: 'dark' })).toBe(2);
    expect(first.sent.filter(message => message.channel === PLUGIN_BRIDGE_CHANNELS.event).map(message => message.payload.topic)).toEqual(['chat.results', 'theme']);
    expect(second.sent.filter(message => message.channel === PLUGIN_BRIDGE_CHANNELS.event).map(message => message.payload.topic)).toEqual(['theme']);
  });

  // risk: availability — excess bridge calls receive rate_limited without killing a view inside its burst allowance.
  it('rate-limits requests after the per-view burst is exhausted', async() => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('rate-view', guest);

    for (let index = 1; index <= PLUGIN_BRIDGE_LIMITS.burst + 1; index++) {
      guest.request({ id: `request-${ index }`, method: 'host.info', params: {} });
    }
    await harness.settle();

    expect(failedResponse(guest.responses(), `request-${ PLUGIN_BRIDGE_LIMITS.burst + 1 }`).error.code).toBe('rate_limited');
    expect(guest.killed).toBe(false);
    expect(harness.registry.list().map(view => view.viewId)).toEqual(['rate-view']);
  });

  // risk: availability — sustained bridge flooding kills and reports the offending view.
  it('kills and marks a view flooded when arrivals exceed the flood threshold', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('flood-view', guest);

    for (let index = 0; index <= PLUGIN_BRIDGE_LIMITS.floodRequests; index++) {
      guest.request({ id: `flood-${ index }`, method: 'bridge.subscribe', params: { topic: 'theme' } });
    }

    expect(guest.killed).toBe(true);
    expect(harness.registry.list()).toEqual([]);
    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'flood-view', status: 'flooded' });
  });

  // risk: availability — a renderer that stays unresponsive for the full deadline is killed and reported.
  it('kills and marks a view unresponsive after the configured deadline', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('hung-view', guest);
    guest.emit('unresponsive');

    harness.scheduler.advanceBy(PLUGIN_BRIDGE_LIMITS.unresponsiveMs - 1);
    expect(guest.killed).toBe(false);
    harness.scheduler.advanceBy(1);

    expect(guest.killed).toBe(true);
    expect(harness.registry.list()).toEqual([]);
    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'hung-view', status: 'unresponsive' });
  });

  // risk: availability — uncaught guest, preload, and main-frame load errors report once without killing the guest.
  it('marks a plugin view errored once for runtime and load failures', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('errored-view', guest);

    guest.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'sulla-plugin://com.sulla.test-plugin/view.html', true);
    guest.emit('preload-error', {}, 'pluginGuestPreload.js', new Error('preload failed'));
    guest.emit('console-message', {}, { level: 'error', message: 'Uncaught TypeError: broken plugin' });
    guest.emit('console-message', {}, { level: 'error', message: 'Uncaught TypeError: repeated' });

    expect(harness.host.statuses().filter(({ status }) => status === 'errored')).toHaveLength(1);
    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'errored-view', pluginId: PLUGIN_ID, status: 'errored' });
    expect(guest.killed).toBe(false);
    expect(harness.registry.list().map(view => view.viewId)).toEqual(['errored-view']);
  });

  it('reports a main-frame load failure as errored', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('single-error', guest);
    guest.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'sulla-plugin://plugin/view.html', true);

    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'single-error', status: 'errored' });
    expect(guest.killed).toBe(false);
  });

  it('reports a preload failure as errored', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('single-error', guest);
    guest.emit('preload-error', {}, 'pluginGuestPreload.js', new Error('preload failed'));

    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'single-error', status: 'errored' });
    expect(guest.killed).toBe(false);
  });

  it('reports an uncaught exception as errored', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('single-error', guest);
    guest.emit('console-message', {}, { level: 'error', message: 'Uncaught TypeError: broken' });

    expect(harness.host.statuses().at(-1)).toMatchObject({ viewId: 'single-error', status: 'errored' });
    expect(guest.killed).toBe(false);
  });

  // risk: availability — aborted navigation and subframe failures do not mark the plugin view as failed.
  it('ignores aborted and subframe load failures', () => {
    const harness = new RegistryHarness();
    const guest = harness.guest();
    harness.bind('ignored-load', guest);

    guest.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'sulla-plugin://com.sulla.test-plugin/view.html', true);
    guest.emit('did-fail-load', {}, -2, 'ERR_FAILED', 'sulla-plugin://com.sulla.test-plugin/frame.html', false);

    expect(harness.host.statuses().filter(({ status }) => status === 'errored')).toHaveLength(0);
    expect(guest.killed).toBe(false);
  });
});

describe('ipcGuestGuard', () => {
  // risk: permissions — plugin sessions are denied on global IPC; the trusted app sender retains its route.
  it('blocks a plugin session on a global channel and allows the normal app sender', () => {
    const handler = vi.fn(() => 'normal app allowed');
    electronMocks.ipcMain.handle('vault:read', handler);
    const guarded = electronMocks.handle.mock.calls.at(-1)?.[1] as ((event: unknown, ...args: unknown[]) => unknown) | undefined;
    expect(guarded).toBeTypeOf('function');

    const pluginEvent = {
      sender: {
        session: { storagePath: '/profile/Partitions/sulla-plugin-com.sulla.test-plugin' },
        getURL: () => 'sulla-plugin://com.sulla.test-plugin/index.html',
      },
      senderFrame: { url: 'sulla-plugin://com.sulla.test-plugin/index.html' },
    };
    expect(() => guarded!(pluginEvent)).toThrow(/not available to web content/);
    expect(handler).not.toHaveBeenCalled();
    expect(isIpcAllowed(pluginEvent, 'vault:read', [])).toBe(false);

    const appEvent = {
      sender: { session: { storagePath: '/profile/Partitions/default' }, getURL: () => 'file:///app/index.html' },
      senderFrame: { url: 'file:///app/index.html' },
    };
    expect(guarded!(appEvent)).toBe('normal app allowed');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(isIpcAllowed(appEvent, 'vault:read', [])).toBe(true);
  });
});
