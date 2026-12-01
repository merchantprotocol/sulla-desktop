// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_BRIDGE_REVOKED_TOPIC, PLUGIN_BRIDGE_TOPICS, type PluginBridgeTopic, type SullaPluginBridge,
} from '../protocol/v1.js';
import { SullaPluginError } from './SullaPluginError.js';

type Listener = (data: unknown) => void;

interface TopicEntry {
  listeners:   Set<Listener>;
  unsubscribe: () => void;
}

export type SubscribableTopic = PluginBridgeTopic | typeof PLUGIN_BRIDGE_REVOKED_TOPIC;

/**
 * Multiplexes plugin listeners onto the bridge: one bridge subscription per topic,
 * however many listeners. The bridge subscription closes when the last listener
 * leaves. When the host revokes a topic (`bridge.revoked`), that topic's listeners are
 * dropped. A throwing listener never stops the others.
 */
export class TopicSubscriptions {
  private static readonly KNOWN: ReadonlySet<string> = new Set<string>([...PLUGIN_BRIDGE_TOPICS, PLUGIN_BRIDGE_REVOKED_TOPIC]);
  private readonly topics = new Map<SubscribableTopic, TopicEntry>();
  private revokeWatch: (() => void) | null = null;

  constructor(
    private readonly bridge: SullaPluginBridge,
    private readonly onListenerError: (error: unknown, topic: PluginBridgeTopic) => void = () => {},
  ) {}

  add(topic: SubscribableTopic, listener: Listener): () => void {
    if (!TopicSubscriptions.KNOWN.has(topic)) throw new SullaPluginError('invalid_params', `Unknown topic "${ String(topic) }"`);
    if (typeof listener !== 'function') throw new SullaPluginError('invalid_params', 'subscribe needs a callback');

    if (topic !== PLUGIN_BRIDGE_REVOKED_TOPIC) this.watchRevocations();
    let entry = this.topics.get(topic);
    if (!entry) {
      const listeners = new Set<Listener>();
      const unsubscribe = this.bridge.subscribe(topic, data => this.dispatch(topic, listeners, data));
      entry = { listeners, unsubscribe };
      this.topics.set(topic, entry);
    }
    const wrapped: Listener = data => listener(data);
    entry.listeners.add(wrapped);

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.remove(topic, wrapped);
    };
  }

  /** Number of plugin listeners on a topic (0 when the bridge subscription is closed). */
  listenerCount(topic: SubscribableTopic): number {
    return this.topics.get(topic)?.listeners.size ?? 0;
  }

  /** Closes every bridge subscription. */
  clear(): void {
    this.revokeWatch?.();
    this.revokeWatch = null;
    for (const [topic, entry] of [...this.topics]) {
      this.topics.delete(topic);
      entry.listeners.clear();
      entry.unsubscribe();
    }
  }

  private remove(topic: SubscribableTopic, listener: Listener): void {
    const entry = this.topics.get(topic);
    if (!entry) return;
    entry.listeners.delete(listener);
    if (entry.listeners.size) return;
    this.topics.delete(topic);
    entry.unsubscribe();
  }

  private dispatch(topic: SubscribableTopic, listeners: Set<Listener>, data: unknown): void {
    for (const listener of [...listeners]) {
      try { listener(data) } catch (error) { this.onListenerError(error, topic as PluginBridgeTopic) }
    }
  }

  /** One internal bridge listener on `bridge.revoked` while any data topic is open. */
  private watchRevocations(): void {
    if (this.revokeWatch) return;
    this.revokeWatch = this.bridge.subscribe(PLUGIN_BRIDGE_REVOKED_TOPIC, data => {
      const topic = (data as { topic?: unknown } | null)?.topic;
      if (typeof topic !== 'string' || topic === PLUGIN_BRIDGE_REVOKED_TOPIC) return;
      const entry = this.topics.get(topic as PluginBridgeTopic);
      if (!entry) return;
      this.topics.delete(topic as PluginBridgeTopic);
      entry.listeners.clear();
      entry.unsubscribe();
    });
  }
}
