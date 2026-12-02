// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginBridgeFailure, type PluginBridgeCall, type PluginBridgeHandler, type PluginBridgeView } from './PluginBridgeHandler';
import type { PluginDataService } from './PluginDataService';
import type { PluginBoundView, PluginViewPort } from './PluginEventHub';
import type { PluginPermissionService } from './PluginPermissionService';
import { PluginStorageError, type PluginStorageRepository } from './PluginStorageRepository';
import type { PluginThemeTokenProvider } from './PluginThemeTokens';
import type { PluginTopicPolicy } from './PluginTopicPolicy';
import type { PluginViewHosts } from './PluginViewHosts';

import {
  PLUGIN_BRIDGE_METHODS, PLUGIN_BRIDGE_PROTOCOL_VERSION, PLUGIN_HOST_API_VERSION, PLUGIN_METHOD_PERMISSIONS,
  type PluginBridgeMethod, type PluginBridgeTopic, type PluginHostInfo,
} from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginHostNavigateEvent, PluginNavigateKind } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

export const PLUGIN_HOST_NAVIGATE_CHANNEL = 'plugin-host:navigate';

export interface PluginBridgeControllerDependencies {
  permissions:   PluginPermissionService;
  data:          PluginDataService;
  storage:       PluginStorageRepository;
  theme:         PluginThemeTokenProvider;
  topics:        PluginTopicPolicy;
  views:         Pick<PluginViewPort, 'list'>;
  hosts:         PluginViewHosts;
}

/**
 * The bridge's request handler (PR2's PluginViewRegistry calls it per guest request). Identity
 * and thread come only from the main-side binding in `call`; the guest's params are untrusted
 * data and are never used to pick a plugin or a chat (a `threadId` param is ignored).
 *
 * Order of checks for every call: plugin active → known method → permission granted for THIS
 * version → chat-bound view for chat/navigate methods → validated params. There is no method
 * that writes chat state: no send, answer, approve, deny, dismiss, pay or delete exists here.
 */
export class PluginBridgeController implements PluginBridgeHandler {
  private static readonly METHODS: ReadonlySet<string> = new Set<string>(PLUGIN_BRIDGE_METHODS);
  private static readonly MAX_ID = 300;
  private static readonly NAVIGATE: Readonly<Record<string, { kind: PluginNavigateKind; param: string }>> = {
    'navigate.toMessage':  { kind: 'message', param: 'messageId' },
    'navigate.toDecision': { kind: 'decision', param: 'decisionId' },
    'navigate.toArtifact': { kind: 'artifact', param: 'artifactId' },
    'navigate.toFile':     { kind: 'file', param: 'fileId' },
  };

  constructor(private readonly deps: PluginBridgeControllerDependencies) {}

  async handle(call: PluginBridgeCall): Promise<unknown> {
    const { permissions } = this.deps;
    if (!permissions.isActive(call.pluginId)) throw this.fail('permission_denied', 'This plugin is disabled.');
    if (typeof call.method !== 'string' || !PluginBridgeController.METHODS.has(call.method)) throw this.fail('unknown_method', 'Unknown method.');
    const method = call.method as PluginBridgeMethod;
    const required = PLUGIN_METHOD_PERMISSIONS[method] ?? undefined;
    if (required && !permissions.check(call.pluginId, required)) throw this.fail('permission_denied', `Permission "${ required }" is not granted.`);
    const generation = permissions.generation(call.pluginId);
    if ((method.startsWith('chat.') || method.startsWith('navigate.')) && !call.threadId) throw this.notInChat();
    const params: Readonly<Record<string, unknown>> = call.params && typeof call.params === 'object' ? call.params : {};

    return this.respond(call, required, generation, async() => {
      switch (method) {
      case 'host.info': return this.hostInfo(call);
      case 'theme.tokens': return this.deps.theme.tokens();
      case 'chat.agents.list': return this.afterAwait(call, required, generation, this.deps.data.agents(call.threadId));
      case 'chat.results.list': return this.afterAwait(call, required, generation, this.deps.data.results(call.threadId));
      case 'chat.decisions.list': return this.afterAwait(call, required, generation, this.deps.data.decisions(call.threadId));
      case 'chat.files.list': return this.afterAwait(call, required, generation, this.deps.data.files(call.threadId));
      case 'chat.artifacts.list': return this.afterAwait(call, required, generation, Promise.resolve(this.deps.data.artifacts(call.threadId)));
      case 'navigate.toMessage':
      case 'navigate.toDecision':
      case 'navigate.toArtifact':
      case 'navigate.toFile': return this.navigate(call, PluginBridgeController.NAVIGATE[method], params, required, generation);
      case 'storage.get': return this.afterAwait(call, required, generation, this.storage(() => this.deps.storage.get(call.pluginId, params.key)));
      case 'storage.set': return this.afterAwait(call, required, generation, this.storage(() => this.deps.storage.set(call.pluginId, params.key, params.value).then(() => ({ saved: true }))));
      // PR2's registry answers these itself (asking isTopicGranted); they never legitimately reach here.
      case 'bridge.subscribe':
      case 'bridge.unsubscribe': throw this.fail('unavailable', 'Subscriptions are handled by the host.');
      }
    });
  }

  /** PR2 asks this at `bridge.subscribe` and before every push (contract Amendment 1). */
  isTopicGranted(view: PluginBridgeView, topic: PluginBridgeTopic): boolean {
    return this.deps.topics.allows(view, topic);
  }

  private hostInfo(call: PluginBridgeCall): PluginHostInfo {
    const entry = this.deps.permissions.entry(call.pluginId);
    if (!entry) throw this.fail('permission_denied', 'This plugin is disabled.');
    return {
      protocol:    PLUGIN_BRIDGE_PROTOCOL_VERSION,
      sdkRange:    `^${ PLUGIN_HOST_API_VERSION }`,
      pluginId:    call.pluginId,
      version:     entry.version,
      slot:        call.slot,
      permissions: this.deps.permissions.permissions(call.pluginId),
    };
  }

  /** Jumps only to an item of the view's own chat, and only through the view's own host page. */
  private async navigate(
    call: PluginBridgeCall,
    target: { kind: PluginNavigateKind; param: string },
    params: Readonly<Record<string, unknown>>,
    permission: PluginPermission | undefined,
    generation: number,
  ): Promise<{ ok: true }> {
    const id = params[target.param];
    if (typeof id !== 'string' || !id.trim() || id.length > PluginBridgeController.MAX_ID) throw this.fail('invalid_params', `${ target.param } is required.`);
    const owned = await this.afterAwait(call, permission, generation, this.deps.data.owns(call.threadId, target.kind, id));
    this.assertAuthorization(call, permission, generation);
    if (!owned) throw this.fail('not_found', 'No such item in this chat.');
    const view = this.currentView(call);
    const host = this.deps.hosts.get(call.viewId);
    if (!view || view.threadId !== call.threadId || !host) throw this.fail('unavailable', 'This view is no longer shown.');
    this.assertAuthorization(call, permission, generation);
    const event: PluginHostNavigateEvent = { threadId: call.threadId, kind: target.kind, id };
    host.send(PLUGIN_HOST_NAVIGATE_CHANNEL, event);
    return { ok: true };
  }

  private async respond<T>(call: PluginBridgeCall, permission: PluginPermission | undefined, generation: number, work: () => Promise<T>): Promise<T> {
    try {
      const result = await work();
      this.assertAuthorization(call, permission, generation);
      return result;
    } catch (error) {
      this.assertAuthorization(call, permission, generation);
      throw error;
    }
  }

  private async afterAwait<T>(call: PluginBridgeCall, permission: PluginPermission | undefined, generation: number, promise: Promise<T>): Promise<T> {
    try {
      const result = await promise;
      this.assertAuthorization(call, permission, generation);
      return result;
    } catch (error) {
      this.assertAuthorization(call, permission, generation);
      throw error;
    }
  }

  private assertAuthorization(call: PluginBridgeCall, permission: PluginPermission | undefined, generation: number): void {
    if (!this.deps.permissions.isActive(call.pluginId) || this.deps.permissions.generation(call.pluginId) !== generation
      || permission && !this.deps.permissions.check(call.pluginId, permission)) {
      throw this.fail('permission_denied', 'Plugin permission changed while the request was in progress.');
    }
  }

  private storage<T>(work: () => Promise<T>): Promise<T> {
    try {
      return work().catch(error => this.storageFailure(error));
    } catch (error) {
      return Promise.reject(this.storageFailure(error));
    }
  }

  private storageFailure(error: unknown): never {
    if (error instanceof PluginStorageError) throw this.fail('invalid_params', error.message);
    throw error;
  }

  private currentView(call: PluginBridgeCall): PluginBoundView | null {
    return this.deps.views.list(view => view.viewId === call.viewId && view.pluginId === call.pluginId)[0] ?? null;
  }

  private notInChat(): PluginBridgeFailure {
    return this.fail('unavailable', 'This view is not attached to a chat.');
  }

  private fail(code: PluginBridgeFailure['code'], message: string): PluginBridgeFailure {
    return new PluginBridgeFailure(code, message);
  }
}
