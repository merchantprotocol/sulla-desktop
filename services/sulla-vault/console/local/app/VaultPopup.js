// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PopupLoginIndex } from './PopupLoginIndex.js';

// The browser toolbar's Sulla Passwords popup: session exchange, unlock/lock, and the
// login list (this site first, then every saved login) with search across all of them.
export class VaultPopup {
  constructor({ document, fetch, location, history }) {
    this.document = document;
    this.fetch = fetch;
    this.location = location;
    this.history = history;
    this.csrf = '';
    this.targetOrigin = '';
    this.index = new PopupLoginIndex([], '');
    this.root = document.getElementById('popup-content');
    this.lock = document.getElementById('popup-lock');
    this.openVault = document.getElementById('open-vault');
    this.list = null;
  }

  attach() {
    this.lock.onclick = () => this.lockVault();
    this.openVault.onclick = event => this.openFullVault(event);
  }

  async start() {
    const fragment = new URLSearchParams(this.location.hash.slice(1));
    const grant = fragment.get('grant'); this.csrf = fragment.get('csrf') || '';
    this.history.replaceState(null, '', `${this.location.pathname}${this.location.search}`);
    if (!grant || !this.csrf) throw new Error('Open Sulla Passwords from the browser toolbar');
    const session = await this.api('/v1/human/session/exchange', { method: 'POST', body: JSON.stringify({ grant, csrf: this.csrf }) });
    this.csrf = session.csrf; this.targetOrigin = session.targetOrigin || '';
    if (session.phase === 'unlocked') await this.renderLogins(); else this.renderUnlock();
  }

  forget() { this.csrf = ''; this.targetOrigin = ''; this.index = new PopupLoginIndex([], ''); }

  showFatal(error) { this.root.replaceChildren(this.notice(error.message, true)); }

  async api(path, options = {}) {
    if (!this.csrf) throw new Error('The protected vault session is missing');
    const headers = new Headers(options.headers);
    headers.set('x-csrf-token', this.csrf);
    if (options.body) headers.set('content-type', 'application/json');
    const response = await this.fetch(path, { credentials: 'same-origin', redirect: 'error', ...options, headers });
    const body = response.status === 204 ? null : await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body?.message || body?.error || `Vault request failed (${response.status})`);
    return body;
  }

  async renderLogins() {
    const doc = this.document;
    this.root.replaceChildren();
    const search = doc.createElement('label'); search.className = 'search';
    const input = doc.createElement('input'); input.type = 'search'; input.placeholder = 'Search all logins'; input.setAttribute('aria-label', 'Search all logins'); input.autocomplete = 'off'; input.spellcheck = false;
    search.append(this.svg('search'), input);
    this.list = doc.createElement('div'); this.list.className = 'logins';
    this.root.append(search, this.list);
    const result = await this.api('/v1/human/items');
    this.index = new PopupLoginIndex(result.items || [], this.targetOrigin);
    input.oninput = () => this.renderList(input.value);
    // Keep anything typed while the items were loading.
    this.renderList(input.value);
  }

  renderList(query) {
    const { site, others } = this.index.groups(query);
    const searching = !!String(query).trim();
    const siteHost = this.index.siteHost;
    this.list.replaceChildren();
    const siteHeader = this.heading('lock', 'Logins for '); const host = this.document.createElement('b'); host.textContent = siteHost || 'this page'; siteHeader.append(host);
    this.list.append(siteHeader);
    if (!siteHost) this.list.append(this.notice('Open a web page before choosing a login.', true));
    else if (!site.length) this.list.append(this.notice(searching ? 'No logins for this site match your search.' : 'No saved logins match this site.'));
    site.forEach((item, index) => this.list.append(this.row(item, index === 0)));
    this.list.append(this.heading('list', 'All logins'));
    if (!others.length) this.list.append(this.notice(searching ? 'No other logins match your search.' : 'No other saved logins.'));
    others.forEach(item => this.list.append(this.row(item, false)));
  }

  row(item, top) {
    const doc = this.document;
    const label = this.index.label(item) || 'Saved login';
    const row = doc.createElement('div'); row.className = `match${top ? ' top' : ''}`;
    const tile = doc.createElement('span'); tile.className = 'tile sm'; tile.textContent = label.slice(0, 2).toLowerCase();
    const meta = doc.createElement('div'); meta.className = 'm';
    const name = doc.createElement('b'); name.textContent = label;
    const username = doc.createElement('span'); username.textContent = item.username || 'Saved login';
    meta.append(name, username);
    row.append(tile, meta);
    return row;
  }

  renderUnlock() {
    const doc = this.document;
    this.root.replaceChildren();
    const panel = doc.createElement('form'); panel.className = 'save';
    const title = doc.createElement('h4'); title.textContent = 'Unlock Sulla Passwords';
    const password = doc.createElement('input'); password.type = 'password'; password.autocomplete = 'current-password'; password.placeholder = 'Vault password'; password.required = true;
    const submit = doc.createElement('button'); submit.type = 'submit'; submit.className = 'btn primary'; submit.textContent = 'Unlock';
    const errorLine = doc.createElement('div'); errorLine.className = 'small muted';
    panel.append(title, password, submit, errorLine); this.root.append(panel); password.focus();
    panel.onsubmit = async(event) => {
      event.preventDefault(); submit.disabled = true; errorLine.textContent = '';
      try {
        const result = await this.api('/v1/human/unlock', { method: 'POST', body: JSON.stringify({ password: password.value }) });
        this.csrf = result.csrf; password.value = ''; await this.renderLogins();
      } catch (error) { errorLine.textContent = error.message; submit.disabled = false; }
    };
  }

  async lockVault() {
    this.lock.disabled = true;
    try {
      const result = await this.api('/v1/human/lock', { method: 'POST', body: '{}' });
      this.csrf = result.csrf;
      this.index = new PopupLoginIndex([], this.targetOrigin);
      this.renderUnlock();
    } catch (error) {
      this.root.prepend(this.notice(error.message, true));
    } finally {
      this.lock.disabled = false;
    }
  }

  openFullVault(event) {
    event.preventDefault();
    if (!this.csrf) return this.root.prepend(this.notice('The protected vault session is missing', true));
    this.location.assign(`/vault/#csrf=${encodeURIComponent(this.csrf)}`);
  }

  heading(icon, text) {
    const line = this.document.createElement('div'); line.className = 'site';
    line.append(this.svg(icon), this.document.createTextNode(text));
    return line;
  }

  notice(text, error = false) {
    const line = this.document.createElement('div');
    line.className = error ? 'save' : 'site';
    line.textContent = text;
    return line;
  }

  svg(name) {
    const icon = this.document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'i sm');
    const use = this.document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${name}`);
    icon.append(use);
    return icon;
  }
}
