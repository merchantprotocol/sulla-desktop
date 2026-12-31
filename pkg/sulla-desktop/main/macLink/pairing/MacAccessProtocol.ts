// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { NodeDeviceCrypto } from '../../cloud/device/NodeDeviceCrypto';
import { PeerKeyFingerprint } from './PeerKeyFingerprint';

export type MacAccessState = 'pending' | 'accepted' | 'rejected';
export type MacAccessTranscript = ReadonlyArray<string>;

export interface MacAccessKeySigner {
  publicKey(): Promise<string>;
  signBytes(message: Uint8Array): Promise<string>;
}

/** Canonical pre-link Ed25519 transcript encoder and verifier. */
export class MacAccessProtocol {
  private static readonly MAX_FIELD_BYTES = 16 * 1024;

  constructor(
    private readonly signer: MacAccessKeySigner,
    private readonly deviceCrypto: NodeDeviceCrypto = new NodeDeviceCrypto(),
    private readonly fingerprints: PeerKeyFingerprint = new PeerKeyFingerprint(),
  ) {}

  publicKey(): Promise<string> { return this.signer.publicKey() }

  sign(fields: MacAccessTranscript): Promise<string> {
    return this.signer.signBytes(this.encode(fields));
  }

  verify(publicKeyBase64: string, fields: MacAccessTranscript, signatureBase64: string): boolean {
    try {
      const publicKey = Buffer.from(publicKeyBase64, 'base64');
      const signature = Buffer.from(signatureBase64, 'base64');
      if (publicKey.length !== 32 || signature.length !== 64 ||
          publicKey.toString('base64') !== publicKeyBase64 || signature.toString('base64') !== signatureBase64) return false;
      return this.deviceCrypto.ed25519Verify(publicKey, this.encode(fields), signature);
    } catch { return false }
  }

  fingerprint(publicKeyBase64: string): string { return this.fingerprints.compute(publicKeyBase64) }

  epoch(fields: MacAccessTranscript): string {
    return crypto.createHash('sha256').update(this.encode(['mac-access-epoch-v1', ...fields])).digest('base64url');
  }

  static request(fields: { hostNonce: string; requesterNonce: string; deviceId: string; publicKey: string; hostDeviceId: string }): MacAccessTranscript {
    return ['mac-access-req-v1', fields.hostNonce, fields.requesterNonce, fields.deviceId, fields.publicKey, fields.hostDeviceId];
  }

  static response(fields: { hostNonce: string; requesterNonce: string; deviceId: string; publicKey: string; hostDeviceId: string }): MacAccessTranscript {
    return ['mac-access-resp-v1', fields.hostNonce, fields.requesterNonce, fields.deviceId, fields.publicKey, fields.hostDeviceId];
  }

  static statusRequest(deviceId: string, nonce: string, hostDeviceId: string): MacAccessTranscript {
    return ['mac-access-status-req-v1', deviceId, nonce, hostDeviceId];
  }

  static statusResponse(deviceId: string, nonce: string, state: MacAccessState, hostDeviceId: string, epoch: string): MacAccessTranscript {
    return ['mac-access-status-resp-v2', deviceId, nonce, state, hostDeviceId, epoch];
  }

  private encode(fields: MacAccessTranscript): Buffer {
    if (!Array.isArray(fields) || fields.length < 1 || fields.length > 16) throw new TypeError('Invalid device access transcript.');
    const encoded: Buffer[] = [];
    for (const field of fields) {
      if (typeof field !== 'string') throw new TypeError('Device access transcript fields must be strings.');
      const bytes = Buffer.from(field, 'utf8');
      if (bytes.length > MacAccessProtocol.MAX_FIELD_BYTES) throw new TypeError('Device access transcript field is too large.');
      const prefix = Buffer.allocUnsafe(4);
      prefix.writeUInt32BE(bytes.length);
      encoded.push(prefix, bytes);
    }
    return Buffer.concat(encoded);
  }
}
