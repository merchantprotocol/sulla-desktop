// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app } from 'electron';

import { CLOUD_API_BASE } from '@pkg/main/cloud/cloudEndpoints';
import { SessionBindProof } from '@pkg/main/cloud/device/SessionBindProof';
import { TailscaleBinaryLocator } from './TailscaleBinaryLocator';
import { SullaSettingsTailscaleStore } from './TailscaleEnabledStore';
import { TailscaleError } from './TailscaleError';
import { TailnetDialer } from './TailnetDialer';
import { TailnetPeerDirectory } from './TailnetPeerDirectory';
import { BuiltInTailscaled, NodeCommandExecutor, TailscaleHostNameProvider } from './TailscaleProcess';
import { TailscaleLocalClient } from './TailscaleLocalClient';
import { DeviceSessionProofServer } from './DeviceSessionProofServer';
import { SullaNetdProcess } from './SullaNetdProcess';

import type { Dispatcher } from 'undici';
import type { TailscaleEnabledStore } from './TailscaleEnabledStore';
import type { TailnetDialRoute } from './TailnetDialer';
import type { CommandExecutor } from './TailscaleProcess';
import type { SullaNetdDevice, SullaNetdState } from './SullaNetdControlClient';
import type { DeviceProofIdentity } from './DeviceSessionProofServer';
import type {
  SullaNetDevice, TailnetApprovalState, TailnetDialOptions, TailnetEvent, TailnetMode, TailnetPeer, TailnetStatus,
} from '@pkg/shared/tailscale';
import type { TailscaleStatusResponse } from './TailscaleLocalClient';

export { TailscaleError } from './TailscaleError';

interface BackendTarget {
  mode: 'built-in';
  client: TailscaleLocalClient;
  netdState: SullaNetdState | null;
}

/** Scoped short-lived Sulla Cloud runtime credential used when container vault hides the master JWT. */
export interface SullaNetRuntimeToken {
  token: string;
  expiresAt?: string;
}

/** The Cloud session surface used by the local network runtime. */
export interface SullaCloudSessionPort {
  isSignedIn(): Promise<boolean>;
  getAccessToken(): Promise<string>;
  getNetToken?(): Promise<SullaNetRuntimeToken | null>;
  deviceIdentity(): Promise<DeviceProofIdentity>;
}

/** Optional adapter for the LAN/code peers owned by the Mac-link subsystem. */
export interface MacLinkRegistryPort {
  listDevices?(): Promise<SullaNetDevice[]> | SullaNetDevice[];
  revokePeer?(deviceId: string): Promise<void> | void;
  markRevokedByPeer?(deviceId: string): Promise<void> | void;
}

export type SullaTailscaleEvent = TailnetEvent
  | { type: 'devices-changed'; devices: SullaNetDevice[] }
  | { type: 'approval-requested'; device: SullaNetDevice };
export type SullaTailscaleListener = (event: SullaTailscaleEvent) => void;

export interface SullaTailscaleDeps {
  enabledStore?: TailscaleEnabledStore;
  locator?: TailscaleBinaryLocator;
  /** Retained for compatibility; this runtime intentionally never selects OS-managed Tailscale. */
  systemDetector?: unknown;
  daemon?: BuiltInTailscaled;
  netd?: SullaNetdProcess;
  proofServer?: DeviceSessionProofServer;
  cloudSession?: SullaCloudSessionPort;
  macLinkRegistry?: () => Promise<MacLinkRegistryPort | null> | MacLinkRegistryPort | null;
  executor?: CommandExecutor;
  hostName?: TailscaleHostNameProvider;
  userDataPath?: () => string;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

/** Main-process Sulla network facade; it uses the bundled daemon and local Sulla control plane only. */
export class SullaTailscale {
  private static singleton: SullaTailscale | null = null;

  private readonly enabledStore: TailscaleEnabledStore;
  private readonly locator: TailscaleBinaryLocator;
  private readonly daemon: BuiltInTailscaled;
  private readonly netd: SullaNetdProcess;
  private readonly proofServer: DeviceSessionProofServer;
  private readonly cloudSession: SullaCloudSessionPort;
  private readonly macLinkRegistry?: SullaTailscaleDeps['macLinkRegistry'];
  private readonly executor: CommandExecutor;
  private readonly hostName: TailscaleHostNameProvider;
  private readonly peerDirectory = new TailnetPeerDirectory();
  private readonly listeners = new Set<SullaTailscaleListener>();
  private readonly beforeDaemonStopListeners = new Set<() => void | Promise<void>>();
  private readonly dialer: TailnetDialer;
  private readonly setInterval: typeof setInterval;
  private readonly clearInterval: typeof clearInterval;
  private activeRoute: TailnetDialRoute | null = null;
  private activeCli: { binary: string; baseArgs: string[] } | null = null;
  private statusSnapshot: TailnetStatus | null = null;
  private peerSnapshot: TailnetPeer[] | null = null;
  private devicesSnapshot: SullaNetDevice[] | null = null;
  private pendingDeviceIds = new Set<string>();
  private monitor: NodeJS.Timeout | null = null;
  private monitorRunning = false;
  private signedIn = false;
  private cloudDeviceId = '';
  private accessToken = '';
  private accessTokenExpiresAtMs = 0;
  private runtimeError: string | null = null;
  private currentNetdState: SullaNetdState | null = null;
  private lastSyncedRevision: number | null = null;
  private lastSyncedEventSeq: number | null = null;
  private lastDevicesSyncAtMs = 0;

  constructor(deps: SullaTailscaleDeps = {}) {
    this.executor = deps.executor ?? new NodeCommandExecutor();
    this.enabledStore = deps.enabledStore ?? new SullaSettingsTailscaleStore();
    this.locator = deps.locator ?? new TailscaleBinaryLocator();
    this.hostName = deps.hostName ?? new TailscaleHostNameProvider({ executor: this.executor });
    this.setInterval = deps.setInterval ?? setInterval;
    this.clearInterval = deps.clearInterval ?? clearInterval;
    this.macLinkRegistry = deps.macLinkRegistry;
    const userDataPath = deps.userDataPath ?? (() => app.getPath('userData'));
    const userData = userDataPath();
    this.daemon = deps.daemon ?? new BuiltInTailscaled(this.locator.bundledDaemonPath(), userData);
    this.netd = deps.netd ?? new SullaNetdProcess(async() => (await this.locator.bundledNetd()) ?? this.locator.bundledNetdPath(), userData);
    this.cloudSession = deps.cloudSession ?? {
      isSignedIn: async() => (await import('@pkg/main/sullaCloudAuth')).isCloudSignedIn(),
      getAccessToken: async() => (await import('@pkg/main/sullaCloudAuth')).getCurrentAccessToken(),
      getNetToken: () => this.requestScopedNetToken(),
      deviceIdentity: async() => (await import('@pkg/main/cloud/device/DesktopDeviceIdentity')).desktopDeviceIdentity(),
    };
    this.proofServer = deps.proofServer ?? new DeviceSessionProofServer(userData, () => this.cloudSession.deviceIdentity());
    this.dialer = new TailnetDialer(() => this.activeRoute);
  }

  /** Returns the process-wide Sulla network facade. */
  static instance(): SullaTailscale {
    this.singleton ??= new SullaTailscale();
    return this.singleton;
  }

  /** Restores the enabled setting and starts the private bundled runtime when enabled. */
  async start(): Promise<void> {
    let enabled = false;
    try {
      await this.daemon.reapOrphan();
      enabled = await this.enabledStore.getEnabled();
      if (!enabled) {
        await this.stopNetd();
        this.activeRoute = null;
        this.activeCli = null;
        await this.daemon.clearLogs();
        this.publishStatus(this.stoppedStatus(false, 'off'));
        return;
      }
      const target = await this.resolveTarget(true);
      if (target) await this.ensureNodeUp(target);
      this.startMonitor();
      await this.refreshAndPublish();
    } catch (error) {
      await this.notifyBeforeDaemonStop();
      await this.stopNetd().catch(() => undefined);
      await this.daemon.stop().catch(() => undefined);
      this.activeRoute = null;
      this.activeCli = null;
      this.runtimeError = this.safeError(error);
      console.warn('[Tailscale] Built-in Sulla network could not start:', this.runtimeError);
      this.publishStatus(this.stoppedStatus(enabled, enabled ? 'built-in' : 'off', error));
    }
  }

  /** Stops the monitor, proof endpoint, netd, and private daemon. */
  async stop(): Promise<void> {
    await this.notifyBeforeDaemonStop();
    this.stopMonitor();
    this.activeRoute = null;
    this.activeCli = null;
    await this.stopNetd();
    await this.daemon.stop();
  }

  /** Returns a secret-free snapshot of local Tailscale and Sulla Cloud approval state. */
  async status(): Promise<TailnetStatus> {
    const enabled = await this.enabledStore.getEnabled();
    if (!enabled) {
      this.activeRoute = null;
      this.activeCli = null;
      try { this.signedIn = await this.cloudSession.isSignedIn() } catch { this.signedIn = false }
      if (!this.signedIn) this.cloudDeviceId = '';
      await this.stopNetd();
      return this.publishStatus(this.stoppedStatus(false, 'off'));
    }
    try {
      const target = await this.resolveTarget(true);
      if (!target) return this.publishStatus(this.stoppedStatus(true, 'built-in'));
      const raw = await target.client.status();
      return this.publishStatus(this.fromStatus(target, true, raw));
    } catch (error) {
      this.activeRoute = null;
      this.activeCli = null;
      this.runtimeError = this.safeError(error);
      return this.publishStatus(this.stoppedStatus(true, 'built-in', error));
    }
  }

  /** Enables the Sulla-only runtime or fully tears it down when disabled. */
  async setEnabled(on: boolean): Promise<TailnetStatus> {
    if (!on) {
      await this.notifyBeforeDaemonStop();
      let failure: unknown;
      try { await this.enabledStore.setEnabled(false) } catch (error) { failure = error }
      this.stopMonitor();
      this.activeRoute = null;
      this.activeCli = null;
      try { await this.stopNetd() } catch (error) { failure ??= error }
      try { await this.daemon.stop() } catch (error) { failure ??= error }
      try { await this.daemon.clearLogs() } catch (error) { failure ??= error }
      const status = this.publishStatus(this.stoppedStatus(false, 'off'));
      if (failure) throw new TailscaleError('daemon_failed', 'Sulla network was stopped but cleanup did not complete cleanly', { cause: failure });
      return status;
    }
    try {
      await this.enabledStore.setEnabled(true);
      const target = await this.resolveTarget(true, true);
      if (!target) throw new TailscaleError('daemon_failed', 'The bundled Sulla network runtime is unavailable');
      await this.ensureNodeUp(target);
      this.startMonitor();
      return await this.status();
    } catch (error) {
      await this.notifyBeforeDaemonStop();
      await this.stopNetd().catch(() => undefined);
      await this.daemon.stop().catch(() => undefined);
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('daemon_failed', 'Could not enable the bundled Sulla network runtime', { cause: error });
    }
  }

  /** Refreshes Sulla Cloud auth and local status; Tailscale itself never opens an external auth page. */
  async startLogin(): Promise<{ authUrl: null }> {
    if (!(await this.enabledStore.getEnabled())) throw new TailscaleError('not_enabled', 'Enable Sulla network before signing in');
    try {
      const target = await this.resolveTarget(true);
      if (!target) throw new TailscaleError('daemon_failed', 'The bundled Sulla network runtime is unavailable');
      await this.ensureNodeUp(target);
      this.startMonitor();
      await this.refreshAndPublish();
      return { authUrl: null };
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('daemon_failed', 'Could not refresh Sulla Cloud network authentication', { cause: error });
    }
  }

  /** Logs out the local Sulla network, disables it, and removes only Sulla-owned runtime state. */
  async logout(): Promise<void> {
    let failure: unknown;
    try {
      if (await this.enabledStore.getEnabled()) {
        const target = await this.resolveTarget(false);
        if (target) {
          await this.notifyBeforeDaemonStop();
          await target.client.logout();
        }
      }
    } catch (error) { failure = error }
    try { await this.enabledStore.setEnabled(false) } catch (error) { failure ??= error }
    this.stopMonitor();
    this.activeRoute = null;
    this.activeCli = null;
    try { await this.stopNetd() } catch (error) { failure ??= error }
    try { await this.daemon.clearState() } catch (error) { failure ??= error }
    try { await this.daemon.clearLogs() } catch (error) { failure ??= error }
    this.publishStatus(this.stoppedStatus(false, 'off'));
    if (failure) throw new TailscaleError('daemon_failed', 'Sulla network logout cleanup did not complete cleanly', { cause: failure });
  }

  /** Returns account devices from netd and read-only peers from the optional Mac-link registry. */
  async devices(): Promise<SullaNetDevice[]> {
    const enabled = await this.enabledStore.getEnabled();
    if (!enabled) return this.publishDevices(await this.registryDevices([]));
    let accountDevices: SullaNetDevice[] = [];
    try {
      await this.refreshCloudAuth();
      if (this.netd.isRunning && this.signedIn && this.accessToken) {
        const source = await this.netd.control.listDevices();
        const target = this.daemon.isRunning ? await this.resolveTarget(false) : null;
        const raw = target ? await target.client.status().catch(() => ({} as TailscaleStatusResponse)) : {};
        const peers = this.peerDirectory.peers(raw);
        accountDevices = source.map(device => this.mapDevice(device, peers));
        this.lastSyncedRevision = this.currentNetdState?.revision ?? null;
        this.lastSyncedEventSeq = this.currentNetdState?.eventSeq ?? null;
        this.lastDevicesSyncAtMs = Date.now();
      }
    } catch (error) {
      this.runtimeError = this.safeError(error);
    }
    return this.publishDevices(await this.registryDevices(accountDevices));
  }

  async approveDevice(deviceId: string): Promise<void> {
    await this.withNetdAction(deviceId, client => client.approveDevice(deviceId));
  }

  async denyDevice(deviceId: string): Promise<void> {
    await this.withNetdAction(deviceId, client => client.denyDevice(deviceId));
  }

  async revokeDevice(deviceId: string): Promise<void> {
    if (!deviceId || deviceId.length > 256) throw new TypeError('A valid device id is required');
    const isOtherAccount = this.devicesSnapshot?.find(device => device.deviceId === deviceId)?.isOtherAccount === true;
    if (isOtherAccount) {
      await this.revokeRegistryPeer(deviceId);
      await this.devices();
      await this.status();
      return;
    }
    await this.withNetdAction(deviceId, async(client) => {
      await client.revokeDevice(deviceId);
      await this.revokeRegistryPeer(deviceId);
    });
  }

  private async revokeRegistryPeer(deviceId: string): Promise<void> {
    try {
      const registry = await this.macLinkRegistry?.();
      await registry?.revokePeer?.(deviceId);
      await registry?.markRevokedByPeer?.(deviceId);
    } catch { /* cross-account peer registry is optional and read-only network data must not block Cloud revoke */ }
  }

  /** Lists every other Tailscale node known to the built-in LocalAPI. */
  async peers(): Promise<TailnetPeer[]> {
    if (!(await this.enabledStore.getEnabled())) return this.publishPeers([]);
    try {
      const target = await this.resolveTarget(true);
      if (!target) return this.publishPeers([]);
      const raw = await target.client.status();
      if (raw.BackendState !== 'Running') return this.publishPeers([]);
      return this.publishPeers(this.peerDirectory.peers(raw));
    } catch { return this.publishPeers([]) }
  }

  /** Connects to a Sulla tailnet peer using the private daemon's SOCKS5 route. */
  async dial(host: string, port: number, options: TailnetDialOptions = {}): Promise<import('node:net').Socket> {
    if (!(await this.enabledStore.getEnabled())) throw new TailscaleError('not_enabled', 'Sulla network is not enabled');
    try {
      const target = await this.resolveTarget(true);
      if (!target || (await target.client.status()).BackendState !== 'Running') throw new TailscaleError('needs_login', 'Sign in to Sulla Cloud before connecting to a network peer');
      this.setRoute(target);
      return await this.dialer.dial(host, port, options);
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('peer_unreachable', `Could not connect to network peer ${ host }:${ port }`, { cause: error });
    }
  }

  /** Supplies the bundled CLI/socket pair to existing main-process Tailscale integrations. */
  cli(): { binary: string; baseArgs: string[] } | null {
    return this.activeCli ? { binary: this.activeCli.binary, baseArgs: [...this.activeCli.baseArgs] } : null;
  }

  /** Configures a node-local TCP forward on the bundled Sulla network runtime. */
  async configureTcpForward(port: number, targetPort: number | null): Promise<void> {
    const target = await this.requireRunningRoute();
    await target.client.configureTcpForward(port, targetPort);
  }

  /** Runs registered cleanup handlers before Sulla's embedded daemon is stopped or logged out. */
  onBeforeDaemonStop(listener: () => void | Promise<void>): () => void {
    this.beforeDaemonStopListeners.add(listener);
    return () => this.beforeDaemonStopListeners.delete(listener);
  }

  on(listener: SullaTailscaleListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async agentFor(url: string): Promise<import('node:http').Agent> {
    await this.requireRunningRoute();
    return this.dialer.agentFor(url);
  }

  async dispatcherFor(url: string): Promise<Dispatcher> {
    await this.requireRunningRoute();
    return this.dialer.dispatcherFor(url);
  }

  private async resolveTarget(ensureBuiltIn: boolean, resetRestartBudget = false): Promise<BackendTarget | null> {
    if (!ensureBuiltIn && !this.daemon.isRunning) return null;
    const bundle = await this.locator.bundled();
    if (!bundle || !(await this.locator.bundledNetd())) throw new TailscaleError('daemon_failed', 'Bundled Tailscale and sulla-netd binaries are not available for this platform');
    let netdState: SullaNetdState | null = null;
    try { netdState = await this.refreshCloudAuth() } catch (error) { this.runtimeError = this.safeError(error) }
    if (!this.signedIn) return null;
    if (ensureBuiltIn) await this.daemon.start(resetRestartBudget);
    const target: BackendTarget = {
      mode: 'built-in',
      client: new TailscaleLocalClient({ binary: bundle.cli, baseArgs: [`--socket=${ this.daemon.socketPath }`] }, this.executor),
      netdState,
    };
    this.setRoute(target);
    return target;
  }

  private setRoute(target: BackendTarget): void {
    this.activeRoute = { mode: 'built-in', socks5Port: this.daemon.socks5Port };
    this.activeCli = target.client.cli();
  }

  private async requireRunningRoute(): Promise<BackendTarget> {
    if (!(await this.enabledStore.getEnabled())) {
      this.activeRoute = null;
      this.activeCli = null;
      throw new TailscaleError('not_enabled', 'Sulla network is not enabled');
    }
    try {
      const target = await this.resolveTarget(false);
      if (!target || (await target.client.status()).BackendState !== 'Running') throw new TailscaleError('not_enabled', 'Sulla network is not running');
      this.setRoute(target);
      return target;
    } catch (error) {
      this.activeRoute = null;
      this.activeCli = null;
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('not_enabled', 'Sulla network is not running', { cause: error });
    }
  }

  private async ensureNodeUp(target: BackendTarget): Promise<void> {
    const status = await target.client.status();
    const controlURL = target.netdState?.controlUrl;
    if (status.BackendState === 'Running' || status.BackendState === 'NeedsMachineAuth') {
      const dnsName = typeof status.Self?.DNSName === 'string'
        ? status.Self.DNSName.trim().toLowerCase().replace(/\.$/, '')
        : '';
      const prefs = await target.client.prefs().catch((): { ControlURL?: string } => ({}));
      const wrongControlUrl = Boolean(controlURL && prefs.ControlURL && prefs.ControlURL !== controlURL);
      const wrongDomain = Boolean(dnsName && !dnsName.endsWith('.n.sulladesktop.com'));
      if (!wrongControlUrl && !wrongDomain) return;
      await target.client.logout().catch(() => undefined);
      if (controlURL) await target.client.up(await this.hostName.get(), controlURL, { forceReauth: true });
      return;
    }
    if (!controlURL) return;
    await target.client.up(await this.hostName.get(), controlURL);
  }

  private async refreshCloudAuth(): Promise<SullaNetdState | null> {
    const wasSignedIn = this.signedIn;
    let signedIn: boolean;
    try { signedIn = await this.cloudSession.isSignedIn() } catch (error) {
      this.runtimeError = this.safeError(error);
      return this.currentNetdState;
    }
    // Run Mac-link pre-stop cleanup while the route and Cloud session still resolve.
    if (!signedIn && wasSignedIn && this.daemon.isRunning) await this.notifyBeforeDaemonStop();
    this.signedIn = signedIn;
    if (!signedIn) {
      this.accessToken = '';
      this.accessTokenExpiresAtMs = 0;
      this.cloudDeviceId = '';
      this.currentNetdState = null;
      this.runtimeError = null;
      if (this.netd.isRunning || wasSignedIn) await this.stopNetd();
      if (this.daemon.isRunning && wasSignedIn) {
        this.activeRoute = null;
        this.activeCli = null;
        await this.daemon.stop().catch(() => undefined);
      }
      return null;
    }

    const identity = await this.cloudSession.deviceIdentity();
    const deviceId = (await identity.deviceId()).value;
    const controlURL = this.netd.isRunning ? (await this.netd.status()).controlUrl : undefined;
    if (!controlURL) {
      await this.proofServer.start();
      const hostName = await this.hostName.get();
      this.currentNetdState = await this.netd.start({
        stateDir: this.netd.stateDirectory,
        cloudURL: CLOUD_API_BASE,
        deviceName: hostName,
        deviceType: 'mac',
        deviceId,
        socketPath: this.netd.socketPath,
        proofSocketPath: this.netd.proofSocketPath,
      });
      this.cloudDeviceId = deviceId;
      this.accessToken = '';
      this.accessTokenExpiresAtMs = 0;
    } else {
      this.currentNetdState = await this.netd.status();
    }

    const directToken = await this.cloudSession.getAccessToken();
    let accessToken = directToken;
    let nextExpiresAtMs = 0;
    if (!accessToken) {
      const expiringSoon = this.accessTokenExpiresAtMs > 0 && Date.now() >= this.accessTokenExpiresAtMs - 120_000;
      if (this.accessToken && !expiringSoon && deviceId === this.cloudDeviceId) {
        accessToken = this.accessToken;
        nextExpiresAtMs = this.accessTokenExpiresAtMs;
      } else {
        const scoped = await this.cloudSession.getNetToken?.();
        if (scoped?.token) {
          accessToken = scoped.token;
          const parsedExpiry = scoped.expiresAt ? Date.parse(scoped.expiresAt) : Number.NaN;
          nextExpiresAtMs = Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 13 * 60_000;
        }
      }
    }
    if (accessToken && (accessToken !== this.accessToken || deviceId !== this.cloudDeviceId)) {
      await this.netd.control.updateAuth(accessToken, deviceId);
      this.accessToken = accessToken;
      this.accessTokenExpiresAtMs = nextExpiresAtMs;
      this.cloudDeviceId = deviceId;
      this.currentNetdState = await this.netd.status();
      this.runtimeError = null;
    }
    return this.currentNetdState;
  }

  private async requestScopedNetToken(): Promise<SullaNetRuntimeToken | null> {
    const { cloudRequest } = await import('@pkg/main/cloud/cloudFetch');
    const identity = await this.cloudSession.deviceIdentity();
    const deviceId = (await identity.deviceId()).value;
    const body = '{}';
    const proof = SessionBindProof.frame(deviceId, Math.floor(Date.now() / 1_000), '/net/v1/token', body);
    const proofHeaders = proof.headers(await identity.signBytes(proof.bytes()));
    const response = await cloudRequest('POST', '/net/v1/token', {
      headers: {
        ...proofHeaders,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      const code = typeof payload?.error === 'string' ? payload.error : `HTTP ${ response.status }`;
      throw new Error(`Sulla network token request failed (${ code })`);
    }
    const data = await response.json() as { netToken?: unknown; expiresAt?: unknown };
    if (typeof data.netToken !== 'string' || !data.netToken) {
      throw new Error('Sulla Cloud returned no network runtime token');
    }
    return {
      token: data.netToken,
      ...(typeof data.expiresAt === 'string' ? { expiresAt: data.expiresAt } : {}),
    };
  }

  private async stopNetd(): Promise<void> {
    try { await this.netd.stop() } finally {
      try { await this.proofServer.stop() } finally {
        this.accessToken = '';
        this.accessTokenExpiresAtMs = 0;
        this.cloudDeviceId = '';
        this.currentNetdState = null;
        this.lastSyncedRevision = null;
        this.lastSyncedEventSeq = null;
        this.lastDevicesSyncAtMs = 0;
      }
    }
  }

  private fromStatus(target: BackendTarget, enabled: boolean, raw: TailscaleStatusResponse): TailnetStatus {
    const self = this.peerDirectory.self(raw);
    const state = this.backendState(raw.BackendState);
    const netdState = target.netdState ?? this.currentNetdState;
    const approvalState = this.approvalState(netdState);
    return {
      mode: target.mode,
      enabled,
      backendState: state,
      loggedIn: state === 'Running',
      authUrl: null,
      self: self ? { nodeId: self.nodeId, hostName: self.hostName, dnsName: self.dnsName, ips: self.ips } : null,
      tailnetName: (typeof raw.CurrentTailnet?.Name === 'string' && raw.CurrentTailnet.Name) || netdState?.accountLabel || null,
      userLogin: self?.userLogin ?? null,
      httpsCertsEnabled: Array.isArray(raw.CertDomains) && raw.CertDomains.length > 0,
      version: typeof raw.Version === 'string' ? raw.Version : '',
      deviceId: netdState?.deviceId ?? (this.cloudDeviceId || null),
      approvalState,
      pendingCount: this.accountPendingCount(),
      lastError: this.runtimeError,
    };
  }

  private approvalState(state: SullaNetdState | null): TailnetApprovalState {
    if (!this.signedIn) return 'signed_out';
    if (!state) return 'waiting_for_cloud';
    if (state.approvalState === 'pending') return 'pending_approval';
    if (state.approvalState === 'approved' || state.approvalState === 'denied' || state.approvalState === 'revoked' || state.approvalState === 'waiting_for_cloud') {
      return state.approvalState;
    }
    return 'waiting_for_cloud';
  }

  private backendState(value: unknown): TailnetStatus['backendState'] {
    if (value === 'NoState' || value === 'NeedsLogin' || value === 'NeedsMachineAuth' || value === 'Starting' || value === 'Running') return value;
    return 'Stopped';
  }

  private stoppedStatus(enabled: boolean, mode: TailnetMode, error?: unknown): TailnetStatus {
    return {
      mode,
      enabled,
      backendState: 'Stopped',
      loggedIn: false,
      authUrl: null,
      self: null,
      tailnetName: null,
      userLogin: null,
      httpsCertsEnabled: false,
      version: '',
      deviceId: this.cloudDeviceId || null,
      approvalState: this.signedIn ? 'waiting_for_cloud' : 'signed_out',
      pendingCount: this.accountPendingCount(),
      lastError: error ? this.safeError(error) : this.runtimeError,
    };
  }

  private mapDevice(device: SullaNetdDevice, peers: TailnetPeer[]): SullaNetDevice {
    const peer = peers.find(candidate => candidate.nodeId === String(device.nodeId ?? ''));
    const approvalState = device.approvalState === 'approved' || device.approvalState === 'denied' || device.approvalState === 'revoked'
      ? device.approvalState
      : 'pending';
    const type = device.type.toLowerCase();
    return {
      deviceId: device.deviceId,
      ...(device.nodeId === undefined ? {} : { nodeId: String(device.nodeId) }),
      hostName: device.name,
      deviceType: type.includes('mac') || type.includes('desktop') ? 'mac' : type.includes('phone') || type.includes('mobile') ? 'phone' : 'other',
      approvalState,
      online: peer?.online ?? false,
      ...(peer ? { route: peer.online ? 'cloud' as const : 'offline' as const } : { route: 'offline' as const }),
      lastSeen: peer?.lastSeen ?? null,
      isCurrentDevice: device.deviceId === this.cloudDeviceId,
      trustSource: 'sulla-account',
    };
  }

  private async registryDevices(accountDevices: SullaNetDevice[]): Promise<SullaNetDevice[]> {
    try {
      const registry = await this.macLinkRegistry?.();
      const peers = await registry?.listDevices?.() ?? [];
      const merged = new Map(accountDevices.map(device => [device.deviceId, device]));
      for (const peer of peers) {
        const accountDevice = merged.get(peer.deviceId);
        if (accountDevice && peer.isOtherAccount !== true) continue;
        const mergedPeer: SullaNetDevice = {
          ...(accountDevice ?? peer),
          ...peer,
          trustSource: peer.trustSource === 'code' ? 'code' : 'lan-accepted',
          ...(peer.isOtherAccount === true ? { isOtherAccount: true } : {}),
        };
        merged.set(peer.deviceId, mergedPeer);
      }
      return [...merged.values()];
    } catch {
      return accountDevices;
    }
  }

  private async withNetdAction(deviceId: string, action: (client: SullaNetdProcess['control']) => Promise<void>): Promise<void> {
    if (!deviceId || deviceId.length > 256) throw new TypeError('A valid device id is required');
    if (!(await this.enabledStore.getEnabled())) throw new TailscaleError('not_enabled', 'Sulla network is not enabled');
    const state = await this.refreshCloudAuth();
    if (!state || !this.netd.isRunning || !this.signedIn) throw new TailscaleError('needs_login', 'Sign in to Sulla Cloud before managing network devices');
    await action(this.netd.control);
    await this.devices();
    await this.status();
  }

  private publishStatus(status: TailnetStatus): TailnetStatus {
    const snapshot = structuredClone(status);
    if (JSON.stringify(this.statusSnapshot) !== JSON.stringify(snapshot)) {
      this.statusSnapshot = structuredClone(snapshot);
      this.emit({ type: 'status-changed', status: structuredClone(snapshot) });
    }
    return snapshot;
  }

  private publishPeers(peers: TailnetPeer[]): TailnetPeer[] {
    const snapshot = structuredClone(peers);
    if (JSON.stringify(this.peerSnapshot) !== JSON.stringify(snapshot)) {
      this.peerSnapshot = structuredClone(snapshot);
      this.emit({ type: 'peers-changed', peers: structuredClone(snapshot) });
    }
    return snapshot;
  }

  private publishDevices(devices: SullaNetDevice[]): SullaNetDevice[] {
    const snapshot = structuredClone(devices);
    const previousPending = this.pendingDeviceIds;
    const pending = snapshot.filter(device => device.approvalState === 'pending' && !device.isOtherAccount && !device.isCurrentDevice);
    this.pendingDeviceIds = new Set(pending.map(device => device.deviceId));
    if (JSON.stringify(this.devicesSnapshot) !== JSON.stringify(snapshot)) {
      this.devicesSnapshot = structuredClone(snapshot);
      this.emit({ type: 'devices-changed', devices: structuredClone(snapshot) });
    }
    for (const device of pending) {
      if (!previousPending.has(device.deviceId)) this.emit({ type: 'approval-requested', device: structuredClone(device) });
    }
    return snapshot;
  }

  private accountPendingCount(): number {
    return this.devicesSnapshot?.filter(device => device.trustSource === 'sulla-account' && device.approvalState === 'pending').length ?? 0;
  }

  private emit(event: SullaTailscaleEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* observers cannot interrupt daemon supervision */ }
    }
  }

  private safeError(error: unknown): string {
    const message = error instanceof Error ? error.message : 'Sulla network operation failed';
    return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/accessToken["'=:\s]+[^\s,}]+/gi, 'accessToken=[redacted]');
  }

  private startMonitor(): void {
    if (this.monitor) return;
    this.monitor = this.setInterval(() => { void this.refreshAndPublish().catch(() => undefined) }, 2_500);
    this.monitor.unref?.();
  }

  private stopMonitor(): void {
    if (this.monitor) this.clearInterval(this.monitor);
    this.monitor = null;
  }

  private async refreshAndPublish(): Promise<void> {
    if (this.monitorRunning) return;
    this.monitorRunning = true;
    try {
      const status = await this.status();
      if (status.loggedIn) await this.peers();
      else this.publishPeers([]);
      const revision = this.currentNetdState?.revision ?? null;
      const eventSeq = this.currentNetdState?.eventSeq ?? null;
      const needsDeviceSync = this.devicesSnapshot === null
        || revision !== this.lastSyncedRevision
        || eventSeq !== this.lastSyncedEventSeq
        || Date.now() - this.lastDevicesSyncAtMs >= 120_000;
      if (needsDeviceSync) await this.devices();
      this.publishStatus({ ...status, pendingCount: this.accountPendingCount() });
    } finally { this.monitorRunning = false }
  }

  private static readonly BEFORE_STOP_LISTENER_TIMEOUT_MS = 5_000;

  /** Best-effort, time-bounded: a stalled listener must never keep the daemon from stopping. */
  private async notifyBeforeDaemonStop(): Promise<void> {
    for (const listener of [...this.beforeDaemonStopListeners]) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.resolve().then(() => listener()),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('pre-stop cleanup timed out')), SullaTailscale.BEFORE_STOP_LISTENER_TIMEOUT_MS);
          }),
        ]);
      } catch (error) {
        console.warn('[Tailscale] Pre-stop cleanup did not complete:', error instanceof Error ? error.message : 'unknown error');
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
}
