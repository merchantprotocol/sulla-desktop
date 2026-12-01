// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Groups the popup's saved items into this site's logins and every other saved login,
// and filters both by a search query. Item summaries carry no secrets.
export class PopupLoginIndex {
  constructor(items, targetOrigin = '') {
    this.items = Array.isArray(items) ? items : [];
    // Only a real http(s) origin is a site; 'null', opaque or unparsable origins mean "no site".
    this.targetOrigin = this.webOrigin(targetOrigin);
  }

  /** Hostname of the page's site, or '' when the page has no web origin. */
  get siteHost() {
    return this.targetOrigin ? new URL(this.targetOrigin).hostname : '';
  }

  /** This site's logins first (any login with a URI on this exact origin), then all other logins by name. */
  groups(query = '') {
    const needle = String(query).trim().toLowerCase();
    const logins = this.items.filter(item => item?.type === 'login');
    const site = this.targetOrigin ? logins.filter(item => this.matchesSite(item)) : [];
    const others = logins
      .filter(item => !site.includes(item))
      .sort((a, b) => this.label(a).localeCompare(this.label(b), undefined, { sensitivity: 'base' }));
    const keep = item => !needle || this.searchText(item).includes(needle);
    return { site: site.filter(keep), others: others.filter(keep) };
  }

  /** Display name: the item's name, else the host of its first URI. */
  label(item) {
    return item.name || this.hosts(item)[0] || '';
  }

  matchesSite(item) {
    return (item.uris || []).some(entry => this.origin(entry?.uri) === this.targetOrigin);
  }

  searchText(item) {
    const uris = (item.uris || []).map(entry => String(entry?.uri || ''));
    return [item.name, item.username, ...uris, ...this.hosts(item)].filter(Boolean).join(' ').toLowerCase();
  }

  hosts(item) {
    return (item.uris || []).map(entry => this.host(entry?.uri)).filter(Boolean);
  }

  webOrigin(value) {
    try {
      const url = new URL(String(value || ''));
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
    } catch { return ''; }
  }

  origin(uri) {
    try { return new URL(uri).origin; } catch { return null; }
  }

  host(uri) {
    try { return new URL(uri).hostname; } catch { return ''; }
  }
}
