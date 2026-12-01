// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  constants,
  createCipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';

import type { BrokerWebsiteLoginFillAction } from '../contracts.js';
import { LocalVaultError } from './LocalVaultError.js';

/** Encrypts only the two fields needed by a renderer-side website login fill. */
export class WebsiteLoginFillEnvelopeCipher {
  prepare(publicKeyInput: unknown, username: string, password: string): Omit<BrokerWebsiteLoginFillAction, 'accountNameSafe'> {
    let aesKey: Buffer | undefined;
    let plaintext: Buffer | undefined;
    let serialized = '';
    try {
      const publicKey = this.publicKeyFrom(publicKeyInput);
      aesKey = randomBytes(32);
      const iv = randomBytes(12);
      serialized = JSON.stringify({ username, password });
      plaintext = Buffer.from(serialized, 'utf8');

      const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
      const encryptedKey = publicEncrypt({
        key: publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      }, aesKey);

      return {
        version: 1,
        encryptedKey: encryptedKey.toString('base64url'),
        iv: iv.toString('base64url'),
        ciphertext: ciphertext.toString('base64url'),
      };
    } catch {
      // Never attach crypto or plaintext values to an error that can reach HTTP.
      throw new LocalVaultError('invalid_operation', 400, 'Website login fill action could not be prepared');
    } finally {
      aesKey?.fill(0);
      plaintext?.fill(0);
      serialized = '';
    }
  }

  private publicKeyFrom(value: unknown): KeyObject {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('invalid public key');
    }

    const candidate = value as JsonWebKey & { alg?: string; key_ops?: string[]; use?: string };
    if (candidate.kty !== 'RSA' || candidate.alg !== 'RSA-OAEP-256' || candidate.use && candidate.use !== 'enc' ||
        !candidate.n || !candidate.e || !Array.isArray(candidate.key_ops) || !candidate.key_ops.includes('encrypt') ||
        !/^[A-Za-z0-9_-]{1,700}$/.test(candidate.n) || !/^[A-Za-z0-9_-]{1,32}$/.test(candidate.e)) {
      throw new Error('invalid public key');
    }

    const modulusBytes = Buffer.from(candidate.n, 'base64url').byteLength;
    if (modulusBytes < 256 || modulusBytes > 512) throw new Error('invalid public key');

    const key = createPublicKey({ key: candidate, format: 'jwk' });
    const modulusLength = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (key.asymmetricKeyType !== 'rsa' || modulusLength < 2048 || modulusLength > 4096) {
      throw new Error('invalid public key');
    }
    return key;
  }
}
