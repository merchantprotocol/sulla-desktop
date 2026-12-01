// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_BRIDGE_CHANNELS, PLUGIN_BRIDGE_CONTROL_METHODS, PLUGIN_BRIDGE_REVOKED_TOPIC,
  type PluginBridgeEvent, type PluginBridgeRequest, type PluginBridgeResponse, type SullaPluginBridge,
} from '../protocol/v1.js';
import { SullaPluginError, SullaPluginErrorMapper } from '../client/SullaPluginError.js';

/** A message pipe: Electron's ipcRenderer in a guest preload, a MessagePort, or a test double. */
export interface PluginWireChannel {
  send(channel: string, payload: unknown): void;
  /** Registers a handler and returns a function that removes it. */
  listen(channel: string, handler: (payload: unknown) => void): () => void;
}

export interface RequestIdSource {
  next(): string;
}

/** Monotonic ids, unique within one transport. */
export class CounterRequestIds implements RequestIdSource {
  private counter = 0;

  constructor(private readonly prefix = 'r') {}

  next(): string {
    this.counter += 1;
    return `${ this.prefix }${ this.counter }`;
  }
}

export interface BridgeTransportOptions {
  ids?:              RequestIdSource;
  errors?:           SullaPluginErrorMapper;
  /** The host refused a subscription (usually permission_denied). Its listeners have been dropped. */
  onSubscribeError?: (topic: string, error: SullaPluginError) => void;
}

interface Pending {
  method:  string;
  resolve: (value: unknown) => void;
  reject:  (error: SullaPluginError) => void;
}

type Listener = (data: unknown) => void;

/**
 * Protocol v1 on the wire. Sends `plugin-bridge:request {id, method, params}` and settles
 * the matching call when `plugin-bridge:response {id, ok, ...}` arrives, in any order;
 * unknown or already-settled ids and malformed frames are ignored.
 *
 * Subscriptions are explicit (amendment 1): the first listener on a topic sends
 * `bridge.subscribe {topic}`, the last one leaving sends `bridge.unsubscribe {topic}`, and
 * `plugin-bridge:event` frames fan out to local listeners. A `bridge.revoked` event drops
 * the revoked topic's listeners and is delivered to `bridge.revoked` listeners.
 *
 * Implements the shape a guest sees as `window.sullaPlugin`.
 */
export class BridgeTransport implements SullaPluginBridge {
  private readonly pending = new Map<string, Pending>();
  private readonly topics = new Map<string, Set<Listener>>();
  private readonly detach: Array<() => void> = [];
  private readonly ids: RequestIdSource;
  private readonly errors: SullaPluginErrorMapper;
  private closed = false;

  constructor(private readonly wire: PluginWireChannel, private readonly options: BridgeTransportOptions = {}) {
    this.ids = options.ids ?? new CounterRequestIds();
    this.errors = options.errors ?? new SullaPluginErrorMapper();
    this.detach.push(wire.listen(PLUGIN_BRIDGE_CHANNELS.response, payload => this.onResponse(payload)));
    this.detach.push(wire.listen(PLUGIN_BRIDGE_CHANNELS.event, payload => this.onEvent(payload)));
  }

  request(method: string, params?: object): Promise<any> {
    if (this.closed) return Promise.reject(new SullaPluginError('unavailable', 'The plugin bridge is closed.', method));
    if (typeof method !== 'string' || !method) return Promise.reject(new SullaPluginError('invalid_params', 'method must be a non-empty string'));
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return Promise.reject(new SullaPluginError('invalid_params', 'params must be an object', method));
    }

    const id = this.ids.next();
    const frame: PluginBridgeRequest = params === undefined ? { id, method } : { id, method, params: params as Record<string, unknown> };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve, reject });
      try {
        this.wire.send(PLUGIN_BRIDGE_CHANNELS.request, frame);
      } catch (error) {
        this.pending.delete(id);
        reject(new SullaPluginError('unavailable', error instanceof Error ? error.message : 'send failed', method));
      }
    });
  }

  subscribe(topic: string, cb: (data: any) => void): () => void {
    if (typeof topic !== 'string' || !topic) throw new SullaPluginError('invalid_params', 'topic must be a non-empty string');
    const listener: Listener = data => cb(data);
    let set = this.topics.get(topic);
    const first = !set;
    if (!set) {
      set = new Set();
      this.topics.set(topic, set);
    }
    set.add(listener);
    if (first && topic !== PLUGIN_BRIDGE_REVOKED_TOPIC) this.openRemote(topic, set);

    return () => {
      const current = this.topics.get(topic);
      if (!current || !current.has(listener)) return;
      current.delete(listener);
      if (current.size) return;
      this.topics.delete(topic);
      if (topic !== PLUGIN_BRIDGE_REVOKED_TOPIC && !this.closed) {
        this.request(PLUGIN_BRIDGE_CONTROL_METHODS.unsubscribe, { topic }).catch(() => { /* best effort */ });
      }
    };
  }

  /** Calls still waiting for an answer. */
  pendingCount(): number {
    return this.pending.size;
  }

  /** Number of local listeners on a topic. */
  listenerCount(topic: string): number {
    return this.topics.get(topic)?.size ?? 0;
  }

  /** Stops listening and rejects every waiting call with `unavailable`. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.detach.splice(0)) off();
    for (const [id, call] of [...this.pending]) {
      this.pending.delete(id);
      call.reject(new SullaPluginError('unavailable', 'The plugin bridge closed before the host answered.', call.method));
    }
    this.topics.clear();
  }

  private openRemote(topic: string, set: Set<Listener>): void {
    this.request(PLUGIN_BRIDGE_CONTROL_METHODS.subscribe, { topic }).catch((error: SullaPluginError) => {
      // Drop only the subscription this request opened, not a newer one for the same topic.
      if (this.topics.get(topic) === set) this.topics.delete(topic);
      if (!this.closed) this.options.onSubscribeError?.(topic, error);
    });
  }

  private onResponse(payload: unknown): void {
    const frame = payload as Partial<PluginBridgeResponse> | null;
    if (!frame || typeof frame !== 'object' || typeof frame.id !== 'string') return;
    const call = this.pending.get(frame.id);
    if (!call) return;
    this.pending.delete(frame.id);
    if (frame.ok === true) call.resolve((frame as { result?: unknown }).result);
    else call.reject(this.errors.map((frame as { error?: unknown }).error, call.method));
  }

  private onEvent(payload: unknown): void {
    const frame = payload as Partial<PluginBridgeEvent> | null;
    if (!frame || typeof frame !== 'object' || typeof frame.topic !== 'string') return;
    if (frame.topic === PLUGIN_BRIDGE_REVOKED_TOPIC) {
      const revoked = (frame.data as { topic?: unknown } | undefined)?.topic;
      if (typeof revoked === 'string') this.topics.delete(revoked);
    }
    const set = this.topics.get(frame.topic);
    if (!set) return;
    for (const listener of [...set]) {
      try { listener(frame.data) } catch { /* one listener must not break the others */ }
    }
  }
}
