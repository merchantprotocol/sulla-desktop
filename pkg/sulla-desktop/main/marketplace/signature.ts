// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';

import {
  Ed25519SignatureVerifier,
  resolveTrustedPublisherKeysPath,
  type TrustedPublisherKeys,
} from '@pkg/agent/integrations/packageLoader';

export interface MarketplaceSignatureManifest {
  integrity?: string;
  signature?: { algorithm: 'ed25519'; keyId: string; value: string };
  [key: string]: unknown;
}

export interface MarketplaceDownloadHeaders {
  integrity?:   string | null;
  signature?:   string | null;
  contentType?: string | null;
}

export interface VerifyMarketplaceArtifactOptions {
  /**
   * When true, unconditionally require a valid integrity digest and trusted
   * Ed25519 publisher signature regardless of the global `requireSignatures`
   * toggle. Required for all `files` bundles and packages containing `files`.
   */
  requireSignature?: boolean;
  /**
   * Optional HTTP response headers (`X-Sulla-Integrity` / `X-Sulla-Signature`)
   * captured during download to cross-check against manifest fields (MF-1).
   */
  headers?: MarketplaceDownloadHeaders;
}

interface TrustedKeysFile extends TrustedPublisherKeys {
  requireSignatures?: boolean;
}

export interface MarketplaceSignatureVerifierConfig {
  keysPath?:     string;
  env?:          NodeJS.ProcessEnv;
  readFileSync?: (filePath: string, encoding: BufferEncoding) => string;
}

const ENV_SIGNING_KEY_ID = 'sulla-marketplace-v1';

/**
 * Verifies Marketplace artifact integrity digests and pinned Ed25519 publisher
 * signatures strictly offline (never TOFU-fetching remote signing keys).
 *
 * Keyring sources (merged in order):
 *   1. `SULLA_MARKETPLACE_TRUSTED_KEYS_PATH` env override or bundled
 *      `resources/trusted-integration-publishers.json`
 *   2. `SULLA_MARKETPLACE_SIGNING_KEY_PEM` env override (registers
 *      `sulla-marketplace-v1` SPKI PEM for staging/tests)
 */
export class MarketplaceSignatureVerifier {
  private readonly env: NodeJS.ProcessEnv;
  private readonly readFileSyncFn: (filePath: string, encoding: BufferEncoding) => string;
  private readonly explicitKeysPath?: string;

  constructor(config: MarketplaceSignatureVerifierConfig = {}) {
    this.env = config.env ?? process.env;
    this.readFileSyncFn = config.readFileSync ?? ((filePath, encoding) => fs.readFileSync(filePath, encoding));
    this.explicitKeysPath = config.keysPath;
  }

  /** Canonical deterministic JSON serialization matching Cloud signing. */
  stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${ value.map(item => this.stableJson(item)).join(',') }]`;
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${ Object.keys(record).sort().map(key => `${ JSON.stringify(key) }:${ this.stableJson(record[key]) }`).join(',') }}`;
    }
    return JSON.stringify(value);
  }

  /** Canonical marketplace hash: same manifest+file-digest algorithm as integrationPackageHash. */
  artifactHash(manifestValue: MarketplaceSignatureManifest, payload: Buffer): string {
    const { integrity: _integrity, signature: _signature, ...manifest } = manifestValue;
    const files = { 'bundle.zip': createHash('sha256').update(payload).digest('hex') };
    return `sha256:${ createHash('sha256').update(this.stableJson({ manifest, files })).digest('hex') }`;
  }

  resolveKeysPath(): string {
    if (this.explicitKeysPath?.trim()) return this.explicitKeysPath.trim();
    const envPath = this.env.SULLA_MARKETPLACE_TRUSTED_KEYS_PATH?.trim();
    if (envPath) return envPath;
    return resolveTrustedPublisherKeysPath();
  }

  /** True once the trusted-keys file sets `requireSignatures: true`. */
  signaturesRequired(): boolean {
    const parsed = this.readTrustedKeysFile();
    return parsed?.requireSignatures === true;
  }

  isSigned(manifest: MarketplaceSignatureManifest | undefined): boolean {
    return Boolean(
      manifest?.integrity &&
      typeof manifest.integrity === 'string' &&
      manifest?.signature &&
      typeof manifest.signature === 'object' &&
      manifest.signature.algorithm === 'ed25519' &&
      typeof manifest.signature.keyId === 'string' &&
      typeof manifest.signature.value === 'string',
    );
  }

  /**
   * MF-1: Cross-check `X-Sulla-Integrity` and `X-Sulla-Signature` response
   * headers against `manifest.integrity` / `manifest.signature` to block
   * manifest-vs-download TOCTOU attacks.
   */
  verifyDownloadHeaders(
    manifest: MarketplaceSignatureManifest,
    headers?: MarketplaceDownloadHeaders,
  ): void {
    if (!headers) return;

    const headerIntegrity = typeof headers.integrity === 'string' ? headers.integrity.trim() : '';
    const headerSignature = typeof headers.signature === 'string' ? headers.signature.trim() : '';

    if (headerIntegrity) {
      if (typeof manifest.integrity !== 'string' || !manifest.integrity.trim()) {
        throw new Error('Marketplace download header X-Sulla-Integrity is present, but manifest.integrity is missing; refusing potential downgrade/TOCTOU.');
      }
      if (!this.constantTimeEquals(headerIntegrity, manifest.integrity.trim())) {
        throw new Error('Marketplace download X-Sulla-Integrity header does not match manifest.integrity (TOCTOU check failed).');
      }
    }

    if (headerSignature) {
      if (!manifest.signature || typeof manifest.signature !== 'object') {
        throw new Error('Marketplace download header X-Sulla-Signature is present, but manifest.signature is missing; refusing potential downgrade/TOCTOU.');
      }
      if (!this.signatureHeaderMatches(headerSignature, manifest.signature)) {
        throw new Error('Marketplace download X-Sulla-Signature header does not match manifest.signature (TOCTOU check failed).');
      }
    }
  }

  /**
   * Verify a downloaded Marketplace artifact payload against its manifest.
   * When `options.requireSignature` is true (mandatory for all `files` bundles
   * and packages containing `files`), missing or invalid signatures always throw.
   */
  verify(
    manifest: MarketplaceSignatureManifest,
    payload: Buffer,
    options: VerifyMarketplaceArtifactOptions = {},
  ): void {
    this.verifyDownloadHeaders(manifest, options.headers);

    const mustVerify = options.requireSignature === true || this.signaturesRequired();
    const { integrity, signature } = manifest;

    if (!integrity || !signature) {
      if (mustVerify) {
        throw new Error('Marketplace download is unsigned; installation was refused.');
      }
      console.warn('[marketplace] Installing an unsigned listing; signatures are not required yet.');
      return;
    }

    if (
      typeof integrity !== 'string' ||
      !integrity.trim() ||
      typeof signature !== 'object' ||
      signature.algorithm !== 'ed25519' ||
      typeof signature.keyId !== 'string' ||
      !signature.keyId.trim() ||
      typeof signature.value !== 'string' ||
      !signature.value.trim()
    ) {
      throw new Error('Marketplace publisher signature envelope is malformed; installation was refused.');
    }

    const actual = this.artifactHash(manifest, payload);
    if (!this.constantTimeEquals(actual, integrity.trim())) {
      throw new Error('Marketplace download integrity check failed; the package may have been tampered with.');
    }

    const trusted = this.loadTrustedKeyring();
    const verifier = new Ed25519SignatureVerifier(trusted);
    if (!verifier.verify({ integrity: actual, signature })) {
      throw new Error('Marketplace publisher signature is not trusted; installation was refused.');
    }
  }

  loadTrustedKeyring(): TrustedPublisherKeys {
    const keysById = new Map<string, { keyId: string; publicKey: string; enabled?: boolean }>();

    const parsed = this.readTrustedKeysFile();
    if (parsed && Array.isArray(parsed.keys)) {
      for (const entry of parsed.keys) {
        if (!entry || typeof entry.keyId !== 'string' || typeof entry.publicKey !== 'string') continue;
        const keyId = entry.keyId.trim();
        const publicKey = entry.publicKey.trim();
        if (!keyId || !publicKey) continue;
        keysById.set(keyId, { keyId, publicKey, enabled: entry.enabled });
      }
    }

    const envPemRaw = this.env.SULLA_MARKETPLACE_SIGNING_KEY_PEM?.trim();
    if (envPemRaw) {
      const normalizedPem = envPemRaw.includes('\\n') ? envPemRaw.replace(/\\n/g, '\n') : envPemRaw;
      keysById.set(ENV_SIGNING_KEY_ID, {
        keyId:     ENV_SIGNING_KEY_ID,
        publicKey: normalizedPem,
        enabled:   true,
      });
    }

    const keys = [...keysById.values()];
    if (keys.filter(key => key.enabled !== false).length === 0) {
      throw new Error("no trusted publisher keys; signed marketplace artifacts can't be verified");
    }

    return { keys };
  }

  private readTrustedKeysFile(): TrustedKeysFile | null {
    try {
      const raw = this.readFileSyncFn(this.resolveKeysPath(), 'utf8');
      const parsed = JSON.parse(raw) as TrustedKeysFile;
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  private signatureHeaderMatches(
    headerValue: string,
    signature: NonNullable<MarketplaceSignatureManifest['signature']>,
  ): boolean {
    const candidates = [
      signature.value,
      `${ signature.algorithm };${ signature.keyId };${ signature.value }`,
      `${ signature.algorithm }:${ signature.keyId }:${ signature.value }`,
      `${ signature.keyId }:${ signature.value }`,
    ];

    for (const candidate of candidates) {
      if (this.constantTimeEquals(headerValue, candidate)) return true;
    }

    if (headerValue.startsWith('{')) {
      try {
        const parsed = JSON.parse(headerValue) as Record<string, unknown>;
        return (
          parsed.algorithm === signature.algorithm &&
          typeof parsed.keyId === 'string' &&
          this.constantTimeEquals(parsed.keyId, signature.keyId) &&
          typeof parsed.value === 'string' &&
          this.constantTimeEquals(parsed.value, signature.value)
        );
      } catch {
        return false;
      }
    }

    return false;
  }

  private constantTimeEquals(left: string, right: string): boolean {
    const leftBuf = Buffer.from(left, 'utf8');
    const rightBuf = Buffer.from(right, 'utf8');
    if (leftBuf.byteLength !== rightBuf.byteLength) return false;
    return timingSafeEqual(leftBuf, rightBuf);
  }
}

export function marketplaceArtifactHash(manifestValue: MarketplaceSignatureManifest, payload: Buffer): string {
  return new MarketplaceSignatureVerifier().artifactHash(manifestValue, payload);
}

/** True once the trusted-keys file sets requireSignatures. Until then unsigned listings install with a warning. */
export function marketplaceSignaturesRequired(): boolean {
  return new MarketplaceSignatureVerifier().signaturesRequired();
}

export function isSignedMarketplaceManifest(manifest: MarketplaceSignatureManifest | undefined): boolean {
  return new MarketplaceSignatureVerifier().isSigned(manifest);
}

export function verifyMarketplaceDownloadHeaders(
  manifest: MarketplaceSignatureManifest,
  headers?: MarketplaceDownloadHeaders,
): void {
  new MarketplaceSignatureVerifier().verifyDownloadHeaders(manifest, headers);
}

export function verifyMarketplaceArtifact(
  manifest: MarketplaceSignatureManifest,
  payload: Buffer,
  options: VerifyMarketplaceArtifactOptions = {},
): void {
  new MarketplaceSignatureVerifier().verify(manifest, payload, options);
}

/**
 * Legacy helper retained only for backwards compatibility with existing callers;
 * package installs must download raw bytes from `/templates/:id/download` and
 * call `verifyMarketplaceArtifact()` directly (MF-2).
 */
export function verifySelfContainedMarketplaceArtifact(
  manifest: MarketplaceSignatureManifest,
  options: VerifyMarketplaceArtifactOptions = {},
): void {
  const { integrity: _integrity, signature: _signature, ...unsigned } = manifest;
  verifyMarketplaceArtifact(manifest, Buffer.from(JSON.stringify(unsigned), 'utf8'), options);
}
