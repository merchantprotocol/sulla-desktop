// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalAuthorityCrypto } from './LocalAuthorityCrypto.js';
import { LocalVaultError } from './LocalVaultError.js';
import type { ProviderCliWorkloadAssertionClaims } from './ProviderCliCapabilityService.js';

export interface ProviderCliWorkloadAssertionClock { now(): number }

export class SystemProviderCliWorkloadAssertionClock implements ProviderCliWorkloadAssertionClock {
  now(): number { return Date.now(); }
}

/**
 * Verifies the staged Desktop-issued workload assertion used by provider lease lifecycle routes.
 * Desktop issuance is intentionally not wired in this slice; until it is, missing assertions fail
 * closed. The v1 wire format is `<base64url(JSON envelope)>.<base64url HMAC-SHA256>` where the
 * HMAC covers the encoded payload and uses the authenticated Desktop approval token as its key.
 * `iat`/`exp` are Unix seconds; claims contain exactly agent/job/container, provider/integration/
 * account/auth-mode, and operation fields. Owner/generation may be omitted only at mint, when Vault
 * derives them from its unlocked identity and returns them for future lifecycle assertions. The
 * issuer must derive workload claims from a live trusted Desktop workload before signing; request
 * body identity fields are only checked for equality and never used as authority.
 */
export class ProviderCliWorkloadAssertionVerifier {
  static readonly ISSUER = 'sulla-desktop';
  static readonly AUDIENCE = 'sulla-vault:provider-cli-lease';
  static readonly MAX_ASSERTION_BYTES = 8192;
  static readonly MAX_TTL_SECONDS = 120;
  static readonly CLOCK_SKEW_SECONDS = 30;

  constructor(
    private readonly signingKey: string | undefined,
    private readonly clock: ProviderCliWorkloadAssertionClock = new SystemProviderCliWorkloadAssertionClock(),
  ) {}

  verify(assertion: string | undefined): ProviderCliWorkloadAssertionClaims {
    if (!this.signingKey || !assertion ||
      Buffer.byteLength(assertion, 'utf8') > ProviderCliWorkloadAssertionVerifier.MAX_ASSERTION_BYTES) {
      throw this.denied();
    }
    const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(assertion);
    if (!parts) throw this.denied();
    const [, encodedPayload, signature] = parts;
    if (!LocalAuthorityCrypto.constantEqual(signature, LocalAuthorityCrypto.hmac(this.signingKey, encodedPayload))) {
      throw this.denied();
    }

    let envelope: unknown;
    try {
      const payload = Buffer.from(encodedPayload, 'base64url');
      if (payload.toString('base64url') !== encodedPayload) throw this.denied();
      envelope = JSON.parse(payload.toString('utf8')) as unknown;
    } catch {
      throw this.denied();
    }
    if (!this.hasExactKeys(envelope, ['v', 'iss', 'aud', 'iat', 'exp', 'claims'])) throw this.denied();

    const value = envelope as Record<string, unknown>;
    if (value.v !== 1 || value.iss !== ProviderCliWorkloadAssertionVerifier.ISSUER ||
      value.aud !== ProviderCliWorkloadAssertionVerifier.AUDIENCE ||
      !Number.isSafeInteger(value.iat) || !Number.isSafeInteger(value.exp)) throw this.denied();

    const issuedAt = value.iat as number;
    const expiresAt = value.exp as number;
    const now = Math.floor(this.clock.now() / 1000);
    if (issuedAt < 0 || issuedAt > now + ProviderCliWorkloadAssertionVerifier.CLOCK_SKEW_SECONDS || expiresAt <= now ||
      expiresAt <= issuedAt || expiresAt - issuedAt > ProviderCliWorkloadAssertionVerifier.MAX_TTL_SECONDS) throw this.denied();

    const claims = value.claims;
    const workloadKeys = [
      'agentId', 'jobId', 'containerId', 'provider', 'integrationId', 'accountId', 'authMode', 'operations',
    ];
    if (!this.hasExactKeys(claims, workloadKeys) && !this.hasExactKeys(claims, [
      'subjectId', 'generation', 'agentId', 'jobId', 'containerId', 'provider', 'integrationId',
      'accountId', 'authMode', 'operations',
    ])) throw this.denied();
    const context = claims as Record<string, unknown>;
    if ((context.subjectId === undefined) !== (context.generation === undefined) ||
      (context.subjectId !== undefined && typeof context.subjectId !== 'string') ||
      (context.generation !== undefined && !Number.isSafeInteger(context.generation))) throw this.denied();
    return context as unknown as ProviderCliWorkloadAssertionClaims;
  }

  private hasExactKeys(value: unknown, expected: readonly string[]): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const actual = Object.keys(value as Record<string, unknown>).sort();
    const sortedExpected = [...expected].sort();
    return actual.length === sortedExpected.length && actual.every((key, index) => key === sortedExpected[index]);
  }

  private denied(): LocalVaultError {
    return new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI workload provenance is not authorized');
  }
}
