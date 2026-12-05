// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginFillCredentials } from './MainProcessFillKey';

/** Outcome codes only; the renderer never returns field values. */
export type IsolatedWorldFillOutcome = 'filled' | 'origin_changed' | 'no_form' | 'failed';

/** The subset of Electron.WebContents the filler needs. */
export interface IsolatedWorldFillTarget {
  getURL(): string;
  readonly mainFrame?: { readonly origin?: string } | null;
  executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>, userGesture?: boolean): Promise<unknown>;
}

/**
 * Dedicated isolated world for vault fills. 0 is the page's main world and 999
 * is Electron's context-isolation preload world; neither is used here.
 */
export const VAULT_FILL_WORLD_ID = 7311;

/**
 * Writes a website login into a page from the trusted side, for pages that are
 * not secure contexts (plain http). The script runs in its own isolated world:
 * it shares the DOM with the page but none of its JavaScript globals, so the
 * page cannot shadow `location`, the input value setter, or a bridge object,
 * and it never sees the credential in a global or an event payload. The site
 * is checked in main just before injection and again inside the world at fill
 * time, against the frame's live location.
 */
export class IsolatedWorldLoginFiller {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly worldId: number = VAULT_FILL_WORLD_ID,
  ) {}

  async fill(
    target: IsolatedWorldFillTarget,
    savedSite: WebsiteLoginSiteParts,
    credentials: WebsiteLoginFillCredentials,
    humanItem = false,
  ): Promise<IsolatedWorldFillOutcome> {
    if (!this.frameStillMatches(target, savedSite, humanItem)) return 'origin_changed';

    let code = this.buildScript(savedSite, credentials, humanItem);
    try {
      const outcome = await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code }], false);
      return outcome === 'filled' || outcome === 'origin_changed' || outcome === 'no_form' ? outcome : 'failed';
    } catch {
      // The script source holds the credential; never log or rethrow the error.
      return 'failed';
    } finally {
      code = '';
    }
  }

  /** Both the committed URL and the main frame's security origin must match the saved site. */
  private frameStillMatches(target: IsolatedWorldFillTarget, savedSite: WebsiteLoginSiteParts, humanItem: boolean): boolean {
    try {
      const url = target.getURL();
      const frameOrigin = target.mainFrame?.origin;
      const saved = `${ savedSite.protocol }//${ savedSite.hostname }${ savedSite.port ? `:${ savedSite.port }` : '' }`;
      // This filler is only for plain-http pages; a page that went https uses the page-key path.
      return typeof frameOrigin === 'string' &&
        new URL(url).protocol === 'http:' &&
        (humanItem ? this.websiteLoginMetadata.matchesHumanLoginSite(saved, url) : this.websiteLoginMetadata.matchesSite(saved, url)) &&
        (humanItem ? this.websiteLoginMetadata.matchesHumanLoginSite(saved, frameOrigin) : this.websiteLoginMetadata.matchesSite(saved, frameOrigin));
    } catch {
      return false;
    }
  }

  /**
   * Self-contained script. Uses only this world's own globals; never touches
   * window.sullaBridge (the page world can replace it while context isolation is off).
   * Field detection mirrors GuestBridgePreload.detectLoginForm.
   */
  private buildScript(savedSite: WebsiteLoginSiteParts, credentials: WebsiteLoginFillCredentials, humanItem: boolean): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    const payload = JSON.stringify({ username: credentials.username, password: credentials.password });
    return `
      (function() {
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        var credentials = ${ payload };
        try {
          if (location.protocol !== 'http:' ||
              !matchesSite(savedSite, { protocol: location.protocol, hostname: location.hostname, port: location.port }, ${ humanItem })) return 'origin_changed';
          var isVisible = function(el) {
            if (!el || !el.getClientRects || el.getClientRects().length === 0) return false;
            var style = getComputedStyle(el);
            return !style || (style.visibility !== 'hidden' && style.display !== 'none');
          };
          var inputsOfType = function(root, types) {
            var all = root.querySelectorAll('input');
            var found = [];
            for (var i = 0; i < all.length; i++) {
              var type = String(all[i].type || 'text').toLowerCase();
              if (types.indexOf(type) !== -1 && isVisible(all[i])) found.push(all[i]);
            }
            return found;
          };
          var passwordField = null;
          var usernameField = null;
          var passwords = inputsOfType(document, ['password']);
          for (var p = 0; p < passwords.length && !usernameField; p++) {
            var candidate = passwords[p];
            if (String(candidate.getAttribute('autocomplete') || '').toLowerCase().indexOf('cc-') === 0) continue;
            var form = candidate.closest ? candidate.closest('form') : null;
            var root = form || (candidate.parentElement && candidate.parentElement.parentElement) || document.body || document;
            var users = inputsOfType(root, ['email', 'text', 'tel']);
            for (var u = 0; u < users.length; u++) {
              var hint = ((users[u].name || '') + ' ' + (users[u].id || '') + ' ' + (users[u].getAttribute('autocomplete') || '') + ' ' + (users[u].placeholder || '')).toLowerCase();
              if (/user|email|login|account|phone|ident/.test(hint)) { usernameField = users[u]; break; }
            }
            if (!usernameField) {
              var plain = inputsOfType(root, ['email', 'text']);
              usernameField = plain.length ? plain[0] : null;
            }
            if (usernameField) passwordField = candidate;
          }
          if (!passwordField || !usernameField) return 'no_form';
          var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          var write = function(el, value) {
            setter.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          };
          usernameField.setAttribute('data-sulla-credential-field', '1');
          passwordField.setAttribute('data-sulla-credential-field', '1');
          write(usernameField, credentials.username);
          write(passwordField, credentials.password);
          return 'filled';
        } catch (error) {
          return 'failed';
        } finally {
          credentials.username = '';
          credentials.password = '';
          credentials = null;
        }
      })();
    `;
  }

}
