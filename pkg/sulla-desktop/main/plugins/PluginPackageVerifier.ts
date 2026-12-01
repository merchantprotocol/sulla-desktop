// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginError } from './PluginErrors';
import {
  Ed25519PublicKeyNormalizer, type PluginTrustPolicy, type TrustedPluginKeySource,
} from './TrustedPluginPublisherKeys';

import { Ed25519SignatureVerifier } from '@pkg/agent/integrations/packageLoader';
import { marketplaceArtifactHash, type MarketplaceSignatureManifest } from '@pkg/main/marketplace/signature';

export interface PluginSignatureCheck {
  /** keyId of the pinned key that verified the bundle. */
  keyId:     string;
  integrity: string;
}

/**
 * Verifies a downloaded plugin bundle against the listing's signed manifest. FAIL-CLOSED:
 * a missing signature, a hash mismatch, no pinned key, or a bad signature all refuse the install.
 * There is no "unsigned with warning" path for plugins.
 */
export class PluginPackageVerifier {
  constructor(
    private readonly keySource: TrustedPluginKeySource,
    private readonly trust: PluginTrustPolicy,
    private readonly normalizer: Ed25519PublicKeyNormalizer = new Ed25519PublicKeyNormalizer(),
  ) {}

  verify(listingManifest: MarketplaceSignatureManifest, bundle: Buffer): PluginSignatureCheck {
    const { integrity, signature } = listingManifest ?? {};
    if (typeof integrity !== 'string' || !integrity || !signature || typeof signature.value !== 'string' || typeof signature.keyId !== 'string') {
      this.refuse('untrusted_signature', 'the plugin listing is unsigned');
    }
    if (signature.algorithm !== 'ed25519') this.refuse('untrusted_signature', `unsupported signature algorithm "${ String(signature.algorithm) }"`);
    const actual = marketplaceArtifactHash(listingManifest, bundle);
    if (actual !== integrity) this.refuse('integrity_mismatch', 'the downloaded bundle does not match its signed hash');

    const keys = this.keySource.keys()
      .filter(key => this.trust.trusts(key))
      .map(key => ({ keyId: key.keyId, publicKey: this.normalizer.toPem(key.publicKey) }))
      .filter((key): key is { keyId: string; publicKey: string } => !!key.publicKey);
    if (!keys.length) this.refuse('untrusted_signature', 'no trusted plugin publisher keys are pinned');
    const candidates = keys.filter(key => key.keyId === signature.keyId);
    if (!candidates.length) this.refuse('untrusted_signature', `signing key "${ signature.keyId }" is not pinned`);

    // Staging and production share a keyId with different keys, and Ed25519SignatureVerifier
    // only tries the first key with a matching id, so try each candidate on its own.
    const verified = candidates.some(key => new Ed25519SignatureVerifier({ keys: [key] }).verify({ integrity: actual, signature }));
    if (!verified) this.refuse('untrusted_signature', 'the publisher signature is invalid');
    return { keyId: signature.keyId, integrity: actual };
  }

  private refuse(code: 'untrusted_signature' | 'integrity_mismatch', reason: string): never {
    throw new PluginError(code, `Plugin install refused: ${ reason }.`);
  }
}
