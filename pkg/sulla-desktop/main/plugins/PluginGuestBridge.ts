// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_BRIDGE_CHANNELS, PLUGIN_BRIDGE_REVOKED_TOPIC, PLUGIN_BRIDGE_TOPICS } from '@pkg/shared/plugins/PluginBridgeProtocol';

/** The guest's ipcRenderer, narrowed to what the bridge uses. */
export interface GuestIpc {
  send(channel: string, payload: unknown): void;
  on(channel: string, listener: (event: unknown, payload: any) => void): unknown;
}

export interface GuestTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface BridgeErrorShape { code: string; message: string }

/** What `window.sullaPlugin` exposes to plugin code (protocol v1). Nothing else. */
export interface SullaPluginApi {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
  subscribe(topic: string, callback: (data: unknown) => void): () => void;
}

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Guest side of protocol v1. Lives in the sandboxed, context-isolated preload:
 * the page only ever sees `request` and `subscribe`; ipcRenderer stays here.
 * Requests are correlated by id. Subscriptions are explicit (contract
 * Amendment 1): the first local listener for a topic sends `bridge.subscribe`,
 * the last one leaving sends `bridge.unsubscribe`; a denied subscribe or a
 * `bridge.revoked` event drops that topic's listeners. Listeners on
 * `bridge.revoked` itself are local only and receive `{ topic }`.
 */
export class PluginGuestBridge {
  private nextId = 1;
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: unknown }>();
  private readonly subscribers = new Map<string, Set<(data: unknown) => void>>();

  constructor(private readonly ipc: GuestIpc, private readonly timers: GuestTimers) {
    ipc.on(PLUGIN_BRIDGE_CHANNELS.response, (_event, payload) => this.onResponse(payload));
    ipc.on(PLUGIN_BRIDGE_CHANNELS.event, (_event, payload) => this.onEvent(payload));
  }

  /** Frozen API object to hand to contextBridge. */
  api(): SullaPluginApi {
    return Object.freeze({
      request:   (method: string, params?: Record<string, unknown>) => this.request(method, params),
      subscribe: (topic: string, callback: (data: unknown) => void) => this.subscribe(topic, callback),
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (typeof method !== 'string') return Promise.reject(this.error({ code: 'invalid_params', message: 'method must be a string' }));
    const id = `r${ this.nextId++ }`;

    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this.pending.delete(id);
        reject(this.error({ code: 'unavailable', message: 'request timed out' }));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ipc.send(PLUGIN_BRIDGE_CHANNELS.request, { id, method, params: params ?? {} });
      } catch {
        this.settle(id);
        reject(this.error({ code: 'invalid_params', message: 'params could not be sent' }));
      }
    });
  }

  subscribe(topic: string, callback: (data: unknown) => void): () => void {
    const isRevokedTopic = topic === PLUGIN_BRIDGE_REVOKED_TOPIC;
    if ((!isRevokedTopic && !(PLUGIN_BRIDGE_TOPICS as readonly string[]).includes(topic)) || typeof callback !== 'function') {
      throw this.error({ code: 'invalid_params', message: 'unknown topic' });
    }
    let set = this.subscribers.get(topic);
    if (!set) {
      set = new Set();
      this.subscribers.set(topic, set);
      if (!isRevokedTopic) this.request('bridge.subscribe', { topic }).catch(() => this.dropTopic(topic));
    }
    set.add(callback);
    const listeners = set;

    return () => {
      if (!listeners.delete(callback) || listeners.size > 0 || this.subscribers.get(topic) !== listeners) return;
      this.subscribers.delete(topic);
      if (!isRevokedTopic) this.request('bridge.unsubscribe', { topic }).catch(() => undefined);
    };
  }

  private onResponse(payload: any): void {
    if (!payload || typeof payload.id !== 'string') return;
    const entry = this.settle(payload.id);
    if (!entry) return;
    if (payload.ok === true) entry.resolve(payload.result);
    else entry.reject(this.error(payload.error ?? { code: 'unavailable', message: 'request failed' }));
  }

  private onEvent(payload: any): void {
    if (!payload || typeof payload.topic !== 'string') return;
    if (payload.topic === PLUGIN_BRIDGE_REVOKED_TOPIC && typeof payload.data?.topic === 'string') this.dropTopic(payload.data.topic);
    for (const callback of [...(this.subscribers.get(payload.topic) ?? [])]) {
      try {
        callback(payload.data);
      } catch { /* a throwing subscriber must not break the others */ }
    }
  }

  private dropTopic(topic: string): void {
    if (topic !== PLUGIN_BRIDGE_REVOKED_TOPIC) this.subscribers.delete(topic);
  }

  private settle(id: string) {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    this.timers.clearTimeout(entry.timer);

    return entry;
  }

  private error(shape: BridgeErrorShape): Error & { code: string } {
    const error = new Error(String(shape?.message ?? 'request failed')) as Error & { code: string };
    error.code = String(shape?.code ?? 'unavailable');

    return error;
  }
}
