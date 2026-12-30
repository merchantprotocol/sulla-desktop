// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
 * Mac-to-Mac link: the FROZEN contract (v1) between the link (Epic A owns it)
 * and its callers (Epic A chat, Epic B remote sub-agent jobs).
 * Human-readable copy: Sulla Files Projects/sulla-desktop/MAC-TO-MAC-LINK-CONTRACT.md.
 * Change only by a versioned addition agreed by both epic managers.
 *
 * Runs in the Electron main process. One MacLink per app; obtain it from
 * MacLinkRegistry.instance().
 */

/** Sulla device id of a paired Mac (the same id DesktopDeviceIdentity reports). */
export type PeerDeviceId = string;

/** Which path a peer is reached over right now. */
export type LinkRoute = 'direct' | 'cloud' | 'offline';

/** Logical stream inside the link. Ordering and exactly-once hold per (peer, channel). */
export type LinkChannel = 'chat' | 'jobs' | 'control' | (string & { readonly __channel?: never });

export interface LinkPeer {
  deviceId: PeerDeviceId;
  /** Human name, e.g. "iMac". */
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  /** Fingerprint of the peer's device public key pinned at pairing. */
  keyFingerprint: string;
  /** Tailscale login that owned the peer at pairing; a different login is refused. */
  tailnetLogin: string;
  pairedAt: number;
  online: boolean;
  route: LinkRoute;
  /** Last time any authenticated frame arrived from the peer (ms epoch), 0 if never. */
  lastSeenAt: number;
  /** Smoothed round-trip on the current route, when known. */
  rttMs?: number;
}

export interface LinkEnvelope<TBody = unknown> {
  /** Sender-assigned UUID; the idempotency key. Resending the same id is a no-op. */
  id: string;
  channel: LinkChannel;
  /** Caller-defined message type, e.g. 'chat.command', 'job.result'. */
  type: string;
  /** Monotonic per (from, to, channel), assigned by the sender's durable outbox. Starts at 1. */
  seq: number;
  from: PeerDeviceId;
  to: PeerDeviceId;
  /** Sender clock, ms epoch. Informational; ordering uses seq. */
  sentAt: number;
  /** JSON-serializable, at most MAC_LINK_MAX_BODY_BYTES once encoded. Never secrets (see SecretsPolicy). */
  body: TBody;
}

export const MAC_LINK_MAX_BODY_BYTES = 512 * 1024;

export interface LinkSendOptions {
  /** Supply to make a retry idempotent across app restarts. Defaults to a new UUID. */
  id?: string;
  /** Drop (and emit 'expired') if not delivered within this time. Default: never expires. */
  ttlMs?: number;
}

export interface LinkSendReceipt {
  id: string;
  seq: number;
  /** Always true when the promise resolves: the envelope is in the durable outbox and survives restart. */
  persisted: true;
}

/** Ephemeral frames: best-effort, unordered across reconnects, never persisted. For stream deltas. */
export interface LinkEphemeralFrame<TBody = unknown> {
  channel: LinkChannel;
  type: string;
  from: PeerDeviceId;
  to: PeerDeviceId;
  sentAt: number;
  body: TBody;
}

/**
 * Durable handler. Delivered in seq order per (peer, channel), exactly once:
 * the envelope is marked consumed only after the returned promise resolves.
 * If it throws or the app dies first, the same envelope is redelivered (same id)
 * after restart, so handlers must be idempotent by envelope id for side effects
 * outside the link. Later envelopes on that (peer, channel) wait for it.
 */
export type LinkHandler<TBody = unknown> = (envelope: LinkEnvelope<TBody>) => Promise<void> | void;
export type LinkEphemeralHandler<TBody = unknown> = (frame: LinkEphemeralFrame<TBody>) => void;

export type MacLinkEvent =
  | { type: 'peer-added'; peer: LinkPeer }
  | { type: 'peer-updated'; peer: LinkPeer }
  /** Fired within 5 s of revocation on either side; the peer's outbox is discarded and inbound is refused. */
  | { type: 'peer-revoked'; deviceId: PeerDeviceId }
  | { type: 'route-changed'; deviceId: PeerDeviceId; from: LinkRoute; to: LinkRoute }
  /** The peer's link durably stored the envelope (not necessarily consumed by its handler yet). */
  | { type: 'delivered'; deviceId: PeerDeviceId; id: string; channel: LinkChannel; seq: number; deliveredAt: number }
  /** The peer's handler consumed it. */
  | { type: 'consumed'; deviceId: PeerDeviceId; id: string; channel: LinkChannel; seq: number }
  | { type: 'expired'; deviceId: PeerDeviceId; id: string; channel: LinkChannel };

export class MacLinkError extends Error {
  constructor(
    readonly code: 'not_paired' | 'revoked' | 'body_too_large' | 'secret_detected' | 'self_target' | 'closed',
    message: string,
  ) {
    super(message);
    this.name = 'MacLinkError';
  }
}

export interface MacLink {
  /** This Mac's device id. */
  localDeviceId(): PeerDeviceId;
  /** All paired, non-revoked peers with live state. */
  peers(): LinkPeer[];
  peer(deviceId: PeerDeviceId): LinkPeer | undefined;

  /**
   * Durably queue an envelope for a paired peer. Resolves once persisted locally
   * (works while the peer is offline; delivered when it returns, over whichever route is up).
   * Rejects with MacLinkError for not_paired / revoked / body_too_large / secret_detected / self_target.
   */
  send<TBody>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody, options?: LinkSendOptions): Promise<LinkSendReceipt>;

  /** Best-effort, low-latency frame. Returns false if the peer has no open route right now. */
  sendEphemeral<TBody>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody): boolean;

  /** One durable handler per channel (a second registration throws). Returns unsubscribe. */
  handle<TBody>(channel: LinkChannel, handler: LinkHandler<TBody>): () => void;
  /** Any number of ephemeral listeners per channel. Returns unsubscribe. */
  onEphemeral<TBody>(channel: LinkChannel, listener: LinkEphemeralHandler<TBody>): () => void;

  /** Link and peer lifecycle events. Returns unsubscribe. */
  on(listener: (event: MacLinkEvent) => void): () => void;

  /** Undelivered envelope count for a peer (for UI and tests). */
  pending(deviceId: PeerDeviceId, channel?: LinkChannel): Promise<number>;
}
