// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Normalizes web addresses for the pane and produces safe display forms.
 * Only http(s) is accepted; embedded credentials are always removed.
 */
export class ChatPaneAddress {
  /** Turns user or agent input into a credential-free http(s) URL, or null. */
  normalize(input: string): string | null {
    const trimmed = (input ?? '').trim();
    if (!trimmed || trimmed.length > 4096 || /\s/.test(trimmed)) return null;
    const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${ trimmed }`;
    let url: URL;
    try { url = new URL(candidate) } catch { return null }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    url.username = '';
    url.password = '';
    return url.toString();
  }

  /**
   * Obvious private/local targets (IP literals, localhost, .local/.internal names).
   * The main-process preview policy still blocks every private destination,
   * including names that resolve to private addresses; this only lets the pane
   * say so immediately instead of waiting for a blocked frame to time out.
   */
  isObviouslyPrivate(input: string): boolean {
    const normalized = this.normalize(input);
    if (!normalized) return false;
    const host = new URL(normalized).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (host === 'localhost' || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return true;
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) {
      const [a, b] = [Number(v4[1]), Number(v4[2])];
      return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
    }
    if (host.includes(':')) return host === '::1' || host === '::' || /^(fc|fd|fe8|fe9|fea|feb)/.test(host) || host.startsWith('::ffff:');
    return false;
  }

  /** Header/log form: origin and path only (as in the mockup). Query strings and fragments can carry tokens. */
  display(input: string): string {
    const normalized = this.normalize(input);
    if (!normalized) return '';
    const url = new URL(normalized);
    return `${ url.origin }${ url.pathname }${ url.search || url.hash ? '?…' : '' }`;
  }

  /** Short page name when no title is known: the host. */
  host(input: string): string {
    const normalized = this.normalize(input);
    return normalized ? new URL(normalized).host : '';
  }

  /** Address-bar form: the full navigable URL without credentials. */
  editable(input: string): string {
    return this.normalize(input) ?? '';
  }
}
