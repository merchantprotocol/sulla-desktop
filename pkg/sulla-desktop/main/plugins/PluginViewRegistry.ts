// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  PLUGIN_BRIDGE_CHANNELS, PLUGIN_BRIDGE_LIMITS, PLUGIN_BRIDGE_REVOKED_TOPIC, PLUGIN_BRIDGE_TOPICS,
  type PluginBridgeErrorCode, type PluginBridgeEvent, type PluginBridgeResponse, type PluginBridgeTopic,
} from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginViewStatus, PluginViewStatusEvent } from '@pkg/shared/plugins/PluginHostIpc';
import { PLUGIN_VIEW_SLOTS, type PluginSlot } from '@pkg/shared/plugins/PluginManifest';

import { PluginBridgeFailure, type PluginBridgeHandler } from './PluginBridgeHandler';
import { PluginBridgeRequestParser } from './PluginBridgeRequestParser';
import { PluginRequestRateLimiter } from './PluginRequestRateLimiter';
import { PluginGuestFailureMonitor } from './PluginGuestFailureMonitor';
import type { PluginSessionPolicyLogger } from './PluginSessionPolicy';

export const PLUGIN_VIEW_STATUS_CHANNEL = 'plugins:view-status';

type Listener = (...args: any[]) => void;

/** A plugin guest's webContents as the registry uses it. */
export interface PluginGuestContents {
  readonly id:              number;
  readonly session:         unknown;
  readonly hostWebContents: unknown;
  readonly mainFrame?:      unknown;
  readonly ipc:             { on(channel: string, listener: Listener): unknown; removeListener(channel: string, listener: Listener): unknown };
  getType(): string;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  forcefullyCrashRenderer(): void;
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

/** The trusted app page that embeds plugin views. */
export interface PluginHostContents {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  once(event: 'destroyed', listener: Listener): unknown;
  removeListener(event: 'destroyed', listener: Listener): unknown;
}

export interface PluginViewSessions {
  pluginIdForSession(session: unknown): string | null;
}

export interface PluginViewScheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Main-process fingerprint of the active version and effective granted permission set. */
export interface PluginBindingSnapshot { activeVersion: string; permissionHash: string }

export interface PluginViewBindingState {
  current(pluginId: string): PluginBindingSnapshot | null;
}

export interface BindPluginView {
  viewId:   string;
  pluginId: string;
  slot:     PluginSlot;
  threadId: string;
  activeVersion: string;
  permissionHash: string;
  guest:    PluginGuestContents;
  host:     PluginHostContents;
}

/** What other services may know about a bound view (no webContents handles). */
export interface PluginViewInfo { viewId: string; pluginId: string; slot: PluginSlot; threadId: string }

interface ViewBinding extends PluginViewInfo {
  activeVersion: string;
  permissionHash: string;
  guest:      PluginGuestContents;
  host:       PluginHostContents;
  limiter:    PluginRequestRateLimiter;
  topics:     Set<PluginBridgeTopic>;
  hangTimer:  unknown;
  detach:     () => void;
}

const VIEW_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

/**
 * Binds plugin guests to (plugin, view, slot, thread, host) and runs their
 * bridge: every request is identified from the binding and the guest's
 * session, rate limited, shape-checked and handed to the PluginBridgeHandler.
 * A guest that floods, hangs for 5 s or crashes is killed (when needed), unbound
 * and reported to its host page as `plugins:view-status`.
 */
export class PluginViewRegistry {
  private readonly views = new Map<string, ViewBinding>();
  private readonly parser = new PluginBridgeRequestParser();

  constructor(
    private readonly sessions: PluginViewSessions,
    private readonly handler: PluginBridgeHandler,
    private readonly scheduler: PluginViewScheduler,
    private readonly logger: PluginSessionPolicyLogger,
    private readonly bindingState: PluginViewBindingState,
  ) {}

  /** Bind a guest. Throws when the guest isn't that plugin's webview embedded by `host`. */
  bind(input: BindPluginView): PluginViewInfo {
    const { viewId, pluginId, slot, threadId, activeVersion, permissionHash, guest, host } = input;
    if (typeof viewId !== 'string' || !VIEW_ID_PATTERN.test(viewId)) throw new Error('invalid viewId');
    if (!(PLUGIN_VIEW_SLOTS as readonly string[]).includes(slot)) throw new Error('slot has no view');
    if (typeof threadId !== 'string' || threadId.length > 256) throw new Error('invalid threadId');
    if (typeof activeVersion !== 'string' || !activeVersion || activeVersion.length > 128) throw new Error('invalid active version');
    if (typeof permissionHash !== 'string' || !permissionHash || permissionHash.length > 128) throw new Error('invalid permission hash');
    if (!this.isCurrent(pluginId, activeVersion, permissionHash)) throw new Error('plugin binding is stale');
    // Contract Amendment 3: only the chat side panel is tied to a chat; other views never see one.
    if (slot === 'chat_side_panel' ? !threadId : threadId !== '') throw new Error(`threadId does not match slot ${ slot }`);
    if (!guest || guest.isDestroyed() || guest.getType() !== 'webview') throw new Error('view is not a live webview');
    if (guest.hostWebContents !== host) throw new Error('view is not embedded by this page');
    if (this.sessions.pluginIdForSession(guest.session) !== pluginId) throw new Error('view does not belong to this plugin');

    const existing = this.views.get(viewId);
    if (existing) throw new Error('viewId is already bound');
    const sameGuest = [...this.views.values()].find(view => view.guest === guest);
    if (sameGuest) throw new Error('view is already bound under another viewId');

    const binding: ViewBinding = {
      viewId, pluginId, slot, threadId, activeVersion, permissionHash, guest, host,
      limiter:   new PluginRequestRateLimiter(() => this.scheduler.now()),
      topics:    new Set(),
      hangTimer: undefined,
      detach:    () => undefined,
    };
    binding.detach = this.attach(binding);
    this.views.set(viewId, binding);
    this.report(binding, 'ok');

    return this.info(binding);
  }

  /** Forget a view (host closed it). Its guest is left to be destroyed by its host. */
  unbind(viewId: string): void {
    const binding = this.views.get(viewId);
    if (!binding) return;
    this.views.delete(viewId);
    if (binding.hangTimer !== undefined) this.scheduler.clearTimeout(binding.hangTimer);
    binding.detach();
  }

  /** Bound views, optionally filtered (e.g. by thread or plugin) for event pushes. */
  list(filter?: (view: PluginViewInfo) => boolean): PluginViewInfo[] {
    return [...this.views.values()].map(view => this.info(view)).filter(view => !filter || filter(view));
  }

  /**
   * Push a topic event to one view, only when it subscribed (`bridge.subscribe`)
   * and is still granted the topic. Returns whether it was delivered.
   */
  pushEvent(viewId: string, topic: PluginBridgeTopic, data: unknown): boolean {
    const binding = this.views.get(viewId);
    if (!binding || binding.guest.isDestroyed() || !binding.topics.has(topic)) return false;
    if (!this.isCurrent(binding.pluginId, binding.activeVersion, binding.permissionHash)) {
      this.kill(binding, 'disabled');
      return false;
    }
    if (!this.isGranted(binding, topic)) return false;
    this.sendEvent(binding, { topic, data });

    return true;
  }

  /** Push chat events only to their source thread; only global topics may omit that scope. */
  publish(topic: PluginBridgeTopic, data: unknown, sourceThreadId?: string): number {
    const hasSourceThread = typeof sourceThreadId === 'string' && sourceThreadId.length > 0;
    if (topic.startsWith('chat.') && !hasSourceThread) return 0;
    if (!hasSourceThread && topic !== 'theme') return 0;
    let delivered = 0;
    for (const binding of [...this.views.values()]) {
      if (hasSourceThread && binding.threadId !== sourceThreadId) continue;
      if (this.pushEvent(binding.viewId, topic, data)) delivered++;
    }

    return delivered;
  }

  /** A permission was revoked: drop the plugin's subscriptions to `topic` and tell each view. */
  revokeTopic(pluginId: string, topic: PluginBridgeTopic): void {
    for (const binding of this.views.values()) {
      if (binding.pluginId !== pluginId || !binding.topics.delete(topic)) continue;
      this.sendEvent(binding, { topic: PLUGIN_BRIDGE_REVOKED_TOPIC, data: { topic } });
    }
  }

  /** Topics a view is subscribed to (for diagnostics and tests). */
  subscriptions(viewId: string): PluginBridgeTopic[] {
    return [...(this.views.get(viewId)?.topics ?? [])];
  }

  /** Kill and unbind every view of a plugin (disabled, uninstalled, integrity failure). */
  closePlugin(pluginId: string, status: PluginViewStatus = 'disabled'): void {
    for (const binding of [...this.views.values()]) {
      if (binding.pluginId === pluginId) this.kill(binding, status);
    }
  }

  private attach(binding: ViewBinding): () => void {
    const { guest, host } = binding;
    const onRequest: Listener = (event, payload) => { void this.onRequest(binding, event, payload) };
    const onUnresponsive: Listener = () => this.onUnresponsive(binding);
    const onResponsive: Listener = () => this.onResponsive(binding);
    const onGone: Listener = () => this.onGone(binding, 'crashed');
    const onDestroyed: Listener = () => this.unbind(binding.viewId);
    const failureMonitor = new PluginGuestFailureMonitor(guest, binding.pluginId, binding.viewId, this.logger, () => {
      if (this.views.get(binding.viewId) === binding) this.report(binding, 'errored');
    });
    const detachFailureMonitor = failureMonitor.attach();
    guest.ipc.on(PLUGIN_BRIDGE_CHANNELS.request, onRequest);
    guest.on('unresponsive', onUnresponsive);
    guest.on('responsive', onResponsive);
    guest.on('render-process-gone', onGone);
    guest.on('destroyed', onDestroyed);
    host.once('destroyed', onDestroyed);

    return () => {
      detachFailureMonitor();
      guest.ipc.removeListener(PLUGIN_BRIDGE_CHANNELS.request, onRequest);
      guest.removeListener('unresponsive', onUnresponsive);
      guest.removeListener('responsive', onResponsive);
      guest.removeListener('render-process-gone', onGone);
      guest.removeListener('destroyed', onDestroyed);
      host.removeListener('destroyed', onDestroyed);
    };
  }

  private async onRequest(binding: ViewBinding, event: { sender?: unknown; senderFrame?: unknown } | undefined, payload: unknown): Promise<void> {
    if (this.views.get(binding.viewId) !== binding) return;
    if (!this.isFromBoundGuest(binding, event)) return;
    if (!this.isCurrent(binding.pluginId, binding.activeVersion, binding.permissionHash)) {
      this.kill(binding, 'disabled');
      return;
    }

    const decision = binding.limiter.take();
    if (decision === 'flood') {
      this.logger.warn(`[PluginViewRegistry] ${ binding.pluginId } flooded the bridge; killing view ${ binding.viewId }`);
      this.kill(binding, 'flooded');

      return;
    }

    const parsed = this.parser.parse(payload);
    if (parsed.kind === 'drop') return;
    if (parsed.kind === 'invalid') return this.respondError(binding, parsed.id, 'invalid_params', parsed.message);
    if (decision === 'rate_limited') return this.respondError(binding, parsed.request.id, 'rate_limited', 'too many requests');

    const { id, method, params } = parsed.request;
    if (method === 'bridge.subscribe' || method === 'bridge.unsubscribe') return this.onSubscription(binding, id, method, params);
    if (!binding.threadId && this.needsChat(method)) return this.respondError(binding, id, 'unavailable', 'this view is not attached to a chat');
    try {
      const result = await this.handler.handle({
        pluginId: binding.pluginId, viewId: binding.viewId, slot: binding.slot, threadId: binding.threadId, method, params,
      });
      this.respond(binding, { id, ok: true, result: result === undefined ? null : result });
    } catch (error) {
      if (error instanceof PluginBridgeFailure) return this.respondError(binding, id, error.code, error.message);
      this.logger.warn(`[PluginViewRegistry] ${ binding.pluginId } ${ method } failed: ${ error instanceof Error ? error.message : String(error) }`);
      this.respondError(binding, id, 'unavailable', 'request failed');
    }
  }

  private onSubscription(binding: ViewBinding, id: string, method: 'bridge.subscribe' | 'bridge.unsubscribe', params: Record<string, unknown>): void {
    const topic = params.topic;
    if (typeof topic !== 'string' || !(PLUGIN_BRIDGE_TOPICS as readonly string[]).includes(topic)) {
      return this.respondError(binding, id, 'invalid_params', 'unknown topic');
    }
    const known = topic as PluginBridgeTopic;
    if (method === 'bridge.unsubscribe') {
      binding.topics.delete(known);

      return this.respond(binding, { id, ok: true, result: null });
    }
    if (!binding.threadId && this.needsChat(known)) return this.respondError(binding, id, 'unavailable', 'this view is not attached to a chat');
    if (!this.isGranted(binding, known)) return this.respondError(binding, id, 'permission_denied', `not granted: ${ known }`);
    binding.topics.add(known);
    this.respond(binding, { id, ok: true, result: null });
  }

  /** chat.* and navigate.* only make sense for a view bound to a chat (Amendment 3). */
  private needsChat(methodOrTopic: string): boolean {
    return methodOrTopic.startsWith('chat.') || methodOrTopic.startsWith('navigate.');
  }

  private isGranted(binding: ViewBinding, topic: PluginBridgeTopic): boolean {
    try {
      return this.handler.isTopicGranted(this.info(binding), topic) === true;
    } catch {
      return false;
    }
  }

  private isCurrent(pluginId: string, activeVersion: string, permissionHash: string): boolean {
    try {
      const current = this.bindingState.current(pluginId);
      return Boolean(current && current.activeVersion === activeVersion && current.permissionHash === permissionHash);
    } catch {
      return false;
    }
  }

  private sendEvent(binding: ViewBinding, event: PluginBridgeEvent): void {
    if (binding.guest.isDestroyed()) return;
    try {
      binding.guest.send(PLUGIN_BRIDGE_CHANNELS.event, event);
    } catch (error) {
      this.logger.warn(`[PluginViewRegistry] could not deliver ${ event.topic } to ${ binding.pluginId }: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  /** Identity comes from main: the sender must be this exact guest, its main frame, in its own plugin session. */
  private isFromBoundGuest(binding: ViewBinding, event: { sender?: unknown; senderFrame?: unknown } | undefined): boolean {
    const { guest } = binding;
    if (!event || event.sender !== guest || guest.isDestroyed()) return false;
    if (guest.mainFrame && event.senderFrame && event.senderFrame !== guest.mainFrame) return false;

    return this.sessions.pluginIdForSession(guest.session) === binding.pluginId;
  }

  private onUnresponsive(binding: ViewBinding): void {
    if (binding.hangTimer !== undefined) return;
    binding.hangTimer = this.scheduler.setTimeout(() => {
      binding.hangTimer = undefined;
      if (this.views.get(binding.viewId) !== binding) return;
      this.logger.warn(`[PluginViewRegistry] ${ binding.pluginId } unresponsive for ${ PLUGIN_BRIDGE_LIMITS.unresponsiveMs } ms; killing view ${ binding.viewId }`);
      this.kill(binding, 'unresponsive');
    }, PLUGIN_BRIDGE_LIMITS.unresponsiveMs);
  }

  private onResponsive(binding: ViewBinding): void {
    if (binding.hangTimer === undefined) return;
    this.scheduler.clearTimeout(binding.hangTimer);
    binding.hangTimer = undefined;
  }

  private onGone(binding: ViewBinding, status: PluginViewStatus): void {
    if (this.views.get(binding.viewId) !== binding) return;
    this.unbind(binding.viewId);
    this.report(binding, status);
  }

  private kill(binding: ViewBinding, status: PluginViewStatus): void {
    if (this.views.get(binding.viewId) !== binding) return;
    this.unbind(binding.viewId);
    try {
      if (!binding.guest.isDestroyed()) binding.guest.forcefullyCrashRenderer();
    } catch (error) {
      this.logger.warn(`[PluginViewRegistry] could not stop ${ binding.pluginId } view: ${ error instanceof Error ? error.message : String(error) }`);
    }
    this.report(binding, status);
  }

  private report(binding: ViewBinding, status: PluginViewStatus): void {
    if (binding.host.isDestroyed()) return;
    const payload: PluginViewStatusEvent = { viewId: binding.viewId, pluginId: binding.pluginId, status };
    binding.host.send(PLUGIN_VIEW_STATUS_CHANNEL, payload);
  }

  private respond(binding: ViewBinding, response: PluginBridgeResponse): void {
    if (this.views.get(binding.viewId) !== binding || binding.guest.isDestroyed()) return;
    binding.guest.send(PLUGIN_BRIDGE_CHANNELS.response, response);
  }

  private respondError(binding: ViewBinding, id: string, code: PluginBridgeErrorCode, message: string): void {
    this.respond(binding, { id, ok: false, error: { code, message } });
  }

  private info(binding: ViewBinding): PluginViewInfo {
    return { viewId: binding.viewId, pluginId: binding.pluginId, slot: binding.slot, threadId: binding.threadId };
  }
}
