// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import type { WebSocket } from 'ws';

import type { LinkChannel, LinkEnvelope, LinkEphemeralFrame, PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord } from '../PeerDirectory';

/** JSON frames shared by DirectTailscaleRoute and future CloudLinkRoute implementations. */
export type LinkWireFrame =
  | { kind: 'env'; envelope: LinkEnvelope }
  | { kind: 'ack'; channel: LinkChannel; seq: number; id: string }
  | { kind: 'done'; id: string }
  | { kind: 'eph'; frame: LinkEphemeralFrame }
  | { kind: 'ping'; id: string; sentAt: number }
  | { kind: 'pong'; id: string; sentAt: number }
  /**
   * Resume reports highest contiguous durably-stored and handler-consumed
   * sequence per channel. The consumed watermark repairs a lost `done` frame.
   */
  | { kind: 'resume'; stored: Record<string, number>; consumed?: Record<string, number> };

export interface LinkRouteFrameEvent {
  peerId: PeerDeviceId;
  frame: LinkWireFrame;
}

export interface LinkRouteStateEvent {
  peerId: PeerDeviceId;
  connected: boolean;
  lastSeenAt?: number;
  rttMs?: number;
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
  /** Send one already-authenticated protocol frame; false means not writable. */
  send(peerId: PeerDeviceId, frame: LinkWireFrame): boolean;
  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void;
  onState(listener: (event: LinkRouteStateEvent) => void): () => void;
}

/** Hook used by RemoteAccessServer's existing noServer WebSocket upgrade path. */
export interface LinkUpgradeEndpoint {
  handleConnection(request: IncomingMessage, socket: WebSocket): void;
}
