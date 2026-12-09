// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WebContents } from 'electron';

import { WebsiteLoginOutcomeContextStore, type WebsiteLoginOutcomeContext } from './WebsiteLoginOutcomeContextStore';
import { PasswordInputPresence } from '@pkg/main/browserTabs/PasswordInputPresence';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { VAULT_FILL_WORLD_ID } from './IsolatedWorldLoginFiller';
import { WebsiteLoginVisibleError, type WebsiteLoginOutcomeReason } from './WebsiteLoginVisibleError';

export type WebsiteLoginOutcome = 'accepted' | 'rejected' | 'mfa_required' | 'timed_out' | 'unknown';

export interface WebsiteLoginFilledFields {
  username: boolean;
  password: boolean;
}

export interface WebsiteLoginFillObservation {
  fields: WebsiteLoginFilledFields;
  authenticated: boolean;
  outcome: WebsiteLoginOutcome;
  reason: WebsiteLoginOutcomeReason;
  visible_error: string;
  new_origin?: string;
}

type WebsiteLoginOutcomeTarget = Pick<WebContents, 'getURL' | 'executeJavaScriptInIsolatedWorld'>;

interface WebsiteLoginPageOutcome {
  reason: WebsiteLoginOutcomeReason;
  passwordInputPresent: boolean;
  visibleError: string;
}

const OUTCOME_TIMEOUT_MS = 5_000;
const OUTCOME_POLL_MS = 100;

/** Reads same-origin sign-in evidence and visible error text from the filled page. */
export class WebsiteLoginFillOutcomeObserver {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly worldId: number = VAULT_FILL_WORLD_ID,
    private readonly timeoutMs: number = OUTCOME_TIMEOUT_MS,
  ) {}

  async read(
    target: WebsiteLoginOutcomeTarget,
    contextStore: WebsiteLoginOutcomeContextStore,
    context: WebsiteLoginOutcomeContext,
  ): Promise<WebsiteLoginFillObservation> {
    return contextStore.coalesceLoginOutcomeRead(() => this.readWithinDeadline(target, contextStore, context));
  }

  private readWithinDeadline(
    target: WebsiteLoginOutcomeTarget,
    contextStore: WebsiteLoginOutcomeContextStore,
    context: WebsiteLoginOutcomeContext,
  ): { result: Promise<WebsiteLoginFillObservation>; settled: Promise<void> } {
    let pendingProbe: Promise<unknown> | undefined;
    const result = this.observe(target, contextStore, context, probe => { pendingProbe = probe });
    const settlePendingProbe = async(): Promise<void> => {
      if (pendingProbe) await pendingProbe.then(() => undefined, () => undefined);
    };
    const settled = result.then(settlePendingProbe, settlePendingProbe);
    return { result, settled };
  }

  private async observe(
    target: WebsiteLoginOutcomeTarget,
    contextStore: WebsiteLoginOutcomeContextStore,
    context: WebsiteLoginOutcomeContext,
    onProbe: (probe: Promise<unknown>) => void,
  ): Promise<WebsiteLoginFillObservation> {
    const fields = context.fields;
    const unknown = () => this.observation(fields, 'unknown');
    const filledOrigin = this.websiteLoginMetadata.concreteOriginFrom(context.origin);
    if (!filledOrigin || filledOrigin !== context.origin || !fields.username || !fields.password) return unknown();

    const stillCurrent = (): boolean => {
      try {
        const generation = contextStore.getDocumentGeneration();
        return contextStore.getFillEpoch() === context.fillEpoch &&
          generation >= context.documentGeneration &&
          this.websiteLoginMetadata.concreteOriginFrom(target.getURL()) === filledOrigin &&
          (generation === context.documentGeneration || contextStore.getCommittedOrigin() === filledOrigin);
      } catch {
        return false;
      }
    };

    if (!stillCurrent()) return unknown();
    const deadline = Date.now() + this.timeoutMs;
    do {
      if (!stillCurrent()) return unknown();
      const generation = contextStore.getDocumentGeneration();
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this.observation(fields, 'timed_out');

      const probe = this.inspect(target, filledOrigin).catch(() => null);
      onProbe(probe);
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        probe.then(state => ({ kind: 'probe' as const, state })),
        new Promise<{ kind: 'timeout' }>(resolve => {
          timeout = setTimeout(() => resolve({ kind: 'timeout' }), remaining);
        }),
      ]);
      if (timeout) clearTimeout(timeout);
      if (result.kind === 'timeout' || Date.now() >= deadline) return this.observation(fields, 'timed_out');
      const state = result.state;
      // Never use a page observation that raced a navigation or a later fill.
      if (!state || generation !== contextStore.getDocumentGeneration() || !stillCurrent()) return unknown();

      const navigated = generation > context.documentGeneration;
      if (state.reason === 'mfa_required') return this.observation(fields, 'mfa_required', state.reason, undefined, state.visibleError);
      if (state.reason !== 'none') return this.observation(fields, 'rejected', state.reason, undefined, state.visibleError);
      if (navigated && contextStore.getCommittedOrigin() === filledOrigin && !state.passwordInputPresent) {
        return this.observation(fields, 'accepted', 'none', filledOrigin, state.visibleError);
      }
      if (Date.now() >= deadline) return this.observation(fields, 'timed_out');
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(OUTCOME_POLL_MS, deadline - Date.now())));
    } while (true);
  }

  private observation(
    fields: WebsiteLoginFilledFields,
    outcome: WebsiteLoginOutcome,
    reason: WebsiteLoginOutcomeReason = 'none',
    newOrigin?: string,
    visibleError = '',
  ): WebsiteLoginFillObservation {
    return {
      fields: { username: fields.username, password: fields.password },
      authenticated: outcome === 'accepted',
      outcome,
      reason,
      visible_error: visibleError,
      ...(newOrigin ? { new_origin: newOrigin } : {}),
    };
  }

  private async inspect(target: WebsiteLoginOutcomeTarget, origin: string): Promise<WebsiteLoginPageOutcome | null> {
    const result = await this.execute(target, `
      (() => {
        if (location.origin !== ${ JSON.stringify(origin) }) return null;
        const pageError = (${ WebsiteLoginVisibleError.classifierSource() })();
        const mfa = document.querySelector('input[autocomplete="one-time-code"], input[name*="verification" i], input[name="otp" i]');
        return {
          outcome_reason: mfa && mfa.getClientRects().length ? 'mfa_required' : pageError.reason,
          visible_error: pageError.visibleError,
          password_input_present: document.readyState !== 'complete' || (${ PasswordInputPresence.source() })(),
        };
      })()
    `);
    if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
    const value = result as Record<string, unknown>;
    return {
      reason: WebsiteLoginVisibleError.reason(value.outcome_reason),
      passwordInputPresent: value.password_input_present !== false,
      visibleError: typeof value.visible_error === 'string' ? value.visible_error : '',
    };
  }

  private execute(target: WebsiteLoginOutcomeTarget, code: string): Promise<unknown> {
    return target.executeJavaScriptInIsolatedWorld(this.worldId, [{ code }], false);
  }
}
