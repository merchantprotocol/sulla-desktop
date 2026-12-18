// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const MAX_HOSTNAME_LENGTH = 253;

// Official Twilio HTTPS API hosts: single valid DNS product label, optional Twilio region
// (two lowercase letters + one digit such as us1, ie1, au1), under twilio.com.
const TWILIO_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z]{2}\d)?\.twilio\.com$/;
const TWILIO_API_HOST_PATTERN = /^api(?:\.[a-z]{2}\d)?\.twilio\.com$/;
const TWILIO_LOOKUPS_HOST_PATTERN = /^lookups(?:\.[a-z]{2}\d)?\.twilio\.com$/;

// Canonical Twilio REST API paths only. Encoded separators, dot segments,
// duplicate slashes, matrix params, and fragments are blocked before path matching.
const API_TWILIO_PATH_PATTERN = /^\/2010-04-01\/Accounts(?:\.json|\/AC[0-9a-fA-F]{32}(?:\.json|(?:\/[A-Za-z0-9._~-]+)*\.json))$/;
const RECORDING_AUDIO_PATH_PATTERN = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/Recordings\/RE[0-9a-fA-F]{32}\.(?:mp3|wav)$/;
const VERSIONED_TWILIO_PATH_PATTERN = /^\/v[123](?:\/[A-Za-z0-9._~+@:()-]+)+$/;
const LOOKUPS_PHONE_PATH_PATTERN = /^\/v2\/PhoneNumbers\/(?:\+|%2[Bb])[1-9]\d{6,14}$/;

/**
 * Shared HTTPS host and canonical path validator for all official Twilio API services
 * and regions (`*.twilio.com` and `*.<region>.twilio.com`).
 */
export class TwilioHostPolicy {
  isAllowedHost(host: string): boolean {
    if (typeof host !== 'string' || host.length === 0 || host.length > MAX_HOSTNAME_LENGTH) return false;
    return TWILIO_HOST_PATTERN.test(host);
  }

  isApiHost(host: string): boolean {
    if (typeof host !== 'string') return false;
    return TWILIO_API_HOST_PATTERN.test(host);
  }

  isLookupsHost(host: string): boolean {
    if (typeof host !== 'string') return false;
    return TWILIO_LOOKUPS_HOST_PATTERN.test(host);
  }

  isRecordingAudioPath(path: string): boolean {
    if (typeof path !== 'string') return false;
    return RECORDING_AUDIO_PATH_PATTERN.test(path);
  }

  isAllowedPath(host: string, path: string): boolean {
    if (!this.isAllowedHost(host) || typeof path !== 'string') return false;
    if (this.isApiHost(host)) {
      return API_TWILIO_PATH_PATTERN.test(path) || RECORDING_AUDIO_PATH_PATTERN.test(path);
    }
    return VERSIONED_TWILIO_PATH_PATTERN.test(path) ||
      (this.isLookupsHost(host) && LOOKUPS_PHONE_PATH_PATTERN.test(path));
  }

  /**
   * Derives valid Twilio probe hostnames from a Vault item's `policy.sites` list so
   * metadata visibility checks honor any valid `*.twilio.com` site restriction without
   * ever widening access beyond what AgentPolicyGate permits.
   */
  candidateHostsFromSites(sites: readonly string[]): string[] {
    const hosts = new Set<string>();
    for (const rawSite of sites) {
      if (typeof rawSite !== 'string') continue;
      const normalized = this.normalizePolicySiteHost(rawSite);
      if (!normalized) continue;
      if (normalized === 'twilio.com') {
        hosts.add('api.twilio.com');
      } else if (this.isAllowedHost(normalized)) {
        hosts.add(normalized);
      }
    }
    return [...hosts];
  }

  private normalizePolicySiteHost(rawSite: string): string | null {
    const trimmed = rawSite.trim();
    if (!trimmed) return null;
    const withoutWildcard = trimmed.startsWith('*.') ? trimmed.slice(2) : trimmed;
    const candidate = withoutWildcard.includes('://') ? withoutWildcard : `https://${ withoutWildcard }`;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      if (parsed.username || parsed.password || parsed.port) return null;
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
      return hostname.length > 0 ? hostname : null;
    } catch {
      return null;
    }
  }
}
