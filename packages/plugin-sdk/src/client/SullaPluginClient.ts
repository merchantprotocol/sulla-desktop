// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_BRIDGE_REVOKED_TOPIC,
  type AgentRow, type ArtifactItem, type DecisionsList, type FileItem, type PluginBridgeMethod, type PluginBridgeRevokedEvent,
  type PluginBridgeTopic, type PluginHostInfo, type PluginMethodMap, type PluginThemeTokens, type PluginTopicMap,
  type ResultItem, type SullaPluginBridge,
} from '../protocol/v1.js';
import { SullaPluginError, SullaPluginErrorMapper } from './SullaPluginError.js';
import { TopicSubscriptions } from './TopicSubscriptions.js';

export interface SullaPluginClientOptions {
  /** Reject a call with `unavailable` if the host has not answered in this many ms. 0 disables. Default 15000. */
  timeoutMs?:       number;
  /** Called when one of your subscription callbacks throws. Default: console.error. */
  onListenerError?: (error: unknown, topic: PluginBridgeTopic) => void;
  errorMapper?:     SullaPluginErrorMapper;
}

type Params<M extends PluginBridgeMethod> = PluginMethodMap[M]['params'];
type Result<M extends PluginBridgeMethod> = PluginMethodMap[M]['result'];

/**
 * Typed client over `window.sullaPlugin` (protocol v1).
 *
 *   const sulla = SullaPluginClient.fromWindow();
 *   const stop = sulla.chat.agents.watch(rows => render(rows));
 *
 * Every call is checked by the host against your granted permissions; a call
 * you were not granted rejects with `SullaPluginError` code `permission_denied`.
 */
export class SullaPluginClient {
  readonly host: HostApi;
  readonly theme: ThemeApi;
  readonly chat: ChatApi;
  readonly navigate: NavigateApi;
  readonly storage: StorageApi;

  private readonly subscriptions: TopicSubscriptions;
  private readonly errors: SullaPluginErrorMapper;
  private readonly timeoutMs: number;

  constructor(private readonly bridge: SullaPluginBridge, options: SullaPluginClientOptions = {}) {
    if (!bridge || typeof bridge.request !== 'function' || typeof bridge.subscribe !== 'function') {
      throw new SullaPluginError('unavailable', 'window.sullaPlugin is not available. Is this page running inside Sulla Desktop?');
    }
    this.errors = options.errorMapper ?? new SullaPluginErrorMapper();
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.subscriptions = new TopicSubscriptions(bridge, options.onListenerError ?? ((error, topic) => console.error(`[sulla-plugin] ${ topic } listener failed`, error)));
    this.host = new HostApi(this);
    this.theme = new ThemeApi(this);
    this.chat = new ChatApi(this);
    this.navigate = new NavigateApi(this);
    this.storage = new StorageApi(this);
  }

  /** Builds a client over the bridge the Sulla guest preload exposes. */
  static fromWindow(scope: { sullaPlugin?: SullaPluginBridge } = globalThis as { sullaPlugin?: SullaPluginBridge }, options?: SullaPluginClientOptions): SullaPluginClient {
    return new SullaPluginClient(scope.sullaPlugin as SullaPluginBridge, options);
  }

  /** Calls a protocol method. Rejects with SullaPluginError. */
  async request<M extends PluginBridgeMethod>(method: M, params?: Params<M>): Promise<Result<M>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const call = Promise.resolve().then(() => this.bridge.request(method, params as object | undefined));
      if (this.timeoutMs <= 0) return await call;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SullaPluginError('unavailable', `${ method } timed out after ${ this.timeoutMs } ms`, method)), this.timeoutMs);
      });
      return await Promise.race([call, timeout]);
    } catch (error) {
      throw this.errors.map(error, method);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Listens to a topic. Returns an idempotent unsubscribe function. */
  subscribe<T extends PluginBridgeTopic>(topic: T, listener: (data: PluginTopicMap[T]) => void): () => void {
    return this.subscriptions.add(topic, listener as (data: unknown) => void);
  }

  /**
   * Loads a snapshot with `method`, then keeps `listener` current from `topic`.
   * Subscribes first so no update is lost; if an update lands before the snapshot
   * returns, the (older) snapshot is dropped. Failures go to `onError`.
   */
  watch<T extends PluginBridgeTopic, M extends PluginBridgeMethod>(
    topic: T, method: M, listener: (data: PluginTopicMap[T]) => void, onError?: (error: SullaPluginError) => void,
  ): () => void {
    let live = false;
    let stopped = false;
    const unsubscribe = this.subscribe(topic, data => {
      if (stopped) return;
      live = true;
      listener(data);
    });
    this.request(method).then(
      snapshot => { if (!live && !stopped) listener(snapshot as PluginTopicMap[T]) },
      (error: SullaPluginError) => {
        if (stopped) return;
        stopped = true;
        unsubscribe();
        onError?.(error);
      },
    );
    return () => {
      stopped = true;
      unsubscribe();
    };
  }

  /** Fires with the topic whose permission the user just revoked. Its listeners are already closed. */
  onRevoked(listener: (event: PluginBridgeRevokedEvent) => void): () => void {
    return this.subscriptions.add(PLUGIN_BRIDGE_REVOKED_TOPIC, listener as (data: unknown) => void);
  }

  /** Number of your listeners on a topic. */
  listenerCount(topic: PluginBridgeTopic): number {
    return this.subscriptions.listenerCount(topic);
  }

  /** Closes every subscription. Call when your view unloads. */
  dispose(): void {
    this.subscriptions.clear();
  }
}

export class HostApi {
  constructor(private readonly client: SullaPluginClient) {}

  /** Protocol version, your plugin id/version, the slot you render in, your granted permissions. */
  info(): Promise<PluginHostInfo> { return this.client.request('host.info') }

  /** Fires when the user switches the active chat. Reload your data. */
  onThreadChanged(listener: () => void): () => void { return this.client.subscribe('host.thread', () => listener()) }
}

export class ThemeApi {
  constructor(private readonly client: SullaPluginClient) {}

  tokens(): Promise<PluginThemeTokens> { return this.client.request('theme.tokens') }

  watch(listener: (theme: PluginThemeTokens) => void, onError?: (error: SullaPluginError) => void): () => void {
    return this.client.watch('theme', 'theme.tokens', listener, onError);
  }

  /** Copies the tokens onto a style target (usually document.documentElement.style) and sets data-theme. */
  apply(theme: PluginThemeTokens, root: { style: { setProperty(name: string, value: string): void }; setAttribute?(name: string, value: string): void }): void {
    for (const [name, value] of Object.entries(theme.tokens)) {
      root.style.setProperty(name.startsWith('--') ? name : `--${ name }`, value);
    }
    root.setAttribute?.('data-theme', theme.mode);
  }
}

class ChatCollection<T extends PluginBridgeTopic, M extends PluginBridgeMethod> {
  constructor(private readonly client: SullaPluginClient, private readonly topic: T, private readonly method: M) {}

  list(): Promise<PluginMethodMap[M]['result']> { return this.client.request(this.method) }

  subscribe(listener: (data: PluginTopicMap[T]) => void): () => void { return this.client.subscribe(this.topic, listener) }

  watch(listener: (data: PluginTopicMap[T]) => void, onError?: (error: SullaPluginError) => void): () => void {
    return this.client.watch(this.topic, this.method, listener, onError);
  }
}

/** Read-only views of the active chat. Plugins can never send, answer, approve or delete. */
export class ChatApi {
  readonly agents: ChatCollection<'chat.agents', 'chat.agents.list'>;
  readonly results: ChatCollection<'chat.results', 'chat.results.list'>;
  /** Read-only. To act on a decision, call navigate.toDecision and let the user answer in core. */
  readonly decisions: ChatCollection<'chat.decisions', 'chat.decisions.list'>;
  readonly files: ChatCollection<'chat.files', 'chat.files.list'>;
  readonly artifacts: ChatCollection<'chat.artifacts', 'chat.artifacts.list'>;

  constructor(client: SullaPluginClient) {
    this.agents = new ChatCollection(client, 'chat.agents', 'chat.agents.list');
    this.results = new ChatCollection(client, 'chat.results', 'chat.results.list');
    this.decisions = new ChatCollection(client, 'chat.decisions', 'chat.decisions.list');
    this.files = new ChatCollection(client, 'chat.files', 'chat.files.list');
    this.artifacts = new ChatCollection(client, 'chat.artifacts', 'chat.artifacts.list');
  }
}

export type { AgentRow, ArtifactItem, DecisionsList, FileItem, ResultItem };

/** Jumps the core UI to an item in the active chat. Needs `chat.navigate`. */
export class NavigateApi {
  constructor(private readonly client: SullaPluginClient) {}

  async toMessage(messageId: string): Promise<unknown> { return this.client.request('navigate.toMessage', { messageId: this.id(messageId, 'messageId') }) }
  async toDecision(decisionId: string): Promise<unknown> { return this.client.request('navigate.toDecision', { decisionId: this.id(decisionId, 'decisionId') }) }
  async toArtifact(artifactId: string): Promise<unknown> { return this.client.request('navigate.toArtifact', { artifactId: this.id(artifactId, 'artifactId') }) }
  async toFile(fileId: string): Promise<unknown> { return this.client.request('navigate.toFile', { fileId: this.id(fileId, 'fileId') }) }

  private id(value: string, name: string): string {
    if (typeof value !== 'string' || !value) throw new SullaPluginError('invalid_params', `${ name } must be a non-empty string`);
    return value;
  }
}

/** Plugin-local key/value storage (1 MB cap). Needs `storage`. */
export class StorageApi {
  constructor(private readonly client: SullaPluginClient) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    return this.client.request('storage.get', { key: this.key(key) }) as Promise<T | undefined>;
  }

  async set(key: string, value: unknown): Promise<unknown> {
    return this.client.request('storage.set', { key: this.key(key), value });
  }

  private key(value: string): string {
    if (typeof value !== 'string' || !value) throw new SullaPluginError('invalid_params', 'storage key must be a non-empty string');
    return value;
  }
}
