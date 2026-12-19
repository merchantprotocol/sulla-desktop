// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest, VaultApprovalContext } from '../contracts.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { CREDENTIAL_PROPERTY_PATTERN, MAX_CREDENTIAL_BYTES, MAX_REDACTION_SECRETS } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';

const CONTROL_CHAR_PATTERN = /[\r\n\x00-\x1f\x7f]+/g;
const SENSITIVE_KEY_PATTERN = /(?:secret|token|password|passwd|auth|key|signature|credential|cookie|bearer|session)/i;
const MAX_PATH_LENGTH = 512;
const MAX_QUERY_LENGTH = 512;
const MAX_SUMMARY_LENGTH = 240;
const MAX_ITEM_NAME_LENGTH = 120;
const MAX_CHANGE_VALUE_LENGTH = 160;
const MAX_CHANGES = 12;

const TWILIO_DISPLAY_FIELD_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  to:                  'to',
  from:                'from',
  status:              'status',
  phonenumber:         'phoneNumber',
  phone_number:        'phoneNumber',
  friendlyname:        'friendlyName',
  friendly_name:       'friendlyName',
  recordingsid:        'recordingSid',
  recording_sid:       'recordingSid',
  messagingservicesid: 'messagingServiceSid',
  messaging_service_sid: 'messagingServiceSid',
  areacode:            'areaCode',
  area_code:           'areaCode',
  countrycode:         'countryCode',
  country_code:        'countryCode',
  direction:           'direction',
  channel:             'channel',
  callsid:             'callSid',
  call_sid:            'callSid',
  messagesid:          'messageSid',
  message_sid:         'messageSid',
});

const TWILIO_PATH_RECORDING_PATTERN = /\/Recordings\/(RE[0-9a-fA-F]{32})(?:\.(?:json|mp3|wav))?$/i;
const TWILIO_PATH_CALL_PATTERN = /\/Calls\/(CA[0-9a-fA-F]{32})(?:\.json)?$/i;
const TWILIO_PATH_MESSAGE_PATTERN = /\/Messages\/((?:SM|MM)[0-9a-fA-F]{32})(?:\.json)?$/i;
const TWILIO_PATH_NUMBER_PATTERN = /\/IncomingPhoneNumbers\/(PN[0-9a-fA-F]{32})(?:\.json)?$/i;

export interface TwilioApprovalContextInput {
  readonly input:            BrokerExecuteRequest;
  readonly accountId:        string;
  readonly url:              URL;
  readonly method:           string;
  readonly body:             unknown;
  readonly redactionSecrets: readonly string[];
}

export interface BrokerApprovalContextInput {
  readonly input:                  BrokerExecuteRequest;
  readonly target:                 URL;
  readonly item:                   ItemRow;
  readonly plaintext:              VaultItemPlaintext;
  readonly cachedCredentialValues?: Record<string, string>;
}

/**
 * Builds safe, zero-secret `VaultApprovalContext` display payloads for HTTP 428
 * `approval_required` responses across Twilio and generic Vault broker requests.
 */
export class VaultApprovalContextBuilder {
  forTwilio(params: TwilioApprovalContextInput): VaultApprovalContext {
    const { input, accountId, url, method, body, redactionSecrets } = params;
    const secrets = this.boundedSecrets(redactionSecrets);
    const action = input.twilio?.action ?? 'raw_request';
    const path = this.sanitizeText(url.pathname, secrets, MAX_PATH_LENGTH);
    const query = this.redactQuery(url.searchParams, secrets);
    const changes = this.extractTwilioChanges(url, body, secrets);
    const summary = this.sanitizeText(
      `Twilio ${ action } (${ method } ${ url.hostname }${ path }) on account ${ accountId }`,
      secrets,
      MAX_SUMMARY_LENGTH,
    );

    return {
      integrationId:    'twilio',
      accountId,
      host:             url.hostname,
      method,
      path,
      query,
      requesterAgentId: input.claims.agent_id,
      jobId:            this.optionalIdentifier(input.claims.job_id),
      threadId:         this.optionalIdentifier(input.claims.thread_id),
      action,
      summary,
      changes,
      ...(input.twilio?.confirm === true ? { options: { confirm: true } } : {}),
    };
  }

  forBrokerRequest(params: BrokerApprovalContextInput): VaultApprovalContext {
    const { input, target, item, plaintext, cachedCredentialValues } = params;
    const secrets = this.collectBrokerSecrets(plaintext, cachedCredentialValues);
    const isItemHttp = input.operation === 'item.http';
    const method = input.method.toUpperCase();
    const path = this.sanitizeText(target.pathname, secrets, MAX_PATH_LENGTH);
    const query = this.redactQuery(target.searchParams, secrets);
    const integrationId = !isItemHttp
      ? (input.ref.integrationId ?? plaintext.integration?.integrationId)
      : undefined;
    const accountId = !isItemHttp
      ? (input.ref.accountId ?? plaintext.integration?.accountId ?? 'default')
      : undefined;
    const itemId = isItemHttp ? (input.ref.itemId ?? item.id) : undefined;
    const rawName = typeof plaintext.name === 'string' && plaintext.name.trim().length > 0
      ? plaintext.name.trim()
      : undefined;
    const itemName = rawName ? this.sanitizeText(rawName, secrets, MAX_ITEM_NAME_LENGTH) : undefined;
    const summaryRaw = isItemHttp
      ? `Use vault item "${ itemName ?? 'Vault item' }" for ${ method } ${ target.hostname }${ path }`
      : `Use ${ integrationId ?? 'integration' } (${ accountId ?? 'default' }) for ${ method } ${ target.hostname }${ path }`;
    const summary = this.sanitizeText(summaryRaw, secrets, MAX_SUMMARY_LENGTH);

    return {
      ...(integrationId ? { integrationId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(itemId ? { itemId } : {}),
      ...(itemName ? { itemName } : {}),
      host:             target.hostname,
      method,
      path,
      query,
      requesterAgentId: input.claims.agent_id,
      jobId:            this.optionalIdentifier(input.claims.job_id),
      threadId:         this.optionalIdentifier(input.claims.thread_id),
      action:           input.operation,
      summary,
      changes:          {},
    };
  }

  private extractTwilioChanges(url: URL, body: unknown, secrets: string[]): Record<string, string> {
    const changes: Record<string, string> = {};
    const addChange = (canonicalKey: string, rawValue: unknown): void => {
      if (Object.keys(changes).length >= MAX_CHANGES || canonicalKey in changes) return;
      const formatted = this.formatDisplayValue(rawValue, secrets);
      if (formatted !== undefined) {
        changes[canonicalKey] = formatted;
      }
    };

    if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
      for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) continue;
        const canonicalKey = TWILIO_DISPLAY_FIELD_ALIASES[key.toLowerCase()];
        if (canonicalKey) {
          addChange(canonicalKey, value);
        }
      }
    }

    for (const [key, value] of url.searchParams.entries()) {
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      const canonicalKey = TWILIO_DISPLAY_FIELD_ALIASES[key.toLowerCase()];
      if (canonicalKey) {
        addChange(canonicalKey, value);
      }
    }

    const recordingMatch = TWILIO_PATH_RECORDING_PATTERN.exec(url.pathname);
    if (recordingMatch) addChange('recordingSid', recordingMatch[1]);
    const callMatch = TWILIO_PATH_CALL_PATTERN.exec(url.pathname);
    if (callMatch) addChange('callSid', callMatch[1]);
    const messageMatch = TWILIO_PATH_MESSAGE_PATTERN.exec(url.pathname);
    if (messageMatch) addChange('messageSid', messageMatch[1]);
    const numberMatch = TWILIO_PATH_NUMBER_PATTERN.exec(url.pathname);
    if (numberMatch) addChange('incomingPhoneNumberSid', numberMatch[1]);

    return changes;
  }

  private formatDisplayValue(value: unknown, secrets: string[]): string | undefined {
    if (typeof value === 'string') {
      const cleaned = this.sanitizeText(value.trim(), secrets, MAX_CHANGE_VALUE_LENGTH);
      return cleaned.length > 0 ? cleaned : undefined;
    }
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (Array.isArray(value)) {
      const parts = value
        .filter((entry): entry is string | number | boolean =>
          typeof entry === 'string' || typeof entry === 'boolean' || (typeof entry === 'number' && Number.isFinite(entry)))
        .slice(0, 5)
        .map(entry => this.sanitizeText(String(entry).trim(), secrets, 48))
        .filter(Boolean);
      if (parts.length === 0) return undefined;
      return parts.join(', ').slice(0, MAX_CHANGE_VALUE_LENGTH);
    }
    return undefined;
  }

  private redactQuery(searchParams: URLSearchParams, secrets: string[]): string {
    const pairs: string[] = [];
    for (const [key, value] of searchParams.entries()) {
      const safeKey = this.sanitizeText(key, secrets, 128);
      const safeValue = CREDENTIAL_PROPERTY_PATTERN.test(key) || SENSITIVE_KEY_PATTERN.test(key)
        ? '[REDACTED]'
        : this.sanitizeText(value, secrets, 160);
      pairs.push(`${ safeKey }=${ safeValue }`);
    }
    return pairs.join('&').slice(0, MAX_QUERY_LENGTH);
  }

  private collectBrokerSecrets(
    plaintext: VaultItemPlaintext,
    cachedCredentialValues?: Record<string, string>,
  ): string[] {
    const raw: string[] = [];
    if (cachedCredentialValues) {
      for (const value of Object.values(cachedCredentialValues)) {
        if (typeof value === 'string' && value.length > 0) raw.push(value);
      }
    }
    if (typeof plaintext.password === 'string' && plaintext.password.length > 0) {
      raw.push(plaintext.password);
    }
    const properties = plaintext.integration?.properties ?? {};
    for (const [name, value] of Object.entries(properties)) {
      if ((CREDENTIAL_PROPERTY_PATTERN.test(name) || SENSITIVE_KEY_PATTERN.test(name)) &&
          typeof value === 'string' && value.length > 0) {
        raw.push(value);
      }
    }
    for (const field of plaintext.fields ?? []) {
      if (typeof field?.value === 'string' && field.value.length > 0) raw.push(field.value);
    }
    for (const field of plaintext.customFields ?? []) {
      if (typeof field?.value === 'string' && field.value.length > 0) raw.push(field.value);
    }
    return this.boundedSecrets(raw);
  }

  private boundedSecrets(candidates: readonly string[]): string[] {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const secret of candidates) {
      if (typeof secret !== 'string' || secret.length === 0 || seen.has(secret)) continue;
      if (Buffer.byteLength(secret, 'utf8') > MAX_CREDENTIAL_BYTES) continue;
      seen.add(secret);
      unique.push(secret);
      if (unique.length >= MAX_REDACTION_SECRETS) break;
    }
    return unique;
  }

  private sanitizeText(value: string, secrets: string[], maxLength: number): string {
    const stripped = value.replace(CONTROL_CHAR_PATTERN, ' ');
    let redacted = stripped;
    if (secrets.length > 0) {
      try {
        redacted = BrokerCredentialFields.redactText(stripped, secrets);
      } catch {
        for (const secret of secrets) {
          redacted = redacted.split(secret).join('[REDACTED]');
        }
      }
    }
    return redacted.slice(0, maxLength);
  }

  private optionalIdentifier(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
}
