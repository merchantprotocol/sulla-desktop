// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type MacLinkRoute = 'direct' | 'cloud' | 'offline';

export type MacLinkPeer = {
  deviceId: string;
  name: string;
  platform: string;
  pairedAt: string | number;
  online: boolean;
  route: MacLinkRoute;
  lastSeenAt: string | number;
  rttMs?: number;
};

export type MacLinkDiscovery = {
  tailscale: 'ok' | 'not-installed' | 'not-running' | 'logged-out';
  selfLogin?: string;
  macs: { name: string; dnsName: string; online: boolean; paired: boolean; deviceId?: string }[];
};

export type MacLinkPairCode = { code: string; expiresAt: string | number };
export type MacLinkPairResult =
  | { ok: true; peer: MacLinkPeer }
  | { ok: false; reason: 'bad-code' | 'expired' | 'locked' | 'different-login' | 'unreachable' | 'tailscale-missing' | 'already-paired' | 'error'; message: string };

export interface MacLinkIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
}

/** Renderer-owned adapter for the Mac Link feature IPC surface. */
export class MacLinkPeersClient {
  constructor(private readonly ipc: MacLinkIpc) {}

  discover(): Promise<MacLinkDiscovery> {
    return this.ipc.invoke('mac-link:discover') as Promise<MacLinkDiscovery>;
  }

  startPairCode(): Promise<MacLinkPairCode> {
    return this.ipc.invoke('mac-link:pair-code-start') as Promise<MacLinkPairCode>;
  }

  cancelPairCode(): Promise<void> {
    return this.ipc.invoke('mac-link:pair-code-cancel') as Promise<void>;
  }

  joinPair(address: string, code: string): Promise<MacLinkPairResult> {
    const normalizedCode = code.replace(/[-\s]/g, '').toUpperCase();
    return this.ipc.invoke('mac-link:pair-join', { address, code: normalizedCode }) as Promise<MacLinkPairResult>;
  }

  peers(): Promise<MacLinkPeer[]> {
    return this.ipc.invoke('mac-link:peers') as Promise<MacLinkPeer[]>;
  }

  revoke(deviceId: string): Promise<void> {
    return this.ipc.invoke('mac-link:revoke', { deviceId }) as Promise<void>;
  }

  rename(deviceId: string, name: string): Promise<void> {
    return this.ipc.invoke('mac-link:rename', { deviceId, name }) as Promise<void>;
  }

  subscribe(listener: (peers: MacLinkPeer[]) => void): () => void {
    const onChanged = (_event: unknown, peers: unknown): void => {
      if (Array.isArray(peers)) listener(peers as MacLinkPeer[]);
    };
    this.ipc.on('mac-link:changed', onChanged);
    return () => { this.ipc.removeListener('mac-link:changed', onChanged); };
  }
}
