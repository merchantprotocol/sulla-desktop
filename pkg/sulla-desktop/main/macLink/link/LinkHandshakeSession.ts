// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  MAC_LINK_SIGNATURE_PURPOSE,
  type LinkRoute as LinkRouteKind,
  type PeerDeviceId,
} from '../MacLinkContract';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import type { LinkClock } from './LinkClock';

export type AuthenticatedLinkRoute = Exclude<LinkRouteKind, 'offline'>;
export type LinkHandshakeFrame =
  | { kind: 'hello'; deviceId: PeerDeviceId; nonce: string; tailnetLogin: string | null; route: AuthenticatedLinkRoute; epoch: string; purpose: string }
  | { kind: 'proof'; deviceId: PeerDeviceId; nonce: string; signature: string; route: AuthenticatedLinkRoute; epoch: string; purpose: string };

export interface LinkHandshakeSessionOptions {
  route: AuthenticatedLinkRoute;
  direction: 'inbound' | 'outbound';
  expectedPeer?: PairedPeerRecord;
  /** Actual Serve-injected identity, if any; null is valid for the mandatory LAN key-proof path. */
  requestTailnetLogin?: string | null;
  localDeviceId: () => PeerDeviceId;
  directory: PeerDirectory;
  authenticator: PeerAuthenticator;
  clock: LinkClock;
  timeoutMs: number;
  send: (frame: LinkHandshakeFrame) => void | Promise<void>;
  ready: (peerId: PeerDeviceId, epoch: string) => void;
  failed: (reason: string) => void;
}

/** Route-independent nonce/proof state machine shared by direct and Cloud transports. */
export class LinkHandshakeSession {
  private peerId?: PeerDeviceId;
  private localNonce?: string;
  private remoteEpoch?: string;
  private authenticated = false;
  private failedState = false;
  private started = false;
  private timeout: unknown;

  constructor(private readonly options: LinkHandshakeSessionOptions) {}

  get isAuthenticated(): boolean { return this.authenticated }
  get remoteDeviceId(): PeerDeviceId | undefined { return this.peerId }
  get epoch(): string | undefined { return this.remoteEpoch }

  beginOutbound(): void {
    if (this.options.direction !== 'outbound' || !this.options.expectedPeer || this.failedState || this.started) return;
    this.started = true;
    this.armTimeout();
    this.peerId = this.options.expectedPeer.deviceId;
    this.localNonce = this.options.authenticator.createChallenge();
    this.sendHello();
  }

  beginInbound(): void {
    if (this.started) return;
    this.started = true;
    this.armTimeout();
  }

  /** Returns true when the value was consumed by the handshake state machine. */
  async receive(value: unknown): Promise<boolean> {
    if (this.failedState) return true;
    if (value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'hello') {
      await this.receiveHello(value as LinkHandshakeFrame & { kind: 'hello' });
      return true;
    }
    if (value && typeof value === 'object' && (value as { kind?: unknown }).kind === 'proof') {
      await this.receiveProof(value as LinkHandshakeFrame & { kind: 'proof' });
      return true;
    }
    if (!this.authenticated) this.fail('Application frame before device-key handshake');
    return false;
  }

  close(): void {
    this.failedState = true;
    this.authenticated = false;
    this.options.clock.clearTimeout(this.timeout);
  }

  private async receiveHello(hello: LinkHandshakeFrame & { kind: 'hello' }): Promise<void> {
    if (this.authenticated || !this.validHello(hello) || hello.deviceId === this.options.localDeviceId()) {
      return this.fail('Invalid peer challenge');
    }
    const expected = this.options.expectedPeer;
    if (expected && hello.deviceId !== expected.deviceId) return this.fail('Unexpected peer identity');
    if (this.peerId && this.peerId !== hello.deviceId) return this.fail('Peer identity changed during handshake');
    const record = this.options.directory.get(hello.deviceId);
    if (!record || record.revokedAt || record.epoch !== hello.epoch) return this.fail('Peer is not paired in this epoch');

    this.peerId = hello.deviceId;
    this.remoteEpoch = hello.epoch;
    if (!this.localNonce) {
      this.localNonce = this.options.authenticator.createChallenge();
      this.sendHello();
    }
    let signature: string;
    try {
      signature = await this.options.authenticator.prove({
        nonce: hello.nonce,
        localDeviceId: this.options.localDeviceId(),
        peerDeviceId: hello.deviceId,
        route: this.options.route,
        epoch: record.epoch,
      });
    } catch { return this.fail('Unable to sign link proof') }
    if (this.failedState) return;
    await this.send({
      kind: 'proof',
      deviceId: this.options.localDeviceId(),
      nonce: hello.nonce,
      signature,
      route: this.options.route,
      epoch: record.epoch,
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
    });
  }

  private async receiveProof(proof: LinkHandshakeFrame & { kind: 'proof' }): Promise<void> {
    const peerId = this.peerId;
    const nonce = this.localNonce;
    const epoch = this.remoteEpoch;
    if (this.authenticated || !peerId || !nonce || !epoch || proof.deviceId !== peerId || proof.nonce !== nonce ||
        proof.epoch !== epoch || proof.route !== this.options.route || proof.purpose !== MAC_LINK_SIGNATURE_PURPOSE ||
        typeof proof.signature !== 'string' || proof.signature.length === 0) {
      return this.fail('Invalid peer proof');
    }
    const localRecord = this.options.expectedPeer ?? this.options.directory.get(peerId);
    const tailnetLogin = this.options.direction === 'inbound'
      ? (this.options.requestTailnetLogin ?? null)
      : (localRecord?.tailnetLogin ?? null);
    let verified: PairedPeerRecord | null;
    try {
      verified = await this.options.authenticator.verify({
        deviceId: peerId,
        localDeviceId: this.options.localDeviceId(),
        nonce,
        signature: proof.signature,
        route: this.options.route,
        epoch,
        // S1b widens PeerAuthenticator to nullable so LAN and Cloud use only the
        // pinned key. Keep null at runtime when this branch is built against S1b.
        tailnetLogin: tailnetLogin as Parameters<PeerAuthenticator['verify']>[0]['tailnetLogin'],
      });
    } catch { return this.fail('Peer proof could not be verified') }
    if (this.failedState) return;
    if (!verified || verified.deviceId !== peerId || verified.epoch !== epoch) return this.fail('Peer proof refused');
    this.authenticated = true;
    this.options.clock.clearTimeout(this.timeout);
    this.options.ready(peerId, epoch);
  }

  private sendHello(): void {
    const epoch = this.options.expectedPeer?.epoch ?? this.remoteEpoch;
    if (!this.localNonce || !this.peerId || !epoch) return;
    void this.send({
      kind: 'hello',
      deviceId: this.options.localDeviceId(),
      nonce: this.localNonce,
      // The recipient uses its transport-injected header (if present), never this claim, for direct login checks.
      tailnetLogin: null,
      route: this.options.route,
      epoch,
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
    });
  }

  private async send(frame: LinkHandshakeFrame): Promise<void> {
    try { await this.options.send(frame) }
    catch { this.fail('Unable to send device-key handshake frame') }
  }

  private validHello(value: LinkHandshakeFrame & { kind: 'hello' }): boolean {
    return value?.kind === 'hello' && typeof value.deviceId === 'string' && value.deviceId.length > 0 &&
      typeof value.nonce === 'string' && value.nonce.length >= 16 && value.nonce.length <= 512 &&
      (value.tailnetLogin === null || typeof value.tailnetLogin === 'string') && value.route === this.options.route &&
      typeof value.epoch === 'string' && value.epoch.length > 0 && value.purpose === MAC_LINK_SIGNATURE_PURPOSE;
  }

  private armTimeout(): void {
    if (this.failedState || this.authenticated || this.timeout !== undefined) return;
    this.timeout = this.options.clock.setTimeout(() => this.fail('Handshake timeout'), this.options.timeoutMs);
  }

  private fail(reason: string): void {
    if (this.failedState || this.authenticated) return;
    this.failedState = true;
    this.options.clock.clearTimeout(this.timeout);
    this.options.failed(reason);
  }
}
