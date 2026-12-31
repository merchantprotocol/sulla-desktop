// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

import { hostPort } from '@pkg/utils/instance';

import { DEFAULT_REMOTE_LOCAL_PORT, RemoteAccessAuth } from './RemoteAccessAuth';
import { RemoteAccessCoordinator } from './RemoteAccessCoordinator';
import {
  DesktopRemoteAgentChannelAdapter,
  DesktopRemoteAgentsCatalog,
  DesktopRemoteDecisionBroker,
  DesktopRemoteSleepHold,
  DesktopRemoteThreadActivityProvider,
  ElectronRemotePairingNotifier,
  ElectronRemoteTabWindowDispatcher,
  PostgresRemoteHistoryStore,
  SettingsRemoteAuthStorage,
} from './RemoteAccessRuntimeAdapters';
import { RemoteAccessServer } from './RemoteAccessServer';
import { RemoteChatBridge } from './RemoteChatBridge';
import { DesktopRemoteHeartbeatController } from './RemoteHeartbeatAdapter';
import { RemoteTabRegistry } from './RemoteTabRegistry';
import { TailscaleServeService } from './TailscaleServeService';

/**
 * Composition root for Tailscale Remote Access & Mobile PWA.
 * Lazily constructs all services once and resolves static PWA assets for both
 * development checkouts and packaged Electron builds.
 */
export class RemoteAccessServiceProvider {
  private instance: {
    auth:        RemoteAccessAuth;
    coordinator: RemoteAccessCoordinator;
    tabs:        RemoteTabRegistry;
    server:      RemoteAccessServer;
  } | null = null;

  getCoordinator(): RemoteAccessCoordinator {
    return this.ensure().coordinator;
  }

  /** Shared auth state for sibling main-process features that must mint or inspect pairing codes. */
  getAuth(): RemoteAccessAuth {
    return this.ensure().auth;
  }

  getTabRegistry(): RemoteTabRegistry {
    return this.ensure().tabs;
  }

  private ensure() {
    if (this.instance) return this.instance;

    const auth = new RemoteAccessAuth(new SettingsRemoteAuthStorage());
    const tailscale = new TailscaleServeService();
    const tabs = new RemoteTabRegistry(new ElectronRemoteTabWindowDispatcher());
    const chat = new RemoteChatBridge(
      () => new DesktopRemoteAgentChannelAdapter(),
      new PostgresRemoteHistoryStore(),
      new DesktopRemoteDecisionBroker(),
      new DesktopRemoteAgentsCatalog(),
      tabs,
      new DesktopRemoteSleepHold(),
      new DesktopRemoteThreadActivityProvider(),
    );

    let coordinatorRef: RemoteAccessCoordinator | null = null;
    const server = new RemoteAccessServer({
      auth,
      tabs,
      chat,
      heartbeat:          new DesktopRemoteHeartbeatController(),
      staticDir:          this.resolvePwaStaticDir(),
      getTailscaleStatus: () => coordinatorRef!.getLastTailscaleStatus(),
      getAppVersion:      () => {
        try { return app.getVersion(); } catch { return 'dev'; }
      },
      onClientsChanged: () => coordinatorRef?.notifyClientsChanged(),
    });

    const coordinator = new RemoteAccessCoordinator(auth, tailscale, tabs, chat, server, new ElectronRemotePairingNotifier());
    coordinatorRef = coordinator;

    // Ensure isolated test instances offset the default loopback port cleanly.
    const defaultPort = hostPort(DEFAULT_REMOTE_LOCAL_PORT);
    if (defaultPort !== DEFAULT_REMOTE_LOCAL_PORT) {
      void auth.initialize().then(() => {
        if (auth.getConfig().localPort === DEFAULT_REMOTE_LOCAL_PORT) {
          return auth.updateConfig({ localPort: defaultPort });
        }
        return undefined;
      }).catch(() => undefined);
    }

    this.instance = { auth, coordinator, tabs, server };
    return this.instance;
  }

  private resolvePwaStaticDir(): string {
    if (process.env.SULLA_PROJECT_DIR) {
      const devSourceDir = path.resolve(process.env.SULLA_PROJECT_DIR, 'pkg/sulla-desktop/remote-web');
      if (fs.existsSync(path.join(devSourceDir, 'index.html'))) return devSourceDir;
    }

    const roots: string[] = [];
    try {
      const appPath = app?.getAppPath?.();
      if (appPath) roots.push(appPath);
    } catch { /* electron app unavailable in unit tests */ }
    if (process.env.SULLA_PROJECT_DIR) roots.push(process.env.SULLA_PROJECT_DIR);
    roots.push(process.cwd());

    const candidates: string[] = [];
    for (const root of roots) {
      candidates.push(
        path.resolve(root, 'dist/app/remote-web'),
        path.resolve(root, 'remote-web'),
        path.resolve(root, 'pkg/sulla-desktop/remote-web'),
      );
    }
    for (const candidate of candidates) {
      if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
    }
    return candidates[candidates.length - 1] ?? path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web');
  }
}

export const remoteAccessProvider = new RemoteAccessServiceProvider();
