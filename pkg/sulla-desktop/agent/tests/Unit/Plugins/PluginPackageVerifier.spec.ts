// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FakePluginPublisher, PluginTestFixtures, StaticPluginKeys } from './PluginTestFixtures';

import { PluginPackageVerifier } from '@pkg/main/plugins/PluginPackageVerifier';
import {
  Ed25519PublicKeyNormalizer, PluginTrustPolicy, TrustedPluginPublisherKeysFile,
} from '@pkg/main/plugins/TrustedPluginPublisherKeys';
import { PRODUCTION_CLOUD_ORIGIN } from '@pkg/utils/cloudOrigin';

const fixtures = new PluginTestFixtures();
const production = PluginTrustPolicy.fromCloudOrigin(PRODUCTION_CLOUD_ORIGIN);
const staging = PluginTrustPolicy.fromCloudOrigin('https://sulla-workers-staging.merchantprotocol.workers.dev');
const bundle = Buffer.from('PK fake bundle bytes');

afterEach(() => fixtures.cleanup());

describe('PluginPackageVerifier (fail-closed)', () => {
  const publisher = new FakePluginPublisher();

  // risk: policy — a correctly signed bundle from a pinned key is the only way in.
  it('accepts a bundle signed by a pinned production key and reports the key id', () => {
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), production);
    expect(verifier.verify(publisher.signedListing(bundle) as any, bundle)).toMatchObject({ keyId: publisher.keyId });
  });

  // risk: policy — raw base64 public keys (as Cloud publishes them) must verify too.
  it('accepts a pinned key given as raw base64', () => {
    const keys = new StaticPluginKeys([{ keyId: publisher.keyId, publicKey: publisher.publicKeyRawBase64(), env: 'production' }]);
    expect(new PluginPackageVerifier(keys, production).verify(publisher.signedListing(bundle) as any, bundle).keyId).toBe(publisher.keyId);
  });

  // risk: policy — no pinned keys means no plugin installs, never the unsigned-with-warning path.
  it('refuses when no keys are pinned', () => {
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([]), production);
    expect(() => verifier.verify(publisher.signedListing(bundle) as any, bundle)).toThrow(/no trusted plugin publisher keys are pinned/);
  });

  // risk: policy — staging builds can verify the pinned key, but production cannot trust it.
  it('loads and normalizes the exact staging marketplace key without trusting it in production', () => {
    const filePath = path.resolve(__dirname, '../../../../../../resources/trusted-plugin-publishers.json');
    const shipped = new TrustedPluginPublisherKeysFile(filePath);
    const keys = shipped.keys();
    expect(fs.existsSync(filePath)).toBe(true);
    expect(keys).toEqual([{
      keyId: 'sulla-marketplace-v1',
      env: 'staging',
      publicKey: '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAl28NNgYBj3Ihms+zz6F46lJSBzo6hzDheg8w3j9LnLY=\n-----END PUBLIC KEY-----\n',
    }]);
    const [key] = keys;
    if (!key) throw new Error('Expected the staging marketplace key to be pinned');
    const normalized = new Ed25519PublicKeyNormalizer().toPem(key.publicKey);
    expect(normalized).not.toBeNull();
    if (!normalized) throw new Error('Expected the pinned key to normalize');
    expect(createPublicKey(normalized).asymmetricKeyType).toBe('ed25519');
    expect(staging.trusts(key)).toBe(true);
    expect(production.trusts(key)).toBe(false);
    expect(() => new PluginPackageVerifier(shipped, production).verify(publisher.signedListing(bundle) as any, bundle)).toThrow(/no trusted plugin publisher keys/);
    const missing = new TrustedPluginPublisherKeysFile(path.join(fixtures.tempDir(), 'nope.json'));
    expect(() => new PluginPackageVerifier(missing, production).verify(publisher.signedListing(bundle) as any, bundle)).toThrow(/no trusted plugin publisher keys/);
  });

  // risk: policy — an unsigned listing is refused.
  it('refuses an unsigned listing', () => {
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), production);
    expect(() => verifier.verify({ slug: 'chat-drawer' } as any, bundle)).toThrow(/unsigned/);
  });

  // risk: policy — a signature from a different (unpinned) key is refused even if it is internally valid.
  it('refuses a signature from a key that is not pinned', () => {
    const stranger = new FakePluginPublisher('stranger-key');
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), production);
    expect(() => verifier.verify(stranger.signedListing(bundle) as any, bundle)).toThrow(/signing key "stranger-key" is not pinned/);
  });

  // risk: policy — a forged signature under a pinned key id is refused.
  it('refuses a bad signature under a pinned key id', () => {
    const forger = new FakePluginPublisher(publisher.keyId);
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), production);
    expect(() => verifier.verify(forger.signedListing(bundle) as any, bundle)).toThrow(/publisher signature is invalid/);
  });

  // risk: data accuracy — any change to the downloaded bytes must fail the integrity check.
  it('refuses a bundle whose bytes do not match the signed hash', () => {
    const verifier = new PluginPackageVerifier(new StaticPluginKeys([publisher.pinned()]), production);
    const listing = publisher.signedListing(bundle);
    expect(() => verifier.verify(listing as any, Buffer.from('PK tampered bundle bytes'))).toThrow(/does not match its signed hash/);
  });

  // risk: policy — Cloud uses the same keyId for staging and production (different keys).
  // Any trusted key with that id may verify; production never trusts the staging key.
  it('verifies against every trusted key sharing a keyId, and refuses staging-signed bundles in production', () => {
    const prodSigner = new FakePluginPublisher('sulla-marketplace-v1');
    const stagingSigner = new FakePluginPublisher('sulla-marketplace-v1');
    const keys = new StaticPluginKeys([prodSigner.pinned('production'), stagingSigner.pinned('staging')]);
    const stagingSigned = stagingSigner.signedListing(bundle) as any;

    expect(new PluginPackageVerifier(keys, staging).verify(stagingSigned, bundle).keyId).toBe('sulla-marketplace-v1');
    expect(new PluginPackageVerifier(keys, staging).verify(prodSigner.signedListing(bundle) as any, bundle).keyId).toBe('sulla-marketplace-v1');
    expect(() => new PluginPackageVerifier(keys, production).verify(stagingSigned, bundle)).toThrow(/publisher signature is invalid/);
    expect(new PluginPackageVerifier(keys, production).verify(prodSigner.signedListing(bundle) as any, bundle).keyId).toBe('sulla-marketplace-v1');
  });

  // risk: policy — staging keys are trusted only when Cloud points at staging.
  it('trusts a staging key only in a staging environment', () => {
    const stagingKeys = new StaticPluginKeys([publisher.pinned('staging')]);
    expect(() => new PluginPackageVerifier(stagingKeys, production).verify(publisher.signedListing(bundle) as any, bundle)).toThrow(/no trusted plugin publisher keys/);
    expect(new PluginPackageVerifier(stagingKeys, staging).verify(publisher.signedListing(bundle) as any, bundle).keyId).toBe(publisher.keyId);
  });

  // risk: policy — arbitrary custom Cloud origins must not enable staging publisher keys.
  it('does not trust staging keys for an unlisted custom Cloud origin', () => {
    const custom = PluginTrustPolicy.fromCloudOrigin('https://custom-cloud.example.workers.dev');
    const stagingKeys = new StaticPluginKeys([publisher.pinned('staging')]);
    expect(() => new PluginPackageVerifier(stagingKeys, custom).verify(publisher.signedListing(bundle) as any, bundle)).toThrow(/no trusted plugin publisher keys/);
  });
});
