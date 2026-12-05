// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { PRODUCTION_CLOUD_ORIGIN } from '@pkg/utils/cloudOrigin';

export type PluginTrustEnvironment = 'production' | 'staging';

export interface TrustedPluginPublisherKey {
  keyId:     string;
  /** Ed25519 public key: PEM, base64 SPKI DER, or base64 raw 32 bytes. */
  publicKey: string;
  env:       PluginTrustEnvironment;
}

/** Source of the pinned plugin publisher keys (a file in production, an in-memory list in tests). */
export interface TrustedPluginKeySource {
  keys(): TrustedPluginPublisherKey[];
}

/**
 * Reads `resources/trusted-plugin-publishers.json`. A missing or malformed file yields no keys,
 * which makes every plugin install fail closed.
 */
export class TrustedPluginPublisherKeysFile implements TrustedPluginKeySource {
  static readonly FILE_NAME = 'trusted-plugin-publishers.json';

  constructor(private readonly filePath: string = TrustedPluginPublisherKeysFile.defaultPath()) {}

  static defaultPath(): string {
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    return resourcesPath
      ? path.join(resourcesPath, 'resources', TrustedPluginPublisherKeysFile.FILE_NAME)
      : path.resolve(process.cwd(), 'resources', TrustedPluginPublisherKeysFile.FILE_NAME);
  }

  keys(): TrustedPluginPublisherKey[] {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) } catch { return [] }
    const keys = (parsed as { keys?: unknown })?.keys;
    if (!Array.isArray(keys)) return [];
    return keys.filter((key): key is TrustedPluginPublisherKey => !!key && typeof key.keyId === 'string' && !!key.keyId
      && typeof key.publicKey === 'string' && !!key.publicKey && (key.env === 'production' || key.env === 'staging'));
  }
}

/** Production keys are universal; staging keys are enabled only for the explicit staging Cloud origin. */
export class PluginTrustPolicy {
  private static readonly STAGING_CLOUD_ORIGINS: ReadonlySet<string> = new Set([
    'https://sulla-workers-staging.merchantprotocol.workers.dev',
  ]);

  constructor(private readonly environment: PluginTrustEnvironment) {}

  static fromCloudOrigin(origin: string): PluginTrustPolicy {
    const normalized = PluginTrustPolicy.normalizedOrigin(origin);
    const environment = normalized === PRODUCTION_CLOUD_ORIGIN
      ? 'production'
      : normalized && PluginTrustPolicy.STAGING_CLOUD_ORIGINS.has(normalized) ? 'staging' : 'production';
    return new PluginTrustPolicy(environment);
  }

  trusts(key: TrustedPluginPublisherKey): boolean {
    return key.env === 'production' || (key.env === 'staging' && this.environment === 'staging');
  }

  private static normalizedOrigin(origin: string): string | null {
    try {
      const parsed = new URL(origin);
      if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) return null;
      return parsed.origin;
    } catch { return null }
  }
}

/** Normalizes a pinned key into the PEM form Node's crypto (and Ed25519SignatureVerifier) accepts. */
export class Ed25519PublicKeyNormalizer {
  private static readonly RAW_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

  toPem(publicKey: string): string | null {
    try {
      const trimmed = publicKey.trim();
      if (trimmed.startsWith('-----BEGIN')) return this.ed25519Pem(createPublicKey(trimmed));
      const bytes = Buffer.from(trimmed, 'base64');
      const der = bytes.length === 32 ? Buffer.concat([Ed25519PublicKeyNormalizer.RAW_SPKI_PREFIX, bytes]) : bytes;
      return this.ed25519Pem(createPublicKey({ key: der, format: 'der', type: 'spki' }));
    } catch { return null }
  }

  private ed25519Pem(key: ReturnType<typeof createPublicKey>): string | null {
    return key.asymmetricKeyType === 'ed25519' ? key.export({ format: 'pem', type: 'spki' }).toString() : null;
  }
}
