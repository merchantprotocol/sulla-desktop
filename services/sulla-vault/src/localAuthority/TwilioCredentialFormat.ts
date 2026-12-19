// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalVaultError } from './LocalVaultError.js';

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const ACCOUNT_SID_PATTERN = /^AC[0-9a-fA-F]{32}$/;
const API_KEY_SID_PATTERN = /^SK[0-9a-fA-F]{32}$/;
const API_KEY_SECRET_PATTERN = /^[A-Za-z0-9]{16,128}$/;
const AUTH_TOKEN_PATTERN = /^[0-9a-fA-F]{32}$/;
const PHONE_NUMBER_PATTERN = /^\+[1-9]\d{6,14}$/;
const REGION_PATTERN = /^[a-z]{2}\d$/;
const MAX_ALLOWED_CALLERS = 25;

export type TwilioAuthMode = 'api_key' | 'auth_token';

export interface TwilioResolvedAuth {
  readonly accountSid:       string;
  readonly username:         string;
  readonly secret:           string;
  readonly authMode:         TwilioAuthMode;
  readonly redactionSecrets: string[];
}

/**
 * Validates Twilio credential formats, resolves preferred Basic Auth material
 * (API key preferred over Auth Token), and validates Desktop import payloads.
 * Error messages never echo credential values.
 */
export class TwilioCredentialFormat {
  isAccountId(value: unknown): value is string {
    return typeof value === 'string' && ACCOUNT_ID_PATTERN.test(value);
  }

  isAccountSid(value: unknown): value is string {
    return typeof value === 'string' && ACCOUNT_SID_PATTERN.test(value);
  }

  isApiKeySid(value: unknown): value is string {
    return typeof value === 'string' && API_KEY_SID_PATTERN.test(value);
  }

  isApiKeySecret(value: unknown): value is string {
    return typeof value === 'string' && API_KEY_SECRET_PATTERN.test(value);
  }

  isAuthToken(value: unknown): value is string {
    return typeof value === 'string' && AUTH_TOKEN_PATTERN.test(value);
  }

  isPhoneNumber(value: unknown): value is string {
    return typeof value === 'string' && PHONE_NUMBER_PATTERN.test(value);
  }

  normalizePhoneNumber(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return this.isPhoneNumber(trimmed) ? trimmed : undefined;
  }

  parseAllowedCallers(value: unknown): string[] | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed.length === 0) return [];
    const seen = new Set<string>();
    const parsed: string[] = [];
    for (const segment of trimmed.split(',')) {
      const entry = segment.trim();
      if (!entry || !this.isPhoneNumber(entry)) return null;
      if (!seen.has(entry)) {
        seen.add(entry);
        parsed.push(entry);
        if (parsed.length > MAX_ALLOWED_CALLERS) return null;
      }
    }
    return parsed;
  }

  normalizeAllowedCallers(value: unknown): string | undefined {
    const parsed = this.parseAllowedCallers(value);
    if (!parsed || parsed.length === 0) return undefined;
    return parsed.join(',');
  }

  isAllowedCallersList(value: unknown): boolean {
    return this.parseAllowedCallers(value) !== null;
  }

  isRegion(value: unknown): value is string {
    return typeof value === 'string' && REGION_PATTERN.test(value);
  }

  basicAuthHeader(username: string, secret: string): string {
    return `Basic ${ Buffer.from(`${ username }:${ secret }`, 'utf8').toString('base64') }`;
  }

  /**
   * Resolves validated Basic Auth credentials from decrypted Twilio integration properties.
   * Prefers API key (api_key_sid + api_key_secret) over auth_token (account_sid + auth_token).
   * Validates any configured Twilio region against `[a-z]{2}\d` fail-closed.
   */
  resolveAuth(properties: Record<string, unknown>, accountId: string): TwilioResolvedAuth {
    const rawRegion = properties.region;
    if (rawRegion !== undefined) {
      if (typeof rawRegion !== 'string' || (rawRegion.trim() !== '' && !this.isRegion(rawRegion))) {
        throw new LocalVaultError(
          'invalid_operation',
          400,
          'Twilio account region is invalid; expected two lowercase letters and a digit such as us1 or ie1.',
        );
      }
    }

    const rawStatus = properties.connection_status;
    if (typeof rawStatus === 'string' && rawStatus.trim() !== '' && !['connected', 'true'].includes(rawStatus.trim().toLowerCase())) {
      throw new LocalVaultError('credential_field_missing', 404, `Twilio account '${ accountId }' is not connected`);
    }

    const accountSid = properties.account_sid;
    if (!this.isAccountSid(accountSid)) {
      throw new LocalVaultError('credential_field_missing', 404, `Twilio account '${ accountId }' is missing a valid account_sid.`);
    }

    const apiKeySid = properties.api_key_sid;
    const apiKeySecret = properties.api_key_secret;
    const authToken = properties.auth_token;

    if (this.isApiKeySid(apiKeySid) && this.isApiKeySecret(apiKeySecret)) {
      const redactionSecrets: string[] = [apiKeySecret, `${ apiKeySid }:${ apiKeySecret }`];
      if (typeof authToken === 'string' && authToken.length > 0) {
        redactionSecrets.push(authToken, `${ accountSid }:${ authToken }`);
      }
      return {
        accountSid,
        username: apiKeySid,
        secret: apiKeySecret,
        authMode: 'api_key',
        redactionSecrets,
      };
    }

    if (this.isAuthToken(authToken)) {
      const redactionSecrets: string[] = [authToken, `${ accountSid }:${ authToken }`];
      if (typeof apiKeySecret === 'string' && apiKeySecret.length > 0) {
        redactionSecrets.push(apiKeySecret);
        if (typeof apiKeySid === 'string' && apiKeySid.length > 0) {
          redactionSecrets.push(`${ apiKeySid }:${ apiKeySecret }`);
        }
      }
      return {
        accountSid,
        username: accountSid,
        secret: authToken,
        authMode: 'auth_token',
        redactionSecrets,
      };
    }

    throw new LocalVaultError(
      'credential_field_missing',
      404,
      `Twilio account '${ accountId }' has missing or invalid credentials.`,
    );
  }

  /**
   * Validates Twilio fields supplied during Desktop integration account import.
   * Never echoes field values in error messages.
   */
  validateImportValues(
    incoming: Record<string, string>,
    existing: Record<string, unknown> = {},
    requireCredentials = true,
  ): void {
    const checkOptionalField = (
      field: string,
      validator: (value: unknown) => boolean,
      description: string,
    ): void => {
      if (!(field in incoming)) return;
      const value = incoming[field];
      if (value === '') return;
      if (!validator(value)) {
        throw new LocalVaultError('invalid_operation', 400, `Twilio ${ field } is invalid (${ description }).`);
      }
    };

    checkOptionalField('account_sid', value => this.isAccountSid(value), 'must match AC followed by 32 hex characters');
    checkOptionalField('api_key_sid', value => this.isApiKeySid(value), 'must match SK followed by 32 hex characters');
    checkOptionalField('api_key_secret', value => this.isApiKeySecret(value), 'must be 16-128 alphanumeric characters');
    checkOptionalField('auth_token', value => this.isAuthToken(value), 'must be 32 hex characters');
    checkOptionalField('default_from_number', value => this.isPhoneNumber(value), 'must be E.164 format (+ followed by 7-15 digits)');
    checkOptionalField(
      'voice_allowed_callers',
      value => this.isAllowedCallersList(value),
      'must be an E.164 phone number or comma-separated list of up to 25 E.164 phone numbers',
    );
    checkOptionalField(
      'voice_forward_to',
      value => typeof value === 'string' && (value.trim() === '' || this.isPhoneNumber(value.trim())),
      'must be E.164 format (+ followed by 7-15 digits)',
    );
    checkOptionalField('region', value => this.isRegion(value), 'must match two lowercase letters and a digit such as us1');

    const merged: Record<string, unknown> = { ...existing, ...incoming };
    const hasApiKeySid = typeof merged.api_key_sid === 'string' && merged.api_key_sid.length > 0;
    const hasApiKeySecret = typeof merged.api_key_secret === 'string' && merged.api_key_secret.length > 0;
    if (hasApiKeySid !== hasApiKeySecret) {
      throw new LocalVaultError(
        'invalid_operation',
        400,
        'Twilio API key configuration requires both api_key_sid and api_key_secret.',
      );
    }

    if (!requireCredentials) return;

    if (!this.isAccountSid(merged.account_sid)) {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio account requires a valid account_sid.');
    }
    const validApiKey = this.isApiKeySid(merged.api_key_sid) && this.isApiKeySecret(merged.api_key_secret);
    const validAuthToken = this.isAuthToken(merged.auth_token);
    if (!validApiKey && !validAuthToken) {
      throw new LocalVaultError(
        'invalid_operation',
        400,
        'Twilio account requires either an API key pair (api_key_sid and api_key_secret) or an auth_token.',
      );
    }
  }

  /**
   * Normalizes validated Twilio voice config fields for clean Vault persistence:
   * trims whitespace, deduplicates allowed callers preserving insertion order,
   * and clears whitespace-only values to empty string.
   */
  normalizeImportValues(incoming: Record<string, string>): Record<string, string> {
    const normalized: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, incoming);
    if (Object.prototype.hasOwnProperty.call(normalized, 'voice_allowed_callers')) {
      normalized.voice_allowed_callers = this.normalizeAllowedCallers(normalized.voice_allowed_callers) ?? '';
    }
    if (Object.prototype.hasOwnProperty.call(normalized, 'voice_forward_to')) {
      normalized.voice_forward_to = this.normalizePhoneNumber(normalized.voice_forward_to) ?? '';
    }
    return normalized;
  }
}
