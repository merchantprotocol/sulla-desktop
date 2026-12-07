// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { PasswordInputPresence } from '@pkg/main/browserTabs/PasswordInputPresence';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { VAULT_FILL_WORLD_ID } from './IsolatedWorldLoginFiller';
import type { WebsiteLoginAttempt } from './WebsiteLoginDomFill';
import { WebsiteLoginSubmitScript } from './WebsiteLoginSubmitScript';
import { WebsiteLoginVisibleError, type WebsiteLoginOutcomeReason } from './WebsiteLoginVisibleError';

export type WebsiteLoginOutcome = 'accepted' | 'rejected' | 'mfa_required' | 'timed_out' | 'unknown';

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

const OUTCOME_TIMEOUT_MS = 5_000;
const OUTCOME_POLL_MS = 100;

/** Submits the specific filled form and uses only fixed, same-origin outcome evidence. */
export class WebsiteLoginFillOutcomeObserver {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly worldId: number = VAULT_FILL_WORLD_ID,
    private readonly timeoutMs: number = OUTCOME_TIMEOUT_MS,
  ) {}

  async observe(
    target: WebsiteLoginOutcomeTarget,
    documentGuard: CredentialFilledDocumentGuard,
    filledOrigin: string,
    fields: WebsiteLoginFilledFields,
    submitRequested: boolean,
    startingDocumentGeneration: number,
    signal: AbortSignal,
    attempt: WebsiteLoginAttempt,
  ): Promise<WebsiteLoginFillObservation> {
    const unknown = () => this.observation(fields, false, 'unknown');
    if (!submitRequested) return unknown();
    const startingEpoch = documentGuard.getFillEpoch();
    const cancelled = () => signal.aborted || Date.now() >= attempt.deadline || documentGuard.getFillEpoch() !== startingEpoch;
    const timedOut = (submitted: boolean) => this.observation(fields, submitted, 'timed_out');
    let submitObserved = false;
    try {
      if (cancelled()) return timedOut(false);
      if (!fields.username || !fields.password) return unknown();
      const atFilledOrigin = () => this.websiteLoginMetadata.concreteOriginFrom(target.getURL()) === filledOrigin;
      if (documentGuard.getDocumentGeneration() !== startingDocumentGeneration || !atFilledOrigin()) {
        return this.observation(fields, false, 'unknown', 'submit_refused');
      }
      const submitted = await this.execute(target, WebsiteLoginSubmitScript.build(attempt, filledOrigin));
      submitObserved = submitted === 'observed';
      if (cancelled()) return timedOut(submitObserved);
      if (submitted === 'refused') return this.observation(fields, false, 'unknown', 'submit_refused');
      if (!submitObserved) return unknown();

      const deadline = Math.min(attempt.deadline, Date.now() + this.timeoutMs);
      do {
        if (cancelled()) return timedOut(true);
        const generation = documentGuard.getDocumentGeneration();
        if (!atFilledOrigin()) return this.observation(fields, true, 'unknown');
        const navigated = generation > startingDocumentGeneration;
        if (navigated && documentGuard.getCommittedOrigin() !== filledOrigin) return this.observation(fields, true, 'unknown');
        const state = await this.inspect(target, filledOrigin).catch(() => null);
        if (cancelled()) return timedOut(true);
        if (state && generation === documentGuard.getDocumentGeneration() && atFilledOrigin()) {
          if (state.reason === 'mfa_required') return this.observation(fields, true, 'mfa_required', state.reason);
          if (state.reason !== 'none') return this.observation(fields, true, 'rejected', state.reason);
          if (navigated && !state.passwordInputPresent) return this.observation(fields, true, 'accepted', 'none', filledOrigin);
        }
        if (Date.now() >= deadline) return timedOut(true);
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, Math.min(OUTCOME_POLL_MS, deadline - Date.now()));
          signal.addEventListener('abort', done, { once: true });
        });
      } while (true);
    } catch {
      return this.observation(fields, submitObserved, 'unknown');
    } finally {
      if (documentGuard.getDocumentGeneration() === startingDocumentGeneration) {
        // A delayed cleanup must not affect a later attempt in the same document.
        await this.execute(target, `delete globalThis[${ JSON.stringify(attempt.key) }]`).catch(() => undefined);
      }
    }
  }

  private observation(
    fields: WebsiteLoginFilledFields, submitObserved: boolean, outcome: WebsiteLoginOutcome,
    reason: WebsiteLoginOutcomeReason = 'none', newOrigin?: string,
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

  private async inspect(target: WebsiteLoginOutcomeTarget, origin: string): Promise<{ reason: WebsiteLoginOutcomeReason; passwordInputPresent: boolean } | null> {
    const result = await this.execute(target, `
      (() => {
        if (location.origin !== ${ JSON.stringify(origin) }) return null;
        const reason = (${ WebsiteLoginVisibleError.classifierSource() })();
        const mfa = document.querySelector('input[autocomplete="one-time-code"], input[name*="verification" i], input[name="otp" i]');
        return {
          outcome_reason: mfa && mfa.getClientRects().length ? 'mfa_required' : reason,
          password_input_present: document.readyState !== 'complete' || (${ PasswordInputPresence.source() })(),
        };
      })()
    `);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const value = result as Record<string, unknown>;
    return {
      reason: WebsiteLoginVisibleError.reason(value.outcome_reason),
      passwordInputPresent: value.password_input_present !== false,
    };
  }

  private execute(target: WebsiteLoginOutcomeTarget, code: string): Promise<unknown> {
    return target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code }], false);
  }
}
