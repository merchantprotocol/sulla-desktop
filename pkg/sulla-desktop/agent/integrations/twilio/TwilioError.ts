// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VaultBrokerError } from '../../../vault-broker';

const RETRY_AFTER_PATTERN = /^\d{1,15}$/;
const SID_SECRET_PAIR_PATTERN = /\b(?:AC|SK)[0-9a-fA-F]{32}:[^\s'"\\]+/g;
const BASIC_CREDENTIAL_PATTERN = /\b[Bb][Aa][Ss][Ii][Cc]\s+(?=[A-Za-z0-9+/=_-]*(?:[0-9+/=_-]|[a-z][A-Z]|[A-Z]{2}[a-z]))[A-Za-z0-9+/=_-]{12,}/g;
const BEARER_CREDENTIAL_PATTERN = /\b[Bb][Ee][Aa][Rr][Ee][Rr]\s+(?=[A-Za-z0-9._~+/=-]*(?:[0-9._~+/=-]|[a-z][A-Z]|[A-Z]{2}[a-z]))[A-Za-z0-9._~+/=-]{16,}/g;
const SECRET_KEY_PATTERN = /\bSK[0-9a-fA-F]{32}\b/g;
const HEX_TOKEN_PATTERN = /\b[0-9a-fA-F]{32}\b/g;

/** A Twilio failure with the HTTP status and optional Retry-After the caller should see. */
export class TwilioError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly retryAfter?: string,
    public readonly twilioCode?: number,
  ) {
    super(message);
    this.name = 'TwilioError';
  }

  static safeRetryAfter(value: unknown): string | undefined {
    if (typeof value !== 'string' || !RETRY_AFTER_PATTERN.test(value)) return undefined;
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) && seconds > 0 ? String(seconds) : undefined;
  }

  static sanitizeMessage(message: string): string {
    const cleaned = message
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(SID_SECRET_PAIR_PATTERN, '[REDACTED]')
      .replace(BASIC_CREDENTIAL_PATTERN, 'Basic [REDACTED]')
      .replace(BEARER_CREDENTIAL_PATTERN, 'Bearer [REDACTED]')
      .replace(SECRET_KEY_PATTERN, '[REDACTED]')
      .replace(HEX_TOKEN_PATTERN, '[REDACTED]')
      .trim();
    return cleaned.length > 300 ? `${ cleaned.slice(0, 300) }…` : cleaned;
  }

  static fromFailure(error: unknown): TwilioError {
    if (error instanceof TwilioError) return error;
    const errorCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;
    if (errorCode === 'approval_denied' || errorCode === 'approval_rejected') {
      return new TwilioError(403, 'Twilio request was denied by the user. Nothing was sent.');
    }
    if (errorCode === 'approval_expired' || errorCode === 'approval_not_pending') {
      return new TwilioError(403, 'Twilio approval request expired before confirmation. Nothing was sent.');
    }
    if (errorCode === 'approval_unavailable') {
      return new TwilioError(403, 'Twilio approval is currently unavailable. Nothing was sent.');
    }
    if (error instanceof VaultBrokerError) {
      if (error.status === 429) {
        return new TwilioError(429, 'Twilio is rate limiting requests. Retry later.', TwilioError.safeRetryAfter(error.retryAfter));
      }
      if (error.code === 'request_too_large' || error.code === 'response_too_large' || error.status === 413) {
        const fallback = error.code === 'response_too_large'
          ? 'Twilio response payload exceeds the maximum allowed size.'
          : 'Twilio request payload exceeds the maximum allowed size.';
        const cleaned = TwilioError.sanitizeMessage(error.message);
        return new TwilioError(413, cleaned || fallback);
      }
      if (error.code === 'credential_field_missing') {
        return new TwilioError(404, 'Twilio is not connected for this account. Configure it in Integrations.');
      }
      if (error.code === 'vault_locked') {
        return new TwilioError(423, 'Unlock the Vault to use Twilio.');
      }
      if (error.code === 'invalid_operation' && error.status === 400) {
        return new TwilioError(400, TwilioError.sanitizeMessage(error.message));
      }
      if (error.code === 'invalid_operation' && error.status === 409) {
        return new TwilioError(409, 'Twilio settings changed. Start a new request.');
      }
      if (error.code === 'twilio_write_outcome_unknown') {
        return new TwilioError(502, TwilioError.sanitizeMessage(error.message));
      }
      if (error.code === 'policy_denied') {
        const message = TwilioError.sanitizeMessage(error.message);
        return new TwilioError(403, message || 'Twilio authorization was denied, expired, or the connection changed. Nothing further was sent.');
      }
      if (error.code === 'invalid_caller_identity' || error.code === 'destination_denied') {
        const message = TwilioError.sanitizeMessage(error.message);
        return new TwilioError(403, message || 'Twilio request was denied by Vault authorization policy.');
      }
      if (error.code === 'upstream_timeout') {
        return new TwilioError(504, 'Twilio request timed out before a response arrived. Check whether a write succeeded before retrying.');
      }
      if (error.code === 'upstream_unavailable') {
        return new TwilioError(502, 'Twilio did not return a response. Check whether a write succeeded before retrying.');
      }
      if (error.code === 'invalid_upstream_response') {
        const cleaned = TwilioError.sanitizeMessage(error.message);
        return new TwilioError(502, cleaned || 'Twilio returned an invalid upstream response.');
      }
      if (error.status === 400) {
        return new TwilioError(400, TwilioError.sanitizeMessage(error.message));
      }
    }
    if (errorCode === 'request_too_large' || errorCode === 'response_too_large') {
      const rawMessage = error instanceof Error ? TwilioError.sanitizeMessage(error.message) : '';
      const fallback = errorCode === 'response_too_large'
        ? 'Twilio response payload exceeds the maximum allowed size.'
        : 'Twilio request payload exceeds the maximum allowed size.';
      return new TwilioError(413, rawMessage || fallback);
    }
    return new TwilioError(503, 'The local Twilio connection is unavailable. Check Vault and try again.');
  }
}
