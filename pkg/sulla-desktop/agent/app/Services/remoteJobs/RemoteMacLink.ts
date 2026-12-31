// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Structural boundary for the main-process Mac Link injected into agent services. */
export type RemoteLinkChannel = 'chat' | 'jobs' | 'control' | (string & { readonly __channel?: never });
export type RemoteLinkRoute = 'direct' | 'cloud' | 'offline';

export interface RemoteLinkPeer {
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  keyFingerprint: string;
  tailnetLogin: string;
  pairedAt: number;
  online: boolean;
  route: RemoteLinkRoute;
  lastSeenAt: number;
  rttMs?: number;
}

export interface RemoteLinkEnvelope<TBody = unknown> {
  id: string;
  channel: RemoteLinkChannel;
  type: string;
  seq: number;
  epoch: string;
  urgent?: boolean;
  from: string;
  to: string;
  sentAt: number;
  body: TBody;
}

export interface RemoteLinkSendOptions {
  id?: string;
  ttlMs?: number;
  urgent?: boolean;
  requireOnline?: boolean;
}

export type RemoteMacLinkEvent =
  | { type: 'peer-added' | 'peer-updated'; peer: RemoteLinkPeer }
  | { type: 'peer-revoked'; deviceId: string }
  | { type: 'route-changed'; deviceId: string; from: RemoteLinkRoute; to: RemoteLinkRoute }
  | { type: 'delivered'; deviceId: string; id: string; channel: RemoteLinkChannel; seq: number; deliveredAt: number }
  | { type: 'consumed'; deviceId: string; id: string; channel: RemoteLinkChannel; seq: number }
  | { type: 'expired'; deviceId: string; id: string; channel: RemoteLinkChannel }
  | { type: 'dead-letter'; deviceId: string; id: string; channel: RemoteLinkChannel; error: string };

export interface RemoteMacLink {
  localDeviceId(): string;
  peers(): RemoteLinkPeer[];
  peer(deviceId: string): RemoteLinkPeer | undefined;
  send<TBody>(to: string, channel: RemoteLinkChannel, type: string, body: TBody,
    options?: RemoteLinkSendOptions): Promise<{ id: string; seq: number; persisted: true }>;
  handle<TBody>(channel: RemoteLinkChannel,
    handler: (envelope: RemoteLinkEnvelope<TBody>) => Promise<void> | void): () => void;
  on(listener: (event: RemoteMacLinkEvent) => void): () => void;
}

export type RemoteMacLinkSource = RemoteMacLink | (() => RemoteMacLink);
