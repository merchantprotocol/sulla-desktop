// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginSiteParts } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';

export type WebsiteLoginOutcome = 'accepted' | 'rejected' | 'mfa_required' | 'timed_out' | 'unknown';
import { WebsiteLoginVisibleError, type WebsiteLoginOutcomeReason } from './WebsiteLoginVisibleError';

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
  visible_error: string;
  new_origin?: string;
}

type WebsiteLoginOutcomeTarget = Pick<WebContents, 'getURL' | 'executeJavaScriptInIsolatedWorld'>;

interface WebsiteLoginOutcomeState {
  mfa_required: boolean;
  signed_in: boolean;
  password_input_present: boolean;
  outcome_reason: WebsiteLoginOutcomeReason;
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
      return this.observation(fields, false, 'unknown', 'none');
    }
    let submitObserved = false;
    try {
      if (submitRequested && fields.username && fields.password) {
        try { submitObserved = await this.submit(target); } catch { /* A submit-triggered navigation may tear down this call. */ }
        if (!submitObserved && documentGuard.getDocumentGeneration() > startingDocumentGeneration) submitObserved = true;
      }
      if (!submitObserved) {
        return this.observation(fields, false, 'unknown', 'none');
      }

      const deadline = Date.now() + this.timeoutMs;
      do {
        let state: WebsiteLoginOutcomeState;
        try {
          state = await this.inspect(target);
        } catch {
          if (Date.now() >= deadline) return this.observation(fields, true, 'timed_out', 'none');
          await new Promise(resolve => setTimeout(resolve, OUTCOME_POLL_MS));
          continue;
        }
        const reason = state.outcome_reason;
        if (state.mfa_required || reason === 'mfa_required') return this.observation(fields, true, 'mfa_required', 'mfa_required');
        if (state.signed_in) return this.observation(fields, true, 'accepted', 'none');
        if (reason !== 'none') return this.observation(fields, true, 'rejected', reason);

        const navigated = documentGuard.getDocumentGeneration() > startingDocumentGeneration;
        const currentUrl = this.currentUrl(target);
        // The metadata matchers take URL strings, never pre-parsed parts.
        const savedUrl = `${ savedSite.protocol }//${ savedSite.hostname }${ savedSite.port ? `:${ savedSite.port }` : '' }`;
        const allowedDestination = humanItem
          ? this.websiteLoginMetadata.matchesHumanLoginSite(savedUrl, currentUrl)
          : this.websiteLoginMetadata.matchesSite(savedUrl, currentUrl);
        if (navigated && allowedDestination && state.password_input_present === false) {
          return this.observation(fields, true, 'accepted', 'none', this.websiteLoginMetadata.originFrom(currentUrl) ?? undefined);
        }
        if (Date.now() >= deadline) return this.observation(fields, true, 'timed_out', 'none');
        await new Promise(resolve => setTimeout(resolve, OUTCOME_POLL_MS));
      } while (true);
    } catch {
      return this.observation(fields, submitObserved, 'unknown', 'none');
    } finally {
      await this.clearCapturedValues(target);
    }
  }

  private observation(
    fields: WebsiteLoginFilledFields,
    submitObserved: boolean,
    outcome: WebsiteLoginOutcome,
    reason: WebsiteLoginOutcomeReason,
    newOrigin?: string,
  ): WebsiteLoginFillObservation {
    return {
      fields: { username: fields.username, password: fields.password },
      submit_observed: submitObserved,
      authenticated: outcome === 'accepted',
      outcome,
      reason,
      visible_error: WebsiteLoginVisibleError.message(reason),
      ...(newOrigin ? { new_origin: newOrigin } : {}),
    };
  }

  private async submit(target: WebsiteLoginOutcomeTarget): Promise<boolean> {
    const result = await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: `
      (() => {
        const key = '__sullaVaultFillOutcomeState';
        const password = document.querySelector('input[data-sulla-credential-field="1"][type="password"]');
        const form = password && password.closest ? password.closest('form') : null;
        if (!form) {
          globalThis[key] = { submitObserved: false };
          return false;
        }
        const state = { submitObserved: false };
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
        const reason = (${ WebsiteLoginVisibleError.classifierSource() })();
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
          password_input_present: document.querySelector('input[type="password"]') !== null,
          outcome_reason: reason,
        };
      })()
    ` }], false);
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('inspection unavailable');
    const value = result as Record<string, unknown>;
    return {
      mfa_required: value.mfa_required === true,
      signed_in: value.signed_in === true,
      password_input_present: value.password_input_present !== false,
      outcome_reason: WebsiteLoginVisibleError.reason(value.outcome_reason),
    };
  }

  private currentUrl(target: WebsiteLoginOutcomeTarget): string {
    try { return target.getURL(); } catch { return ''; }
  }

  private async clearCapturedValues(target: WebsiteLoginOutcomeTarget): Promise<void> {
    try {
      await target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code: `
        (() => {
          try { delete globalThis.__sullaVaultFillOutcomeState; } catch {}
          return true;
        })()
      ` }], false);
    } catch { /* A full navigation already destroyed the isolated-world values. */ }
  }
}
