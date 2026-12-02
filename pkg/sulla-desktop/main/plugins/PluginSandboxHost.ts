// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginBridgeHandler } from './PluginBridgeHandler';
import type { PluginNetworkGrants } from './PluginNetworkPolicy';
import type { PluginVersionDirectory, PluginVersionIntegrity } from './PluginProtocolHandler';
import { PluginSessionManager, type PluginSessionFactory } from './PluginSessionManager';
import type { PluginSessionPolicyLogger } from './PluginSessionPolicy';
import { PluginViewRegistry, type PluginViewBindingState, type PluginViewScheduler } from './PluginViewRegistry';
import { PluginWebviewGuard, type PluginWebviewApp } from './PluginWebviewGuard';

export interface PluginSandboxHostDependencies {
  /** Electron `app` (for `web-contents-created`). */
  app:          PluginWebviewApp;
  /** Electron `session` module (`fromPartition`). */
  sessions:     PluginSessionFactory;
  /** `app.getPath('userData')`; partitions live under `<userData>/Partitions`. */
  userDataDir:  string;
  /** Plugin store: active, integrity-checked version directory per plugin. */
  versions:     PluginVersionDirectory;
  /** Fresh active-version verification; mismatch disables/reports through the store lifecycle. */
  integrity:    PluginVersionIntegrity;
  /** Permission service: granted https origins per plugin. */
  grants:       PluginNetworkGrants;
  /** Absolute path of resources/pluginGuestPreload.js. */
  preloadPath:  string;
  /** Bridge controller (sub-PR 3). */
  bridge:       PluginBridgeHandler;
  scheduler:    PluginViewScheduler;
  /** Synchronous snapshot of the active version and effective grants, kept current by the store lifecycle. */
  bindingState: PluginViewBindingState;
  logger:       PluginSessionPolicyLogger;
}

/**
 * Composition root for the plugin sandbox. The plugins provider builds one,
 * calls `install()` once at startup (before any window can attach a plugin
 * webview), hands `partitions` to the plugin store as its PluginPartitionCleaner,
 * and binds views through `views` when the trusted host calls `plugins:bind-view`.
 */
export class PluginSandboxHost {
  readonly partitions: PluginSessionManager;
  readonly views: PluginViewRegistry;
  private readonly guard: PluginWebviewGuard;

  constructor(deps: PluginSandboxHostDependencies) {
    this.partitions = new PluginSessionManager(deps.sessions, deps.versions, deps.grants, deps.integrity, deps.userDataDir, deps.logger);
    this.views = new PluginViewRegistry(this.partitions, deps.bridge, deps.scheduler, deps.logger, deps.bindingState);
    this.guard = new PluginWebviewGuard(deps.app, this.partitions, deps.versions, deps.preloadPath, deps.logger);
  }

  install(): void {
    this.guard.install();
  }

  /** Stop and unbind every guest for a plugin before its active state or permissions change. */
  closePlugin(pluginId: string): void {
    this.views.closePlugin(pluginId, 'disabled');
  }

  /** Stop a plugin everywhere (disable/uninstall/integrity failure), then wipe its storage when uninstalling. */
  async shutdownPlugin(pluginId: string, options: { clearStorage: boolean }): Promise<void> {
    this.closePlugin(pluginId);
    if (options.clearStorage) await this.partitions.clean(pluginId);
  }
}
