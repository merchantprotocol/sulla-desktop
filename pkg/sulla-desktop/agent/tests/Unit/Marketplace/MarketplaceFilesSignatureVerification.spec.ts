// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { generateKeyPairSync, sign } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  MarketplaceSignatureVerifier,
  type MarketplaceSignatureManifest,
} from '@pkg/main/marketplace/signature';

function createEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  };
}

function createVerifier(trustedPublicKeyPem: string, requireSignaturesInFile = false) {
  const keysJson = JSON.stringify({
    requireSignatures: requireSignaturesInFile,
    keys:              [
      {
        keyId:     'sulla-marketplace-v1',
        publicKey: trustedPublicKeyPem,
        enabled:   true,
      },
    ],
  });

  return new MarketplaceSignatureVerifier({
    keysPath:     '/virtual/trusted-keys.json',
    env:          {},
    readFileSync: () => keysJson,
  });
}

function signManifest(
  verifier: MarketplaceSignatureVerifier,
  unsignedManifest: Record<string, unknown>,
  payload: Buffer,
  privateKey: ReturnType<typeof createEd25519Keypair>['privateKey'],
  keyId = 'sulla-marketplace-v1',
): MarketplaceSignatureManifest {
  const integrity = verifier.artifactHash(unsignedManifest, payload);
  const sigBase64 = sign(null, Buffer.from(integrity, 'utf8'), privateKey).toString('base64');

  return {
    ...unsignedManifest,
    integrity,
    signature: {
      algorithm: 'ed25519',
      keyId,
      value:     sigBase64,
    },
  };
}

describe('Story D-3 · Pinned Ed25519 signature verification and anti-TOCTOU download headers', () => {
  const sampleManifest = {
    apiVersion:      'sulla/v3',
    kind:            'Files',
    manifestVersion: 1,
    metadata:        { slug: 'daily-journal', name: 'Daily Journal', version: '1.0.0' },
  };
  const samplePayload = Buffer.from('PK\x03\x04synthetic-bundle-bytes-v1', 'utf8');

  // Story: Desktop verifies Cloud-signed Marketplace Files bundles offline using pinned Ed25519 keys and Cloud's semicolon-delimited X-Sulla-Signature header.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-3, MF-1)
  // Catches: valid Cloud downloads failing verification due to header delimiter mismatch or keyring lookup failure.
  it('accepts a validly signed bundle with Cloud semicolon-delimited X-Sulla-Signature and matching X-Sulla-Integrity headers', () => {
    const trusted = createEd25519Keypair();
    const verifier = createVerifier(trusted.publicKeyPem, false);
    const signed = signManifest(verifier, sampleManifest, samplePayload, trusted.privateKey);

    const cloudSignatureHeader = `ed25519;sulla-marketplace-v1;${ signed.signature!.value }`;

    expect(() =>
      verifier.verify(signed, samplePayload, {
        requireSignature: true,
        headers:          {
          integrity: signed.integrity,
          signature: cloudSignatureHeader,
        },
      }),
    ).not.toThrow();
  });

  // Story: Unsigned Files bundles are always refused even when global signature enforcement is still off.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-3)
  // Catches: requireSignature: true falling back to a warning and installing an unsigned Files bundle.
  it('unconditionally rejects unsigned manifests when requireSignature is true', () => {
    const trusted = createEd25519Keypair();
    const verifier = createVerifier(trusted.publicKeyPem, false);

    expect(() =>
      verifier.verify(sampleManifest, samplePayload, { requireSignature: true }),
    ).toThrow(/unsigned/i);
  });

  // Story: Bundles signed by an untrusted or unknown key are rejected offline without TOFU key fetching.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-3)
  // Catches: accepting a signature from an attacker keypair or unknown keyId.
  it('rejects signatures made by an untrusted key or unknown keyId', () => {
    const trusted = createEd25519Keypair();
    const attacker = createEd25519Keypair();
    const verifier = createVerifier(trusted.publicKeyPem, false);

    const signedWithAttackerKey = signManifest(verifier, sampleManifest, samplePayload, attacker.privateKey, 'sulla-marketplace-v1');
    expect(() =>
      verifier.verify(signedWithAttackerKey, samplePayload, { requireSignature: true }),
    ).toThrow(/not trusted/i);

    const signedWithUnknownKeyId = signManifest(verifier, sampleManifest, samplePayload, trusted.privateKey, 'rogue-key-v9');
    expect(() =>
      verifier.verify(signedWithUnknownKeyId, samplePayload, { requireSignature: true }),
    ).toThrow(/not trusted/i);
  });

  // Story: Any modification to downloaded bundle bytes after signing causes verification to fail.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-3)
  // Catches: tampered zip payload installing under a previously signed manifest.
  it('rejects tampered bundle bytes', () => {
    const trusted = createEd25519Keypair();
    const verifier = createVerifier(trusted.publicKeyPem, false);
    const signed = signManifest(verifier, sampleManifest, samplePayload, trusted.privateKey);

    const tampered = Buffer.from(samplePayload);
    tampered[tampered.length - 1] ^= 0xff;

    expect(() =>
      verifier.verify(signed, tampered, {
        requireSignature: true,
        headers:          {
          integrity: signed.integrity,
          signature: `ed25519;sulla-marketplace-v1;${ signed.signature!.value }`,
        },
      }),
    ).toThrow(/integrity check failed/i);
  });

  // Story: Download response headers X-Sulla-Integrity and X-Sulla-Signature must match the manifest to block TOCTOU swaps.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-3, MF-1)
  // Catches: mismatched download headers or header-present/manifest-missing downgrade attacks succeeding silently.
  it('rejects mismatched X-Sulla-Integrity and X-Sulla-Signature headers', () => {
    const trusted = createEd25519Keypair();
    const verifier = createVerifier(trusted.publicKeyPem, false);
    const signed = signManifest(verifier, sampleManifest, samplePayload, trusted.privateKey);
    const validSigHeader = `ed25519;sulla-marketplace-v1;${ signed.signature!.value }`;

    // Mismatched X-Sulla-Integrity
    expect(() =>
      verifier.verify(signed, samplePayload, {
        requireSignature: true,
        headers:          {
          integrity: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
          signature: validSigHeader,
        },
      }),
    ).toThrow(/X-Sulla-Integrity/i);

    // Mismatched X-Sulla-Signature (wrong value)
    expect(() =>
      verifier.verify(signed, samplePayload, {
        requireSignature: true,
        headers:          {
          integrity: signed.integrity,
          signature: 'ed25519;sulla-marketplace-v1;AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        },
      }),
    ).toThrow(/X-Sulla-Signature/i);

    // Mismatched X-Sulla-Signature (wrong keyId in Cloud semicolon format)
    expect(() =>
      verifier.verify(signed, samplePayload, {
        requireSignature: true,
        headers:          {
          integrity: signed.integrity,
          signature: `ed25519;other-key-v2;${ signed.signature!.value }`,
        },
      }),
    ).toThrow(/X-Sulla-Signature/i);

    // Downgrade attempt: headers present, manifest stripped of integrity/signature
    expect(() =>
      verifier.verify(sampleManifest, samplePayload, {
        requireSignature: false,
        headers:          {
          integrity: signed.integrity,
          signature: validSigHeader,
        },
      }),
    ).toThrow(/downgrade\/TOCTOU/i);
  });
});
