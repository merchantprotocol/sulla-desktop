// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type IntegrationProxySlugKind = 'generic' | 'clerk' | 'twilio' | 'sealed';

export interface ClassifiedIntegrationProxySlug {
  readonly canonicalSlug: string;
  readonly kind:          IntegrationProxySlugKind;
}

export interface ValidatedIntegrationProxyTarget {
  readonly accountId: string;
  readonly slug:      string;
}

export interface ParsedIntegrationProxyRoutePath extends ValidatedIntegrationProxyTarget {
  readonly kind: IntegrationProxySlugKind;
}

export class IntegrationProxySlugPolicyError extends Error {
  constructor(
    public readonly statusCode: 400 | 403,
    public readonly code: 'invalid_proxy_target' | 'proxy_slug_forbidden' | 'proxy_slug_sealed',
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationProxySlugPolicyError';
  }
}

/**
 * Canonicalizes and validates integration proxy targets (`accountId`, `slug`).
 * Rejects malformed or double-encoded percent sequences, path traversal/separators,
 * control characters, dedicated guarded integrations (`clerk`, `twilio`) on generic
 * paths, and all sealed/reserved integration slugs.
 */
export class IntegrationProxySlugPolicy {
  static readonly IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
  static readonly CANONICAL_SLUG_PATTERN = /^[a-z0-9._-]{1,128}$/;
  static readonly CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
  static readonly DOUBLE_ENCODED_PERCENT_PATTERN = /%25/i;
  static readonly PROXY_ROUTE_PATTERN = /^\/v1\/proxy\/([^/]+)\/([^/]+)$/;

  static readonly SEALED_SLUGS: readonly string[] = Object.freeze([
    'crypto-wallet',
    'crypto_wallet',
    'wallet',
    'sulla-cloud',
    'sulla_cloud',
    's3-backup',
    's3_backup',
    'nas-backup',
    'nas_backup',
  ]);

  private readonly sealedSlugs: ReadonlySet<string>;

  constructor(sealedSlugs: Iterable<string> = IntegrationProxySlugPolicy.SEALED_SLUGS) {
    const normalized = new Set<string>();
    for (const slug of sealedSlugs) {
      normalized.add(slug.trim().toLowerCase());
    }
    this.sealedSlugs = normalized;
  }

  /**
   * Canonicalize a slug ONCE: reject control chars and double-encoding (`%25`),
   * perform a single `decodeURIComponent`, reject separators/control chars/remnant `%`,
   * trim + lowercase, and validate against `^[a-z0-9._-]{1,128}$` (excluding `.`/`..`).
   */
  canonicalizeSlug(rawSlug: unknown): string {
    if (typeof rawSlug !== 'string' || rawSlug.length === 0) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug is invalid');
    }
    if (IntegrationProxySlugPolicy.CONTROL_CHAR_PATTERN.test(rawSlug)) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug contains control characters');
    }
    if (IntegrationProxySlugPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(rawSlug)) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug must not be double-encoded');
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSlug);
    } catch {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug has malformed percent-encoding');
    }

    if (
      decoded.includes('/')
      || decoded.includes('\\')
      || decoded.includes('%')
      || IntegrationProxySlugPolicy.CONTROL_CHAR_PATTERN.test(decoded)
    ) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug contains disallowed characters');
    }

    const canonical = decoded.trim().toLowerCase();
    if (
      canonical === '.'
      || canonical === '..'
      || !IntegrationProxySlugPolicy.CANONICAL_SLUG_PATTERN.test(canonical)
    ) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy integration slug is invalid');
    }
    return canonical;
  }

  /** Validate an `accountId` against `^[A-Za-z0-9._-]{1,128}$`, rejecting traversal/separators/control chars. */
  validateAccountId(rawAccountId: unknown, options?: { decodeOnce?: boolean }): string {
    if (typeof rawAccountId !== 'string' || rawAccountId.length === 0) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy account identifier is invalid');
    }
    if (IntegrationProxySlugPolicy.CONTROL_CHAR_PATTERN.test(rawAccountId)) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy account identifier contains control characters');
    }

    let value = rawAccountId;
    if (options?.decodeOnce) {
      if (IntegrationProxySlugPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(rawAccountId)) {
        throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy account identifier must not be double-encoded');
      }
      try {
        value = decodeURIComponent(rawAccountId);
      } catch {
        throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy account identifier has malformed percent-encoding');
      }
    }

    if (
      value.includes('/')
      || value.includes('\\')
      || value.includes('%')
      || value === '.'
      || value === '..'
      || IntegrationProxySlugPolicy.CONTROL_CHAR_PATTERN.test(value)
      || !IntegrationProxySlugPolicy.IDENTIFIER_PATTERN.test(value)
    ) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy account identifier is invalid');
    }
    return value;
  }

  /** Reject raw HTTP path segments containing double-encoded `%25` before Express `req.params` hides it. */
  assertRawProxyPathClean(rawPath: string | undefined): void {
    if (typeof rawPath !== 'string') return;
    const match = IntegrationProxySlugPolicy.PROXY_ROUTE_PATTERN.exec(rawPath);
    if (!match) return;
    if (
      IntegrationProxySlugPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(match[1])
      || IntegrationProxySlugPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(match[2])
    ) {
      throw new IntegrationProxySlugPolicyError(400, 'invalid_proxy_target', 'Proxy target must not be double-encoded');
    }
  }

  isSealedSlug(canonicalSlug: string): boolean {
    return this.sealedSlugs.has(canonicalSlug);
  }

  isDedicatedGuardedSlug(canonicalSlug: string): boolean {
    return canonicalSlug === 'clerk' || canonicalSlug === 'twilio';
  }

  classifySlug(rawSlug: unknown): ClassifiedIntegrationProxySlug {
    const canonicalSlug = this.canonicalizeSlug(rawSlug);
    if (canonicalSlug === 'clerk') return { canonicalSlug, kind: 'clerk' };
    if (canonicalSlug === 'twilio') return { canonicalSlug, kind: 'twilio' };
    if (this.sealedSlugs.has(canonicalSlug)) return { canonicalSlug, kind: 'sealed' };
    return { canonicalSlug, kind: 'generic' };
  }

  /** Enforce that `(accountId, slug)` is valid and allowed on the generic integration proxy. */
  assertGenericTarget(
    rawAccountId: unknown,
    rawSlug: unknown,
    options?: { decodeAccountOnce?: boolean },
  ): ValidatedIntegrationProxyTarget {
    const accountId = this.validateAccountId(rawAccountId, { decodeOnce: options?.decodeAccountOnce });
    const { canonicalSlug, kind } = this.classifySlug(rawSlug);
    if (kind === 'clerk' || kind === 'twilio') {
      throw new IntegrationProxySlugPolicyError(
        403,
        'proxy_slug_forbidden',
        `Integration "${ canonicalSlug }" must use its dedicated guarded route`,
      );
    }
    if (kind === 'sealed') {
      throw new IntegrationProxySlugPolicyError(
        403,
        'proxy_slug_sealed',
        `Integration "${ canonicalSlug }" is sealed and cannot be accessed through the generic proxy`,
      );
    }
    return { accountId, slug: canonicalSlug };
  }

  /** Parse and classify a raw Express `req.path` for `/v1/proxy/:accountId/:slug`. */
  parseProxyRoutePath(requestPath: string): ParsedIntegrationProxyRoutePath | null {
    const match = IntegrationProxySlugPolicy.PROXY_ROUTE_PATTERN.exec(requestPath);
    if (!match) return null;
    const accountId = this.validateAccountId(match[1], { decodeOnce: true });
    const { canonicalSlug, kind } = this.classifySlug(match[2]);
    return { accountId, slug: canonicalSlug, kind };
  }
}
