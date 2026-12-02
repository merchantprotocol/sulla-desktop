// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginDataService } from './PluginDataService';
import type { PluginPermissionService } from './PluginPermissionService';
import type { PluginThemeTokenProvider } from './PluginThemeTokens';
import type { PluginProjectionPart, PluginThreadProjectionStore } from './PluginThreadProjectionStore';
import type { PluginTopicPolicy } from './PluginTopicPolicy';

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginSlot } from '@pkg/shared/plugins/PluginManifest';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

/** A bound view as the sandbox registry reports it (PR2 PluginViewInfo). */
export interface PluginBoundView { viewId: string; pluginId: string; slot: PluginSlot; threadId: string }

/**
 * The slice of PR2's PluginViewRegistry the bridge needs. The registry owns per-view
 * subscriptions (`bridge.subscribe`) and re-asks `isTopicGranted` before every push.
 */
export interface PluginViewPort {
  list(filter?: (view: PluginBoundView) => boolean): PluginBoundView[];
  /** Delivers only when the view subscribed to `topic` and is still granted it. */
  pushEvent(viewId: string, topic: PluginBridgeTopic, data: unknown): boolean;
  /** Drops the plugin's subscriptions to `topic` and pushes `bridge.revoked` to each view. */
  revokeTopic(pluginId: string, topic: PluginBridgeTopic): void;
  subscriptions(viewId: string): PluginBridgeTopic[];
}

export interface PluginEventScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Change feeds from main's own state (AgentStateService.onChange, decisionService.subscribe). */
export interface PluginLiveSources {
  onAgentsChanged(listener: () => void): () => void;
  onDecisionChanged(listener: (record: DecisionRecord) => void): () => void;
}

export interface PluginEventHubDependencies {
  views:         PluginViewPort;
  topics:        PluginTopicPolicy;
  permissions:   PluginPermissionService;
  data:          PluginDataService;
  projection:    PluginThreadProjectionStore;
  theme:         PluginThemeTokenProvider;
  sources:       PluginLiveSources;
  scheduler:     PluginEventScheduler;
  logger:        { warn(message: string): void };
}

type ChatTopic = 'chat.agents' | 'chat.results' | 'chat.decisions' | 'chat.files' | 'chat.artifacts';

/**
 * Live pushes (`plugin-bridge:event`). A view receives a topic only when it subscribed to it,
 * it is still bound to that thread, and its plugin is still active and granted the topic's
 * permission (re-checked right before every send). Data pushes are debounced (~250 ms) and only
 * sent when they changed. A revoke makes the registry drop the plugin's subscriptions for that
 * permission at once and tell each guest with `bridge.revoked`.
 */
export class PluginEventHub {
  static readonly DEBOUNCE_MS = 250;
  private static readonly PROJECTION_TOPICS: Readonly<Record<PluginProjectionPart, ChatTopic>> = {
    artifacts: 'chat.artifacts', results: 'chat.results', runIds: 'chat.files',
  };

  private readonly pending = new Map<string, Set<ChatTopic>>();
  private readonly lastSent = new Map<string, string>();
  private themePending = false;
  private timer: unknown = undefined;
  private stops: (() => void)[] = [];

  constructor(private readonly deps: PluginEventHubDependencies) {}

  start(): void {
    if (this.stops.length) return;
    const { sources, projection, permissions, theme } = this.deps;
    this.stops = [
      sources.onAgentsChanged(() => this.scheduleAllThreads(['chat.agents', 'chat.results'])),
      sources.onDecisionChanged(record => this.onDecision(record)),
      projection.onChange((threadId, parts) => this.schedule(threadId, parts.map(part => PluginEventHub.PROJECTION_TOPICS[part]))),
      permissions.onRevoked((pluginId, permission) => this.revoked(pluginId, permission)),
      theme.onChange(() => { this.themePending = true; this.arm() }),
    ];
  }

  stop(): void {
    for (const stop of this.stops) stop();
    this.stops = [];
    if (this.timer !== undefined) this.deps.scheduler.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The host closed a view: forget what it was sent. */
  viewClosed(viewId: string): void {
    for (const key of [...this.lastSent.keys()]) if (key.startsWith(`${ viewId }\u0000`)) this.lastSent.delete(key);
  }

  /** The host re-bound a view to another chat: say so, then refresh its data topics for the new one. */
  threadChanged(view: PluginBoundView): void {
    this.viewClosed(view.viewId);
    const { views } = this.deps;
    views.pushEvent(view.viewId, 'host.thread', { changed: true });
    const topics = views.subscriptions(view.viewId).filter((topic): topic is ChatTopic => topic.startsWith('chat.'));
    if (view.threadId) this.schedule(view.threadId, topics);
  }

  /** Drop every subscription a revoked permission covered and tell the guests, immediately. */
  revoked(pluginId: string, permission: PluginPermission): void {
    for (const topic of this.deps.topics.topicsFor(permission)) {
      this.deps.views.revokeTopic(pluginId, topic);
      for (const view of this.deps.views.list(item => item.pluginId === pluginId)) this.lastSent.delete(this.key(view.viewId, topic));
    }
  }

  /** Runs pending pushes now (the debounce timer calls this). */
  async flush(): Promise<void> {
    this.timer = undefined;
    const { views, logger } = this.deps;
    const bound = views.list();
    this.prune(bound);

    const pending = [...this.pending.entries()];
    this.pending.clear();
    for (const [threadId, topics] of pending) {
      for (const topic of topics) {
        const targets = bound.filter(view => view.threadId === threadId && this.deliverable(view, topic));
        if (!targets.length) continue;
        const generations = new Map(targets.map(view => [view.viewId, this.deps.permissions.generation(view.pluginId)]));
        let data: unknown;
        try { data = await this.load(topic, threadId) } catch (error) {
          logger.warn(`[PluginEventHub] ${ topic } refresh failed: ${ error instanceof Error ? error.message : String(error) }`);
          continue;
        }
        for (const view of targets) this.send(view, topic, data, threadId, generations.get(view.viewId));
      }
    }
    if (this.themePending) {
      this.themePending = false;
      const tokens = this.deps.theme.tokens();
      for (const view of bound) if (this.deliverable(view, 'theme')) this.send(view, 'theme', tokens, view.threadId);
    }
  }

  /** Forget dedupe state for views that are gone or topics no longer subscribed (a re-subscribe gets fresh data). */
  private prune(bound: readonly PluginBoundView[]): void {
    const subscribed = new Set(bound.flatMap(view => this.deps.views.subscriptions(view.viewId).map(topic => this.key(view.viewId, topic))));
    for (const key of [...this.lastSent.keys()]) if (!subscribed.has(key)) this.lastSent.delete(key);
  }

  private onDecision(record: DecisionRecord): void {
    const threads = new Set(this.boundThreads().filter(threadId => record.conversationId === threadId || record.relatedConversationIds?.includes(threadId)));
    for (const threadId of threads) this.schedule(threadId, ['chat.decisions']);
  }

  private scheduleAllThreads(topics: ChatTopic[]): void {
    for (const threadId of this.boundThreads()) this.schedule(threadId, topics);
  }

  private boundThreads(): string[] {
    return [...new Set(this.deps.views.list().map(view => view.threadId).filter(Boolean))];
  }

  private schedule(threadId: string, topics: readonly ChatTopic[]): void {
    if (!threadId || !topics.length) return;
    const set = this.pending.get(threadId) ?? new Set<ChatTopic>();
    for (const topic of topics) set.add(topic);
    this.pending.set(threadId, set);
    this.arm();
  }

  private arm(): void {
    if (this.timer !== undefined) return;
    this.timer = this.deps.scheduler.setTimeout(() => {
      void this.flush().catch(error => this.deps.logger.warn(`[PluginEventHub] push failed: ${ error instanceof Error ? error.message : String(error) }`));
    }, PluginEventHub.DEBOUNCE_MS);
  }

  /** Subscribed, plugin active, topic granted, and (for chat topics) bound to a chat. */
  private deliverable(view: PluginBoundView, topic: PluginBridgeTopic): boolean {
    return this.deps.views.subscriptions(view.viewId).includes(topic) && this.deps.topics.allows(view, topic);
  }

  /** Re-checks the binding after the async load: the view may have been re-bound or revoked meanwhile. */
  private send(view: PluginBoundView, topic: PluginBridgeTopic, data: unknown, threadId: string, expectedGeneration?: number): void {
    const current = this.deps.views.list(item => item.viewId === view.viewId)[0];
    if (!current || current.threadId !== threadId || current.pluginId !== view.pluginId || !this.deliverable(current, topic)) return;
    if (expectedGeneration !== undefined && this.deps.permissions.generation(current.pluginId) !== expectedGeneration) return;
    const key = this.key(view.viewId, topic);
    const serialized = JSON.stringify(data);
    if (this.lastSent.get(key) === serialized) return;
    if (this.deps.views.pushEvent(view.viewId, topic, data)) this.lastSent.set(key, serialized);
  }

  private load(topic: ChatTopic, threadId: string): Promise<unknown> | unknown {
    const { data } = this.deps;
    switch (topic) {
    case 'chat.agents': return data.agents(threadId);
    case 'chat.results': return data.results(threadId);
    case 'chat.decisions': return data.decisions(threadId);
    case 'chat.files': return data.files(threadId);
    case 'chat.artifacts': return data.artifacts(threadId);
    }
  }

  private key(viewId: string, topic: PluginBridgeTopic): string {
    return `${ viewId }\u0000${ topic }`;
  }
}
