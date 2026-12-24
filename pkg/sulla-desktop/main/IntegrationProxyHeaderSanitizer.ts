// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Strips smuggling, hop-by-hop, authority, proxy, forwarding, cookie, HTTP/2 pseudo,
 * and `x-sulla-*` headers from caller-supplied proxy requests, and guarantees that
 * Vault-injected auth headers replace (case-insensitively, never append to) any
 * caller-supplied header of the same name.
 */
export class IntegrationProxyHeaderSanitizer {
  private static readonly BLOCKED_HEADERS: readonly string[] = Object.freeze([
    'host',
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authorization',
    'proxy-authenticate',
    'te',
    'trailer',
    'upgrade',
    'content-length',
    'transfer-encoding',
    'cookie',
    'forwarded',
    'x-forwarded-host',
    'x-forwarded-for',
    'x-forwarded-proto',
    'x-forwarded-port',
    'x-real-ip',
  ]);

  private static readonly VALID_HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  private static readonly DISALLOWED_VALUE_PATTERN = /[\r\n\u0000]/;

  private readonly blockedHeaders: ReadonlySet<string>;

  constructor(extraBlockedHeaders: Iterable<string> = []) {
    const blocked = new Set<string>(IntegrationProxyHeaderSanitizer.BLOCKED_HEADERS);
    for (const header of extraBlockedHeaders) {
      blocked.add(header.trim().toLowerCase());
    }
    this.blockedHeaders = blocked;
  }

  /**
   * Sanitize caller-supplied headers case-insensitively:
   * - Strips `host`, all HTTP/2 pseudo-headers (`:...`), `connection` PLUS every
   *   header listed in any incoming `Connection` header, hop-by-hop headers,
   *   forwarding headers, `cookie`, `content-length`, `transfer-encoding`,
   *   and all `x-sulla-*` headers.
   * - Drops headers with invalid names or CR/LF/NUL in values.
   * - Deduplicates keys case-insensitively.
   */
  sanitizeCallerHeaders(rawHeaders: Record<string, unknown> | undefined): Record<string, string> {
    if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      return {};
    }

    const connectionNominated = this.extractConnectionNominatedHeaders(rawHeaders);
    const sanitized: Record<string, string> = {};
    const seenKeys = new Map<string, string>();

    for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
      if (typeof rawValue !== 'string') continue;
      const trimmedName = rawName.trim();
      const lowerName = trimmedName.toLowerCase();
      if (!lowerName) continue;
      if (lowerName.startsWith(':')) continue;
      if (lowerName.startsWith('x-sulla-')) continue;
      if (this.blockedHeaders.has(lowerName) || connectionNominated.has(lowerName)) continue;
      if (!IntegrationProxyHeaderSanitizer.VALID_HEADER_NAME_PATTERN.test(trimmedName)) continue;
      if (IntegrationProxyHeaderSanitizer.DISALLOWED_VALUE_PATTERN.test(rawValue)) continue;

      const previousKey = seenKeys.get(lowerName);
      if (previousKey && previousKey !== trimmedName) {
        delete sanitized[previousKey];
      }
      seenKeys.set(lowerName, trimmedName);
      sanitized[trimmedName] = rawValue;
    }

    return sanitized;
  }

  /**
   * Build the outgoing upstream header map from defaults + sanitized caller headers,
   * replacing defaults case-insensitively without duplicate-casing collisions.
   */
  buildUpstreamHeaders(
    rawCallerHeaders: Record<string, unknown> | undefined,
    defaults: Readonly<Record<string, string>> = {
      'Content-Type': 'application/json',
      Accept:         'application/json',
    },
  ): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [name, value] of Object.entries(defaults)) {
      this.setHeaderReplacing(result, name, value);
    }
    const callerHeaders = this.sanitizeCallerHeaders(rawCallerHeaders);
    for (const [name, value] of Object.entries(callerHeaders)) {
      this.setHeaderReplacing(result, name, value);
    }
    return result;
  }

  /** Remove every header whose lowercased name appears in `namesToStrip`. */
  stripHeadersCaseInsensitive(headers: Record<string, string>, namesToStrip: Iterable<string>): Record<string, string> {
    const stripSet = new Set<string>();
    for (const name of namesToStrip) {
      const normalized = name.trim().toLowerCase();
      if (normalized) stripSet.add(normalized);
    }
    if (stripSet.size === 0) return headers;
    for (const existingKey of Object.keys(headers)) {
      if (stripSet.has(existingKey.toLowerCase())) {
        delete headers[existingKey];
      }
    }
    return headers;
  }

  /** Replace any existing case-variant of `name` so auth headers are never appended or duplicated. */
  setHeaderReplacing(headers: Record<string, string>, name: string, value: string): Record<string, string> {
    const lowerTarget = name.toLowerCase();
    for (const existingKey of Object.keys(headers)) {
      if (existingKey.toLowerCase() === lowerTarget) {
        delete headers[existingKey];
      }
    }
    headers[name] = value;
    return headers;
  }

  hasHeaderCaseInsensitive(headers: Readonly<Record<string, string>>, name: string): boolean {
    const lowerTarget = name.toLowerCase();
    return Object.keys(headers).some(existingKey => existingKey.toLowerCase() === lowerTarget);
  }

  private extractConnectionNominatedHeaders(rawHeaders: Record<string, unknown>): Set<string> {
    const nominated = new Set<string>();
    for (const [rawName, rawValue] of Object.entries(rawHeaders)) {
      if (rawName.trim().toLowerCase() !== 'connection') continue;
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      for (const entry of values) {
        if (typeof entry !== 'string') continue;
        for (const token of entry.split(',')) {
          const normalized = token.trim().toLowerCase();
          if (normalized) nominated.add(normalized);
        }
      }
    }
    return nominated;
  }
}
