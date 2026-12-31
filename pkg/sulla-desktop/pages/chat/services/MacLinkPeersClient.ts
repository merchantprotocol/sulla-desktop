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
  trustSource: 'lan-accepted' | 'sulla-account' | 'code';
  grants: Readonly<{ useThisMac: boolean; thisMacCanUse: boolean }>;
  isOtherAccount: boolean;
  online: boolean;
  route: MacLinkRoute;
  lastSeenAt: string | number;
  rttMs?: number;
};

export type MacLinkPendingPeer = {
  deviceId: string;
  displayName: string;
  keyFingerprint: string;
  sourceAddress: string;
  firstSeen: string | number;
  grants: Readonly<{ useThisMac: false; thisMacCanUse: false }>;
};

export type MacLinkAccessStatus = {
  type: 'access-status';
  deviceId: string;
  state: 'pending' | 'accepted' | 'rejected' | 'expired' | 'error';
  message?: string;
};

export type MacLinkKeyMismatch = {
  deviceId: string;
  displayName: string;
  sourceAddress: string;
  expectedFingerprint?: string;
  presentedFingerprint: string;
};

export type MacLinkAccessRequestResult =
  | { ok: true; deviceId: string; fingerprint: string }
  | { ok: false; message?: string };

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

  /** Always a list: a link that is off, not ready or not registered answers with nothing. */
  async peers(): Promise<MacLinkPeer[]> {
    const peers = await this.ipc.invoke('mac-link:peers');
    return Array.isArray(peers) ? peers as MacLinkPeer[] : [];
  }

  async pendingPeers(): Promise<MacLinkPendingPeer[]> {
    const pending = await this.ipc.invoke('mac-link:pending-list');
    return Array.isArray(pending) ? pending as MacLinkPendingPeer[] : [];
  }

  requestAccess(address: string, displayName?: string): Promise<MacLinkAccessRequestResult> {
    return this.ipc.invoke('mac-link:access-request', { address, displayName }) as Promise<MacLinkAccessRequestResult>;
  }

  acceptPending(deviceId: string): Promise<{ ok: boolean; reason?: string }> {
    return this.ipc.invoke('mac-link:pending-accept', { deviceId }) as Promise<{ ok: boolean; reason?: string }>;
  }

  rejectPending(deviceId: string): Promise<{ ok: boolean }> {
    return this.ipc.invoke('mac-link:pending-reject', { deviceId }) as Promise<{ ok: boolean }>;
  }

  ownFingerprint(): Promise<string | null> {
    return this.ipc.invoke('mac-link:own-fingerprint') as Promise<string | null>;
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

  subscribePending(listener: (peer: MacLinkPendingPeer) => void): () => void {
    const onPending = (_event: unknown, peer: unknown): void => {
      if (peer && typeof peer === 'object') listener(peer as MacLinkPendingPeer);
    };
    this.ipc.on('mac-link:pending-added', onPending);
    return () => { this.ipc.removeListener('mac-link:pending-added', onPending); };
  }

  subscribeKeyMismatch(listener: (event: MacLinkKeyMismatch) => void): () => void {
    const onMismatch = (_event: unknown, value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const event = value as Partial<MacLinkKeyMismatch>;
      if (typeof event.deviceId !== 'string' || typeof event.displayName !== 'string' || typeof event.presentedFingerprint !== 'string') return;
      listener({
        deviceId: event.deviceId,
        displayName: event.displayName,
        sourceAddress: typeof event.sourceAddress === 'string' ? event.sourceAddress : '',
        ...(typeof event.expectedFingerprint === 'string' ? { expectedFingerprint: event.expectedFingerprint } : {}),
        presentedFingerprint: event.presentedFingerprint,
      });
    };
    this.ipc.on('mac-link:key-mismatch', onMismatch);
    return () => { this.ipc.removeListener('mac-link:key-mismatch', onMismatch); };
  }

  subscribeAccessStatus(listener: (event: MacLinkAccessStatus) => void): () => void {
    const onStatus = (_event: unknown, value: unknown): void => {
      if (value && typeof value === 'object' && (value as Record<string, unknown>).type === 'access-status') listener(value as MacLinkAccessStatus);
    };
    this.ipc.on('mac-link:access-status', onStatus);
    return () => { this.ipc.removeListener('mac-link:access-status', onStatus); };
  }
}
