// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  constants,
  createDecipheriv,
  generateKeyPair,
  privateDecrypt,
  type KeyObject,
} from 'node:crypto';

import { promisify } from 'node:util';

import type { BrokerWebsiteLoginFillAction } from '@pkg/vault-broker';

export interface WebsiteLoginFillCredentials {
  username: string;
  password: string;
}

const GCM_TAG_BYTES = 16;

/**
 * One-shot RSA-OAEP-256 key pair held only by the Electron main process.
 *
 * Plain-http pages are not secure contexts, so they cannot create the page key
 * the encrypted fill uses. For those pages the main process receives the same
 * vault envelope instead and opens it here. The private key never leaves this
 * object; it is dropped after one open attempt. The pair is generated off the
 * main thread (libuv pool) so the Electron UI never blocks on RSA keygen.
 */
export class MainProcessFillKey {
  private privateKey: KeyObject | null;
  private readonly publicKey: KeyObject;

  private static readonly generateRsaPair = promisify(generateKeyPair);

  /** Creates a fresh key pair without blocking the calling thread. */
  static async create(): Promise<MainProcessFillKey> {
    const pair = await MainProcessFillKey.generateRsaPair('rsa', { modulusLength: 2048, publicExponent: 0x10001 });
    return new MainProcessFillKey(pair.privateKey, pair.publicKey);
  }

  private constructor(privateKey: KeyObject, publicKey: KeyObject) {
    this.privateKey = privateKey;
    this.publicKey = publicKey;
  }

  /** The public half in the JWK shape the vault's envelope cipher accepts. */
  publicJwk(): Record<string, unknown> {
    const jwk = this.publicKey.export({ format: 'jwk' });
    return { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RSA-OAEP-256', use: 'enc', key_ops: ['encrypt'], ext: true };
  }

  /** Opens the envelope once. Returns null for any malformed or tampered input. */
  open(action: BrokerWebsiteLoginFillAction): WebsiteLoginFillCredentials | null {
    const privateKey = this.privateKey;
    this.privateKey = null;
    if (!privateKey) return null;

    let aesKey: Buffer | null = null;
    let plaintext: Buffer | null = null;
    try {
      aesKey = privateDecrypt({ key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(action.encryptedKey, 'base64url'));
      const iv = Buffer.from(action.iv, 'base64url');
      const sealed = Buffer.from(action.ciphertext, 'base64url');
      if (aesKey.length !== 32 || iv.length !== 12 || sealed.length <= GCM_TAG_BYTES) return null;

      const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
      decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_BYTES));
      plaintext = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_BYTES)), decipher.final()]);
      sealed.fill(0);

      const parsed: unknown = JSON.parse(plaintext.toString('utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      const { username, password } = parsed as Record<string, unknown>;
      if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) return null;
      return { username, password };
    } catch {
      // Crypto errors carry no secret, but they are still never surfaced.
      return null;
    } finally {
      aesKey?.fill(0);
      plaintext?.fill(0);
    }
  }

  /** Drops the private key without opening anything. */
  dispose(): void {
    this.privateKey = null;
  }
}
