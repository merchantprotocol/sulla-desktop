// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { NodeDeviceCrypto } from '../../cloud/device/NodeDeviceCrypto';
import { MAC_LINK_SIGNATURE_PURPOSE, type PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import type { LinkHandshakeTranscript, LinkTranscriptProofProvider } from './LinkHandshakeSession';

export interface LinkTranscriptSigner {
  sign(parts: ReadonlyArray<string | number>): Promise<string>;
}

/** Purpose-bound device-key proofs for the route-independent Link handshake. */
export class LinkTranscriptProofService implements LinkTranscriptProofProvider {
  private static readonly CHALLENGE_TTL_MS = 60_000;
  private static readonly MAX_CHALLENGES = 512;
  private readonly challenges = new Map<string, number>();

  constructor(
    private readonly directory: PeerDirectory,
    private readonly signer: LinkTranscriptSigner,
    private readonly deviceCrypto: NodeDeviceCrypto = new NodeDeviceCrypto(),
    private readonly now: () => number = Date.now,
  ) {}

  createChallenge(): string {
    this.pruneChallenges();
    while (this.challenges.size >= LinkTranscriptProofService.MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    const nonce = crypto.randomBytes(32).toString('base64url');
    this.challenges.set(nonce, this.now() + LinkTranscriptProofService.CHALLENGE_TTL_MS);
    return nonce;
  }

  proveTranscript(input: { transcript: LinkHandshakeTranscript }): Promise<string> {
    return this.signer.sign(this.transcriptParts(input.transcript));
  }

  async verifyTranscript(input: {
    transcript: LinkHandshakeTranscript;
    challengeNonce: string;
    deviceId: PeerDeviceId;
    localDeviceId: PeerDeviceId;
    signature: string;
    tailnetLogin: string | null;
    transport: 'serve' | 'lan' | 'cloud';
    sourceAddress: string;
  }): Promise<PairedPeerRecord | null> {
    if (!this.consumeChallenge(input.challengeNonce)) return null;
    const transcript = input.transcript;
    const peerId = transcript.role === 'initiator' ? transcript.initiatorId : transcript.responderId;
    const localId = transcript.role === 'initiator' ? transcript.responderId : transcript.initiatorId;
    if (transcript.purpose !== MAC_LINK_SIGNATURE_PURPOSE || transcript.route === 'offline' ||
        input.deviceId !== peerId || input.localDeviceId !== localId) return null;

    const peer = this.directory.get(input.deviceId);
    if (!peer || peer.revokedAt !== undefined || peer.epoch !== transcript.epoch) return null;
    if (!this.acceptTransport(peer, transcript, input.tailnetLogin, input.transport, input.sourceAddress)) return null;
    return this.verifySignature(peer.publicKey, this.transcriptParts(transcript), input.signature) ? peer : null;
  }

  private transcriptParts(transcript: LinkHandshakeTranscript): ReadonlyArray<string | number> {
    return [transcript.purpose, transcript.role, transcript.initiatorId, transcript.responderId, transcript.initiatorNonce,
      transcript.responderNonce, transcript.initiatorIncarnation, transcript.responderIncarnation, transcript.route, transcript.epoch];
  }

  private acceptTransport(
    peer: PairedPeerRecord,
    transcript: LinkHandshakeTranscript,
    tailnetLogin: string | null,
    transport: 'serve' | 'lan' | 'cloud',
    sourceAddress: string,
  ): boolean {
    if (transcript.route === 'cloud') return transport === 'cloud' && tailnetLogin === null;
    if (transcript.route !== 'direct') return false;
    if (transport === 'serve') {
      if (peer.pairingRoute !== 'tailnet' || peer.tailnetLogin === null) return false;
      // Only the listener verifying an inbound initiator sees Serve's injected
      // owner header. An outbound client verifies the responder's pinned key.
      if (transcript.role === 'responder') return tailnetLogin === null;
      return !!tailnetLogin && this.sameLogin(peer.tailnetLogin, tailnetLogin);
    }
    return transport === 'lan' && peer.pairingRoute === 'lan' && peer.tailnetLogin === null && tailnetLogin === null &&
      !this.isLoopbackAddress(sourceAddress) && !this.isTailscaleAddress(sourceAddress);
  }

  private verifySignature(publicKey: string, parts: ReadonlyArray<string | number>, signature: string): boolean {
    let key: Buffer;
    let sig: Buffer;
    try {
      key = Buffer.from(publicKey, 'base64');
      sig = Buffer.from(signature, 'base64');
      if (key.length !== 32 || sig.length !== 64 || key.toString('base64') !== publicKey || sig.toString('base64') !== signature) return false;
    } catch { return false }
    const message = Buffer.from(['sulla-mac-link-v1', ...parts.map(String)].join('\n'), 'utf8');
    return this.deviceCrypto.ed25519Verify(key, message, sig);
  }

  private sameLogin(left: string, right: string): boolean {
    const leftHash = crypto.createHash('sha256').update(left.trim().toLowerCase(), 'utf8').digest();
    const rightHash = crypto.createHash('sha256').update(right.trim().toLowerCase(), 'utf8').digest();
    return crypto.timingSafeEqual(leftHash, rightHash);
  }

  private consumeChallenge(nonce: string): boolean {
    this.pruneChallenges();
    const expiresAt = this.challenges.get(nonce);
    this.challenges.delete(nonce);
    return expiresAt !== undefined && expiresAt > this.now();
  }

  private pruneChallenges(): void {
    const now = this.now();
    for (const [nonce, expiresAt] of this.challenges) if (expiresAt <= now) this.challenges.delete(nonce);
  }

  private isLoopbackAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
  }

  private isTailscaleAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) &&
      octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
}
