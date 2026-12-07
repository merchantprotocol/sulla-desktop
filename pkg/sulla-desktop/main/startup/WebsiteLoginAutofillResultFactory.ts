// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WebsiteLoginVisibleError } from './WebsiteLoginVisibleError';
import { createHash } from 'node:crypto';

import Logging from '@pkg/utils/logging';
import { WebsiteLoginMetadata } from '../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import type { WebsiteLoginFillObservation, WebsiteLoginFilledFields } from './WebsiteLoginFillOutcomeObserver';

export interface WebsiteLoginAutofillResult {
  allowed: boolean;
  filled: boolean;
  accountNameSafe: boolean;
  fields: WebsiteLoginFilledFields;
  submit_observed: boolean;
  authenticated: boolean;
  outcome: WebsiteLoginFillObservation['outcome'];
  outcome_reason: WebsiteLoginFillObservation['reason'];
  visible_error: string;
  new_origin?: string;
  siteMatchFailureReason?: string;
  itemId?: string;
  reason?: 'policy_denied' | 'missing_url' | 'origin_mismatch' | 'metadata_unavailable' | 'vault_locked' | 'tab_unavailable' | 'fill_failed' | 'origin_changed' | 'fill_in_progress' | 'invalid_request' | 'unavailable' | 'page_scripted' | 'approval_required' | 'screen_recording_active';
}

/** Keeps the handler's response boundary explicit and free of raw page data. */
export class WebsiteLoginAutofillResultFactory {
  constructor(
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly logger = Logging.sulla,
  ) {}

  unknownObservation(fields: WebsiteLoginFilledFields): WebsiteLoginFillObservation {
    return {
      fields: { username: fields.username, password: fields.password },
      submit_observed: false,
      authenticated: false,
      outcome: 'unknown',
      reason: 'none',
      visible_error: 'No visible error.',
    };
  }

  timedOutObservation(): WebsiteLoginFillObservation {
    return { ...this.unknownObservation({ username: false, password: false }), outcome: 'timed_out' };
  }

  finish(
    accountId: string,
    allowed: boolean,
    filled: boolean,
    accountNameSafe = false,
    reason?: WebsiteLoginAutofillResult['reason'],
    observation?: WebsiteLoginFillObservation,
    siteMismatch?: { siteMatchFailureReason?: string; itemId?: string },
  ): WebsiteLoginAutofillResult {
    if (accountId) {
      // Legacy account IDs can encode usernames; keep the audit reference opaque.
      const accountRef = createHash('sha256').update(accountId).digest('hex').slice(0, 12);
      this.logger.log(`[Vault] Autofill ${ filled ? 'succeeded' : 'failed' } for account ${ accountRef }`);
    }
    const fields = observation?.fields ?? { username: filled, password: filled };
    const outcome = observation?.outcome ?? 'unknown';
    const outcomeReason = WebsiteLoginVisibleError.reason(observation?.reason);
    return {
      allowed,
      filled,
      accountNameSafe,
      fields,
      submit_observed: observation?.submit_observed ?? false,
      authenticated: observation?.authenticated ?? false,
      outcome,
      outcome_reason: outcomeReason,
      visible_error: WebsiteLoginVisibleError.message(outcomeReason),
      ...(observation?.new_origin ? { new_origin: observation.new_origin } : {}),
      ...(siteMismatch?.siteMatchFailureReason ? { siteMatchFailureReason: siteMismatch.siteMatchFailureReason } : {}),
      ...(siteMismatch?.itemId ? { itemId: siteMismatch.itemId } : {}),
      ...(reason ? { reason } : {}),
    };
  }

  siteMismatchDetails(
    savedSites: readonly string[],
    tabUrl: unknown,
    humanLogin: boolean,
    accountId: string,
  ): { siteMatchFailureReason: string; itemId?: string } {
    const failures = savedSites.map(site => this.websiteLoginMetadata.siteMatchFailureReason(site, tabUrl, humanLogin));
    const siteMatchFailureReason = failures.find(value => value && value !== 'different host') ?? failures.find(Boolean) ?? 'different host';
    const itemId = humanLogin ? this.websiteLoginMetadata.humanItemIdFromAccountId(accountId) ?? undefined : undefined;
    return { siteMatchFailureReason, ...(itemId ? { itemId } : {}) };
  }

  fieldsFromExecution(value: unknown): WebsiteLoginFilledFields {
    if (value === true) return { username: true, password: true };
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { username: false, password: false };
    const fields = (value as Record<string, unknown>).fields;
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { username: false, password: false };
    const record = fields as Record<string, unknown>;
    return { username: record.username === true, password: record.password === true };
  }
}
