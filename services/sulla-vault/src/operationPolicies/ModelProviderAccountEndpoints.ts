// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Derives the single upstream origin a user-configured model-provider account
 * is bound to, from that account's own stored (non-secret) properties.
 *
 * Implementations mirror the Desktop base-URL builders
 * (pkg/sulla-desktop/agent/languagemodels/openAICompatibleProviders.ts
 * providerBaseUrl, VertexAIService, CustomService). They return null whenever
 * the stored value is absent, malformed, not HTTPS, carries user info, a
 * non-default port, a query or a fragment, so an unbound account can never be
 * treated as bound.
 */
export interface ModelProviderAccountEndpoint {
  originFor(properties: Readonly<Record<string, unknown>> | undefined): string | null;
}

/** An account whose endpoint is one stored HTTPS URL property (custom, Azure). */
export class HttpsUrlPropertyAccountEndpoint implements ModelProviderAccountEndpoint {
  constructor(
    private readonly property: string,
    private readonly hostSuffixes: readonly string[] = [],
  ) {}

  originFor(properties: Readonly<Record<string, unknown>> | undefined): string | null {
    const value = properties?.[this.property];
    if (typeof value !== 'string' || !value) return null;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    // A non-default port is allowed: url.origin carries it, so the route stays bound to it.
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname) return null;
    const host = url.hostname.toLowerCase();
    if (this.hostSuffixes.length > 0 && !this.hostSuffixes.some(suffix => host.endsWith(suffix))) return null;
    return url.origin;
  }
}

/** An account whose endpoint host is built from a stored region (Bedrock, Vertex AI). */
export class RegionalHostAccountEndpoint implements ModelProviderAccountEndpoint {
  constructor(
    private readonly hostPrefix: string,
    private readonly hostSuffix: string,
    private readonly regionPattern: RegExp,
    private readonly defaultRegion: string | null,
  ) {}

  originFor(properties: Readonly<Record<string, unknown>> | undefined): string | null {
    const stored = properties?.region;
    const region = typeof stored === 'string' && stored ? stored.trim().toLowerCase() : this.defaultRegion;
    if (!region || !this.regionPattern.test(region)) return null;
    try {
      const url = new URL(`https://${ this.hostPrefix }${ region }${ this.hostSuffix }`);
      return url.protocol === 'https:' && !url.port ? url.origin : null;
    } catch {
      return null;
    }
  }
}
