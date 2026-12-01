// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_BRIDGE_CHANNELS, type PluginBridgeEvent, type PluginBridgeRequest, type PluginBridgeResponse, type SullaPluginBridge,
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

interface Pending {
  method:  string;
  resolve: (value: unknown) => void;
  reject:  (error: SullaPluginError) => void;
}

/**
 * Protocol v1 on the wire: sends `plugin-bridge:request {id, method, params}`, settles
 * the matching call when `plugin-bridge:response {id, ok, ...}` arrives (in any order),
 * and fans `plugin-bridge:event {topic, data}` out to local subscribers.
 *
 * Responses with an unknown or already-settled id, and malformed frames, are ignored.
 * Implements the same `SullaPluginBridge` shape the guest sees as `window.sullaPlugin`.
 */
export class BridgeTransport implements SullaPluginBridge {
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Map<string, Set<(data: unknown) => void>>();
  private readonly detach: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly wire: PluginWireChannel,
    private readonly ids: RequestIdSource = new CounterRequestIds(),
    private readonly errors: SullaPluginErrorMapper = new SullaPluginErrorMapper(),
  ) {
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
    let set = this.listeners.get(topic);
    if (!set) {
      set = new Set();
      this.listeners.set(topic, set);
    }
    const listener = (data: unknown) => cb(data);
    set.add(listener);
    return () => {
      const current = this.listeners.get(topic);
      if (!current) return;
      current.delete(listener);
      if (!current.size) this.listeners.delete(topic);
    };
  }

  /** Calls still waiting for an answer. */
  pendingCount(): number {
    return this.pending.size;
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
    this.listeners.clear();
  }

  private onResponse(payload: unknown): void {
    const frame = payload as Partial<PluginBridgeResponse> | null;
    if (!frame || typeof frame !== 'object' || typeof frame.id !== 'string') return;
    const call = this.pending.get(frame.id);
    if (!call) return;
    this.pending.delete(frame.id);

    if (frame.ok === true) {
      call.resolve((frame as { result?: unknown }).result);
      return;
    }
    call.reject(this.errors.map((frame as { error?: unknown }).error, call.method));
  }

  private onEvent(payload: unknown): void {
    const frame = payload as Partial<PluginBridgeEvent> | null;
    if (!frame || typeof frame !== 'object' || typeof frame.topic !== 'string') return;
    const set = this.listeners.get(frame.topic);
    if (!set) return;
    for (const listener of [...set]) {
      try { listener(frame.data) } catch { /* one listener must not break the others */ }
    }
  }
}
