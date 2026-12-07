// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

export type WebsiteLoginOutcome = 'accepted' | 'rejected' | 'mfa_required' | 'timed_out' | 'unknown';
export type WebsiteLoginOutcomeReason = 'invalid_credentials' | 'account_not_found' | 'mfa_required' | 'rate_limited' | 'captcha' | 'unknown';

export interface WebsiteLoginFilledFields {
  username: boolean;
  password: boolean;
}

export interface WebsiteLoginFillObservation {
  fields: WebsiteLoginFilledFields;
  submit_observed: boolean;
  authenticated: boolean;
  outcome: WebsiteLoginOutcome;
  reason: WebsiteLoginOutcomeReason;
  visible_error_text: string;
  new_origin?: string;
}

type WebsiteLoginOutcomeTarget = Pick<WebContents, 'getURL' | 'executeJavaScriptInIsolatedWorld'>;

interface WebsiteLoginOutcomeState {
  mfa_required: boolean;
  signed_in: boolean;
  has_error: boolean;
  password_input_present: boolean;
  visible_error_text: string;
}

const VAULT_FILL_WORLD_ID = 7311;
const OUTCOME_TIMEOUT_MS = 5_000;
const OUTCOME_POLL_MS = 100;

/** Submits only the detected login form and returns redacted, bounded evidence. */
export class WebsiteLoginFillOutcomeObserver {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly worldId: number = VAULT_FILL_WORLD_ID,
    private readonly timeoutMs: number = OUTCOME_TIMEOUT_MS,
  ) {}

  async observe(
    target: WebsiteLoginOutcomeTarget,
    documentGuard: CredentialFilledDocumentGuard,
    savedSite: WebsiteLoginSiteParts,
    humanItem: boolean,
    fields: WebsiteLoginFilledFields,
    submitRequested: boolean,
    startingDocumentGeneration: number,
  ): Promise<WebsiteLoginFillObservation> {
    // Without a requested submit nothing was captured in the page, so there is nothing to observe or clear.
    if (!submitRequested || !fields.username || !fields.password) {
      return this.observation(fields, false, 'unknown', 'unknown', 'No visible error.');
    }
    let submitObserved = false;
    try {
      if (submitRequested && fields.username && fields.password) {
        try { submitObserved = await this.submit(target); } catch { /* A submit-triggered navigation may tear down this call. */ }
        if (!submitObserved && documentGuard.getDocumentGeneration() > startingDocumentGeneration) submitObserved = true;
      }
      if (!submitObserved) {
        return this.observation(fields, false, 'unknown', 'unknown', 'No visible error.');
      }

      const deadline = Date.now() + this.timeoutMs;
      do {
        let state: WebsiteLoginOutcomeState;
        try {
          state = await this.inspect(target);
        } catch {
          if (Date.now() >= deadline) return this.observation(fields, true, 'timed_out', 'unknown', 'Visible error omitted.');
          await new Promise(resolve => setTimeout(resolve, OUTCOME_POLL_MS));
          continue;
        }
        const reason = this.reasonFor(state.visible_error_text);
        if (state.mfa_required) return this.observation(fields, true, 'mfa_required', 'mfa_required', 'Verification required.');
        if (state.signed_in) return this.observation(fields, true, 'accepted', 'unknown', 'No visible error.');
        if (state.has_error) return this.observation(fields, true, 'rejected', reason, state.visible_error_text);

        const navigated = documentGuard.getDocumentGeneration() > startingDocumentGeneration;
        const currentUrl = this.currentUrl(target);
        // The metadata matchers take URL strings, never pre-parsed parts.
        const savedUrl = `${ savedSite.protocol }//${ savedSite.hostname }${ savedSite.port ? `:${ savedSite.port }` : '' }`;
        const allowedDestination = humanItem
          ? this.websiteLoginMetadata.matchesHumanLoginSite(savedUrl, currentUrl)
          : this.websiteLoginMetadata.matchesSite(savedUrl, currentUrl);
        if (navigated && allowedDestination && state.password_input_present === false) {
          return this.observation(fields, true, 'accepted', 'unknown', 'No visible error.', this.websiteLoginMetadata.originFrom(currentUrl) ?? undefined);
        }
        if (Date.now() >= deadline) return this.observation(fields, true, 'timed_out', 'unknown', 'No visible error.');
        await new Promise(resolve => setTimeout(resolve, OUTCOME_POLL_MS));
      } while (true);
    } catch {
      return this.observation(fields, submitObserved, 'unknown', 'unknown', 'Visible error omitted.');
    } finally {
      await this.clearCapturedValues(target);
    }
  }

  private observation(
    fields: WebsiteLoginFilledFields,
    submitObserved: boolean,
    outcome: WebsiteLoginOutcome,
    reason: WebsiteLoginOutcomeReason,
    visibleErrorText: string,
    newOrigin?: string,
  ): WebsiteLoginFillObservation {
    return {
      fields: { username: fields.username, password: fields.password },
      submit_observed: submitObserved,
      authenticated: outcome === 'accepted',
      outcome,
      reason,
      visible_error_text: visibleErrorText.slice(0, 200),
      ...(newOrigin ? { new_origin: newOrigin } : {}),
    };
  }

  private async submit(target: WebsiteLoginOutcomeTarget): Promise<boolean> {
    const result = await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: `
      (() => {
        const key = '__sullaVaultFillOutcomeState';
        const previous = globalThis[key];
        if (previous && Array.isArray(previous.secrets)) previous.secrets.fill('');
        const secrets = [];
        const fields = document.querySelectorAll('input[data-sulla-credential-field="1"]');
        for (let i = 0; i < fields.length; i++) {
          const value = String(fields[i].value || '');
          if (value) secrets.push(value);
        }
        const password = document.querySelector('input[data-sulla-credential-field="1"][type="password"]');
        const form = password && password.closest ? password.closest('form') : null;
        if (!form) {
          globalThis[key] = { secrets: secrets, submitObserved: false };
          return false;
        }
        const state = { secrets: secrets, submitObserved: false };
        globalThis[key] = state;
        form.addEventListener('submit', () => { state.submitObserved = true; }, { once: true, capture: true });
        const submitter = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
        try {
          if (typeof form.requestSubmit === 'function') submitter ? form.requestSubmit(submitter) : form.requestSubmit();
          else if (submitter && !submitter.disabled) submitter.click();
        } catch { return false; }
        return state.submitObserved === true;
      })()
    ` }], false);
    return result === true;
  }

  private async inspect(target: WebsiteLoginOutcomeTarget): Promise<WebsiteLoginOutcomeState> {
    const result = await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: `
      (() => {
        const visible = (node) => {
          if (!node || !node.getClientRects || node.getClientRects().length === 0) return false;
          const style = getComputedStyle(node);
          return style.display !== 'none' && style.visibility !== 'hidden';
        };
        const textFrom = (node) => String(node && (node.innerText || node.textContent) || '').replace(/\\s+/g, ' ').trim();
        const state = globalThis.__sullaVaultFillOutcomeState;
        const secrets = state && Array.isArray(state.secrets) ? state.secrets.filter(value => typeof value === 'string' && value) : [];
        const errors = [];
        let hasError = false;
        const addError = (node, isError) => {
          if (!visible(node)) return;
          const text = textFrom(node);
          if (isError) hasError = true;
          if (text) errors.push(text);
        };
        const explicitErrors = document.querySelectorAll('[role="alert"], .cl-formFieldErrorText, [data-field-error="true"]');
        for (let i = 0; i < explicitErrors.length; i++) addError(explicitErrors[i], true);
        const liveRegions = document.querySelectorAll('[aria-live]:not([aria-live="off"])');
        for (let i = 0; i < liveRegions.length; i++) {
          const text = textFrom(liveRegions[i]);
          if (/\\b(error|invalid|incorrect|wrong|failed|not found|try again|too many|captcha|verification required)\\b/i.test(text)) addError(liveRegions[i], true);
        }
        const invalid = document.querySelectorAll('[aria-invalid="true"]');
        for (let i = 0; i < invalid.length; i++) {
          hasError = true;
          const field = invalid[i];
          const errorId = field.getAttribute('aria-errormessage');
          const byId = errorId ? document.getElementById(errorId) : null;
          if (byId) addError(byId, true);
          const parent = field.closest('[data-field], .cl-formField, .form-field');
          const siblingError = parent && parent.querySelector('[role="alert"], .cl-formFieldErrorText, [data-field-error="true"]');
          if (siblingError) addError(siblingError, true);
        }
        const visibleText = errors.join(' ').slice(0, 1000);
        const redacted = (secret) => {
          if (secret.length > 512) return null;
          const chars = Array.from(secret.trim().replace(/\\s+/g, ''));
          if (!chars.length) return '';
          const special = '\\\\^$.*+?()[]{}|';
          const pattern = chars.map(char => special.indexOf(char) >= 0 ? '\\\\' + char : char).join('\\\\s*');
          try { return new RegExp(pattern, 'gi'); } catch { return null; }
        };
        let safeError = visibleText;
        for (let i = 0; i < secrets.length; i++) {
          const pattern = redacted(secrets[i]);
          if (!pattern) safeError = 'Visible error omitted.';
          else safeError = safeError.replace(pattern, '[redacted]');
        }
        if (!secrets.length && hasError) safeError = 'Visible error omitted.';
        if (!safeError) safeError = 'No visible error.';
        const mfaInput = document.querySelectorAll('input');
        let mfaRequired = false;
        for (let i = 0; i < mfaInput.length; i++) {
          const field = mfaInput[i];
          const hint = ((field.name || '') + ' ' + (field.id || '') + ' ' + (field.getAttribute('autocomplete') || '') + ' ' + (field.placeholder || '')).toLowerCase();
          if (visible(field) && (/one-time-code/.test(hint) || /otp|verification.?code|security.?code|auth.?code|2fa/.test(hint))) mfaRequired = true;
        }
        const route = String(location.pathname || '').toLowerCase();
        if (/\\/factor-two(?:\\/|$)|\\/mfa(?:\\/|$)|\\/verify(?:\\/|$)/.test(route)) mfaRequired = true;
        const signedMarkers = document.querySelectorAll('[data-sulla-signed-in="true"], [data-auth-state="signed-in"], [data-authenticated="true"], [data-testid="signed-in"], .cl-userButtonBox');
        let signedIn = false;
        for (let i = 0; i < signedMarkers.length; i++) if (visible(signedMarkers[i])) signedIn = true;
        return {
          mfa_required: mfaRequired,
          signed_in: signedIn,
          has_error: hasError,
          password_input_present: document.querySelector('input[type="password"]') !== null,
          visible_error_text: safeError.slice(0, 200),
        };
      })()
    ` }], false);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('inspection unavailable');
    const value = result as Record<string, unknown>;
    return {
      mfa_required: value.mfa_required === true,
      signed_in: value.signed_in === true,
      has_error: value.has_error === true,
      password_input_present: value.password_input_present !== false,
      visible_error_text: typeof value.visible_error_text === 'string' ? value.visible_error_text.slice(0, 200) : 'Visible error omitted.',
    };
  }

  private reasonFor(text: string): WebsiteLoginOutcomeReason {
    const normalized = text.toLowerCase();
    if (/captcha|robot|challenge/.test(normalized)) return 'captcha';
    if (/rate.?limit|too many|try again later|temporarily blocked/.test(normalized)) return 'rate_limited';
    if (/account (?:was )?not found|no account|user not found|email not found|not registered/.test(normalized)) return 'account_not_found';
    if (/invalid|incorrect|wrong password|credentials do not match/.test(normalized)) return 'invalid_credentials';
    return 'unknown';
  }

  private currentUrl(target: WebsiteLoginOutcomeTarget): string {
    try { return target.getURL(); } catch { return ''; }
  }

  private async clearCapturedValues(target: WebsiteLoginOutcomeTarget): Promise<void> {
    try {
      await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: `
        (() => {
          const state = globalThis.__sullaVaultFillOutcomeState;
          if (state && Array.isArray(state.secrets)) state.secrets.fill('');
          try { delete globalThis.__sullaVaultFillOutcomeState; } catch {}
          return true;
        })()
      ` }], false);
    } catch { /* A full navigation already destroyed the isolated-world values. */ }
  }
}
