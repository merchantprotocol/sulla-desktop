// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import type { PairedDeviceSummary, RemoteAccessConfig, RemoteAccessStatus, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

import { QrSvgEncoder } from './QrSvgEncoder';
import type { RemoteAccessAuth } from './RemoteAccessAuth';
import type { RemoteAccessMacLinkUpgradeHandler, RemoteAccessServer } from './RemoteAccessServer';
import type { RemoteChatBridge } from './RemoteChatBridge';
import type { RemoteTabRegistry } from './RemoteTabRegistry';
import type { TailscaleServeService } from './TailscaleServeService';

/** Surfaces a newly paired device to the desktop user (e.g. an OS notification). */
export interface RemotePairingNotifier {
  devicePaired(session: PairedDeviceSummary): void;
}

/**
 * Coordinates the Tailscale Remote Access feature lifecycle:
 * preflight checks, loopback server start/stop, `tailscale serve` enable/disable,
 * QR code generation, and status broadcasts to Settings UI.
 */
export class RemoteAccessCoordinator {
  private readonly qr = new QrSvgEncoder();
  private readonly emitter = new EventEmitter();
  private lastTailscale: TailscaleStatusSnapshot;
  private lastError: string | null = null;
  private initialized = false;
  /** True only between an explicit 'Pair a device' action and use, cancel or expiry. */
  private pairingVisible = false;
  private pairingExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubPaired: () => void;

  constructor(
    private readonly auth: RemoteAccessAuth,
    private readonly tailscale: TailscaleServeService,
    private readonly tabs: RemoteTabRegistry,
    private readonly chat: RemoteChatBridge,
    private readonly server: RemoteAccessServer,
    private readonly pairingNotifier: RemotePairingNotifier | null = null,
  ) {
    this.unsubPaired = this.auth.onDevicePaired(session => this.handleDevicePaired(session));
    this.lastTailscale = {
      installed:          false,
      binaryPath:         null,
      backendState:       'Unknown',
      connected:          false,
      dnsName:            null,
      tailnetName:        null,
      tailscaleIp:        null,
      tailscaleUserLogin: null,
      authUrl:            null,
      httpsCertsEnabled:  false,
      serveActive:        false,
      servePort:          8443,
      serveTarget:        null,
      serveConflict:      null,
      serveUrl:           null,
      reachabilityOk:     false,
      reachabilityError:  null,
      checkedAt:          new Date().toISOString(),
      issues:             [],
    };
  }

  getLastTailscaleStatus(): TailscaleStatusSnapshot {
    return this.lastTailscale;
  }

  onStatusChange(listener: (status: RemoteAccessStatus) => void): () => void {
    this.emitter.on('status', listener);
    return () => { this.emitter.off('status', listener); };
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    await this.auth.initialize();
    const cfg = this.auth.getConfig();
    if (cfg.enabled) {
      await this.enable().catch((error) => {
        this.lastError = error instanceof Error ? error.message : String(error);
      });
    } else {
      this.lastTailscale = await this.tailscale.inspect(cfg.httpsPort, cfg.localPort, false);
      this.auth.setTailscaleContext(this.lastTailscale.dnsName, this.lastTailscale.tailscaleUserLogin);
    }
  }

  async getStatus(probeReachability = false): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    const cfg = this.auth.getConfig();
    this.lastTailscale = await this.tailscale.inspect(
      cfg.httpsPort,
      this.server.getPort() ?? cfg.localPort,
      probeReachability && this.server.isRunning(),
    );
    this.auth.setTailscaleContext(this.lastTailscale.dnsName, this.lastTailscale.tailscaleUserLogin);
    return this.buildStatusSnapshot();
  }

  async enable(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    this.lastError = null;
    const cfg = this.auth.getConfig();

    // First verify Tailscale installation, daemon, login, MagicDNS, HTTPS certs, and port availability.
    const pre = await this.tailscale.inspect(cfg.httpsPort, cfg.localPort, false);
    this.lastTailscale = pre;
    this.auth.setTailscaleContext(pre.dnsName, pre.tailscaleUserLogin);

    const blocking = pre.issues.find(i => i.severity === 'error');
    if (blocking) {
      this.lastError = blocking.title;
      await this.auth.updateConfig({ enabled: false });
      const snap = this.buildStatusSnapshot();
      this.emitStatus(snap);
      return snap;
    }

    try {
      const boundPort = await this.server.start(cfg.localPort);
      const after = await this.tailscale.enableServe(cfg.httpsPort, boundPort);
      this.lastTailscale = after;
      this.auth.setTailscaleContext(after.dnsName, after.tailscaleUserLogin);

      if (!after.serveActive) {
        await this.server.stop();
        const errIssue = after.issues.find(i => i.severity === 'error');
        this.lastError = errIssue?.detail ?? 'Tailscale Serve did not activate';
        await this.auth.updateConfig({ enabled: false });
      } else {
        await this.auth.updateConfig({ enabled: true, localPort: boundPort });
      }
    } catch (error) {
      await this.server.stop().catch(() => undefined);
      this.lastError = error instanceof Error ? error.message : String(error);
      await this.auth.updateConfig({ enabled: false });
    }

    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  /**
   * Starts the restricted LAN pairing/link listener without rebinding or enabling the PWA/Remote Access server.
   */
  async ensureMacLinkListener(includeTailnetInterfaces = true): Promise<number> {
    await this.auth.initialize();
    const cfg = this.auth.getConfig();
    const localPort = await this.server.startMacPairingListener(cfg.localPort, includeTailnetInterfaces);
    this.emitStatus(this.buildStatusSnapshot());
    return localPort;
  }

  getMacLinkListenerAddresses(): string[] {
    return this.server.getMacPairingAddresses();
  }

  async stopMacLinkListener(): Promise<void> {
    await this.server.stopMacPairingListener();
  }

  /** Trusted-network gate surface: toggle only LAN interface sockets. */
  async startMacPairingLanInterfaces(): Promise<void> {
    await this.auth.initialize();
    const status = await this.tailscale.status();
    await this.server.startMacPairingLanInterfaces(this.auth.getConfig().localPort, status.mode === 'system');
  }

  async stopMacPairingLanInterfaces(): Promise<void> {
    await this.server.stopMacPairingLanInterfaces();
  }

  setMacLinkUpgradeHandler(handler: RemoteAccessMacLinkUpgradeHandler | null): void {
    this.server.setMacLinkUpgradeHandler(handler);
  }

  async disable(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    this.lastError = null;
    const cfg = this.auth.getConfig();
    const localPort = this.server.getPort() ?? cfg.localPort;

    this.hidePairing();
    await this.server.stop().catch(() => undefined);
    this.lastTailscale = await this.tailscale.disableServe(cfg.httpsPort, localPort);
    this.auth.setTailscaleContext(this.lastTailscale.dnsName, this.lastTailscale.tailscaleUserLogin);
    await this.auth.updateConfig({ enabled: false });

    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  async recheckTailscale(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    const cfg = this.auth.getConfig();
    const localPort = this.server.getPort() ?? cfg.localPort;
    this.lastTailscale = await this.tailscale.inspect(cfg.httpsPort, localPort, this.server.isRunning());
    this.auth.setTailscaleContext(this.lastTailscale.dnsName, this.lastTailscale.tailscaleUserLogin);
    if (this.lastTailscale.issues.every(i => i.severity !== 'error')) this.lastError = null;
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  async updateConfig(patch: Partial<RemoteAccessConfig>): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    const prev = this.auth.getConfig();
    const next = await this.auth.updateConfig({
      httpsPort:             patch.httpsPort,
      requireTailscaleLogin: patch.requireTailscaleLogin,
      allowedLogins:         patch.allowedLogins,
      defaultAgentId:        patch.defaultAgentId,
    });

    if (prev.enabled && prev.httpsPort !== next.httpsPort) {
      await this.tailscale.disableServe(prev.httpsPort, this.server.getPort() ?? prev.localPort);
      return this.enable();
    }

    this.lastTailscale = await this.tailscale.inspect(next.httpsPort, this.server.getPort() ?? next.localPort, this.server.isRunning());
    this.auth.setTailscaleContext(this.lastTailscale.dnsName, this.lastTailscale.tailscaleUserLogin);
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  /** Explicit 'Pair a device': mint a fresh one-time code and show the QR until use or expiry. */
  async startPairing(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    const pairing = await this.auth.startPairing();
    this.pairingVisible = true;
    this.schedulePairingExpiry(Date.parse(pairing.expiresAt) - Date.now());
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  /** Hide the QR and invalidate the shown code. */
  async cancelPairing(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    this.hidePairing();
    await this.auth.rotatePairingToken();
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  /** Kept for the existing 'Rotate' control: same as starting a new pairing. */
  async rotatePairingToken(): Promise<RemoteAccessStatus> {
    return this.startPairing();
  }

  async revokeSession(sessionId: string): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    await this.auth.revokeSession(sessionId);
    this.server.disconnectSession(sessionId);
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  async revokeAllSessions(): Promise<RemoteAccessStatus> {
    await this.auth.initialize();
    await this.auth.revokeAllSessions();
    this.server.disconnectAllSessions();
    const snap = this.buildStatusSnapshot();
    this.emitStatus(snap);
    return snap;
  }

  async shutdown(): Promise<void> {
    this.hidePairing();
    this.unsubPaired();
    this.tabs.dispose();
    this.chat.dispose();
    await this.server.stop();
    await this.server.stopMacPairingListener();
  }

  notifyClientsChanged(): void {
    this.emitStatus(this.buildStatusSnapshot());
  }

  private handleDevicePaired(session: PairedDeviceSummary): void {
    // The code was consumed (auth already rotated it), so stop showing it.
    this.hidePairing();
    try { this.pairingNotifier?.devicePaired(session); } catch { /* notification is best-effort */ }
    this.emitStatus(this.buildStatusSnapshot());
  }

  private hidePairing(): void {
    this.pairingVisible = false;
    if (this.pairingExpiryTimer) {
      clearTimeout(this.pairingExpiryTimer);
      this.pairingExpiryTimer = null;
    }
  }

  private schedulePairingExpiry(delayMs: number): void {
    if (this.pairingExpiryTimer) clearTimeout(this.pairingExpiryTimer);
    this.pairingExpiryTimer = setTimeout(() => {
      this.pairingExpiryTimer = null;
      this.pairingVisible = false;
      this.emitStatus(this.buildStatusSnapshot());
    }, Math.max(0, delayMs) + 250);
    this.pairingExpiryTimer.unref?.();
  }

  private buildStatusSnapshot(): RemoteAccessStatus {
    const cfg = this.auth.getConfig();
    const running = this.server.isRunning();
    const boundPort = this.server.getPort();
    const active = this.pairingVisible ? this.auth.getActivePairing() : null;
    if (this.pairingVisible && !active) this.hidePairing();
    const pairingToken = active?.token ?? null;
    const baseUrl = this.lastTailscale.serveUrl;
    const pairingUrl = running && baseUrl && pairingToken ? `${ baseUrl }/#pair=${ encodeURIComponent(pairingToken) }` : null;
    let pairingQrSvg: string | null = null;
    if (pairingUrl) {
      try { pairingQrSvg = this.qr.toSvg(pairingUrl); } catch { pairingQrSvg = null; }
    }

    return {
      config:           cfg,
      serverRunning:    running,
      localUrl:         running && boundPort ? `http://127.0.0.1:${ boundPort }` : null,
      tailscale:        this.lastTailscale,
      pairingToken:     pairingUrl ? pairingToken : null,
      pairingUrl,
      pairingQrSvg,
      pairingExpiresAt: pairingUrl ? active?.expiresAt ?? null : null,
      sessions:         this.auth.listSessions(),
      openChatTabs:     this.tabs.listTabs(this.chat.getRunningThreadIds()).length,
      connectedClients: this.server.getConnectedClientCount(),
      lastError:        this.lastError,
    };
  }

  private emitStatus(status: RemoteAccessStatus): void {
    this.emitter.emit('status', status);
  }
}
