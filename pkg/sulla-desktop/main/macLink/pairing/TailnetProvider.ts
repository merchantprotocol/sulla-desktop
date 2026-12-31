// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import net from 'node:net';
import type { Agent } from 'node:http';

import type { TailscaleServeService } from '../../remoteWeb/TailscaleServeService';

export type TailnetState = 'ok' | 'not-installed' | 'not-running' | 'logged-out';

export interface TailnetProviderStatus {
  mode: 'system' | 'built-in' | 'off';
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
  agentFor(url: string): Promise<Agent | undefined>;
}

export interface SullaTailscaleApi {
  status(): Promise<Record<string, any>>;
  peers(): Promise<Array<Record<string, any>>>;
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<net.Socket>;
  agentFor(url: string): Agent;
  dispatcherFor?(url: string): unknown;
}

/** Adapter for the v1.4 userspace API; Epic C registers SullaTailscale.instance() at startup. */
export class SullaTailscaleProvider implements TailnetProvider {
  constructor(private readonly api: SullaTailscaleApi) {}

  async status(): Promise<TailnetProviderStatus> {
    try {
      const status = await this.api.status();
      const mode = status.mode === 'system' || status.mode === 'built-in' ? status.mode : 'off';
      const state: TailnetState = mode === 'off'
        ? 'not-running'
        : status.loggedIn && status.backendState === 'Running' ? 'ok'
          : status.backendState === 'NeedsLogin' ? 'logged-out' : 'not-running';
      const self = status.self && typeof status.self === 'object' ? status.self : {};
      return {
        mode,
        state,
        ...(typeof status.userLogin === 'string' && status.userLogin.trim() ? { selfLogin: status.userLogin.trim().toLowerCase() } : {}),
        ...(typeof self.dnsName === 'string' && self.dnsName.trim() ? { selfDnsName: self.dnsName.trim().toLowerCase().replace(/\.$/, '') } : {}),
        selfAddresses: Array.isArray(self.ips) ? self.ips.filter((value: unknown): value is string => typeof value === 'string' && !!value.trim()) : [],
        ...(state === 'not-running' ? { message: `Tailscale is ${String(status.backendState ?? status.mode ?? 'not running').toLowerCase()}.` } : {}),
      };
    } catch (error) {
      return { mode: 'off', state: 'not-running', selfAddresses: [], message: error instanceof Error ? error.message : 'Tailscale is not running.' };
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

  async agentFor(url: string): Promise<Agent> { return this.api.agentFor(url) }
}

/** A mutable registry is the DI seam used by Epic C to register its built-in node at startup. */
export class TailnetProviderRegistry {
  private provider: TailnetProvider | null = null;

  register(provider: TailnetProvider): () => void {
    this.provider = provider;
    return () => { if (this.provider === provider) this.provider = null };
  }

  current(): TailnetProvider | null { return this.provider }
}

export class TailnetUnavailableError extends Error {
  constructor() {
    super('Tailnet networking is not enabled on this Mac.');
    this.name = 'TailnetUnavailableError';
  }
}

/** Resolves the active provider per call and never uses plain sockets for a userspace tailnet. */
export class RegisteredTailnetProvider implements TailnetProvider {
  constructor(private readonly registry: TailnetProviderRegistry) {}

  async status(): Promise<TailnetProviderStatus> {
    const provider = this.registry.current();
    if (!provider) return { mode: 'off', state: 'not-running', selfAddresses: [], message: 'No tailnet provider is registered.' };
    try { return await provider.status() }
    catch (error) {
      return { mode: 'off', state: 'not-running', selfAddresses: [], message: error instanceof Error ? error.message : 'Tailscale status is unavailable.' };
    }
  }

  async peers(): Promise<TailnetPeer[]> {
    const provider = this.registry.current();
    if (!provider) return [];
    const status = await provider.status();
    if (status.state !== 'ok') return [];
    try { return await provider.peers() } catch { return [] }
  }

  async dial(host: string, port: number, options: { timeoutMs?: number } = {}): Promise<net.Socket> {
    const provider = await this.requireProvider();
    return provider.dial(host, port, options);
  }

  async agentFor(url: string): Promise<Agent | undefined> {
    const provider = await this.requireProvider();
    const status = await provider.status();
    if (status.mode === 'built-in') return provider.agentFor(url);
    if (status.mode === 'system') return undefined;
    throw new TailnetUnavailableError();
  }

  private async requireProvider(): Promise<TailnetProvider> {
    const provider = this.registry.current();
    if (!provider) throw new TailnetUnavailableError();
    const status = await provider.status();
    if (status.state !== 'ok') throw new TailnetUnavailableError();
    return provider;
  }
}

/** System CLI fallback; ordinary OS networking carries its sockets and HTTPS requests. */
export class SystemCliTailnetProvider implements TailnetProvider {
  private lastStatus: Record<string, any> | null = null;

  constructor(private readonly tailscale: TailscaleServeService) {}

  async status(): Promise<TailnetProviderStatus> {
    const result = await this.tailscale.readStatusJson();
    this.lastStatus = result.status;
    if (!result.installed) return { mode: 'system', state: 'not-installed', selfAddresses: [], message: 'Tailscale is not installed on this Mac.' };
    if (!result.status) return { mode: 'system', state: 'not-running', selfAddresses: [], message: result.error ?? 'Tailscale is not running.' };
    const status = result.status;
    const backendState = String(status.BackendState ?? 'Unknown');
    if (backendState === 'NeedsLogin') return { mode: 'system', state: 'logged-out', selfAddresses: [], message: 'Sign in to Tailscale before pairing.' };
    if (backendState !== 'Running') return { mode: 'system', state: 'not-running', selfAddresses: [], message: `Tailscale is ${backendState.toLowerCase()}.` };
    const self = status.Self && typeof status.Self === 'object' ? status.Self as Record<string, any> : {};
    const selfLogin = this.userLogin(status, self);
    if (!selfLogin) return { mode: 'system', state: 'logged-out', selfAddresses: [], message: 'Tailscale did not report a signed-in login.' };
    return {
      mode: 'system',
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

  async agentFor(_url: string): Promise<undefined> { return undefined }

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
