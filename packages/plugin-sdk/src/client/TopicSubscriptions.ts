// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_BRIDGE_TOPICS, type PluginBridgeTopic, type SullaPluginBridge } from '../protocol/v1.js';
import { SullaPluginError } from './SullaPluginError.js';

type Listener = (data: unknown) => void;

interface TopicEntry {
  listeners:   Set<Listener>;
  unsubscribe: () => void;
}

/**
 * Multiplexes plugin listeners onto the bridge: one bridge subscription per topic,
 * however many listeners. The bridge subscription closes when the last listener
 * leaves. A throwing listener never stops the others.
 */
export class TopicSubscriptions {
  private static readonly KNOWN: ReadonlySet<string> = new Set<string>(PLUGIN_BRIDGE_TOPICS);
  private readonly topics = new Map<PluginBridgeTopic, TopicEntry>();

  constructor(
    private readonly bridge: SullaPluginBridge,
    private readonly onListenerError: (error: unknown, topic: PluginBridgeTopic) => void = () => {},
  ) {}

  add(topic: PluginBridgeTopic, listener: Listener): () => void {
    if (!TopicSubscriptions.KNOWN.has(topic)) throw new SullaPluginError('invalid_params', `Unknown topic "${ String(topic) }"`);
    if (typeof listener !== 'function') throw new SullaPluginError('invalid_params', 'subscribe needs a callback');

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
  listenerCount(topic: PluginBridgeTopic): number {
    return this.topics.get(topic)?.listeners.size ?? 0;
  }

  /** Closes every bridge subscription. */
  clear(): void {
    for (const [topic, entry] of [...this.topics]) {
      this.topics.delete(topic);
      entry.listeners.clear();
      entry.unsubscribe();
    }
  }

  private remove(topic: PluginBridgeTopic, listener: Listener): void {
    const entry = this.topics.get(topic);
    if (!entry) return;
    entry.listeners.delete(listener);
    if (entry.listeners.size) return;
    this.topics.delete(topic);
    entry.unsubscribe();
  }

  private dispatch(topic: PluginBridgeTopic, listeners: Set<Listener>, data: unknown): void {
    for (const listener of [...listeners]) {
      try { listener(data) } catch (error) { this.onListenerError(error, topic) }
    }
  }
}
