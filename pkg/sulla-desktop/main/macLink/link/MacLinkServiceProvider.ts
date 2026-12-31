// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app, ipcMain, net, powerMonitor } from 'electron';
import path from 'node:path';

import { NetworkResumeMonitor, type NetworkResumePowerSource, type NetworkStatusSource } from '../../cloud/networkResumeMonitor';
import { desktopDeviceIdentity } from '../../cloud/device/DesktopDeviceIdentity';
import { MacLinkRegistry } from '../MacLinkRegistry';
import type { PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import { MacLinkServices } from '../pairing/MacLinkServices';
import type { LanBonjourAdvertiser } from '../pairing/LanBonjourAdvertiser';
import type { PeerAddressProvider } from '../pairing/LanBonjourPeerProvider';
import type { MacPairingService } from '../pairing/MacPairingService';
import { DirectLinkRoute, type LinkReconnectSignals } from './DirectLinkRoute';
import { CloudRelayLinkRouteAdapter } from './CloudRelayLinkRouteAdapter';
import { LinkJournal } from './LinkJournal';
import { MacLinkStatsIpcController, type MacLinkIpcMain } from './MacLinkStatsIpcController';
import { RealMacLink } from './RealMacLink';
import { MAC_LINK_SOCKET_PATH, type LinkRoute, type MacLinkEndpointHost } from './LinkRoute';
import { SystemLinkClock } from './LinkClock';
import type { TailnetProviderRegistry } from './TailnetAgentRegistry';

export interface LocalMacDeviceIdProvider { deviceId(): string | Promise<string> }

export interface MacLinkServiceDependencies {
  peerDirectory: PeerDirectory;
  peerAuthenticator: PeerAuthenticator;
  localDevice: LocalMacDeviceIdProvider;
  userDataPath: string;
  ipcMain?: MacLinkIpcMain;
  /** Dedicated S1 LAN/tailnet listener; the PWA/Remote Access server is not a link host. */
  endpointHost?: MacLinkEndpointHost;
  /** Resolved once for each direct dial so built-in/system Tailscale mode switches are observed. */
  tailnetProviders?: TailnetProviderRegistry;
  /** LAN-only mDNS addresses are candidates; the direct route still authenticates the pinned key. */
  peerAddresses?: PeerAddressProvider;
  lanBonjourAdvertiser?: LanBonjourAdvertiser;
  pairingLifecycle?: Pick<MacPairingService, 'setLinkRunning'>;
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
      on: (event, listener) => {
        if (event === 'resume') powerMonitor.on('resume', listener);
        else powerMonitor.on('unlock-screen', listener);
      },
      removeListener: (event, listener) => {
        if (event === 'resume') powerMonitor.removeListener('resume', listener);
        else powerMonitor.removeListener('unlock-screen', listener);
      },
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
  private directRoute?: DirectLinkRoute;
  private statsIpc?: MacLinkStatsIpcController;
  private reconnectSignals?: LinkReconnectSignals & { shutdown?: () => void };
  private unmountLinkEndpoint?: () => void;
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

  /** Configure from the pairing composition root once its durable services are installed. */
  async configureFromInstalledServices(): Promise<RealMacLink | undefined> {
    const services = MacLinkServices.current();
    if (!services) return undefined;
    await this.configure({
      peerDirectory: services.directory,
      peerAuthenticator: services.authenticator,
      localDevice: { deviceId: async() => (await desktopDeviceIdentity().deviceId()).value },
      userDataPath: app.getPath('userData'),
      tailnetProviders: services.tailnetProviderRegistry,
      endpointHost: services.macLinkEndpointHost,
      peerAddresses: services.lanBonjourPeerProvider,
      lanBonjourAdvertiser: services.lanBonjourAdvertiser,
      pairingLifecycle: services.pairing,
    });
    return this.startConfigured();
  }

  async stop(): Promise<void> {
    if (this.starting) await this.starting.catch(() => undefined);
    this.dependencies?.pairingLifecycle?.setLinkRunning(false);
    this.dependencies?.peerAddresses?.setReconnectSignals(undefined);
    this.dependencies?.lanBonjourAdvertiser?.setReconnectSignals(undefined);
    const link = this.link;
    this.link = undefined;
    this.statsIpc?.unregister();
    this.statsIpc = undefined;
    this.directRoute?.shutdown();
    this.directRoute = undefined;
    this.unmountLinkEndpoint?.();
    this.unmountLinkEndpoint = undefined;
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
    // Pairing owns the pinned-key authenticator; direct and Cloud use the same
    // route-independent transcript verification path from that service.
    const proofProvider = dependencies.peerAuthenticator;
    const reconnectSignals = dependencies.reconnectSignals ?? new ElectronLinkReconnectSignals();
    const direct = new DirectLinkRoute(
      dependencies.peerDirectory,
      () => localId,
      () => journal.incarnationId,
      proofProvider,
      clock,
      reconnectSignals,
      dependencies.tailnetProviders,
      dependencies.peerAddresses,
    );
    const cloud = new CloudRelayLinkRouteAdapter(
      dependencies.peerDirectory,
      () => localId,
      () => journal.incarnationId,
      proofProvider,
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
    this.unmountLinkEndpoint = dependencies.endpointHost?.mount(MAC_LINK_SOCKET_PATH, direct);
    this.statsIpc = new MacLinkStatsIpcController(dependencies.ipcMain ?? ipcMain, link);
    this.statsIpc.register();
    dependencies.peerAddresses?.setReconnectSignals(reconnectSignals);
    dependencies.lanBonjourAdvertiser?.setReconnectSignals(reconnectSignals);
    dependencies.pairingLifecycle?.setLinkRunning(true);
    return link;
  }
}

export const macLinkServiceProvider = new MacLinkServiceProvider();
