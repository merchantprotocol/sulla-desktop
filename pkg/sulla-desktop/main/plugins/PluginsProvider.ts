// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { app, ipcMain, session } from 'electron';

import { MarketplacePluginBundleSource } from './MarketplacePluginBundleSource';
import { PluginBridgeController } from './PluginBridgeController';
import type { PluginBridgeCall, PluginBridgeView } from './PluginBridgeHandler';
import { PluginDataService } from './PluginDataService';
import {
  ElectronPluginChangeNotifier, ElectronPluginGuestLookup, ElectronPluginHostTrust, ElectronPluginThemeMode, MainPluginChatSources,
} from './PluginElectronAdapters';
import { PluginEventHub } from './PluginEventHub';
import { PluginInstaller } from './PluginInstaller';
import { PluginIpcController } from './PluginIpcController';
import { PluginLifecycleService } from './PluginLifecycleService';
import { PluginPackageVerifier } from './PluginPackageVerifier';
import { PluginPermissionService } from './PluginPermissionService';
import { PluginSandboxHost } from './PluginSandboxHost';
import { PluginStorageRepository } from './PluginStorageRepository';
import { PluginStore } from './PluginStore';
import { PluginThemeTokenProvider } from './PluginThemeTokens';
import { PluginThreadProjectionStore } from './PluginThreadProjectionStore';
import { PluginTopicPolicy } from './PluginTopicPolicy';
import { PluginViewHosts } from './PluginViewHosts';
import { PluginTrustPolicy, TrustedPluginPublisherKeysFile } from './TrustedPluginPublisherKeys';

import { CLOUD_API_BASE } from '@pkg/main/cloud/cloudEndpoints';
import type { IpcController, IpcRegistrar } from '@pkg/main/ipc/IpcController';
import type { PluginBridgeTopic } from '@pkg/shared/plugins/PluginBridgeProtocol';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

/**
 * Composition root for plugins in main: store, permissions, sandbox (PR2), chat data bridge and
 * the host `plugins:*` channels. Constructing it has no side effects; register() wires it once.
 */
export class PluginsProvider implements IpcController {
  private registered = false;

  constructor(private readonly ipc: IpcRegistrar = ipcMain as unknown as IpcRegistrar) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;
    const logger = Logging.background;
    const scheduler = { now: () => Date.now(), setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms), clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
    const rootDir = path.join(app.getPath('userData'), 'plugins');

    let sandbox: PluginSandboxHost | undefined;
    let bridge: PluginBridgeController | undefined;
    let lifecycle: PluginLifecycleService | undefined;
    const store = new PluginStore(rootDir, { clean: async id => { await sandbox?.partitions.clean(id) } });
    const permissions = new PluginPermissionService(store);
    const topics = new PluginTopicPolicy(permissions);
    sandbox = new PluginSandboxHost({
      app,
      sessions:    session,
      userDataDir: app.getPath('userData'),
      versions:    permissions,
      integrity:  {
        verifyActive: async id => {
          const active = await store.load(id);
          return active ? { version: active.version, dir: active.dir } : null;
        },
        reportIntegrityFailure: id => {
          void lifecycle?.reportIntegrityFailure(id).catch(error => logger.warn(`[plugins] integrity failure handling failed: ${ error instanceof Error ? error.message : String(error) }`));
        },
      },
      grants:      permissions,
      preloadPath: path.join(paths.resources, 'pluginGuestPreload.js'),
      // The registry calls back only after views bind, by which time the controller exists.
      bridge:      {
        handle:         (call: PluginBridgeCall) => (bridge as PluginBridgeController).handle(call),
        isTopicGranted: (view: PluginBridgeView, topic: PluginBridgeTopic) => topics.allows(view, topic),
      },
      scheduler,
      bindingState: permissions,
      logger,
    });

    const chat = new MainPluginChatSources();
    const projection = new PluginThreadProjectionStore();
    const data = new PluginDataService({ agents: chat, decisions: chat, results: chat, files: chat, projection });
    const theme = new PluginThemeTokenProvider(new ElectronPluginThemeMode());
    const hosts = new PluginViewHosts();
    const views = sandbox.views;
    const events = new PluginEventHub({ views, topics, permissions, data, projection, theme, sources: chat, scheduler, logger });
    bridge = new PluginBridgeController({ permissions, data, storage: new PluginStorageRepository(rootDir), theme, topics, views, hosts });

    const verifier = new PluginPackageVerifier(new TrustedPluginPublisherKeysFile(), PluginTrustPolicy.fromCloudOrigin(CLOUD_API_BASE));
    const installer = new PluginInstaller(new MarketplacePluginBundleSource(), verifier, store);
    lifecycle = new PluginLifecycleService(store, installer, permissions, sandbox, new ElectronPluginChangeNotifier());
    new PluginIpcController(this.ipc, {
      trust: new ElectronPluginHostTrust(), guests: new ElectronPluginGuestLookup(), views, hosts, events, permissions, lifecycle, projection,
    }).register();

    sandbox.install();
    events.start();
    void permissions.refreshAll().catch(error => logger.warn(`[plugins] could not load installed plugins: ${ error instanceof Error ? error.message : String(error) }`));
  }
}
