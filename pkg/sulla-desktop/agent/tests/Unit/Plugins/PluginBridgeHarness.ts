// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginTestFixtures } from './PluginTestFixtures';

import { PluginBridgeController } from '@pkg/main/plugins/PluginBridgeController';
import { PluginBridgeFailure, type PluginBridgeCall } from '@pkg/main/plugins/PluginBridgeHandler';
import { PluginDataService } from '@pkg/main/plugins/PluginDataService';
import type { PluginBoundView, PluginEventScheduler, PluginViewPort } from '@pkg/main/plugins/PluginEventHub';
import { PluginEventHub } from '@pkg/main/plugins/PluginEventHub';
import { PluginLifecycleService } from '@pkg/main/plugins/PluginLifecycleService';
import { PluginManifestValidator } from '@pkg/main/plugins/PluginManifestValidator';
import { PluginPermissionHasher } from '@pkg/main/plugins/PluginPermissionHasher';
import { PluginPermissionService } from '@pkg/main/plugins/PluginPermissionService';
import { PluginStorageRepository } from '@pkg/main/plugins/PluginStorageRepository';
import { PluginStore } from '@pkg/main/plugins/PluginStore';
import { PluginThemeTokenProvider } from '@pkg/main/plugins/PluginThemeTokens';
import { PluginThreadProjectionStore } from '@pkg/main/plugins/PluginThreadProjectionStore';
import { PluginTopicPolicy } from '@pkg/main/plugins/PluginTopicPolicy';
import { PluginViewHosts, type PluginHostPage } from '@pkg/main/plugins/PluginViewHosts';
import type { ResultActivityRecord } from '@pkg/shared/agentResults/AgentResultCard';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginViewStatus } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

export const PLUGIN_ID = 'com.sulla.chat-drawer';
export const THREAD_A = 'thread-a';
export const THREAD_B = 'thread-b';

export class RecordingHost implements PluginHostPage {
  readonly sent: { channel: string; payload: unknown }[] = [];
  destroyed = false;
  isDestroyed(): boolean { return this.destroyed }
  send(channel: string, payload: unknown): void { this.sent.push({ channel, payload }) }
}

/** Mirrors PR2's PluginViewRegistry contract: it owns subscriptions and re-asks isTopicGranted before each push. */
export class FakeViewRegistry implements PluginViewPort {
  readonly views = new Map<string, PluginBoundView & { topics: Set<PluginBridgeTopic> }>();
  readonly events: { viewId: string; topic: string; data: unknown }[] = [];
  readonly closed: { pluginId: string; status: PluginViewStatus }[] = [];
  granted: (view: PluginBoundView, topic: PluginBridgeTopic) => boolean = () => false;

  bind(input: { viewId: string; pluginId: string; slot: PluginSlot; threadId: string }): PluginBoundView {
    const existing = this.views.get(input.viewId);
    const view = { viewId: input.viewId, pluginId: input.pluginId, slot: input.slot, threadId: input.threadId, topics: existing?.topics ?? new Set<PluginBridgeTopic>() };
    this.views.set(input.viewId, view);
    return this.info(view);
  }

  unbind(viewId: string): void { this.views.delete(viewId) }

  /** What PR2 does for `bridge.subscribe`. */
  subscribe(viewId: string, topic: PluginBridgeTopic): 'ok' | 'permission_denied' {
    const view = this.views.get(viewId)!;
    if (!this.granted(this.info(view), topic)) return 'permission_denied';
    view.topics.add(topic);
    return 'ok';
  }

  list(filter?: (view: PluginBoundView) => boolean): PluginBoundView[] {
    return [...this.views.values()].map(view => this.info(view)).filter(view => !filter || filter(view));
  }

  pushEvent(viewId: string, topic: PluginBridgeTopic, data: unknown): boolean {
    const view = this.views.get(viewId);
    if (!view || !view.topics.has(topic) || !this.granted(this.info(view), topic)) return false;
    this.events.push({ viewId, topic, data });
    return true;
  }

  revokeTopic(pluginId: string, topic: PluginBridgeTopic): void {
    for (const view of this.views.values()) {
      if (view.pluginId === pluginId && view.topics.delete(topic)) this.events.push({ viewId: view.viewId, topic: 'bridge.revoked', data: { topic } });
    }
  }

  subscriptions(viewId: string): PluginBridgeTopic[] { return [...(this.views.get(viewId)?.topics ?? [])] }

  closePlugin(pluginId: string, status: PluginViewStatus = 'disabled'): void {
    this.closed.push({ pluginId, status });
    for (const [viewId, view] of [...this.views]) if (view.pluginId === pluginId) this.views.delete(viewId);
  }

  private info(view: PluginBoundView): PluginBoundView {
    return { viewId: view.viewId, pluginId: view.pluginId, slot: view.slot, threadId: view.threadId };
  }
}

export class ManualScheduler implements PluginEventScheduler {
  callbacks: (() => void)[] = [];
  setTimeout(callback: () => void): unknown { this.callbacks.push(callback); return callback }
  clearTimeout(handle: unknown): void { this.callbacks = this.callbacks.filter(item => item !== handle) }
}

export function agentRow(key: string, rootThreadId: string | null, overrides: Partial<AgentStateRow> = {}): AgentStateRow {
  const [jobId, taskIndex] = key.split(':');
  return {
    key, jobId, taskIndex: Number(taskIndex), parentJobId: null, parentTaskIndex: null, rootThreadId, threadId: `${ key }-thread`, depth: 0,
    agentId: 'opus-worker', label: `Agent ${ key }`, visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false,
    waitingOnChildren: 0, startedAt: '2026-12-01T10:00:00.000Z', endedAt: null, lastActivityAt: '2026-12-01T10:05:00.000Z',
    lastCheckinAt: null, lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true, ...overrides,
  };
}

export function decision(id: string, conversationId: string, overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id, conversationId, channel: 'sulla-desktop', title: `Decision ${ id }`, kind: 'question', status: 'pending',
    createdAt: Date.parse('2026-12-01T10:00:00.000Z'), expiresAt: Date.parse('2026-12-02T10:00:00.000Z'), ...overrides,
  };
}

/**
 * The real PR3 services over a real PluginStore in a temp dir. Only the main-process data
 * sources (agent snapshot, decisions, result tracking, Files) and the PR2 registry are faked.
 */
export class PluginBridgeHarness {
  readonly fixtures = new PluginTestFixtures();
  readonly validator = new PluginManifestValidator('1.0.0');
  readonly hasher = new PluginPermissionHasher();
  readonly root = this.fixtures.tempDir('plugin-bridge-');
  readonly store = new PluginStore(this.root, { clean: async() => undefined });
  readonly permissions = new PluginPermissionService(this.store);
  readonly topics = new PluginTopicPolicy(this.permissions);
  readonly projection = new PluginThreadProjectionStore();
  readonly registry = new FakeViewRegistry();
  readonly hosts = new PluginViewHosts();
  readonly scheduler = new ManualScheduler();
  readonly host = new RecordingHost();
  readonly storage = new PluginStorageRepository(this.root);
  readonly theme = new PluginThemeTokenProvider({ isDark: () => false, onChange: () => () => undefined });
  readonly notified: string[] = [];
  private readonly bindings = new Map<string, PluginBoundView>();

  rows: AgentStateRow[] = [];
  decisions: DecisionRecord[] = [];
  tracked: ResultActivityRecord[] = [];
  files: Record<string, unknown>[] = [];
  readonly fileQueries: { threadId: string; runIds: string[] }[] = [];
  private readonly agentListeners = new Set<() => void>();
  private readonly decisionListeners = new Set<(record: DecisionRecord) => void>();

  readonly data = new PluginDataService({
    agents:     { snapshot: async() => ({ rows: this.rows }) },
    decisions:  { listForConversation: async() => this.decisions },
    results:    { resultTrackingForParentThread: async() => this.tracked },
    files:      { query: async input => { this.fileQueries.push(input); return this.files } },
    projection: this.projection,
  });

  readonly events = new PluginEventHub({
    views:       this.registry,
    topics:      this.topics,
    permissions: this.permissions,
    data:        this.data,
    projection:  this.projection,
    theme:       this.theme,
    sources:     {
      onAgentsChanged:   listener => { this.agentListeners.add(listener); return () => this.agentListeners.delete(listener) },
      onDecisionChanged: listener => { this.decisionListeners.add(listener); return () => this.decisionListeners.delete(listener) },
    },
    scheduler: this.scheduler,
    logger:    { warn: () => undefined },
  });

  readonly bridge = new PluginBridgeController({
    permissions: this.permissions, data: this.data, storage: this.storage, theme: this.theme, topics: this.topics, views: this.registry, hosts: this.hosts,
  });

  readonly lifecycle = new PluginLifecycleService(this.store, { preview: async() => { throw new Error('unused') }, install: async() => { throw new Error('unused') } },
    this.permissions, this.registry, { changed: () => { this.notified.push('changed') } });

  constructor() {
    this.registry.granted = (view, topic) => this.bridge.isTopicGranted(view, topic);
    this.events.start();
  }

  /** Installs the plugin with `declared` permissions and consents to `granted` (default: all declared). */
  async install(declared: PluginPermission[], granted: PluginPermission[] = declared, extraFiles: Record<string, string> = {}): Promise<void> {
    const raw = this.fixtures.manifest({ permissions: declared });
    const files = { ...this.fixtures.files(raw), ...extraFiles };
    const manifest = this.validator.validate(raw, new Set(Object.keys(files)));
    await this.store.install({ manifest, sourceDir: this.fixtures.writeDir(files), grants: { permHash: this.hasher.hash(manifest), permissions: granted } });
    await this.permissions.refresh(PLUGIN_ID);
  }

  bindView(viewId: string, threadId: string, slot: PluginSlot = 'chat_side_panel'): PluginBoundView {
    const view = this.registry.bind({ viewId, pluginId: PLUGIN_ID, slot, threadId });
    this.bindings.set(viewId, view);
    this.hosts.set(viewId, this.host);
    return view;
  }

  call(viewId: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    // The last binding main made, even if the view was closed since (a request can race a close).
    const view = this.registry.list(item => item.viewId === viewId)[0] ?? this.bindings.get(viewId)!;
    const call: PluginBridgeCall = { pluginId: PLUGIN_ID, viewId, slot: view.slot, threadId: view.threadId, method, params };
    return Promise.resolve(this.bridge.handle(call));
  }

  /** The protocol error code a call fails with, or 'ok'. */
  async code(viewId: string, method: string, params: Record<string, unknown> = {}): Promise<string> {
    try {
      await this.call(viewId, method, params);
      return 'ok';
    } catch (error) {
      if (error instanceof PluginBridgeFailure) return error.code;
      throw error;
    }
  }

  agentsChanged(): void { for (const listener of this.agentListeners) listener() }
  decisionChanged(record: DecisionRecord): void { for (const listener of this.decisionListeners) listener(record) }

  /** Runs the debounce timer (pending pushes). */
  async tick(): Promise<void> {
    this.scheduler.callbacks = [];
    await this.events.flush();
  }

  cleanup(): void {
    this.events.stop();
    this.fixtures.cleanup();
  }
}
