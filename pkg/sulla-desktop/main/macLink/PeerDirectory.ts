// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
 * Internal seam between pairing (owns paired-peer storage and peer auth) and
 * the link core (owns routes, outbox and inbox). Not part of the public
 * MacLink contract; both sides of Epic A build against these interfaces.
 */

import type { LinkRoute, PeerDeviceId } from './MacLinkContract';

export interface PairedPeerRecord {
  deviceId: PeerDeviceId;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  /** Peer's device public key, pinned at pairing (same encoding deviceKey.getDevicePublicKey returns). */
  publicKey: string;
  keyFingerprint: string;
  /** Tailscale login pinned when pairing used the tailnet path; null for manual LAN pairing. */
  tailnetLogin: string | null;
  /** Internal route constraint: null tailnetLogin is valid only for a manually paired LAN peer. */
  pairingRoute: 'tailnet' | 'lan';
  /** Peer's MagicDNS name, e.g. "imac.tail1234.ts.net", used for the direct route. */
  dnsName: string;
  /** Peer's Tailscale Serve HTTPS port (default 8443). */
  httpsPort: number;
  /** Authenticated direct endpoints, e.g. https://mac.tailnet.ts.net:8443 or http://mac.local:6125. */
  addresses: string[];
  pairedAt: number;
  /** v1.1: pairing epoch; seq and dedupe are scoped to it. New on every (re-)pair. */
  epoch: string;
  /** Set when revoked on this Mac or when the peer told us it revoked us. Revoked records are never listed as peers. */
  revokedAt?: number;
}

/** Canonical device-key transcript used by every authenticated link transport. */
export interface PeerLinkTranscript {
  purpose: 'mac-link-v1';
  role: 'initiator' | 'responder';
  initiatorId: PeerDeviceId;
  responderId: PeerDeviceId;
  initiatorNonce: string;
  responderNonce: string;
  initiatorIncarnation: string;
  responderIncarnation: string;
  route: Exclude<LinkRoute, 'offline'>;
  epoch: string;
}

/** Transport facts used to enforce the pairing-time login and LAN restrictions. */
export interface PeerLinkTranscriptContext {
  transport: 'serve' | 'lan' | 'cloud';
  sourceAddress: string;
  tailnetLogin: string | null;
  tailnetIdentity?: 'confirmed' | 'unavailable' | 'tagged';
}

/** Durable store of paired Macs. Survives restarts. */
export interface PeerDirectory {
  /** Non-revoked peers. */
  list(): PairedPeerRecord[];
  get(deviceId: PeerDeviceId): PairedPeerRecord | undefined;
  /** Fires after any add, update or revoke, synchronously after the change is persisted. */
  onChange(listener: (peers: PairedPeerRecord[]) => void): () => void;
  /** v1.1: persist a newly paired peer (pairing calls this; re-pairing a revoked id replaces it with a new epoch). */
  add(record: PairedPeerRecord): Promise<void>;
  revoke(deviceId: PeerDeviceId): Promise<void>;
  /** v1.1: the peer told us (signed unpair or refused handshake) that it revoked us. */
  markRevokedByPeer(deviceId: PeerDeviceId): Promise<void>;
  /** Update mutable fields learnt later (name, dnsName, httpsPort). */
  update(deviceId: PeerDeviceId, patch: Partial<Pick<PairedPeerRecord, 'name' | 'dnsName' | 'httpsPort' | 'addresses'>>): Promise<void>;
}

/** Proves this Mac's identity to a peer and checks a peer's proof, for every route handshake. */
export interface PeerAuthenticator {
  /** New random nonce for a handshake this Mac verifies. */
  createChallenge(): string;
  /** Sign the peer's nonce with this Mac's device key, purpose MAC_LINK_SIGNATURE_PURPOSE, bound to both device ids, route and epoch. */
  prove(input: { nonce: string; localDeviceId: PeerDeviceId; peerDeviceId: PeerDeviceId; route: LinkRoute; epoch: string }): Promise<string>;
  /**
   * Accept only a non-revoked paired peer whose signature verifies against its pinned key.
   * Serve direct requests require the exact pinned owner login. LAN direct requests may omit a login
   * only for a LAN-paired peer from a non-loopback, non-Tailscale source; the key signature is mandatory.
   * Cloud requests carry no login and still require the pinned device-key signature.
   */
  verify(input: { deviceId: PeerDeviceId; localDeviceId: PeerDeviceId; nonce: string; signature: string; route: LinkRoute; epoch: string; tailnetLogin: string | null; transport: 'serve' | 'lan'; sourceAddress: string }): Promise<PairedPeerRecord | null>;
  /** Sign the fixed-order canonical JSON transcript with this device's pinned Ed25519 identity. */
  proveTranscript(transcript: PeerLinkTranscript): Promise<string>;
  /** Verify a single-use challenge proof against the paired peer's pinned key and transport context. */
  verifyTranscript(transcript: PeerLinkTranscript, proof: string, context: PeerLinkTranscriptContext): Promise<PairedPeerRecord | null>;
}
