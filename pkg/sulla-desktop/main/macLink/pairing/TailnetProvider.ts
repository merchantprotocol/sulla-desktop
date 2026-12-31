// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import net from 'node:net';
import type { Agent } from 'node:http';

import type { TailscaleServeService } from '../../remoteWeb/TailscaleServeService';

export type TailnetState = 'ok' | 'not-installed' | 'not-running' | 'logged-out';

export interface TailnetProviderStatus {
  state: TailnetState;
  selfLogin?: string;
  selfDnsName?: string;
  selfAddresses: string[];
  message?: string;
}

export interface TailnetPeer {
  name: string;
  dnsName: string;
  os: string;
  addresses: string[];
  online: boolean;
  userLogin?: string;
  isSulla?: boolean;
}

/** Common route-discovery and socket/HTTP seam for CLI Tailscale and Sulla's built-in node. */
export interface TailnetProvider {
  status(): Promise<TailnetProviderStatus>;
  peers(): Promise<TailnetPeer[]>;
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<net.Socket>;
  agentFor(url: string): Agent | undefined;
}

interface SullaTailscaleApi {
  status(): Promise<Record<string, any>>;
  peers(): Promise<Array<Record<string, any>>>;
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<net.Socket>;
  agentFor(url: string): Agent;
}

/** Wraps SullaTailscale.instance() when Epic C is present; absent builds fall back to the system CLI provider. */
export class SullaTailscaleProvider implements TailnetProvider {
  private constructor(private readonly api: SullaTailscaleApi) {}

  static tryCreate(): SullaTailscaleProvider | null {
    try {
      // Keep this runtime-only: Epic C may not be on the branch that compiles Epic A.
      const requireModule = eval('require') as NodeRequire;
      const moduleName = ['..', '..', 'tailscale', 'SullaTailscale'].join('/');
      const module = requireModule(moduleName) as { SullaTailscale?: { instance?: () => SullaTailscaleApi } };
      const api = module?.SullaTailscale?.instance?.();
      return api ? new SullaTailscaleProvider(api) : null;
    } catch { return null }
  }

  async status(): Promise<TailnetProviderStatus> {
    try {
      const status = await this.api.status();
      const state: TailnetState = status.loggedIn && status.backendState === 'Running'
        ? 'ok'
        : status.backendState === 'NeedsLogin' ? 'logged-out' : 'not-running';
      const self = status.self && typeof status.self === 'object' ? status.self : {};
      return {
        state,
        ...(typeof status.userLogin === 'string' && status.userLogin.trim() ? { selfLogin: status.userLogin.trim().toLowerCase() } : {}),
        ...(typeof self.dnsName === 'string' && self.dnsName.trim() ? { selfDnsName: self.dnsName.trim().toLowerCase().replace(/\.$/, '') } : {}),
        selfAddresses: Array.isArray(self.ips) ? self.ips.filter((value: unknown): value is string => typeof value === 'string' && !!value.trim()) : [],
        ...(state === 'not-running' ? { message: `Tailscale is ${String(status.backendState ?? status.mode ?? 'not running').toLowerCase()}.` } : {}),
      };
    } catch (error) {
      return { state: 'not-running', selfAddresses: [], message: error instanceof Error ? error.message : 'Tailscale is not running.' };
    }
  }

  async peers(): Promise<TailnetPeer[]> {
    const peers = await this.api.peers();
    return peers.flatMap(peer => {
      if (typeof peer.dnsName !== 'string' || !peer.dnsName.trim()) return [];
      const addresses = [peer.dnsName, ...(Array.isArray(peer.ips) ? peer.ips : [])]
        .filter((value): value is string => typeof value === 'string' && !!value.trim());
      return [{
        name: typeof peer.hostName === 'string' && peer.hostName.trim() ? peer.hostName.trim() : peer.dnsName,
        dnsName: peer.dnsName.trim().toLowerCase().replace(/\.$/, ''),
        os: typeof peer.os === 'string' ? peer.os : '',
        addresses,
        online: peer.online === true,
        ...(typeof peer.userLogin === 'string' && peer.userLogin.trim() ? { userLogin: peer.userLogin.trim().toLowerCase() } : {}),
        ...(typeof peer.isSulla === 'boolean' ? { isSulla: peer.isSulla } : {}),
      }];
    });
  }

  dial(host: string, port: number, options: { timeoutMs?: number } = {}): Promise<net.Socket> {
    return this.api.dial(host, port, options);
  }

  agentFor(url: string): Agent { return this.api.agentFor(url) }
}

/** System CLI fallback; ordinary OS networking carries its sockets and HTTPS requests. */
export class SystemCliTailnetProvider implements TailnetProvider {
  private lastStatus: Record<string, any> | null = null;

  constructor(private readonly tailscale: TailscaleServeService) {}

  async status(): Promise<TailnetProviderStatus> {
    const result = await this.tailscale.readStatusJson();
    this.lastStatus = result.status;
    if (!result.installed) return { state: 'not-installed', selfAddresses: [], message: 'Tailscale is not installed on this Mac.' };
    if (!result.status) return { state: 'not-running', selfAddresses: [], message: result.error ?? 'Tailscale is not running.' };
    const status = result.status;
    const backendState = String(status.BackendState ?? 'Unknown');
    if (backendState === 'NeedsLogin') return { state: 'logged-out', selfAddresses: [], message: 'Sign in to Tailscale before pairing.' };
    if (backendState !== 'Running') return { state: 'not-running', selfAddresses: [], message: `Tailscale is ${backendState.toLowerCase()}.` };
    const self = status.Self && typeof status.Self === 'object' ? status.Self as Record<string, any> : {};
    const selfLogin = this.userLogin(status, self);
    if (!selfLogin) return { state: 'logged-out', selfAddresses: [], message: 'Tailscale did not report a signed-in login.' };
    return {
      state: 'ok',
      selfLogin,
      ...(typeof self.DNSName === 'string' && self.DNSName.trim() ? { selfDnsName: self.DNSName.trim().toLowerCase().replace(/\.$/, '') } : {}),
      selfAddresses: Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter((value: unknown): value is string => typeof value === 'string' && !!value.trim()) : [],
    };
  }

  async peers(): Promise<TailnetPeer[]> {
    if (!this.lastStatus) {
      const status = await this.status();
      if (status.state !== 'ok') return [];
    }
    const status = this.lastStatus;
    const peers = status?.Peer && typeof status.Peer === 'object' ? status.Peer as Record<string, any> : {};
    return Object.values(peers).flatMap((raw: any): TailnetPeer[] => {
      if (!raw || typeof raw !== 'object' || typeof raw.DNSName !== 'string' || !raw.DNSName.trim()) return [];
      const dnsName = raw.DNSName.trim().toLowerCase().replace(/\.$/, '');
      return [{
        name: typeof raw.HostName === 'string' && raw.HostName.trim() ? raw.HostName.trim() : dnsName,
        dnsName,
        os: String(raw.OS ?? raw.OperatingSystem ?? ''),
        addresses: [dnsName, ...(Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs : [])].filter((value: unknown): value is string => typeof value === 'string' && !!value.trim()),
        online: raw.Online === true,
        ...(this.peerLogin(status, raw) ? { userLogin: this.peerLogin(status, raw) } : {}),
      }];
    });
  }

  dial(host: string, port: number, options: { timeoutMs?: number } = {}): Promise<net.Socket> {
    const timeoutMs = options.timeoutMs ?? 5_000;
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const fail = (error: Error): void => { socket.destroy(); reject(error); };
      socket.setTimeout(timeoutMs, () => fail(new Error('Tailnet connection timed out.')));
      socket.once('error', reject);
      socket.once('connect', () => { socket.setTimeout(0); resolve(socket); });
    });
  }

  agentFor(_url: string): undefined { return undefined }

  private userLogin(status: Record<string, any>, self: Record<string, any>): string | undefined {
    const users = status.User;
    const profile = users && typeof users === 'object' ? users[String(self.UserID)] : undefined;
    return typeof profile?.LoginName === 'string' && profile.LoginName.trim() ? profile.LoginName.trim().toLowerCase() : undefined;
  }

  private peerLogin(status: Record<string, any> | null, peer: Record<string, any>): string | undefined {
    const users = status?.User;
    const profile = users && typeof users === 'object' ? users[String(peer.UserID)] : undefined;
    return typeof profile?.LoginName === 'string' && profile.LoginName.trim() ? profile.LoginName.trim().toLowerCase() : undefined;
  }
}

/** Prefer Epic C's provider when its runtime module is present; otherwise use system Tailscale CLI. */
export class TailnetProviderFactory {
  constructor(private readonly systemCli: TailnetProvider, private readonly loadSulla: () => SullaTailscaleProvider | null = () => SullaTailscaleProvider.tryCreate()) {}

  create(): TailnetProvider { return this.loadSulla() ?? this.systemCli }
}
