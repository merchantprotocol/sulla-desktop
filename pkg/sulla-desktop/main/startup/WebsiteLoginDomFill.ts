// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Shared by both isolated-world credential write paths. */
export class WebsiteLoginDomFill {
  /** Detects the login form only; sets usernameField/passwordField or returns `result` with status no_form. */
  static detectionSource(): string {
    return `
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
            var form = candidate.form || (candidate.closest ? candidate.closest('form') : null);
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
          if (!passwordField || !usernameField) {
            result.status = 'no_form';
            return result;
          }
    `;
  }

  static source(attemptKey = ''): string {
    return this.detectionSource() + `
          if (Date.now() >= deadline) return result;
          var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          var write = function(el, value) {
            setter.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          };
          usernameField.setAttribute('data-sulla-credential-field', '1');
          passwordField.setAttribute('data-sulla-credential-field', '1');
          result.fields.username = Boolean(write(usernameField, credentials.username));
          if (Date.now() >= deadline) return result;
          result.fields.password = Boolean(write(passwordField, credentials.password));
          result.status = result.fields.username && result.fields.password ? 'filled' : 'failed';
          if (result.status === 'filled' && ${ JSON.stringify(attemptKey) }) {
            var loginForm = passwordField.form || (passwordField.closest ? passwordField.closest('form') : null);
            globalThis[${ JSON.stringify(attemptKey) }] = { document, form: loginForm };
          }
          return result;
    `;
  }

  static submitSource(attemptKey: string, deadline = Number.POSITIVE_INFINITY): string {
    const key = JSON.stringify(attemptKey);
    return `(() => {
      const attempt = globalThis[${ key }];
      delete globalThis[${ key }];
      if (Date.now() >= ${ deadline }) return false;
      if (!attempt || attempt.document !== document) return false;
      const form = attempt.form;
      if (!form) return false;
      try {
        if (typeof form.requestSubmit === 'function') { form.requestSubmit(); return true; }
        if (typeof form.submit === 'function') { form.submit(); return true; }
        return false;
      } catch { return false; }
    })()`;
  }

  static clearAttemptSource(attemptKey: string): string {
    return `delete globalThis[${ JSON.stringify(attemptKey) }]; true;`;
  }

}
