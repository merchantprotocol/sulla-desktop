// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcMain, net, powerMonitor } from 'electron';
import path from 'node:path';

import { NetworkResumeMonitor, type NetworkResumePowerSource, type NetworkStatusSource } from '../../cloud/networkResumeMonitor';
import { MacLinkRegistry } from '../MacLinkRegistry';
import type { PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import { DirectTailscaleRoute, type LinkReconnectSignals } from './DirectTailscaleRoute';
import { CloudRelayLinkRouteAdapter } from './CloudRelayLinkRouteAdapter';
import { LinkJournal } from './LinkJournal';
import { MacLinkStatsIpcController, type MacLinkIpcMain } from './MacLinkStatsIpcController';
import { RealMacLink } from './RealMacLink';
import type { LinkRoute } from './LinkRoute';
import { SystemLinkClock } from './LinkClock';
import type { TailnetProviderRegistry } from './TailnetAgentRegistry';

export interface LocalMacDeviceIdProvider { deviceId(): string | Promise<string> }

export interface MacLinkServiceDependencies {
  peerDirectory: PeerDirectory;
  peerAuthenticator: PeerAuthenticator;
  localDevice: LocalMacDeviceIdProvider;
  userDataPath: string;
  ipcMain?: MacLinkIpcMain;
  /** Resolved once for each direct dial so built-in/system Tailscale mode switches are observed. */
  tailnetProviders?: TailnetProviderRegistry;
  /** Other transports; the landed S5 Cloud route is wired by this provider. */
  additionalRoutes?: readonly LinkRoute[];
  reconnectSignals?: LinkReconnectSignals;
}

/** Uses Electron power/network signals to promptly re-dial after wake and connectivity return. */
class ElectronLinkReconnectSignals implements LinkReconnectSignals {
  private readonly listeners = new Set<() => void>();
  private readonly network: NetworkResumeMonitor;
  private started = false;
  private readonly onResume = (): void => this.emit();
  private readonly onOnline = (): void => this.emit();

  constructor() {
    const power: NetworkResumePowerSource = {
      on: (event, listener) => { powerMonitor.on(event, listener) },
      removeListener: (event, listener) => { powerMonitor.removeListener(event, listener) },
    };
    const status: NetworkStatusSource = { isOnline: () => net.isOnline() };
    this.network = new NetworkResumeMonitor({ power, net: status });
    this.network.on('online', this.onOnline);
  }

  onReconnect(listener: () => void): () => void {
    this.listeners.add(listener);
    if (!this.started) {
      this.started = true;
      powerMonitor.on('resume', this.onResume);
      this.network.start();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  }

  shutdown(): void { this.stop() }

  private stop(): void {
    if (!this.started) return;
    this.started = false;
    powerMonitor.removeListener('resume', this.onResume);
    this.network.stop();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* Reconnect observers are isolated. */ }
    }
  }
}

/**
 * Startup composition root. Pairing owns the concrete directory and key signer;
 * it calls configure() once those services exist, using only the frozen interfaces.
 */
export class MacLinkServiceProvider {
  private dependencies?: MacLinkServiceDependencies;
  private link?: RealMacLink;
  private directRoute?: DirectTailscaleRoute;
  private statsIpc?: MacLinkStatsIpcController;
  private reconnectSignals?: LinkReconnectSignals & { shutdown?: () => void };
  private startupRequested = false;
  private starting?: Promise<RealMacLink | undefined>;

  configure(dependencies: MacLinkServiceDependencies): Promise<RealMacLink | undefined> {
    this.dependencies = dependencies;
    // One explicit Epic A/S1 wiring point: pass its durable PeerDirectory,
    // PeerAuthenticator, the existing Desktop device identity, and Electron paths.
    return this.startupRequested ? this.startConfigured() : Promise.resolve(undefined);
  }

  async startConfigured(): Promise<RealMacLink | undefined> {
    this.startupRequested = true;
    if (this.link) return this.link;
    if (!this.dependencies) return undefined;
    if (this.starting) return this.starting;
    this.starting = this.create(this.dependencies).finally(() => { this.starting = undefined });
    return this.starting;
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    const link = this.link;
    this.link = undefined;
    this.statsIpc?.unregister();
    this.statsIpc = undefined;
    this.directRoute?.shutdown();
    this.directRoute = undefined;
    MacLinkRegistry.installUpgradeEndpoint(undefined);
    this.reconnectSignals?.shutdown?.();
    this.reconnectSignals = undefined;
    if (link) await link.close();
  }

  private async create(dependencies: MacLinkServiceDependencies): Promise<RealMacLink> {
    const localId = await dependencies.localDevice.deviceId();
    const clock = new SystemLinkClock();
    const journal = new LinkJournal(path.join(dependencies.userDataPath, 'mac-link', 'link.journal'));
    await journal.initialize();
    const reconnectSignals = dependencies.reconnectSignals ?? new ElectronLinkReconnectSignals();
    const direct = new DirectTailscaleRoute(
      dependencies.peerDirectory,
      dependencies.peerAuthenticator,
      () => localId,
      clock,
      reconnectSignals,
      dependencies.tailnetProviders,
    );
    const cloud = new CloudRelayLinkRouteAdapter(
      dependencies.peerDirectory,
      dependencies.peerAuthenticator,
      () => localId,
      clock,
    );
    const link = new RealMacLink(
      dependencies.peerDirectory,
      dependencies.peerAuthenticator,
      () => localId,
      journal,
      clock,
      [direct, cloud, ...(dependencies.additionalRoutes ?? []).filter(route => route.kind !== 'cloud')],
    );
    this.directRoute = direct;
    this.link = link;
    this.reconnectSignals = reconnectSignals as LinkReconnectSignals & { shutdown?: () => void };
    MacLinkRegistry.install(link);
    MacLinkRegistry.installUpgradeEndpoint(direct);
    this.statsIpc = new MacLinkStatsIpcController(dependencies.ipcMain ?? ipcMain, link);
    this.statsIpc.register();
    return link;
  }
}

export const macLinkServiceProvider = new MacLinkServiceProvider();
