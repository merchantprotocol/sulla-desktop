// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as sleep } from 'node:timers/promises';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../contracts.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { BROKER_IDENTIFIER_PATTERN } from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { TwilioAccountMetadata } from './TwilioAccountMetadata.js';
import { TwilioCredentialFormat, type TwilioResolvedAuth } from './TwilioCredentialFormat.js';
import { TwilioFormEncoder } from './TwilioFormEncoder.js';
import { TwilioRetryPolicy } from './TwilioRetryPolicy.js';

const TWILIO_HOSTS: readonly string[] = Object.freeze([
  'api.twilio.com',
  'messaging.twilio.com',
  'voice.twilio.com',
  'trusthub.twilio.com',
  'lookups.twilio.com',
]);
const TWILIO_ORIGINS: readonly string[] = Object.freeze(TWILIO_HOSTS.map(host => `https://${ host }`));
const ALLOWED_METHODS: readonly string[] = Object.freeze(['GET', 'POST', 'PUT', 'DELETE']);
const REQUEST_FIELDS: readonly string[] = Object.freeze([
  'claims', 'operation', 'ref', 'url', 'method', 'headers', 'body',
  'bodyEncoding', 'injections', 'approvalId', 'twilio', 'responseType',
]);
const TWILIO_FIELDS: readonly string[] = Object.freeze(['action', 'confirm', 'deadlineAt']);
const REF_FIELDS: readonly string[] = Object.freeze(['integrationId', 'accountId']);
const ACTION_PATTERN = /^[a-z_]{1,64}$/;
const MAX_URL_LENGTH = 8_192;
const FORBIDDEN_ENCODED_PATTERN = /%2f|%5c|%2e|%00/i;

// Canonical Twilio REST API paths only. Encoded separators, dot segments,
// duplicate slashes, matrix params, and fragments cannot reach upstream.
const API_TWILIO_PATH = /^\/2010-04-01\/Accounts(?:\.json|\/AC[0-9a-fA-F]{32}(?:\.json|(?:\/[A-Za-z0-9._~-]+)*\.json))$/;
const VERSIONED_TWILIO_PATH = /^\/v[12](?:\/[A-Za-z0-9._~-]+)+$/;
const LOOKUPS_PHONE_PATH = /^\/v2\/PhoneNumbers\/(?:\+|%2[Bb])[1-9]\d{6,14}$/;

const BUY_NUMBER_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers(?:\/(?:Local|TollFree|Mobile))?\.json$/i;
const SUBACCOUNT_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\.json$/i;
const NUMBER_INSTANCE_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers\/PN[0-9a-fA-F]{32}\.json$/i;

interface ResolvedTwilioCredential extends TwilioResolvedAuth {
  readonly item: ItemRow;
}

/**
 * The only Vault egress for saved Twilio credentials. Enforces strict host/path pinning,
 * Vault-authoritative confirm: true gates, AgentPolicyGate checks, HTTP Basic Auth injection,
 * at-most-once write semantics, strict response header allowlisting, and response redaction.
 */
export class TwilioAuthority {
  private readonly retryPolicy: TwilioRetryPolicy;
  private readonly credentialFormat = new TwilioCredentialFormat();
  private readonly formEncoder = new TwilioFormEncoder();
  private readonly accountMetadata = new TwilioAccountMetadata(this.credentialFormat);

  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) => sleep(ms, undefined, { signal }),
    private readonly now: () => number = Date.now,
  ) {
    this.retryPolicy = new TwilioRetryPolicy(this.now);
  }

  async execute(input: BrokerExecuteRequest, signal?: AbortSignal): Promise<BrokerExecuteResponse> {
    const accountId = this.validateEnvelope(input);
    const deadlineAt = this.requestDeadlineAt(input);
    const requestSignal = this.deadlineSignal(deadlineAt, signal);

    const method = input.method;
    if (typeof method !== 'string' || !ALLOWED_METHODS.includes(method)) {
      throw this.invalid('Unsupported Twilio HTTP method.');
    }

    const url = this.target(input.url);
    this.formEncoder.validateQuery(url.searchParams);
    const wireBody = this.formEncoder.encodeBody(method, input.body);

    // Enforce strict raw-boolean confirm: true BEFORE decrypting credentials or touching the wire.
    if (this.requiresConfirmation(method, url, input.body)) {
      if (typeof input.twilio?.confirm !== 'boolean' || input.twilio.confirm !== true) {
        throw this.invalid('This destructive Twilio operation requires confirm: true.');
      }
    }

    const vault = this.host.requireKeys();
    const generation = this.host.generation;
    this.validateCallerIdentity(input, vault.userId, accountId);

    const credential = await this.credential(input, accountId, url.hostname, generation);
    if (requestSignal.aborted) throw this.interruption(signal);

    const isWrite = method !== 'GET';
    let result: BrokerExecuteResponse;

    for (let attempt = 0; ; attempt++) {
      if (requestSignal.aborted) throw this.interruption(signal);
      this.host.requireGeneration(generation);
      if (attempt > 0) {
        await this.assertCurrentCredential(input, accountId, url.hostname, credential, generation, requestSignal);
      }

      let dispatched = false;
      try {
        result = await this.send(
          url,
          method,
          wireBody,
          credential,
          generation,
          requestSignal,
          async () => {
            await this.assertCurrentCredential(input, accountId, url.hostname, credential, generation, requestSignal);
            dispatched = true;
          },
          !isWrite,
        );
      } catch (error) {
        if (isWrite) {
          if (!dispatched) {
            if (requestSignal.aborted) throw this.interruption(signal);
            if (error instanceof LocalVaultError &&
                ['invalid_operation', 'vault_locked', 'policy_denied', 'credential_field_missing', 'destination_denied'].includes(error.code)) {
              throw this.redactError(error, credential.redactionSecrets);
            }
          }
          throw this.unknownWriteOutcome();
        }

        if (requestSignal.aborted) throw this.interruption(signal);
        if (error instanceof LocalVaultError &&
            ['invalid_operation', 'vault_locked', 'policy_denied', 'credential_field_missing', 'destination_denied'].includes(error.code)) {
          throw this.redactError(error, credential.redactionSecrets);
        }
        if (this.retryPolicy.shouldRetryTransportError(method, attempt, error)) {
          const delay = this.retryPolicy.retryDelay(undefined, attempt);
          if (this.retryPolicy.canRetryWithinBudget(delay.ms, deadlineAt)) {
            await this.waitForRetry(delay.ms, requestSignal, signal);
            continue;
          }
        }
        throw new LocalVaultError('upstream_unavailable', 502, 'Twilio did not return a response.');
      }

      if (!this.retryPolicy.shouldRetryStatus(method, result.status, attempt)) break;

      const delay = this.retryPolicy.retryDelay(this.headerValue(result.headers, 'retry-after'), attempt);
      if (!this.retryPolicy.canRetryWithinBudget(delay.ms, deadlineAt)) {
        if (result.status === 429) result = this.retryPolicy.withRetryAfter(result, delay.seconds);
        break;
      }
      await this.waitForRetry(delay.ms, requestSignal, signal);
    }

    this.host.parts.brokerAudit.auditTwilioUse(input, credential.item, {
      accountId,
      action: input.twilio?.action,
      write: isWrite,
    });

    const responseHeaders = this.buildResponseHeaders(result, accountId, credential, isWrite);
    const body = this.redactAndDecodeBody(result.body, credential.redactionSecrets);

    return {
      status: result.status,
      headers: responseHeaders,
      body,
    };
  }

  private validateEnvelope(input: BrokerExecuteRequest): string {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(key => !REQUEST_FIELDS.includes(key))) {
      throw this.invalid('The Twilio request envelope contains unsupported or conflicting fields.');
    }
    if (input.operation !== 'twilio.api') {
      throw this.invalid('Twilio authority only handles the twilio.api operation.');
    }
    if (!input.ref || typeof input.ref !== 'object' || Array.isArray(input.ref) ||
        Object.keys(input.ref).some(key => !REF_FIELDS.includes(key))) {
      throw this.invalid('The Twilio credential reference is invalid.');
    }
    if (input.ref.integrationId !== 'twilio' || !this.credentialFormat.isAccountId(input.ref.accountId)) {
      throw this.invalid('The Twilio request must specify integrationId "twilio" and a valid accountId.');
    }
    if (!Array.isArray(input.injections) || input.injections.length > 0) {
      throw this.invalid('Twilio requests must not specify caller injections.');
    }
    if (input.headers !== undefined) {
      if (input.headers === null || typeof input.headers !== 'object' || Array.isArray(input.headers) ||
          Object.keys(input.headers).length > 0) {
        throw this.invalid('Twilio requests must not supply custom HTTP headers.');
      }
    }
    if (input.bodyEncoding !== undefined) {
      throw this.invalid('Twilio requests must not specify bodyEncoding.');
    }
    if (input.approvalId !== undefined) {
      throw this.invalid('Twilio requests do not accept approvalId.');
    }
    if (input.responseType !== undefined && input.responseType !== 'json') {
      throw this.invalid('Twilio requests only support JSON responses.');
    }
    if (input.twilio !== undefined) {
      if (input.twilio === null || typeof input.twilio !== 'object' || Array.isArray(input.twilio) ||
          Object.keys(input.twilio).some(key => !TWILIO_FIELDS.includes(key))) {
        throw this.invalid('The Twilio options object contains unsupported fields.');
      }
      if (input.twilio.action !== undefined && (typeof input.twilio.action !== 'string' || !ACTION_PATTERN.test(input.twilio.action))) {
        throw this.invalid('Twilio audit action name is invalid.');
      }
      if (input.twilio.deadlineAt !== undefined && (typeof input.twilio.deadlineAt !== 'number' || !Number.isFinite(input.twilio.deadlineAt))) {
        throw this.invalid('Twilio deadlineAt must be a finite epoch-ms timestamp.');
      }
    }
    return input.ref.accountId;
  }

  private validateCallerIdentity(input: BrokerExecuteRequest, unlockedUserId: string, accountId: string): void {
    const claims = input.claims;
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid.');
    }
    if (claims.sub !== unlockedUserId) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker principal is not unlocked');
    }
    if (typeof claims.agent_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.agent_id) ||
        typeof claims.pod_id !== 'string' || !BROKER_IDENTIFIER_PATTERN.test(claims.pod_id)) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker caller identity is invalid.');
    }
    const scope = claims.credential_scope;
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) || scope.integration_id !== 'twilio') {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker credential scope does not permit Twilio.');
    }
    if (scope.account_id !== undefined && scope.account_id !== accountId) {
      throw new LocalVaultError('invalid_caller_identity', 403, 'Broker credential scope does not match the requested Twilio account.');
    }
  }

  private target(raw: string): URL {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_URL_LENGTH || !raw.startsWith('https://')) {
      throw this.invalid('Twilio requests must target an allowlisted HTTPS Twilio API origin.');
    }
    if (raw.includes('#') || raw.includes('\\')) {
      throw this.invalid('Twilio request URL contains forbidden path or encoding characters.');
    }

    const afterScheme = raw.slice('https://'.length);
    const slashIndex = afterScheme.indexOf('/');
    if (slashIndex <= 0) {
      throw this.invalid('Twilio request URL must include a canonical API path.');
    }
    const rawAuthority = afterScheme.slice(0, slashIndex);
    if (rawAuthority.includes('?')) {
      throw this.invalid('Twilio request URL must include a canonical API path.');
    }
    if (rawAuthority.includes(':') || rawAuthority.includes('@')) {
      throw this.invalid('Twilio request URL must not include userinfo or an explicit port.');
    }

    const rawPath = afterScheme.slice(slashIndex).split('?', 1)[0];
    if (
      rawAuthority.includes(';') ||
      FORBIDDEN_ENCODED_PATTERN.test(rawAuthority) ||
      rawPath.includes(';') ||
      FORBIDDEN_ENCODED_PATTERN.test(rawPath)
    ) {
      throw this.invalid('Twilio request URL contains forbidden path or encoding characters.');
    }

    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw this.invalid('Twilio request URL is malformed.');
    }

    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || !TWILIO_ORIGINS.includes(url.origin)) {
      throw this.invalid('Twilio requests must target an allowlisted Twilio API host.');
    }

    if (rawPath.includes('//') || rawPath.split('/').some(segment => segment === '.' || segment === '..') || url.pathname !== rawPath) {
      throw this.invalid('Twilio request path is not canonical.');
    }

    const pathAllowed = url.hostname === 'api.twilio.com'
      ? API_TWILIO_PATH.test(rawPath)
      : VERSIONED_TWILIO_PATH.test(rawPath) || (url.hostname === 'lookups.twilio.com' && LOOKUPS_PHONE_PATH.test(rawPath));
    if (!pathAllowed) {
      throw this.invalid('Twilio request path does not match an allowed API endpoint.');
    }

    return url;
  }

  private requiresConfirmation(method: string, url: URL, body: unknown): boolean {
    if (method === 'DELETE') return true;
    if ((method !== 'POST' && method !== 'PUT') || url.hostname !== 'api.twilio.com') return false;

    const path = url.pathname;
    if (BUY_NUMBER_PATH.test(path)) return true;

    const fields = body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : undefined;

    if (SUBACCOUNT_PATH.test(path)) {
      if (fields) {
        for (const [key, value] of Object.entries(fields)) {
          if (!/^status$/i.test(key)) continue;
          if (typeof value === 'string' && /^closed$/i.test(value.trim())) return true;
          if (Array.isArray(value) && value.some(entry => typeof entry === 'string' && /^closed$/i.test(entry.trim()))) return true;
        }
      }
      for (const [key, value] of url.searchParams.entries()) {
        if (/^status$/i.test(key) && /^closed$/i.test(value.trim())) return true;
      }
    }

    if (NUMBER_INSTANCE_PATH.test(path)) {
      if (fields && Object.keys(fields).some(key => /^AccountSid$/i.test(key))) return true;
      for (const [key] of url.searchParams.entries()) {
        if (/^AccountSid$/i.test(key)) return true;
      }
    }

    return false;
  }

  private async credential(
    input: BrokerExecuteRequest,
    accountId: string,
    hostName: string,
    generation: number,
  ): Promise<ResolvedTwilioCredential> {
    const keys = this.host.requireKeys();
    const result = await this.host.itemRepository.findOwnedIntegrationAccount<ItemRow>([keys.userId, `twilio/${ accountId }`]);
    const item = result.rows[0];
    if (!item) {
      throw new LocalVaultError('credential_field_missing', 404, `Twilio account '${ accountId }' is not connected`);
    }

    const plaintext = JSON.parse(await this.host.openItemText(
      { version: 1, ciphertext: item.ciphertext, encryptedItemKey: item.encrypted_item_key },
      keys.userKey,
      { itemId: item.id, ownerId: keys.userId },
    )) as VaultItemPlaintext;

    const effectivePolicy = TwilioAccountMetadata.effectivePolicy(item, plaintext);
    if (!this.accountMetadata.canAgentUseApi(effectivePolicy, input.claims.agent_id, hostName)) {
      throw new LocalVaultError(
        'policy_denied',
        403,
        `Twilio account '${ accountId }' isn't open to this agent for tool use. Change its AI access in Vault.`,
      );
    }

    const properties = plaintext.integration?.properties ?? {};
    const auth = this.credentialFormat.resolveAuth(properties, accountId);
    this.host.requireGeneration(generation);

    return { item, ...auth };
  }

  private async assertCurrentCredential(
    input: BrokerExecuteRequest,
    accountId: string,
    hostName: string,
    expected: ResolvedTwilioCredential,
    generation: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) throw this.invalid('Twilio request cancelled. Nothing further was sent.');
    const current = await this.credential(input, accountId, hostName, generation);
    if (
      current.item.id !== expected.item.id ||
      current.item.revision !== expected.item.revision ||
      current.accountSid !== expected.accountSid ||
      current.username !== expected.username ||
      current.secret !== expected.secret
    ) {
      throw new LocalVaultError('invalid_operation', 409, 'Twilio settings changed. Start a new request.');
    }
    if (signal?.aborted) throw this.invalid('Twilio request cancelled. Nothing further was sent.');
  }

  private async send(
    url: URL,
    method: string,
    body: URLSearchParams | undefined,
    credential: ResolvedTwilioCredential,
    generation: number,
    signal: AbortSignal,
    beforeWire: () => Promise<void>,
    allowPreTlsRetries: boolean,
  ): Promise<BrokerExecuteResponse> {
    const target = await this.host.parts.upstream.validateTarget(url.toString(), undefined, signal);
    this.host.requireGeneration(generation);
    if (signal.aborted) throw this.invalid('Twilio request cancelled. Nothing further was sent.');
    await beforeWire();
    if (signal.aborted) throw this.invalid('Twilio request cancelled. Nothing further was sent.');
    return this.host.parts.upstream.send(
      target,
      method,
      {
        accept: 'application/json',
        authorization: this.credentialFormat.basicAuthHeader(credential.username, credential.secret),
      },
      body,
      'text',
      generation,
      undefined,
      undefined,
      signal,
      allowPreTlsRetries,
    );
  }

  private buildResponseHeaders(
    result: BrokerExecuteResponse,
    accountId: string,
    credential: ResolvedTwilioCredential,
    isWrite: boolean,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    const contentType = this.headerValue(result.headers, 'content-type');
    if (contentType) {
      headers['content-type'] = BrokerCredentialFields.redactText(contentType, credential.redactionSecrets);
    }
    const rawRetryAfter = this.headerValue(result.headers, 'retry-after');
    if (result.status === 429) {
      headers['retry-after'] = this.retryPolicy.safeRetryAfter(rawRetryAfter);
    } else {
      const sanitizedRetryAfter = this.retryPolicy.sanitizeRetryAfter(rawRetryAfter);
      if (sanitizedRetryAfter) headers['retry-after'] = sanitizedRetryAfter;
    }
    const requestId = this.headerValue(result.headers, 'twilio-request-id');
    if (requestId) {
      headers['twilio-request-id'] = BrokerCredentialFields.redactText(requestId, credential.redactionSecrets);
    }
    headers['x-sulla-twilio-account-id'] = accountId;
    headers['x-sulla-twilio-account-sid'] = credential.accountSid;
    if (isWrite) {
      headers['x-sulla-twilio-write'] = 'true';
    }
    return headers;
  }

  private redactAndDecodeBody(rawBody: unknown, redactionSecrets: string[]): unknown {
    if (typeof rawBody === 'string') {
      const redacted = BrokerCredentialFields.redactText(rawBody, redactionSecrets);
      if (!redacted) return '';
      try {
        return JSON.parse(redacted) as unknown;
      } catch {
        return redacted;
      }
    }
    if (rawBody !== undefined && rawBody !== null) {
      const serialized = JSON.stringify(rawBody);
      if (typeof serialized === 'string') {
        const redacted = BrokerCredentialFields.redactText(serialized, redactionSecrets);
        try {
          return JSON.parse(redacted) as unknown;
        } catch {
          return redacted;
        }
      }
    }
    return rawBody;
  }

  private headerValue(headers: Record<string, string> | undefined, targetName: string): string | undefined {
    if (!headers) return undefined;
    const key = Object.keys(headers).find(name => name.toLowerCase() === targetName);
    return key === undefined ? undefined : headers[key];
  }

  private async waitForRetry(ms: number, requestSignal: AbortSignal, parentSignal?: AbortSignal): Promise<void> {
    try {
      await this.wait(ms, requestSignal);
    } catch {
      if (requestSignal.aborted) throw this.interruption(parentSignal);
      throw this.invalid('Twilio request cancelled. Nothing further was sent.');
    }
  }

  private requestDeadlineAt(input: BrokerExecuteRequest): number {
    const now = this.now();
    const requested = input.twilio?.deadlineAt;
    const deadlineAt = typeof requested === 'number' && Number.isFinite(requested)
      ? Math.min(requested, now + TwilioRetryPolicy.REQUEST_RETRY_BUDGET_MS)
      : now + TwilioRetryPolicy.REQUEST_RETRY_BUDGET_MS;
    if (deadlineAt <= now) {
      throw new LocalVaultError('upstream_timeout', 504, 'Twilio request deadline expired. Nothing further was sent.');
    }
    return deadlineAt;
  }

  private deadlineSignal(deadlineAt: number, parent?: AbortSignal): AbortSignal {
    const timeout = AbortSignal.timeout(Math.max(1, deadlineAt - this.now()));
    return parent ? AbortSignal.any([parent, timeout]) : timeout;
  }

  private interruption(parent?: AbortSignal): LocalVaultError {
    return parent?.aborted
      ? new LocalVaultError('invalid_operation', 400, 'Twilio request cancelled. Nothing further was sent.')
      : new LocalVaultError('upstream_timeout', 504, 'Twilio request deadline expired. Nothing further was sent.');
  }

  private unknownWriteOutcome(): LocalVaultError {
    return new LocalVaultError(
      'twilio_write_outcome_unknown',
      502,
      'Twilio write outcome is unknown; check list_messages, list_calls, or list_numbers before retrying.',
    );
  }

  private redactError(error: LocalVaultError, redactionSecrets: string[]): LocalVaultError {
    const redactedMessage = BrokerCredentialFields.redactText(error.message, redactionSecrets);
    const redactedReason = error.reason ? BrokerCredentialFields.redactText(error.reason, redactionSecrets) : undefined;
    if (redactedMessage === error.message && redactedReason === error.reason) return error;
    return new LocalVaultError(error.code, error.status, redactedMessage, redactedReason, error.approvalContext, error.retryAfterSeconds);
  }

  private invalid(message: string): LocalVaultError {
    return new LocalVaultError('invalid_operation', 400, message);
  }
}
