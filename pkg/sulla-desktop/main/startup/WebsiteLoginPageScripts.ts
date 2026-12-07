// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WebsiteLoginDomFill, type WebsiteLoginAttempt } from './WebsiteLoginDomFill';
import type { BrokerWebsiteLoginFillAction } from '@pkg/vault-broker';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

/** Builds the page-side public-key and envelope scripts for the isolated fill path. */
export class WebsiteLoginPageScripts {
  constructor(private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata()) {}

  /** Returns a public JWK only; the private key never crosses the renderer boundary. */
  buildKeySetupScript(keySlot: string, savedSite: WebsiteLoginSiteParts, _humanItem = false): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        try {
          if (!matchesSite(savedSite, {
            protocol: window.location.protocol,
            hostname: window.location.hostname,
            port: window.location.port
          }) || !window.crypto || !window.crypto.subtle) return null;
          // RR-05: no key (so no envelope and no sticky taint) unless a fillable login form exists.
          var formFound = (function() {
            var result = { status: 'failed', fields: { username: false, password: false } };
            ${ WebsiteLoginDomFill.detectionSource() }
            return true;
          })();
          if (formFound !== true) return null;
          var pair = await window.crypto.subtle.generateKey({
            name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'
          }, false, ['encrypt', 'decrypt']);
          Object.defineProperty(window, keySlot, { configurable: true, enumerable: false, value: pair.privateKey });
          try {
            return await window.crypto.subtle.exportKey('jwk', pair.publicKey);
          } catch {
            delete window[keySlot];
            return null;
          }
        } catch {
          return null;
        }
      })();
    `;
  }

  /** Decrypts only inside the target page and returns per-field booleans. */
  buildFillScript(keySlot: string, savedSite: WebsiteLoginSiteParts, action: BrokerWebsiteLoginFillAction, _humanItem = false, attempt?: WebsiteLoginAttempt, submitRequested = false): string {
    const matchesSiteSource = this.websiteLoginMetadata.browserMatcherSource();
    const encryptedAction = JSON.stringify({
      version: action.version,
      encryptedKey: action.encryptedKey,
      iv: action.iv,
      ciphertext: action.ciphertext,
    });
    return `
      (async function() {
        var keySlot = ${ JSON.stringify(keySlot) };
        var privateKey = window[keySlot];
        var matchesSite = ${ matchesSiteSource };
        var savedSite = ${ JSON.stringify(savedSite) };
        try { delete window[keySlot]; } catch {}
        var attemptKey = ${ JSON.stringify(submitRequested ? attempt?.key : null) };
        var deadline = ${ attempt?.deadline ?? 'Infinity' };
        var result = { status: 'failed', fields: { username: false, password: false } };
        var aesKey = null;
        var wrappedKey = null;
        var iv = null;
        var encrypted = null;
        var plaintextBytes = null;
        var plaintext = '';
        var credentials = null;
        try {
          if (!privateKey || !window.crypto || !window.crypto.subtle || !matchesSite(savedSite, {
            protocol: window.location.protocol,
            hostname: window.location.hostname,
            port: window.location.port
          })) return false;
          var action = ${ encryptedAction };
          var decode = function(value) {
            var binary = window.atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4));
            var bytes = new Uint8Array(binary.length);
            for (var index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
            return bytes;
          };
          wrappedKey = decode(action.encryptedKey);
          iv = decode(action.iv);
          encrypted = decode(action.ciphertext);
          var rawKey = await window.crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, wrappedKey);
          aesKey = await window.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
          new Uint8Array(rawKey).fill(0);
          plaintextBytes = new Uint8Array(await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv, tagLength: 128 }, aesKey, encrypted));
          plaintext = new TextDecoder().decode(plaintextBytes);
          credentials = JSON.parse(plaintext);
          if (!credentials || typeof credentials.username !== 'string' || !credentials.username ||
              typeof credentials.password !== 'string' || !credentials.password) return false;
          ${ WebsiteLoginDomFill.source() }
        } catch {
          return false;
        } finally {
          if (wrappedKey) wrappedKey.fill(0);
          if (iv) iv.fill(0);
          if (encrypted) encrypted.fill(0);
          if (plaintextBytes) plaintextBytes.fill(0);
          if (credentials && typeof credentials === 'object') {
            credentials.username = '';
            credentials.password = '';
          }
          plaintext = '';
          credentials = null;
          aesKey = null;
          privateKey = null;
        }
      })();
    `;
  }
}
