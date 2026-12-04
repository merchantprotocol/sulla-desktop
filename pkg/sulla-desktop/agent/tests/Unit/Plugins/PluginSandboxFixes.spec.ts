/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginBridgeRequestParser } from '@pkg/main/plugins/PluginBridgeRequestParser';
import { PluginProtocolHandler, type PluginVersionDirectory, type PluginVersionIntegrity } from '@pkg/main/plugins/PluginProtocolHandler';
import type { PluginNetworkGrants } from '@pkg/main/plugins/PluginNetworkPolicy';
import { PluginSandboxHost } from '@pkg/main/plugins/PluginSandboxHost';
import { PLUGIN_BRIDGE_CHANNELS, type PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';
import { PluginViewRegistry, type PluginBindingSnapshot, type PluginGuestContents, type PluginHostContents, type PluginViewBindingState, type PluginViewScheduler, type PluginViewSessions } from '@pkg/main/plugins/PluginViewRegistry';
import type { PluginBridgeCall, PluginBridgeHandler, PluginBridgeView } from '@pkg/main/plugins/PluginBridgeHandler';

const PLUGIN_ID = 'com.sulla.sandbox-test';

type Listener = (...args: any[]) => void;

class ListenerBus {
  private readonly listeners = new Map<string, Set<Listener>>();
  on(name: string, listener: Listener): unknown {
    const listeners = this.listeners.get(name) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(name, listeners);
    return this;
  }
  removeListener(name: string, listener: Listener): unknown { this.listeners.get(name)?.delete(listener); return this }
  emit(name: string, ...args: unknown[]): void { for (const listener of this.listeners.get(name) ?? []) listener(...args) }
}

class FakePluginGuest implements PluginGuestContents {
  readonly id = 51;
  readonly mainFrame = {};
  readonly ipc = new ListenerBus();
  readonly events = new ListenerBus();
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  killed = false;
  destroyed = false;
  constructor(readonly session: unknown, readonly hostWebContents: unknown) {}
  getType(): string { return 'webview' }
  isDestroyed(): boolean { return this.destroyed }
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }
  forcefullyCrashRenderer(): void { this.killed = true }
  on(event: string, listener: Listener): unknown { return this.events.on(event, listener) }
  removeListener(event: string, listener: Listener): unknown { return this.events.removeListener(event, listener) }
  request(payload: unknown): void { this.ipc.emit(PLUGIN_BRIDGE_CHANNELS.request, { sender: this, senderFrame: this.mainFrame }, payload) }
}

class FakePluginHost implements PluginHostContents {
  readonly sent: Array<{ channel: string; payload: unknown }> = [];
  readonly events = new ListenerBus();
  destroyed = false;
  isDestroyed(): boolean { return this.destroyed }
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }
  once(event: 'destroyed', listener: Listener): unknown { return this.events.on(event, listener) }
  removeListener(event: 'destroyed', listener: Listener): unknown { return this.events.removeListener(event, listener) }
}

class MutableBindingState implements PluginViewBindingState {
  snapshot: PluginBindingSnapshot | null = null;
  current(_pluginId: string): PluginBindingSnapshot | null { return this.snapshot }
}

class TestViewSessions implements PluginViewSessions {
  constructor(private readonly session: unknown) {}
  pluginIdForSession(session: unknown): string | null { return session === this.session ? PLUGIN_ID : null }
}

class TestScheduler implements PluginViewScheduler {
  now(): number { return 0 }
  setTimeout(_callback: () => void, _ms: number): unknown { return 1 }
  clearTimeout(_handle: unknown): void {}
}

class TestBridgeHandler implements PluginBridgeHandler {
  readonly calls: PluginBridgeCall[] = [];
  handle(call: PluginBridgeCall): unknown { this.calls.push(call); return { method: call.method } }
  isTopicGranted(_view: PluginBridgeView, _topic: PluginBridgeTopic): boolean { return true }
}

class RegistryFixture {
  readonly session = {};
  readonly host = new FakePluginHost();
  readonly state = new MutableBindingState();
  readonly handler = new TestBridgeHandler();
  readonly registry: PluginViewRegistry;
  constructor() {
    this.state.snapshot = { activeVersion: '1.0.0', permissionHash: 'sha256:grants-1' };
    this.registry = new PluginViewRegistry(new TestViewSessions(this.session), this.handler, new TestScheduler(), { warn: () => undefined }, this.state);
  }
  bind(viewId: string): FakePluginGuest {
    const guest = new FakePluginGuest(this.session, this.host);
    this.registry.bind({ viewId, pluginId: PLUGIN_ID, slot: 'chat_side_panel', threadId: 'thread-1', activeVersion: '1.0.0', permissionHash: 'sha256:grants-1', guest, host: this.host });
    return guest;
  }
  async settle(): Promise<void> { await Promise.resolve(); await Promise.resolve() }
}

describe('Plugin sandbox security fixes', () => {
  describe('request parser', () => {
    const parser = new PluginBridgeRequestParser();

    // risk: availability — attacker-controlled nesting is bounded before recursive serialization.
    it('rejects nesting beyond the depth limit without invoking toJSON', () => {
      const params: Record<string, unknown> = {};
      let cursor = params;
      for (let level = 0; level < 34; level++) {
        const child: Record<string, unknown> = {};
        cursor.child = child;
        cursor = child;
      }
      const toJSON = vi.fn(() => ({}));
      Object.defineProperty(params, 'toJSON', { value: toJSON });

      expect(parser.parse({ id: 'deep', method: 'storage.set', params })).toMatchObject({ kind: 'invalid', message: 'request is too large' });
      expect(toJSON).not.toHaveBeenCalled();
    });

    // risk: availability — oversize strings are rejected before serialization allocates a copy.
    it('rejects a value over the byte budget without invoking toJSON', () => {
      const params = { value: 'x'.repeat(1_100_000) };
      const toJSON = vi.fn(() => ({}));
      Object.defineProperty(params, 'toJSON', { value: toJSON });

      expect(parser.parse({ id: 'large', method: 'storage.set', params })).toMatchObject({ kind: 'invalid', message: 'request is too large' });
      expect(toJSON).not.toHaveBeenCalled();
    });
  });

  describe('protocol integrity', () => {
    const directories: string[] = [];
    afterEach(async() => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) });

    const createHandler = async(integrity: PluginVersionIntegrity) => {
      const directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-plugin-integrity-'));
      directories.push(directory);
      await writeFile(path.join(directory, 'panel.js'), 'trusted plugin source');
      const versions: PluginVersionDirectory = { activeVersionDir: () => directory };
      const grants: PluginNetworkGrants = { allowedOrigins: () => [] };
      return { handler: new PluginProtocolHandler(PLUGIN_ID, versions, grants, integrity), directory };
    };

    // risk: permissions — changed or unavailable active content is never served from a cached path.
    it('refuses to serve and reports an integrity mismatch', async() => {
      const integrity: PluginVersionIntegrity = { verifyActive: vi.fn(async() => null), reportIntegrityFailure: vi.fn() };
      const { handler } = await createHandler(integrity);

      const response = await handler.handle({ url: `sulla-plugin://${ PLUGIN_ID }/panel.js` });

      expect(response.status).toBe(404);
      expect(integrity.verifyActive).toHaveBeenCalledWith(PLUGIN_ID);
      expect(integrity.reportIntegrityFailure).toHaveBeenCalledWith(PLUGIN_ID);
    });

    // risk: permissions — a new view-start performs a fresh check while resource loads share one verification.
    it('caches verification only for one view-start', async() => {
      const verifyActive = vi.fn(async() => ({ version: '1.0.0', dir: '' }));
      const integrity: PluginVersionIntegrity = { verifyActive, reportIntegrityFailure: vi.fn() };
      const { handler, directory } = await createHandler(integrity);
      verifyActive.mockResolvedValue({ version: '1.0.0', dir: directory });
      const request = { url: `sulla-plugin://${ PLUGIN_ID }/panel.js` };

      expect((await handler.handle(request)).status).toBe(200);
      expect((await handler.handle(request)).status).toBe(200);
      expect(verifyActive).toHaveBeenCalledTimes(1);
      handler.beginViewStart();
      expect((await handler.handle(request)).status).toBe(200);
      expect(verifyActive).toHaveBeenCalledTimes(2);
    });
  });

  describe('versioned view bindings', () => {
    // risk: permissions — an update or grant-set change invalidates every old bridge binding.
    it('kills stale-version and stale-grant guests before bridge handling', async() => {
      const fixture = new RegistryFixture();
      const staleVersion = fixture.bind('version-stale');
      const staleGrants = fixture.bind('grants-stale');
      fixture.state.snapshot = { activeVersion: '2.0.0', permissionHash: 'sha256:grants-1' };
      staleVersion.request({ id: 'old-version', method: 'host.info', params: {} });
      await fixture.settle();
      fixture.state.snapshot = { activeVersion: '1.0.0', permissionHash: 'sha256:grants-2' };
      staleGrants.request({ id: 'old-grants', method: 'host.info', params: {} });
      await fixture.settle();

      expect(staleVersion.killed).toBe(true);
      expect(staleGrants.killed).toBe(true);
      expect(fixture.handler.calls).toEqual([]);
      expect(fixture.registry.list()).toEqual([]);
    });

    // risk: availability — disabling a plugin destroys and unbinds every guest view.
    it('closePlugin destroys every guest bound to that plugin', () => {
      const electronSession = {
        setPermissionRequestHandler: () => undefined, setPermissionCheckHandler: () => undefined,
        setDevicePermissionHandler: () => undefined, setSpellCheckerEnabled: () => undefined, on: () => undefined,
        webRequest: { onBeforeRequest: () => undefined },
        protocol: { isProtocolHandled: () => false, handle: () => undefined, unhandle: () => undefined },
        resolveHost: async() => ({ endpoints: [] }), clearStorageData: async() => undefined,
      };
      const sandbox = new PluginSandboxHost({
        app: { on: () => undefined } as any, sessions: { fromPartition: () => electronSession } as any,
        userDataDir: '/profile', versions: { activeVersionDir: () => '/plugins/version' },
        grants: { allowedOrigins: () => [] }, integrity: { verifyActive: async() => null, reportIntegrityFailure: () => undefined },
        preloadPath: '/preload.js', bridge: { handle: () => null, isTopicGranted: () => true }, scheduler: new TestScheduler(),
        bindingState: { current: () => ({ activeVersion: '1.0.0', permissionHash: 'sha256:grants-1' }) }, logger: { warn: () => undefined },
      });
      const pluginSession = sandbox.partitions.policyFor(PLUGIN_ID).session;
      const embedder = new FakePluginHost();
      const guests = [new FakePluginGuest(pluginSession, embedder), new FakePluginGuest(pluginSession, embedder)];
      guests.forEach((guest, index) => sandbox.views.bind({ viewId: `close-${ index }`, pluginId: PLUGIN_ID, slot: 'chat_side_panel', threadId: 'thread-1', activeVersion: '1.0.0', permissionHash: 'sha256:grants-1', guest, host: embedder }));

      sandbox.closePlugin(PLUGIN_ID);

      expect(guests.every(guest => guest.killed)).toBe(true);
      expect(sandbox.views.list()).toEqual([]);
    });
  });
});
