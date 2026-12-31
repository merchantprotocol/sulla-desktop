// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { app } from 'electron';

import { TailscaleBinaryLocator } from './TailscaleBinaryLocator';
import { SullaSettingsTailscaleStore } from './TailscaleEnabledStore';
import { TailscaleError } from './TailscaleError';
import { TailnetDialer } from './TailnetDialer';
import { TailnetPeerDirectory } from './TailnetPeerDirectory';
import { SystemTailscaleDetector } from './SystemTailscaleDetector';
import { BuiltInTailscaled, NodeCommandExecutor, TailscaleHostNameProvider } from './TailscaleProcess';
import { TailscaleLocalClient } from './TailscaleLocalClient';

import type { Dispatcher } from 'undici';
import type { TailscaleEnabledStore } from './TailscaleEnabledStore';
import type { TailnetDialRoute } from './TailnetDialer';
import type { SystemTailscaleSession } from './SystemTailscaleDetector';
import type { CommandExecutor, CommandResult } from './TailscaleProcess';
import type { TailnetDialOptions, TailnetEvent, TailnetListener, TailnetMode, TailnetPeer, TailnetStatus } from '@pkg/shared/tailscale';
import type { TailscaleStatusResponse } from './TailscaleLocalClient';

export { TailscaleError } from './TailscaleError';

interface BackendTarget {
  mode: Exclude<TailnetMode, 'off'>;
  client: TailscaleLocalClient;
  rawStatus?: TailscaleStatusResponse;
}

export interface SullaTailscaleDeps {
  enabledStore?: TailscaleEnabledStore;
  locator?: TailscaleBinaryLocator;
  systemDetector?: SystemTailscaleDetector;
  daemon?: BuiltInTailscaled;
  executor?: CommandExecutor;
  hostName?: TailscaleHostNameProvider;
  userDataPath?: () => string;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}

/** Main-process Tailscale contract shared by Remote Access and Mac-to-Mac features. */
export class SullaTailscale {
  private static singleton: SullaTailscale | null = null;

  private readonly enabledStore: TailscaleEnabledStore;
  private readonly locator: TailscaleBinaryLocator;
  private readonly systemDetector: SystemTailscaleDetector;
  private readonly daemon: BuiltInTailscaled;
  private readonly executor: CommandExecutor;
  private readonly hostName: TailscaleHostNameProvider;
  private readonly peerDirectory = new TailnetPeerDirectory();
  private readonly listeners = new Set<TailnetListener>();
  private readonly beforeDaemonStopListeners = new Set<() => void | Promise<void>>();
  private readonly dialer: TailnetDialer;
  private readonly setInterval: typeof setInterval;
  private readonly clearInterval: typeof clearInterval;
  private activeRoute: TailnetDialRoute | null = null;
  private activeCli: { binary: string; baseArgs: string[] } | null = null;
  private statusSnapshot: TailnetStatus | null = null;
  private peerSnapshot: TailnetPeer[] | null = null;
  private monitor: NodeJS.Timeout | null = null;
  private monitorRunning = false;

  constructor(deps: SullaTailscaleDeps = {}) {
    this.executor = deps.executor ?? new NodeCommandExecutor();
    this.enabledStore = deps.enabledStore ?? new SullaSettingsTailscaleStore();
    this.locator = deps.locator ?? new TailscaleBinaryLocator();
    this.systemDetector = deps.systemDetector ?? new SystemTailscaleDetector(this.locator, this.executor);
    this.hostName = deps.hostName ?? new TailscaleHostNameProvider({ executor: this.executor });
    this.setInterval = deps.setInterval ?? setInterval;
    this.clearInterval = deps.clearInterval ?? clearInterval;
    const userDataPath = deps.userDataPath ?? (() => app.getPath('userData'));
    this.daemon = deps.daemon ?? new BuiltInTailscaled(this.locator.bundledDaemonPath(), userDataPath());
    this.dialer = new TailnetDialer(() => this.activeRoute);
  }

  /** Returns the process-wide Tailscale facade used by main-process integrations. */
  static instance(): SullaTailscale {
    this.singleton ??= new SullaTailscale();
    return this.singleton;
  }

  /** Restores the enabled setting and starts the selected backend if it was enabled. */
  async start(): Promise<void> {
    let enabled = false;
    try {
      await this.daemon.reapOrphan();
      enabled = await this.enabledStore.getEnabled();
      if (!enabled) {
        this.activeRoute = null; this.activeCli = null;
        await this.daemon.clearLogs(); this.publishStatus(this.stoppedStatus(false, 'off'));
        return;
      }
      const target = await this.resolveTarget(true);
      if (target) await this.ensureNodeUp(target);
      this.startMonitor();
      await this.refreshAndPublish();
    } catch (error) {
      this.activeRoute = null;
      this.activeCli = null;
      console.warn('[Tailscale] Enabled runtime could not start:', error instanceof Error ? error.message : 'unknown error');
      this.publishStatus(this.stoppedStatus(enabled, enabled ? 'built-in' : 'off'));
    }
  }

  /** Stops the monitor and private daemon without changing the persisted enabled setting. */
  async stop(): Promise<void> {
    await this.notifyBeforeDaemonStop();
    this.stopMonitor();
    this.activeRoute = null;
    this.activeCli = null;
    await this.daemon.stop();
  }

  /** Returns a secret-free summary of the currently selected local Tailscale backend. */
  async status(): Promise<TailnetStatus> {
    const enabled = await this.enabledStore.getEnabled();
    if (!enabled) {
      this.activeRoute = null;
      this.activeCli = null;
      return this.publishStatus(this.stoppedStatus(false, 'off'));
    }
    try {
      const target = await this.resolveTarget(true);
      if (!target) return this.publishStatus(this.stoppedStatus(true, 'built-in'));
      const raw = target.rawStatus ?? await target.client.status();
      return this.publishStatus(this.fromStatus(target.mode, true, raw));
    } catch (error) {
      this.activeRoute = null;
      this.activeCli = null;
      return this.publishStatus(this.stoppedStatus(true, 'built-in', error));
    }
  }

  /** Enables or disables Tailscale and starts/stops Sulla's private daemon accordingly. */
  async setEnabled(on: boolean): Promise<TailnetStatus> {
    if (!on) {
      await this.notifyBeforeDaemonStop();
      let failure: unknown;
      try { await this.enabledStore.setEnabled(false) } catch (error) { failure = error }
      this.stopMonitor();
      this.activeRoute = null;
      this.activeCli = null;
      try { await this.daemon.stop() } catch (error) { failure ??= error }
      try { await this.daemon.clearLogs() } catch (error) { failure ??= error }
      const status = this.publishStatus(this.stoppedStatus(false, 'off'));
      if (failure) throw new TailscaleError('daemon_failed', 'Tailscale was stopped but its preference could not be saved cleanly', { cause: failure });
      return status;
    }
    try {
      await this.enabledStore.setEnabled(true);
      const target = await this.resolveTarget(true, true);
      if (!target) throw new TailscaleError('daemon_failed', 'No usable Tailscale backend is available');
      await this.ensureNodeUp(target);
      this.startMonitor();
      return await this.status();
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('daemon_failed', 'Could not enable the Tailscale backend', { cause: error });
    }
  }

  /** Starts or resumes node login and returns the URL to show or encode as a QR. */
  async startLogin(): Promise<{ authUrl: string | null }> {
    if (!(await this.enabledStore.getEnabled())) throw new TailscaleError('not_enabled', 'Enable Tailscale before signing in');
    try {
      const target = await this.resolveTarget(true);
      if (!target) throw new TailscaleError('daemon_failed', 'No usable Tailscale backend is available');
      const initial = target.rawStatus ?? await target.client.status();
      if (initial.BackendState === 'Running') {
        this.startMonitor();
        return { authUrl: null };
      }
      const result = await target.client.up(await this.hostName.get());
      this.startMonitor();
      await this.refreshAndPublish();
      return { authUrl: result.authUrl };
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('daemon_failed', 'Could not start Tailscale login', { cause: error });
    }
  }

  /** Logs out only the built-in node, disables Sulla's use, and erases Sulla-owned node state. */
  async logout(): Promise<void> {
    let failure: unknown;
    try {
      const enabled = await this.enabledStore.getEnabled();
      const target = enabled ? await this.resolveTarget(false) : null;
      if (target?.mode === 'built-in') {
        await this.notifyBeforeDaemonStop();
        await target.client.logout();
      }
    } catch (error) {
      failure = error;
    }
    try { await this.enabledStore.setEnabled(false) } catch (error) { failure ??= error }
    this.stopMonitor();
    this.activeRoute = null;
    this.activeCli = null;
    try {
      await this.daemon.clearState();
    } catch (error) { failure ??= error }
    try { await this.daemon.clearLogs() } catch (error) { failure ??= error }
    this.publishStatus(this.stoppedStatus(false, 'off'));
    if (failure) throw new TailscaleError('daemon_failed', 'Tailscale logout cleanup did not complete cleanly', { cause: failure });
  }

  /** Lists every other node from the active backend's status Peer map. */
  async peers(): Promise<TailnetPeer[]> {
    if (!(await this.enabledStore.getEnabled())) return this.publishPeers([]);
    try {
      const target = await this.resolveTarget(true);
      if (!target) return this.publishPeers([]);
      const raw = target.rawStatus ?? await target.client.status();
      if (raw.BackendState !== 'Running') return this.publishPeers([]);
      return this.publishPeers(this.peerDirectory.peers(raw));
    } catch {
      return this.publishPeers([]);
    }
  }

  /** Connects to a tailnet host using SOCKS5 for the built-in daemon or the system route. */
  async dial(host: string, port: number, options: TailnetDialOptions = {}): Promise<import('node:net').Socket> {
    if (!(await this.enabledStore.getEnabled())) throw new TailscaleError('not_enabled', 'Tailscale is not enabled');
    try {
      const target = await this.resolveTarget(true);
      if (!target) throw new TailscaleError('daemon_failed', 'No usable Tailscale backend is available');
      const status = target.rawStatus ?? await target.client.status();
      if (status.BackendState !== 'Running') throw new TailscaleError('needs_login', 'Sign in to Tailscale before connecting to a peer');
      this.setRoute(target);
      return await this.dialer.dial(host, port, options);
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('peer_unreachable', `Could not connect to tailnet peer ${ host }:${ port }`, { cause: error });
    }
  }

  /** Supplies the selected CLI/socket pair to main-process Tailscale integrations. */
  cli(): { binary: string; baseArgs: string[] } | null {
    return this.activeCli ? { binary: this.activeCli.binary, baseArgs: [...this.activeCli.baseArgs] } : null;
  }

  /** Runs one command against the currently selected daemon without using a host shell. */
  async runCli(args: string[], timeoutMs = 10_000, expectedMode?: 'built-in' | 'system'): Promise<CommandResult> {
    if (!this.activeCli || (expectedMode && this.activeRoute?.mode !== expectedMode)) {
      throw new TailscaleError('not_enabled', 'Tailscale CLI is not connected to the expected active node');
    }
    return this.executor.run(this.activeCli.binary, [...this.activeCli.baseArgs, ...args], timeoutMs);
  }

  /** Runs registered cleanup handlers before Sulla's embedded daemon is stopped or logged out. */
  onBeforeDaemonStop(listener: () => void | Promise<void>): () => void {
    this.beforeDaemonStopListeners.add(listener);
    return () => this.beforeDaemonStopListeners.delete(listener);
  }

  /** Subscribes to state and peer changes; the returned function removes the listener. */
  on(listener: TailnetListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Builds a Node HTTP(S) agent for a live tailnet peer; never falls back to normal networking. */
  async agentFor(url: string): Promise<import('node:http').Agent> {
    await this.requireRunningRoute();
    return this.dialer.agentFor(url);
  }

  /** Builds an Undici dispatcher whose sockets use this service's tailnet dial route. */
  async dispatcherFor(url: string): Promise<Dispatcher> {
    await this.requireRunningRoute();
    return this.dialer.dispatcherFor(url);
  }

  private async resolveTarget(ensureBuiltIn: boolean, resetRestartBudget = false): Promise<BackendTarget | null> {
    const forceBuiltIn = await this.enabledStore.getForceBuiltIn?.() ?? false;
    const system = forceBuiltIn ? null : await this.systemDetector.findSignedIn();
    if (system) {
      if (this.daemon.isRunning) {
        await this.notifyBeforeDaemonStop();
        await this.daemon.stop();
      }
      this.daemon.resetRestartBudget();
      const target = this.systemTarget(system);
      this.setRoute(target);
      return target;
    }
    if (!ensureBuiltIn && !this.daemon.isRunning) return null;
    const bundle = await this.locator.bundled();
    if (!bundle) throw new TailscaleError('daemon_failed', 'Bundled Tailscale binaries are not available for this platform');
    if (ensureBuiltIn) await this.daemon.start(resetRestartBudget);
    const target = {
      mode: 'built-in' as const,
      client: new TailscaleLocalClient({ binary: bundle.cli, baseArgs: [`--socket=${ this.daemon.socketPath }`] }, this.executor),
    };
    this.setRoute(target);
    return target;
  }

  private systemTarget(system: SystemTailscaleSession): BackendTarget {
    return { mode: 'system', rawStatus: system.status, client: new TailscaleLocalClient({ binary: system.binary, baseArgs: [] }, this.executor) };
  }

  private setRoute(target: BackendTarget): void {
    this.activeRoute = target.mode === 'built-in' ? { mode: 'built-in', socks5Port: this.daemon.socks5Port } : { mode: 'system' };
    this.activeCli = target.client.cli();
  }

  private async requireRunningRoute(): Promise<BackendTarget> {
    if (!(await this.enabledStore.getEnabled())) {
      this.activeRoute = null;
      this.activeCli = null;
      throw new TailscaleError('not_enabled', 'Tailscale is not enabled');
    }
    try {
      const target = await this.resolveTarget(false);
      if (!target || (target.rawStatus ?? await target.client.status()).BackendState !== 'Running') throw new TailscaleError('not_enabled', 'Tailscale is not running');
      this.setRoute(target);
      return target;
    } catch (error) {
      this.activeRoute = null; this.activeCli = null;
      if (error instanceof TailscaleError) throw error;
      throw new TailscaleError('not_enabled', 'Tailscale is not running', { cause: error });
    }
  }

  private async ensureNodeUp(target: BackendTarget): Promise<void> {
    const status = target.rawStatus ?? await target.client.status();
    if (status.BackendState === 'Running' || status.BackendState === 'NeedsMachineAuth') return;
    if (typeof status.AuthURL === 'string' && status.AuthURL) return;
    await target.client.up(await this.hostName.get());
  }

  private fromStatus(mode: TailnetMode, enabled: boolean, raw: TailscaleStatusResponse): TailnetStatus {
    const self = this.peerDirectory.self(raw);
    const state = this.backendState(raw.BackendState);
    return {
      mode,
      enabled,
      backendState: state,
      loggedIn: state === 'Running',
      authUrl: typeof raw.AuthURL === 'string' && raw.AuthURL ? raw.AuthURL : null,
      self: self ? { nodeId: self.nodeId, hostName: self.hostName, dnsName: self.dnsName, ips: self.ips } : null,
      tailnetName: typeof raw.CurrentTailnet?.Name === 'string' && raw.CurrentTailnet.Name ? raw.CurrentTailnet.Name : null,
      userLogin: self?.userLogin ?? null,
      httpsCertsEnabled: Array.isArray(raw.CertDomains) && raw.CertDomains.length > 0,
      version: typeof raw.Version === 'string' ? raw.Version : '',
    };
  }

  private backendState(value: unknown): TailnetStatus['backendState'] {
    if (value === 'NoState' || value === 'NeedsLogin' || value === 'NeedsMachineAuth' || value === 'Starting' || value === 'Running') return value;
    return 'Stopped';
  }

  private stoppedStatus(enabled: boolean, mode: TailnetMode, _error?: unknown): TailnetStatus {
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
    };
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

  private emit(event: TailnetEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* consumers must not interrupt daemon supervision */ }
    }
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
    } finally {
      this.monitorRunning = false;
    }
  }

  private async notifyBeforeDaemonStop(): Promise<void> {
    for (const listener of [...this.beforeDaemonStopListeners]) {
      try { await listener() }
      catch (error) {
        console.warn('[Tailscale] Pre-stop cleanup did not complete:', error instanceof Error ? error.message : 'unknown error');
      }
    }
  }
}
