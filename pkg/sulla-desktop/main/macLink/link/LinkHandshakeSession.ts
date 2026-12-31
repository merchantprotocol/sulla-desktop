// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  MAC_LINK_SIGNATURE_PURPOSE,
  type LinkRoute as LinkRouteKind,
  type PeerDeviceId,
} from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import type { LinkClock } from './LinkClock';

export type AuthenticatedLinkRoute = Exclude<LinkRouteKind, 'offline'>;
export type LinkHandshakeRole = 'initiator' | 'responder';
export type LinkTransportKind = 'serve' | 'lan' | 'cloud';

export interface LinkHandshakeTranscript {
  purpose: typeof MAC_LINK_SIGNATURE_PURPOSE;
  role: LinkHandshakeRole;
  initiatorId: PeerDeviceId;
  responderId: PeerDeviceId;
  initiatorNonce: string;
  responderNonce: string;
  initiatorIncarnation: string;
  responderIncarnation: string;
  route: AuthenticatedLinkRoute;
  epoch: string;
}

/**
 * Device-key proof service for the route-independent handshake transcript.
 */
export interface LinkTranscriptProofProvider {
  createChallenge(): string;
  proveTranscript(input: {
    transcript: LinkHandshakeTranscript;
    localDeviceId: PeerDeviceId;
    peerDeviceId: PeerDeviceId;
  }): Promise<string>;
  verifyTranscript(input: {
    transcript: LinkHandshakeTranscript;
    challengeNonce: string;
    deviceId: PeerDeviceId;
    localDeviceId: PeerDeviceId;
    signature: string;
    tailnetLogin: string | null;
    transport: LinkTransportKind;
    sourceAddress: string;
  }): Promise<PairedPeerRecord | null>;
}

export type LinkHandshakeFrame =
  | { kind: 'hello'; deviceId: PeerDeviceId; nonce: string; incarnation: string; route: AuthenticatedLinkRoute; epoch: string; purpose: string }
  | {
    kind: 'challenge'; deviceId: PeerDeviceId; initiatorId: PeerDeviceId; responderId: PeerDeviceId;
    initiatorNonce: string; responderNonce: string; initiatorIncarnation: string; responderIncarnation: string;
    route: AuthenticatedLinkRoute; epoch: string; purpose: string;
  }
  | {
    kind: 'proof'; deviceId: PeerDeviceId; role: LinkHandshakeRole; initiatorId: PeerDeviceId; responderId: PeerDeviceId;
    initiatorNonce: string; responderNonce: string; initiatorIncarnation: string; responderIncarnation: string; signature: string;
    route: AuthenticatedLinkRoute; epoch: string; purpose: string;
  };

export interface LinkHandshakeSessionOptions {
  route: AuthenticatedLinkRoute;
  direction: 'inbound' | 'outbound';
  expectedPeer?: PairedPeerRecord;
  /** Actual Serve-injected identity; null is the mandatory device-key LAN path. */
  requestTailnetLogin?: string | null;
  transport: LinkTransportKind;
  sourceAddress: string;
  localDeviceId: () => PeerDeviceId;
  localIncarnation: () => string;
  directory: PeerDirectory;
  proofProvider: LinkTranscriptProofProvider;
  clock: LinkClock;
  timeoutMs: number;
  send: (frame: LinkHandshakeFrame) => void | Promise<void>;
  ready: (peerId: PeerDeviceId, epoch: string, remoteIncarnation: string) => void;
  failed: (reason: string) => void;
}

/** Route-independent mutual device-key proof state machine for direct and Cloud. */
export class LinkHandshakeSession {
  private peerId?: PeerDeviceId;
  private initiatorId?: PeerDeviceId;
  private responderId?: PeerDeviceId;
  private initiatorNonce?: string;
  private responderNonce?: string;
  private initiatorIncarnation?: string;
  private responderIncarnation?: string;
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
    const expected = this.options.expectedPeer;
    if (this.options.direction !== 'outbound' || !expected || this.failedState || this.started) return;
    this.started = true;
    this.armTimeout();
    this.peerId = expected.deviceId;
    this.initiatorId = this.options.localDeviceId();
    this.responderId = expected.deviceId;
    this.remoteEpoch = expected.epoch;
    this.initiatorIncarnation = this.options.localIncarnation();
    this.initiatorNonce = this.options.proofProvider.createChallenge();
    void this.send({
      kind: 'hello',
      deviceId: this.initiatorId,
      nonce: this.initiatorNonce,
      incarnation: this.initiatorIncarnation,
      route: this.options.route,
      epoch: expected.epoch,
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
    });
  }

  beginInbound(): void {
    if (this.started) return;
    this.started = true;
    this.armTimeout();
  }

  /** Returns true when the value was consumed by the handshake state machine. */
  async receive(value: unknown): Promise<boolean> {
    if (this.failedState) return true;
    if (!value || typeof value !== 'object') return this.rejectOrPass('Malformed link handshake frame');
    const kind = (value as { kind?: unknown }).kind;
    if (kind === 'hello') {
      await this.receiveHello(value as LinkHandshakeFrame & { kind: 'hello' });
      return true;
    }
    if (kind === 'challenge') {
      await this.receiveChallenge(value as LinkHandshakeFrame & { kind: 'challenge' });
      return true;
    }
    if (kind === 'proof') {
      await this.receiveProof(value as LinkHandshakeFrame & { kind: 'proof' });
      return true;
    }
    if (!this.authenticated) this.fail('Application frame before device-key transcript handshake');
    return false;
  }

  close(): void {
    this.failedState = true;
    this.authenticated = false;
    this.options.clock.clearTimeout(this.timeout);
  }

  private async receiveHello(hello: LinkHandshakeFrame & { kind: 'hello' }): Promise<void> {
    const localId = this.options.localDeviceId();
    if (this.options.direction !== 'inbound' || this.authenticated || !this.validHello(hello) || hello.deviceId === localId) {
      return this.fail('Invalid peer challenge');
    }
    const expected = this.options.expectedPeer;
    if (expected && hello.deviceId !== expected.deviceId) return this.fail('Unexpected peer identity');
    if (this.peerId && this.peerId !== hello.deviceId) return this.fail('Peer identity changed during handshake');
    const record = this.options.directory.get(hello.deviceId);
    if (!record || record.revokedAt || record.epoch !== hello.epoch) return this.fail('Peer is not paired in this epoch');

    // Do not sign or verify the hello nonce. First challenge the caller with a
    // fresh responder nonce; only a valid initiator transcript proof can earn
    // the responder's device-key signature.
    this.peerId = hello.deviceId;
    this.initiatorId = hello.deviceId;
    this.responderId = localId;
    this.initiatorNonce = hello.nonce;
    this.initiatorIncarnation = hello.incarnation;
    this.responderIncarnation = this.options.localIncarnation();
    this.responderNonce = this.options.proofProvider.createChallenge();
    this.remoteEpoch = record.epoch;
    await this.send({
      kind: 'challenge',
      deviceId: localId,
      initiatorId: hello.deviceId,
      responderId: localId,
      initiatorNonce: hello.nonce,
      responderNonce: this.responderNonce,
      initiatorIncarnation: this.initiatorIncarnation,
      responderIncarnation: this.responderIncarnation,
      route: this.options.route,
      epoch: record.epoch,
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
    });
  }

  private async receiveChallenge(challenge: LinkHandshakeFrame & { kind: 'challenge' }): Promise<void> {
    const expected = this.options.expectedPeer;
    const localId = this.options.localDeviceId();
    if (this.options.direction !== 'outbound' || this.authenticated || !expected || !this.validChallenge(challenge) ||
        challenge.initiatorId !== localId || challenge.responderId !== expected.deviceId ||
        challenge.deviceId !== expected.deviceId || challenge.initiatorNonce !== this.initiatorNonce ||
        challenge.initiatorIncarnation !== this.initiatorIncarnation ||
        challenge.epoch !== expected.epoch) return this.fail('Invalid responder challenge');

    this.responderNonce = challenge.responderNonce;
    this.initiatorIncarnation = challenge.initiatorIncarnation;
    this.responderIncarnation = challenge.responderIncarnation;
    const transcript = this.transcript('initiator');
    let signature: string;
    try {
      signature = await this.options.proofProvider.proveTranscript({
        transcript,
        localDeviceId: localId,
        peerDeviceId: expected.deviceId,
      });
    } catch { return this.fail('Unable to sign initiator transcript proof') }
    if (this.failedState) return;
    await this.send(this.proofFrame('initiator', signature));
  }

  private async receiveProof(proof: LinkHandshakeFrame & { kind: 'proof' }): Promise<void> {
    if (!this.validProof(proof)) return this.fail('Invalid peer transcript proof');
    const peerId = this.peerId;
    const initiatorNonce = this.initiatorNonce;
    const responderNonce = this.responderNonce;
    const epoch = this.remoteEpoch;
    if (!peerId || proof.deviceId !== peerId || !initiatorNonce || !responderNonce || !epoch) {
      return this.fail('Incomplete link transcript');
    }
    const expectedRole = this.options.direction === 'inbound' ? 'initiator' : 'responder';
    if (proof.role !== expectedRole) return this.fail('Unexpected link proof role');
    const transcript = this.transcript(proof.role);
    let verified: PairedPeerRecord | null;
    try {
      verified = await this.options.proofProvider.verifyTranscript({
        transcript,
        challengeNonce: this.options.direction === 'inbound' ? responderNonce : initiatorNonce,
        deviceId: peerId,
        localDeviceId: this.options.localDeviceId(),
        signature: proof.signature,
        tailnetLogin: this.options.direction === 'inbound' ? (this.options.requestTailnetLogin ?? null) : null,
        transport: this.options.transport,
        sourceAddress: this.options.sourceAddress,
      });
    } catch { return this.fail('Peer transcript could not be verified') }
    if (this.failedState) return;
    if (!verified || verified.deviceId !== peerId || verified.epoch !== epoch || verified.revokedAt) {
      return this.fail('Peer transcript proof refused');
    }

    if (this.options.direction === 'inbound') {
      // The responder signs only after the initiator proof has verified.
      let signature: string;
      try {
        signature = await this.options.proofProvider.proveTranscript({
          transcript: this.transcript('responder'),
          localDeviceId: this.options.localDeviceId(),
          peerDeviceId: peerId,
        });
      } catch { return this.fail('Unable to sign responder transcript proof') }
      if (this.failedState) return;
      await this.send(this.proofFrame('responder', signature));
      if (this.failedState) return;
    }

    this.authenticated = true;
    this.options.clock.clearTimeout(this.timeout);
    this.options.ready(peerId, epoch, this.options.direction === 'inbound' ? this.initiatorIncarnation! : this.responderIncarnation!);
  }

  private proofFrame(role: LinkHandshakeRole, signature: string): LinkHandshakeFrame {
    return {
      kind: 'proof',
      deviceId: this.options.localDeviceId(),
      role,
      initiatorId: this.initiatorId!,
      responderId: this.responderId!,
      initiatorNonce: this.initiatorNonce!,
      responderNonce: this.responderNonce!,
      initiatorIncarnation: this.initiatorIncarnation!,
      responderIncarnation: this.responderIncarnation!,
      signature,
      route: this.options.route,
      epoch: this.remoteEpoch!,
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
    };
  }

  private transcript(role: LinkHandshakeRole): LinkHandshakeTranscript {
    return {
      purpose: MAC_LINK_SIGNATURE_PURPOSE,
      role,
      initiatorId: this.initiatorId!,
      responderId: this.responderId!,
      initiatorNonce: this.initiatorNonce!,
      responderNonce: this.responderNonce!,
      initiatorIncarnation: this.initiatorIncarnation!,
      responderIncarnation: this.responderIncarnation!,
      route: this.options.route,
      epoch: this.remoteEpoch!,
    };
  }

  private validHello(value: LinkHandshakeFrame & { kind: 'hello' }): boolean {
    return value?.kind === 'hello' && this.validId(value.deviceId) && this.validNonce(value.nonce) && this.validIncarnation(value.incarnation) &&
      value.route === this.options.route && this.validEpoch(value.epoch) && value.purpose === MAC_LINK_SIGNATURE_PURPOSE;
  }

  private validChallenge(value: LinkHandshakeFrame & { kind: 'challenge' }): boolean {
    return value?.kind === 'challenge' && this.validId(value.deviceId) && this.validId(value.initiatorId) &&
      this.validId(value.responderId) && this.validNonce(value.initiatorNonce) && this.validNonce(value.responderNonce) &&
      this.validIncarnation(value.initiatorIncarnation) && this.validIncarnation(value.responderIncarnation) &&
      value.route === this.options.route && this.validEpoch(value.epoch) && value.purpose === MAC_LINK_SIGNATURE_PURPOSE;
  }

  private validProof(value: LinkHandshakeFrame & { kind: 'proof' }): boolean {
    return value?.kind === 'proof' && this.validId(value.deviceId) && (value.role === 'initiator' || value.role === 'responder') &&
      value.initiatorId === this.initiatorId && value.responderId === this.responderId &&
      value.initiatorNonce === this.initiatorNonce && value.responderNonce === this.responderNonce &&
      value.initiatorIncarnation === this.initiatorIncarnation && value.responderIncarnation === this.responderIncarnation &&
      value.route === this.options.route && value.epoch === this.remoteEpoch &&
      value.purpose === MAC_LINK_SIGNATURE_PURPOSE && typeof value.signature === 'string' && value.signature.length > 0;
  }

  private validId(value: unknown): value is PeerDeviceId { return typeof value === 'string' && value.length > 0 && value.length <= 256 }
  private validNonce(value: unknown): value is string { return typeof value === 'string' && value.length >= 16 && value.length <= 512 }
  private validEpoch(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 512 }
  private validIncarnation(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 256 }

  private armTimeout(): void {
    if (this.failedState || this.authenticated || this.timeout !== undefined) return;
    this.timeout = this.options.clock.setTimeout(() => this.fail('Handshake timeout'), this.options.timeoutMs);
  }

  private rejectOrPass(reason: string): boolean {
    if (!this.authenticated) { this.fail(reason); return true }
    return false;
  }

  private async send(frame: LinkHandshakeFrame): Promise<void> {
    try { await this.options.send(frame) }
    catch { this.fail('Unable to send device-key handshake frame') }
  }

  private fail(reason: string): void {
    if (this.failedState || this.authenticated) return;
    this.failedState = true;
    this.options.clock.clearTimeout(this.timeout);
    this.options.failed(reason);
  }
}
