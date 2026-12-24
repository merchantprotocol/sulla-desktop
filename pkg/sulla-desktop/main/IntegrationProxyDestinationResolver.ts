// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export class IntegrationProxyDestinationError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 = 400,
    public readonly code: 'invalid_proxy_destination' = 'invalid_proxy_destination',
  ) {
    super(message);
    this.name = 'IntegrationProxyDestinationError';
  }
}

/**
 * Origin-pinned SSRF-safe destination resolver for generic integration proxy requests.
 *
 * Replaces `new URL(baseUrl + reqPath)` with strict validation:
 * - Rejects backslashes, CR/LF/NUL/control chars, spaces, fragments, userinfo,
 *   scheme-relative paths (`//...`), absolute URLs as `reqPath`, and non-http(s) schemes.
 * - Asserts `resolved.origin === base.origin`.
 * - Enforces base-path prefix containment when `base.pathname !== '/'` so `../`
 *   and percent-encoded dot-segment traversals cannot escape the integration's API base path.
 */
export class IntegrationProxyDestinationResolver {
  private static readonly BASE_CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
  private static readonly PATH_DISALLOWED_CHAR_PATTERN = /[\u0000-\u0020\u007f]/;
  private static readonly ENCODED_DISALLOWED_PATH_PATTERN = /%(?:00|0a|0d|5c)/i;
  private static readonly ALLOWED_PROTOCOLS: readonly string[] = Object.freeze(['http:', 'https:']);

  private readonly allowedProtocols: ReadonlySet<string>;

  constructor(allowedProtocols: Iterable<string> = IntegrationProxyDestinationResolver.ALLOWED_PROTOCOLS) {
    this.allowedProtocols = new Set(allowedProtocols);
  }

  resolve(
    configuredBaseUrl: string,
    requestPath: string,
    query?: Record<string, unknown>,
  ): URL {
    const base = this.parseConfiguredBase(configuredBaseUrl);
    this.assertValidRequestPath(requestPath);

    const normalizedBasePrefix = base.pathname.replace(/\/+$/, '');
    const combinedRaw = `${ normalizedBasePrefix }${ requestPath }`;

    let resolved: URL;
    try {
      resolved = new URL(combinedRaw, base.origin);
    } catch {
      throw new IntegrationProxyDestinationError('Proxy destination or path is invalid');
    }

    this.assertPinnedDestination(base, normalizedBasePrefix, resolved);

    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value != null) {
          resolved.searchParams.set(key, String(value));
        }
      }
    }

    this.assertPinnedDestination(base, normalizedBasePrefix, resolved);
    return resolved;
  }

  private parseConfiguredBase(configuredBaseUrl: string): URL {
    if (
      typeof configuredBaseUrl !== 'string'
      || configuredBaseUrl.length === 0
      || configuredBaseUrl.trim() !== configuredBaseUrl
      || configuredBaseUrl.includes('\\')
      || IntegrationProxyDestinationResolver.BASE_CONTROL_CHAR_PATTERN.test(configuredBaseUrl)
    ) {
      throw new IntegrationProxyDestinationError('Invalid configured integration destination');
    }

    let base: URL;
    try {
      base = new URL(configuredBaseUrl);
    } catch {
      throw new IntegrationProxyDestinationError('Invalid configured integration destination');
    }

    if (
      !this.allowedProtocols.has(base.protocol)
      || !base.hostname
      || base.username
      || base.password
      || base.search
      || base.hash
    ) {
      throw new IntegrationProxyDestinationError('Invalid configured integration destination');
    }

    return base;
  }

  private assertValidRequestPath(requestPath: string): void {
    if (typeof requestPath !== 'string' || requestPath.length === 0) {
      throw new IntegrationProxyDestinationError('Proxy path is required');
    }
    if (
      !requestPath.startsWith('/')
      || requestPath.startsWith('//')
      || requestPath.includes('\\')
      || requestPath.includes('#')
      || IntegrationProxyDestinationResolver.PATH_DISALLOWED_CHAR_PATTERN.test(requestPath)
    ) {
      throw new IntegrationProxyDestinationError('Proxy path must be relative to the configured integration origin');
    }

    const queryIndex = requestPath.indexOf('?');
    const pathPortion = queryIndex === -1 ? requestPath : requestPath.slice(0, queryIndex);
    if (IntegrationProxyDestinationResolver.ENCODED_DISALLOWED_PATH_PATTERN.test(pathPortion)) {
      throw new IntegrationProxyDestinationError('Proxy path contains disallowed encoded characters');
    }

    // Reject single- or double-encoded dot-segment traversals (e.g. %252e%252e)
    // that an upstream reverse proxy could decode after origin validation.
    for (const segment of pathPortion.split('/')) {
      if (this.isEncodedParentTraversalSegment(segment)) {
        throw new IntegrationProxyDestinationError('Proxy path contains disallowed traversal segment');
      }
    }
  }

  private isEncodedParentTraversalSegment(segment: string): boolean {
    if (!segment.includes('%')) return false;
    let current = segment;
    for (let pass = 0; pass < 2; pass++) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        return true;
      }
      if (decoded.includes('\\')) {
        return true;
      }
      for (const part of decoded.split('/')) {
        if (part === '..' || part === '.') {
          return true;
        }
      }
      if (decoded === current) break;
      current = decoded;
    }
    return false;
  }

  private assertPinnedDestination(base: URL, normalizedBasePrefix: string, resolved: URL): void {
    if (
      !this.allowedProtocols.has(resolved.protocol)
      || resolved.origin !== base.origin
      || resolved.username
      || resolved.password
      || resolved.hash
    ) {
      throw new IntegrationProxyDestinationError('Proxy destination escaped the configured integration origin');
    }

    if (normalizedBasePrefix.length > 0) {
      const withinPrefix =
        resolved.pathname === normalizedBasePrefix
        || resolved.pathname.startsWith(`${ normalizedBasePrefix }/`);
      if (!withinPrefix) {
        throw new IntegrationProxyDestinationError('Proxy path escaped the configured integration base path');
      }
    }
  }
}
