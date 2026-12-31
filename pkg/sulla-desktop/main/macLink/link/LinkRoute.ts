// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

import type { LinkChannel, LinkEnvelope, LinkEphemeralFrame, PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord } from '../PeerDirectory';

export const MAC_LINK_SOCKET_PATH = '/api/remote/v1/link';

/** JSON frames shared by DirectLinkRoute and CloudLinkRoute implementations. */
export type LinkWireFrame =
  | { kind: 'env'; senderIncarnation: string; expiresAt?: number; envelope: LinkEnvelope }
  | { kind: 'ack'; channel: LinkChannel; epoch: string; urgent?: boolean; seq: number; id: string }
  | { kind: 'done'; id: string; channel: LinkChannel; epoch: string; urgent?: boolean; seq: number; deadLetter?: string }
  /** Revocation exchange; only the final proof is accepted after the route-independent key handshake. */
  | { kind: 'unpair'; from: PeerDeviceId; to: PeerDeviceId; epoch: string }
  | { kind: 'unpair-challenge'; from: PeerDeviceId; to: PeerDeviceId; epoch: string; nonce: string }
  | { kind: 'unpair-proof'; from: PeerDeviceId; to: PeerDeviceId; epoch: string; nonce: string; signature: string }
  | { kind: 'eph'; frame: LinkEphemeralFrame }
  | { kind: 'ping'; id: string; sentAt: number }
  | { kind: 'pong'; id: string; sentAt: number }
  /**
   * Resume is request/response (`id` / `replyTo`) and reports highest contiguous
   * durably-stored and handler-processed sequence per (epoch, channel, lane).
   * `storedAhead` preserves out-of-order stored rows so TTL never expires one;
   * the consumed watermark repairs lost `done` frames and deadLetters distinguish poison items.
   * Keys in all three maps are JSON tuples `[epoch, senderIncarnation, urgent, channel]`; use
   * `LinkJournal.resumeKey()` when constructing them. `urgent` is false for
   * the normal lane and true for its independent stop/cancel lane.
   */
  | {
    kind: 'resume';
    /** Request id; responses echo it in replyTo. */
    id: string;
    replyTo?: string;
    /** Durable incarnation of the sender; a mismatch fences stale lane state. */
    incarnation: string;
    stored: Record<string, number>;
    /** Out-of-order but durably stored sequence ranges; TTL must not expire these envelopes. */
    storedAhead?: Record<string, Array<{ from: number; to: number }>>;
    consumed?: Record<string, number>;
    deadLetters?: Record<string, Array<{ seq: number; error: string }>>;
  };

export interface LinkRouteFrameEvent {
  peerId: PeerDeviceId;
  frame: LinkWireFrame;
  /** Network source observed by DirectLinkRoute; absent for Cloud transports. */
  sourceAddress?: string;
}

export interface LinkRouteStateEvent {
  peerId: PeerDeviceId;
  connected: boolean;
  lastSeenAt?: number;
  rttMs?: number;
  /** Incarnation authenticated in the link handshake; a changed value fences stale sequence state. */
  incarnation?: string;
}

/**
 * Authenticated raw-frame transport. A route emits connected=true only after
 * PeerAuthenticator has verified the peer's fresh, device-bound proof. Direct
 * priority is 100; Cloud routes should use a lower priority. Routes
 * must not implement ordering or persistence: RealMacLink owns those guarantees.
 */
export interface LinkRoute {
  readonly kind: 'direct' | 'cloud';
  readonly priority: number;
  /** Establish outbound reachability where this route supports dialing. */
  open(peer: PairedPeerRecord): Promise<void>;
  /** Close the peer connection and cancel route-local retries. */
  close(peerId: PeerDeviceId): void;
  /** Mark a silent live session unhealthy and let the route apply its retry backoff. */
  markUnhealthy?(peerId: PeerDeviceId): void;
  /** Send one already-authenticated protocol frame; false means not writable. */
  send(peerId: PeerDeviceId, frame: LinkWireFrame): boolean;
  /** Optional transport drain used for short signed control exchanges before revocation shutdown. */
  sendWithAck?(peerId: PeerDeviceId, frame: LinkWireFrame): Promise<boolean>;
  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void;
  onState(listener: (event: LinkRouteStateEvent) => void): () => void;
}

/**
 * Hook used by the dedicated MacLink WebSocket listener. That listener must
 * validate Host, reject browser Origin/cookie headers, and then let this
 * endpoint perform its mandatory paired-device-key handshake before frames.
 */
export interface LinkUpgradeEndpoint {
  handleConnection(request: IncomingMessage, socket: WebSocket): void;
}

/** Host seam for the dedicated LAN/tailnet Mac listener; never mount on the PWA server. */
export interface MacLinkEndpointHost {
  mount(path: typeof MAC_LINK_SOCKET_PATH, endpoint: LinkUpgradeEndpoint): () => void;
}
