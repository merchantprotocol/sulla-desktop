// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { NodeDeviceCrypto } from '../../cloud/device/NodeDeviceCrypto';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory, PeerLinkTranscript, PeerLinkTranscriptContext } from '../PeerDirectory';
import type { LinkRoute, PeerDeviceId } from '../MacLinkContract';

export interface DeviceKeySigner {
  publicKey(): Promise<string>;
  sign(parts: ReadonlyArray<string | number>): Promise<string>;
}

/** Device-key proof, pinned-peer verification, and replay protection for short-lived challenges. */
export class DeviceKeyPeerAuthenticator implements PeerAuthenticator {
  private static readonly CHALLENGE_TTL_MS = 60_000;
  private static readonly MAX_CHALLENGES = 512;
  private static readonly UNPAIR_TTL_MS = 120_000;
  private readonly challenges = new Map<string, number>();
  private readonly unpairNonces = new Map<string, number>();

  constructor(
    private readonly directory: PeerDirectory,
    private readonly signer: DeviceKeySigner,
    private readonly deviceCrypto: NodeDeviceCrypto = new NodeDeviceCrypto(),
    private readonly now: () => number = Date.now,
  ) {}

  createChallenge(): string {
    this.prune(this.challenges);
    while (this.challenges.size >= DeviceKeyPeerAuthenticator.MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    const nonce = crypto.randomBytes(32).toString('base64url');
    this.challenges.set(nonce, this.now() + DeviceKeyPeerAuthenticator.CHALLENGE_TTL_MS);
    return nonce;
  }

  prove(input: { nonce: string; localDeviceId: PeerDeviceId; peerDeviceId: PeerDeviceId; route: LinkRoute; epoch: string }): Promise<string> {
    return this.signer.sign(['peer-proof', input.localDeviceId, input.peerDeviceId, input.route, input.epoch, input.nonce]);
  }

  signPairingRequest(input: {
    deviceId: PeerDeviceId;
    transport: 'tailnet' | 'lan';
    hostNonce: string;
    nonce: string;
    codeProof: string;
    addresses: string[];
    publicKey: string;
    name: string;
    platform: string;
    dnsName: string;
    httpsPort: number;
  }): Promise<string> {
    return this.signer.sign(this.pairingRequestParts(input));
  }

  verifyPairingRequest(input: {
    deviceId: PeerDeviceId;
    transport: 'tailnet' | 'lan';
    hostNonce: string;
    nonce: string;
    codeProof: string;
    addresses: string[];
    publicKey: string;
    name: string;
    platform: string;
    dnsName: string;
    httpsPort: number;
    signature: string;
  }): boolean {
    return this.verifySignature(input.publicKey, this.pairingRequestParts(input), input.signature);
  }

  signPairingResponse(input: {
    nonce: string;
    hostNonce: string;
    transport: 'tailnet' | 'lan';
    localDeviceId: PeerDeviceId;
    peerDeviceId: PeerDeviceId;
    tailnetLogin: string | null;
    epoch: string;
    addresses: string[];
    publicKey: string;
    name: string;
    platform: string;
    dnsName: string;
    httpsPort: number;
  }): Promise<string> {
    return this.signer.sign([
      'pair-response', input.localDeviceId, input.peerDeviceId, input.nonce, input.hostNonce, input.transport,
      input.tailnetLogin?.trim().toLowerCase() ?? '', input.epoch,
      input.addresses.length, ...input.addresses,
      input.publicKey, input.name, input.platform, input.dnsName.trim().toLowerCase().replace(/\.$/, ''), input.httpsPort,
    ]);
  }

  async verify(input: { deviceId: PeerDeviceId; localDeviceId: PeerDeviceId; nonce: string; signature: string; route: LinkRoute; epoch: string; tailnetLogin: string | null; transport: 'serve' | 'lan'; sourceAddress: string }): Promise<PairedPeerRecord | null> {
    const challengeValid = this.consumeChallenge(input.nonce);
    const peer = this.directory.get(input.deviceId);
    if (!peer || peer.revokedAt !== undefined || !challengeValid) return null;
    if (input.route === 'offline' || !this.sameLogin(peer.epoch, input.epoch)) return null;
    if (input.route === 'direct') {
      if (input.transport === 'serve') {
        if (peer.pairingRoute !== 'tailnet' || peer.tailnetLogin === null
          || !input.tailnetLogin?.trim() || !this.sameLogin(peer.tailnetLogin, input.tailnetLogin)) return null;
      } else if (peer.pairingRoute !== 'lan' || peer.tailnetLogin !== null
        || input.tailnetLogin !== null || this.isLoopbackAddress(input.sourceAddress) || this.isTailscaleIp(input.sourceAddress)) return null;
    }
    if (input.route === 'cloud' && input.tailnetLogin !== null) return null;
    const valid = this.verifySignature(peer.publicKey, ['peer-proof', input.deviceId, input.localDeviceId, input.route, input.epoch, input.nonce], input.signature);
    return valid ? peer : null;
  }

  proveTranscript(transcript: PeerLinkTranscript): Promise<string> {
    const canonical = this.canonicalTranscript(transcript);
    if (!canonical) throw new Error('Invalid MacLink transcript');
    return this.signer.sign([canonical]);
  }

  async verifyTranscript(
    transcript: PeerLinkTranscript,
    proof: string,
    context: PeerLinkTranscriptContext,
  ): Promise<PairedPeerRecord | null> {
    const canonical = this.canonicalTranscript(transcript);
    if (!canonical || typeof proof !== 'string' || !proof) return null;
    const peerId = transcript.role === 'initiator' ? transcript.initiatorId : transcript.responderId;
    const localId = transcript.role === 'initiator' ? transcript.responderId : transcript.initiatorId;
    const peer = this.directory.get(peerId);
    if (!peer || peer.revokedAt !== undefined || peer.epoch !== transcript.epoch || !localId) return null;
    if (!this.acceptTranscriptContext(peer, transcript, context)) return null;

    // The verifier consumes only the nonce it issued (responderNonce for an
    // initiator proof, initiatorNonce for a responder proof). Verification
    // happens before consumption so malformed signatures cannot burn a live
    // session's challenge; a valid proof can consume it exactly once.
    if (!this.verifySignature(peer.publicKey, [canonical], proof)) return null;
    const challenge = transcript.role === 'initiator' ? transcript.responderNonce : transcript.initiatorNonce;
    return this.consumeChallenge(challenge) ? peer : null;
  }

  /** Verifies B's first response before B has been written into the local pin store. */
  verifyInitialPeerProof(input: {
    publicKey: string;
    deviceId: PeerDeviceId;
    localDeviceId: PeerDeviceId;
    nonce: string;
    hostNonce: string;
    transport: 'tailnet' | 'lan';
    signature: string;
    tailnetLogin: string | null;
    epoch: string;
    addresses: string[];
    name: string;
    platform: string;
    dnsName: string;
    httpsPort: number;
  }): boolean {
    if (!this.consumeChallenge(input.nonce)) return false;
    return this.verifySignature(input.publicKey, [
      'pair-response', input.deviceId, input.localDeviceId, input.nonce, input.hostNonce, input.transport,
      input.tailnetLogin?.trim().toLowerCase() ?? '', input.epoch,
      input.addresses.length, ...input.addresses,
      input.publicKey, input.name, input.platform, input.dnsName.trim().toLowerCase().replace(/\.$/, ''), input.httpsPort,
    ], input.signature);
  }

  publicKey(): Promise<string> { return this.signer.publicKey() }

  signUnpair(deviceId: PeerDeviceId, localDeviceId: PeerDeviceId, epoch: string, issuedAt: number, nonce: string): Promise<string> {
    return this.signer.sign(['unpair', deviceId, localDeviceId, epoch, issuedAt, nonce]);
  }

  async verifyUnpair(input: {
    deviceId: PeerDeviceId;
    localDeviceId: PeerDeviceId;
    epoch: string;
    issuedAt: number;
    nonce: string;
    signature: string;
    tailnetLogin: string | null;
  }): Promise<PairedPeerRecord | null> {
    const peer = this.directory.get(input.deviceId);
    const age = this.now() - input.issuedAt;
    if (!peer || peer.revokedAt !== undefined || !Number.isFinite(age) || Math.abs(age) > 60_000) return null;
    if (!this.sameLogin(peer.epoch, input.epoch)) return null;
    if (peer.tailnetLogin !== null && (!input.tailnetLogin?.trim() || !this.sameLogin(peer.tailnetLogin, input.tailnetLogin))) return null;
    this.prune(this.unpairNonces);
    const replayKey = `${input.deviceId}:${input.nonce}`;
    if (this.unpairNonces.has(replayKey)) return null;
    const valid = this.verifySignature(peer.publicKey, ['unpair', input.deviceId, input.localDeviceId, input.epoch, input.issuedAt, input.nonce], input.signature);
    if (!valid) return null;
    this.unpairNonces.set(replayKey, this.now() + DeviceKeyPeerAuthenticator.UNPAIR_TTL_MS);
    return peer;
  }

  sameLogin(left: string, right: string): boolean {
    const normalizedLeft = left.trim().toLowerCase();
    const normalizedRight = right.trim().toLowerCase();
    const leftHash = crypto.createHash('sha256').update(normalizedLeft, 'utf8').digest();
    const rightHash = crypto.createHash('sha256').update(normalizedRight, 'utf8').digest();
    return crypto.timingSafeEqual(leftHash, rightHash);
  }

  private consumeChallenge(nonce: string): boolean {
    this.prune(this.challenges);
    const expiresAt = this.challenges.get(nonce);
    this.challenges.delete(nonce);
    return typeof expiresAt === 'number' && expiresAt > this.now();
  }

  private pairingRequestParts(input: {
    deviceId: PeerDeviceId;
    transport: 'tailnet' | 'lan';
    hostNonce: string;
    nonce: string;
    codeProof: string;
    addresses: string[];
    publicKey: string;
    name: string;
    platform: string;
    dnsName: string;
    httpsPort: number;
  }): ReadonlyArray<string | number> {
    return [
      'pair-request', input.deviceId, 'direct', input.transport, input.hostNonce, input.nonce, input.codeProof,
      input.addresses.length, ...input.addresses,
      input.publicKey, input.name, input.platform, input.dnsName.trim().toLowerCase().replace(/\.$/, ''), input.httpsPort,
    ];
  }

  /** JSON property order is fixed here; extra caller fields are never signed. */
  private canonicalTranscript(transcript: PeerLinkTranscript): string | null {
    if (!transcript || transcript.purpose !== 'mac-link-v1' ||
        (transcript.role !== 'initiator' && transcript.role !== 'responder') ||
        typeof transcript.initiatorId !== 'string' || !transcript.initiatorId ||
        typeof transcript.responderId !== 'string' || !transcript.responderId ||
        typeof transcript.initiatorNonce !== 'string' || transcript.initiatorNonce.length < 16 ||
        typeof transcript.responderNonce !== 'string' || transcript.responderNonce.length < 16 ||
        typeof transcript.initiatorIncarnation !== 'string' || !transcript.initiatorIncarnation || transcript.initiatorIncarnation.length > 256 ||
        typeof transcript.responderIncarnation !== 'string' || !transcript.responderIncarnation || transcript.responderIncarnation.length > 256 ||
        (transcript.route !== 'direct' && transcript.route !== 'cloud') ||
        typeof transcript.epoch !== 'string' || !transcript.epoch) return null;
    return JSON.stringify({
      purpose: transcript.purpose,
      role: transcript.role,
      initiatorId: transcript.initiatorId,
      responderId: transcript.responderId,
      initiatorNonce: transcript.initiatorNonce,
      responderNonce: transcript.responderNonce,
      initiatorIncarnation: transcript.initiatorIncarnation,
      responderIncarnation: transcript.responderIncarnation,
      route: transcript.route,
      epoch: transcript.epoch,
    });
  }

  private acceptTranscriptContext(
    peer: PairedPeerRecord,
    transcript: PeerLinkTranscript,
    context: PeerLinkTranscriptContext,
  ): boolean {
    if (transcript.route === 'cloud') return context.transport === 'cloud' && context.tailnetLogin === null;
    if (transcript.route !== 'direct') return false;
    if (context.transport === 'serve') {
      if (context.tailnetIdentity === 'tagged') return false;
      if (context.tailnetIdentity === 'confirmed') {
        return peer.pairingRoute === 'tailnet' && peer.tailnetLogin !== null && context.tailnetLogin !== null &&
          this.sameLogin(peer.tailnetLogin, context.tailnetLogin);
      }
      // An unavailable peer lookup may use only the pinned device key, and only
      // for a peer paired under its pinned tailnet login or manually on LAN.
      return context.tailnetLogin === null &&
        ((peer.pairingRoute === 'tailnet' && peer.tailnetLogin !== null) || (peer.pairingRoute === 'lan' && peer.tailnetLogin === null));
    }
    return context.transport === 'lan' && peer.pairingRoute === 'lan' && peer.tailnetLogin === null &&
      context.tailnetLogin === null && !this.isLoopbackAddress(context.sourceAddress) &&
      !this.isTailscaleIp(context.sourceAddress);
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

  private prune(entries: Map<string, number>): void {
    const current = this.now();
    for (const [key, expiresAt] of entries) if (expiresAt <= current) entries.delete(key);
  }

  private isLoopbackAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
  }

  private isTailscaleIp(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
      && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }
}
