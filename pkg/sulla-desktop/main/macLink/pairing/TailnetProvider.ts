// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import net from 'node:net';
import type { Agent } from 'node:http';
import type { TailnetPeer as SullaTailnetPeer, TailnetStatus as SullaTailnetStatus } from '@pkg/shared/tailscale';
import type { TailnetRouteProvider } from '../link/TailnetAgentRegistry';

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
  ownerStatus?: 'confirmed' | 'tagged' | 'unavailable';
  isSulla?: boolean;
}

/** Common route-discovery and socket/HTTP seam for CLI Tailscale and Sulla's built-in node. */
export interface TailnetProvider {
  status(): Promise<TailnetProviderStatus>;
  peers(): Promise<TailnetPeer[]>;
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<net.Socket>;
  agentFor(url: string): Promise<Agent | undefined>;
  /** Configures one node-local TCP forward; only the embedded provider supports this. */
  configureTcpForward?(port: number, targetPort: number | null): Promise<void>;
}

export interface SullaTailscaleApi {
  status(): Promise<SullaTailnetStatus>;
  peers(): Promise<SullaTailnetPeer[]>;
  dial(host: string, port: number, options?: { timeoutMs?: number }): Promise<net.Socket>;
  agentFor(url: string): Promise<Agent>;
  runCli(args: string[], timeoutMs?: number, expectedMode?: 'built-in' | 'system'): Promise<{ stdout: string; stderr: string }>;
}

/** Adapter for Sulla's selected built-in/system node; each operation resolves the live facade. */
export class SullaTailscaleProvider implements TailnetProvider, TailnetRouteProvider {
  constructor(private readonly resolveApi: () => SullaTailscaleApi) {}

  async status(): Promise<TailnetProviderStatus> {
    try {
      const status = await this.resolveApi().status();
      const state: TailnetState = status.mode === 'off'
        ? 'not-running'
        : status.backendState === 'NeedsLogin' || !status.loggedIn ? 'logged-out'
          : status.backendState === 'Running' ? 'ok' : 'not-running';
      return {
        mode: status.mode,
        state,
        ...(typeof status.userLogin === 'string' && status.userLogin.trim() ? { selfLogin: status.userLogin.trim().toLowerCase() } : {}),
        ...(status.self?.dnsName ? { selfDnsName: status.self.dnsName.trim().toLowerCase().replace(/\.$/, '') } : {}),
        selfAddresses: status.self?.ips ?? [],
        ...(state === 'not-running' ? { message: `Tailscale is ${String(status.backendState ?? status.mode).toLowerCase()}.` } : {}),
      };
    } catch (error) {
      return { mode: 'off', state: 'not-running', selfAddresses: [], message: error instanceof Error ? error.message : 'Tailscale is not running.' };
    }
  }

  async peers(): Promise<TailnetPeer[]> {
    const peers = await this.resolveApi().peers();
    return peers.flatMap(peer => {
      const dnsName = typeof peer.dnsName === 'string' ? peer.dnsName.trim().toLowerCase().replace(/\.$/, '') : '';
      const addresses = [...new Set([...(dnsName ? [dnsName] : []), ...(Array.isArray(peer.ips) ? peer.ips : [])]
        .filter((value): value is string => typeof value === 'string' && !!value.trim()))];
      if (addresses.length === 0) return [];
      const name = typeof peer.hostName === 'string' && peer.hostName.trim() ? peer.hostName.trim() : (dnsName || addresses[0]);
      return [{
        name,
        dnsName: dnsName || name,
        os: typeof peer.os === 'string' ? peer.os : '',
        addresses,
        online: peer.online === true,
        ...(typeof peer.userLogin === 'string' && peer.userLogin.trim() ? { userLogin: peer.userLogin.trim().toLowerCase() } : {}),
        ...(peer.ownerStatus ? { ownerStatus: peer.ownerStatus } : {}),
        ...(typeof peer.isSulla === 'boolean' ? { isSulla: peer.isSulla } : {}),
      }];
    });
  }

  dial(host: string, port: number, options: { timeoutMs?: number } = {}): Promise<net.Socket> {
    return this.resolveApi().dial(host, port, options);
  }

  agentFor(url: string): Promise<Agent> { return this.resolveApi().agentFor(url) }

  async configureTcpForward(port: number, targetPort: number | null): Promise<void> {
    const target = targetPort === null ? 'off' : `tcp://127.0.0.1:${targetPort}`;
    await this.resolveApi().runCli(['serve', '--bg', `--tcp=${port}`, target], 10_000, 'built-in');
  }
}

/** A mutable registry is the DI seam used by Epic C to register its built-in node at startup. */
export class TailnetProviderRegistry {
  private provider: TailnetProvider | null = null;
  private readonly listeners = new Set<() => void>();

  register(provider: TailnetProvider): () => void {
    this.provider = provider;
    this.notifyChanged();
    return () => {
      if (this.provider !== provider) return;
      this.provider = null;
      this.notifyChanged();
    };
  }

  current(): TailnetProvider | null { return this.provider }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyChanged(): void {
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* A route observer cannot interrupt provider changes. */ }
    }
  }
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

  async configureTcpForward(port: number, targetPort: number | null): Promise<void> {
    const provider = this.registry.current();
    if (!provider?.configureTcpForward) throw new TailnetUnavailableError();
    await provider.configureTcpForward(port, targetPort);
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
    return {
      mode: 'system',
      state: 'ok',
      ...(selfLogin ? { selfLogin } : {}),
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
      if (!raw || typeof raw !== 'object') return [];
      const dnsName = typeof raw.DNSName === 'string' ? raw.DNSName.trim().toLowerCase().replace(/\.$/, '') : '';
      const addresses = [...new Set([...(dnsName ? [dnsName] : []), ...(Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs : [])]
        .filter((value: unknown): value is string => typeof value === 'string' && !!value.trim()))];
      if (addresses.length === 0) return [];
      const name = typeof raw.HostName === 'string' && raw.HostName.trim() ? raw.HostName.trim() : (dnsName || addresses[0]);
      return [{
        name,
        dnsName: dnsName || name,
        os: String(raw.OS ?? raw.OperatingSystem ?? ''),
        addresses,
        online: raw.Online === true,
        ...(this.peerLogin(status, raw) ? { userLogin: this.peerLogin(status, raw) } : {}),
        ownerStatus: Array.isArray(raw.Tags) && raw.Tags.some((tag: unknown) => typeof tag === 'string' && tag.startsWith('tag:'))
          ? 'tagged' : this.peerLogin(status, raw) ? 'confirmed' : 'unavailable',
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
