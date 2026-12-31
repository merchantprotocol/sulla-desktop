// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { app } from 'electron';

import { hostPort } from '@pkg/utils/instance';
import type { RemoteAccessConfig } from '@pkg/shared/remoteAccess';
import type { TailnetStatus } from '@pkg/shared/tailscale';

import { DEFAULT_MAC_LINK_LOCAL_PORT, DEFAULT_REMOTE_LOCAL_PORT, RemoteAccessAuth } from './RemoteAccessAuth';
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
import { TailscaleServeService, type TailscaleCliProvider, type TailscaleCliProviderStatus } from './TailscaleServeService';

interface SullaTailscaleApiContract {
  cli(): { binary: string; baseArgs: string[] } | null;
  status(): Promise<TailnetStatus>;
  agentFor(url: string): Promise<import('http').Agent>;
}

interface SullaTailscaleModuleContract {
  SullaTailscale?: { instance(): SullaTailscaleApiContract };
}

/** Lazily adapts the built-in runtime without a static dependency on its Epic C module. */
class BuiltInTailscaleCliProvider implements TailscaleCliProvider {
  private instancePromise: Promise<SullaTailscaleApiContract | null> | null = null;

  constructor(private readonly loadModule: () => Promise<unknown> = async() => {
    return import('@pkg/main/tailscale/SullaTailscale');
  }) {}

  async cli(): Promise<{ binary: string; baseArgs: string[] } | null> {
    return (await this.getInstance())?.cli() ?? null;
  }

  async status(): Promise<TailscaleCliProviderStatus | null> {
    const instance = await this.getInstance();
    return instance ? instance.status() : null;
  }

  async agentFor(url: string): Promise<import('http').Agent> {
    const instance = await this.getInstance();
    if (!instance) throw new Error('Built-in Tailscale runtime is unavailable');
    return instance.agentFor(url);
  }

  private getInstance(): Promise<SullaTailscaleApiContract | null> {
    if (!this.instancePromise) {
      this.instancePromise = this.loadModule().then((loaded) => {
        const runtime = loaded as SullaTailscaleModuleContract;
        return runtime.SullaTailscale?.instance() ?? null;
      }).catch((error: unknown) => {
        // Reset so the next call retries instead of caching the failure forever.
        this.instancePromise = null;
        console.warn('[RemoteAccess] Built-in Tailscale runtime failed to load:', error instanceof Error ? error.message : String(error));
        return null;
      });
    }
    return this.instancePromise;
  }
}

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

    const networkDnsDomain = this.getNetworkDnsDomain();
    const auth = new RemoteAccessAuth(new SettingsRemoteAuthStorage(), undefined, networkDnsDomain);
    const tailscale = new TailscaleServeService({
      cliProvider:      new BuiltInTailscaleCliProvider(),
      networkDnsDomain,
    });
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
      networkDnsDomain,
      getAppVersion:      () => {
        try { return app.getVersion(); } catch { return 'dev'; }
      },
      onClientsChanged: () => coordinatorRef?.notifyClientsChanged(),
    });

    const coordinator = new RemoteAccessCoordinator(auth, tailscale, tabs, chat, server, new ElectronRemotePairingNotifier());
    coordinatorRef = coordinator;

    // Ensure isolated test instances offset the default loopback port cleanly.
    const defaultPort = hostPort(DEFAULT_REMOTE_LOCAL_PORT);
    const defaultMacLinkPort = hostPort(DEFAULT_MAC_LINK_LOCAL_PORT);
    if (defaultPort !== DEFAULT_REMOTE_LOCAL_PORT || defaultMacLinkPort !== DEFAULT_MAC_LINK_LOCAL_PORT) {
      void auth.initialize().then(() => {
        const config = auth.getConfig();
        const patch: Partial<RemoteAccessConfig> = {};
        if (config.localPort === DEFAULT_REMOTE_LOCAL_PORT) patch.localPort = defaultPort;
        if ((config.macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT) === DEFAULT_MAC_LINK_LOCAL_PORT) patch.macLinkPort = defaultMacLinkPort;
        return Object.keys(patch).length ? auth.updateConfig(patch) : undefined;
      }).catch(() => undefined);
    }

    this.instance = { auth, coordinator, tabs, server };
    return this.instance;
  }

  private getNetworkDnsDomain(): string {
    return process.env.SULLA_NET_DNS_DOMAIN?.trim().toLowerCase().replace(/^\.+|\.+$/g, '')
      || 'n.sulladesktop.com';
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
