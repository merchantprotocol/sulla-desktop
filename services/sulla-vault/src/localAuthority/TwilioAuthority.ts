// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest, BrokerExecuteResponse } from '../contracts.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { LocalAuthorityCrypto } from './LocalAuthorityCrypto.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import {
  BROKER_IDENTIFIER_PATTERN,
  MAX_STREAM_BYTES,
  PENDING_APPROVAL_TTL_MS,
} from './LocalAuthorityLimits.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { TwilioAccountMetadata } from './TwilioAccountMetadata.js';
import { TwilioCredentialFormat, type TwilioResolvedAuth } from './TwilioCredentialFormat.js';
import { TwilioFormEncoder } from './TwilioFormEncoder.js';
import { TwilioHostPolicy } from './TwilioHostPolicy.js';
import { TwilioRetryPolicy } from './TwilioRetryPolicy.js';
import { VaultApprovalContextBuilder } from './VaultApprovalContextBuilder.js';

const ALLOWED_METHODS: readonly string[] = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const REQUEST_FIELDS: readonly string[] = Object.freeze([
  'claims', 'operation', 'ref', 'url', 'method', 'headers', 'body',
  'bodyEncoding', 'injections', 'approvalId', 'twilio', 'responseType',
]);
const TWILIO_FIELDS: readonly string[] = Object.freeze(['action', 'confirm', 'deadlineAt']);
const REF_FIELDS: readonly string[] = Object.freeze(['integrationId', 'accountId']);
const BLOCKED_CUSTOM_HEADERS: readonly string[] = Object.freeze([
  'authorization',
  'cookie',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'te',
  'upgrade',
  'expect',
  'content-type',
  'x-http-method-override',
  'x-method-override',
  'x-http-method',
  'forwarded',
]);
const PASSTHROUGH_ERROR_CODES: readonly string[] = Object.freeze([
  'invalid_operation',
  'vault_locked',
  'policy_denied',
  'credential_field_missing',
  'destination_denied',
  'request_too_large',
  'response_too_large',
]);
const ACTION_PATTERN = /^[a-z_]{1,64}$/;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const HEADER_CONTROL_CHAR_PATTERN = /[\r\n\x00-\x1f\x7f]/;
const MAX_CUSTOM_HEADERS = 16;
const MAX_CUSTOM_HEADER_VALUE_LENGTH = 2_048;
const MAX_APPROVAL_ID_LENGTH = 256;
const MAX_URL_LENGTH = 8_192;
const FORBIDDEN_ENCODED_PATTERN = /%2f|%5c|%2e|%00/i;
const ALLOWED_BINARY_RECORDING_CONTENT_TYPE = /^audio\/(?:mpeg|wav|x-wav|wave)\b|^application\/octet-stream\b/i;

const BUY_NUMBER_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers(?:\/(?:Local|TollFree|Mobile))?\.json$/i;
const SUBACCOUNT_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\.json$/i;
const NUMBER_INSTANCE_PATH = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers\/PN[0-9a-fA-F]{32}\.json$/i;

interface ResolvedTwilioCredential extends TwilioResolvedAuth {
  readonly item:     ItemRow;
  readonly askFirst: boolean;
}

interface ValidatedEnvelope {
  readonly accountId:     string;
  readonly bodyEncoding:  'json' | undefined;
  readonly responseType:  'json' | 'base64';
  readonly customHeaders: Record<string, string>;
}

/**
 * The only Vault egress for saved Twilio credentials. Enforces validated `*.twilio.com`
 * host/path hygiene, Vault-authoritative confirm: true gates, AgentPolicyGate checks
 * (including onServer and digest-bound askFirst 428 approvals), HTTP Basic Auth injection,
 * at-most-once write semantics, bounded binary recording downloads, strict response header
 * allowlisting, and response redaction.
 */
export class TwilioAuthority {
  private readonly retryPolicy: TwilioRetryPolicy;
  private readonly credentialFormat = new TwilioCredentialFormat();
  private readonly formEncoder = new TwilioFormEncoder();
  private readonly hostPolicy = new TwilioHostPolicy();
  private readonly accountMetadata: TwilioAccountMetadata;
  private readonly approvalContextBuilder = new VaultApprovalContextBuilder();

  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) => sleep(ms, undefined, { signal }),
    private readonly now: () => number = Date.now,
  ) {
    this.retryPolicy = new TwilioRetryPolicy(this.now);
    this.accountMetadata = new TwilioAccountMetadata(this.credentialFormat, undefined, this.hostPolicy);
  }

  async execute(input: BrokerExecuteRequest, signal?: AbortSignal): Promise<BrokerExecuteResponse> {
    const envelope = this.validateEnvelope(input);
    const { accountId, bodyEncoding, responseType, customHeaders } = envelope;
    const deadlineAt = this.requestDeadlineAt(input);
    const requestSignal = this.deadlineSignal(deadlineAt, signal);

    const method = input.method;
    if (typeof method !== 'string' || !ALLOWED_METHODS.includes(method)) {
      throw this.invalid('Unsupported Twilio HTTP method.');
    }

    const url = this.target(input.url);
    if (this.hostPolicy.isRecordingAudioPath(url.pathname) && method !== 'GET') {
      throw this.invalid('Twilio recording audio endpoints only support GET requests.');
    }
    const isBinaryRecording = responseType === 'base64';
    if (isBinaryRecording && (method !== 'GET' || !this.hostPolicy.isRecordingAudioPath(url.pathname))) {
      throw this.invalid('Base64 responses are only supported for GET Twilio recording audio downloads (.mp3 or .wav).');
    }

    this.formEncoder.validateQuery(url.searchParams);
    const wireBody = this.formEncoder.encodeBody(method, input.body, bodyEncoding);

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
    this.host.requireGeneration(generation);

    if (credential.askFirst) {
      this.enforceApproval({
        input,
        userId: vault.userId,
        accountId,
        method,
        url,
        bodyEncoding,
        wireBody,
        customHeaders,
        responseType,
        credential,
      });
    }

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
          customHeaders,
          isBinaryRecording,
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
            if (error instanceof LocalVaultError && PASSTHROUGH_ERROR_CODES.includes(error.code)) {
              throw this.redactError(error, credential.redactionSecrets);
            }
          }
          throw this.unknownWriteOutcome();
        }

        if (requestSignal.aborted) throw this.interruption(signal);
        if (error instanceof LocalVaultError && PASSTHROUGH_ERROR_CODES.includes(error.code)) {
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

    const responseHeaders = this.buildResponseHeaders(result, accountId, credential, isWrite, isBinaryRecording);
    const body = this.decodeResponseBody(result, isBinaryRecording, credential.redactionSecrets);

    return {
      status: result.status,
      headers: responseHeaders,
      body,
    };
  }

  private validateEnvelope(input: BrokerExecuteRequest): ValidatedEnvelope {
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
    const customHeaders = this.validateCustomHeaders(input.headers);
    if (input.bodyEncoding !== undefined && input.bodyEncoding !== 'json') {
      throw this.invalid('Twilio requests only support default form encoding or bodyEncoding "json".');
    }
    if (input.approvalId !== undefined) {
      if (typeof input.approvalId !== 'string' ||
          input.approvalId.trim().length === 0 ||
          input.approvalId.length > MAX_APPROVAL_ID_LENGTH) {
        throw this.invalid('Twilio approvalId must be a non-empty string.');
      }
    }
    if (input.responseType !== undefined && input.responseType !== 'json' && input.responseType !== 'base64') {
      throw this.invalid('Twilio requests only support "json" or "base64" responses.');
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
    return {
      accountId: input.ref.accountId,
      bodyEncoding: input.bodyEncoding,
      responseType: input.responseType ?? 'json',
      customHeaders,
    };
  }

  private validateCustomHeaders(rawHeaders: unknown): Record<string, string> {
    if (rawHeaders === undefined) return {};
    if (rawHeaders === null || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
      throw this.invalid('Twilio custom headers must be a plain object.');
    }
    const entries = Object.entries(rawHeaders as Record<string, unknown>);
    if (entries.length > MAX_CUSTOM_HEADERS) {
      throw this.invalid(`Twilio requests may supply at most ${ MAX_CUSTOM_HEADERS } custom HTTP headers.`);
    }
    const normalized: Record<string, string> = {};
    const seen = new Set<string>();
    for (const [name, value] of entries) {
      if (!HEADER_NAME_PATTERN.test(name)) {
        throw this.invalid('Twilio custom HTTP header name is invalid.');
      }
      const lower = name.toLowerCase();
      if (BLOCKED_CUSTOM_HEADERS.includes(lower) || lower.startsWith('proxy-') || lower.startsWith('x-forwarded-')) {
        throw this.invalid(`Twilio custom HTTP header "${ name }" is not permitted.`);
      }
      if (seen.has(lower)) {
        throw this.invalid('Duplicate Twilio custom HTTP header name.');
      }
      if (typeof value !== 'string' || value.length > MAX_CUSTOM_HEADER_VALUE_LENGTH || HEADER_CONTROL_CHAR_PATTERN.test(value)) {
        throw this.invalid('Twilio custom HTTP header value is invalid.');
      }
      seen.add(lower);
      normalized[lower] = value;
    }
    return normalized;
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
    if (claims.on_server !== undefined && typeof claims.on_server !== 'boolean') {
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

    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.hash ||
      rawAuthority.toLowerCase() !== url.hostname ||
      !this.hostPolicy.isAllowedHost(url.hostname)
    ) {
      throw this.invalid('Twilio requests must target an allowlisted Twilio API host.');
    }

    if (rawPath.includes('//') || rawPath.split('/').some(segment => segment === '.' || segment === '..') || url.pathname !== rawPath) {
      throw this.invalid('Twilio request path is not canonical.');
    }

    if (!this.hostPolicy.isAllowedPath(url.hostname, rawPath)) {
      throw this.invalid('Twilio request path does not match an allowed API endpoint.');
    }

    return url;
  }

  private requiresConfirmation(method: string, url: URL, body: unknown): boolean {
    if (method === 'DELETE') return true;
    if ((method !== 'POST' && method !== 'PUT' && method !== 'PATCH') || !this.hostPolicy.isApiHost(url.hostname)) {
      return false;
    }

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

  private enforceApproval(params: {
    input:         BrokerExecuteRequest;
    userId:        string;
    accountId:     string;
    method:        string;
    url:           URL;
    bodyEncoding:  'json' | undefined;
    wireBody:      URLSearchParams | Record<string, unknown> | undefined;
    customHeaders: Record<string, string>;
    responseType:  'json' | 'base64';
    credential:    ResolvedTwilioCredential;
  }): void {
    const { input, userId, accountId, method, url, bodyEncoding, wireBody, customHeaders, responseType, credential } = params;
    const digest = createHash('sha256').update(LocalAuthorityCrypto.canonical({
      userId,
      agentId: input.claims.agent_id,
      integrationId: 'twilio',
      accountId,
      method,
      url: url.toString(),
      bodyEncoding: bodyEncoding ?? 'form',
      body: this.canonicalDigestBody(wireBody),
      headers: customHeaders,
      responseType,
    })).digest('base64url');

    const now = this.now();
    const approval = input.approvalId ? this.host.approvals.get(input.approvalId) : undefined;
    if (!approval || approval.expiresAt <= now || approval.digest !== digest) {
      if (input.approvalId) this.host.approvals.delete(input.approvalId);
      this.host.pendingApprovals.set(digest, now + PENDING_APPROVAL_TTL_MS);
      const approvalContext = this.approvalContextBuilder.forTwilio({
        input,
        accountId,
        url,
        method,
        body: input.body,
        redactionSecrets: credential.redactionSecrets,
      });
      throw new LocalVaultError('approval_required', 428, digest, undefined, approvalContext);
    }

    this.host.approvals.delete(input.approvalId!);
  }

  private canonicalDigestBody(wireBody: URLSearchParams | Record<string, unknown> | undefined): unknown {
    if (wireBody === undefined) return null;
    if (wireBody instanceof URLSearchParams) {
      const grouped: Record<string, string[]> = {};
      for (const [key, value] of wireBody.entries()) {
        if (!Object.prototype.hasOwnProperty.call(grouped, key)) {
          grouped[key] = [value];
        } else {
          grouped[key].push(value);
        }
      }
      return grouped;
    }
    return wireBody;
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
    const policyDecision = this.accountMetadata.evaluateApiPolicy(
      effectivePolicy,
      input.claims.agent_id,
      hostName,
      input.claims.on_server === true,
    );
    if (!policyDecision.allowed) {
      throw new LocalVaultError(
        'policy_denied',
        403,
        `Twilio account '${ accountId }' isn't open to this agent for tool use. Change its AI access in Vault.`,
      );
    }

    const properties = plaintext.integration?.properties ?? {};
    const auth = this.credentialFormat.resolveAuth(properties, accountId);
    this.host.requireGeneration(generation);

    return { item, askFirst: policyDecision.askFirst, ...auth };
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
      current.secret !== expected.secret ||
      current.askFirst !== expected.askFirst
    ) {
      throw new LocalVaultError('invalid_operation', 409, 'Twilio settings changed. Start a new request.');
    }
    if (signal?.aborted) throw this.invalid('Twilio request cancelled. Nothing further was sent.');
  }

  private async send(
    url: URL,
    method: string,
    body: URLSearchParams | Record<string, unknown> | undefined,
    customHeaders: Record<string, string>,
    isBinaryRecording: boolean,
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

    const defaultAccept = isBinaryRecording
      ? (url.pathname.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg')
      : 'application/json';
    const headers: Record<string, string> = {
      ...customHeaders,
      ...(!Object.prototype.hasOwnProperty.call(customHeaders, 'accept') ? { accept: defaultAccept } : {}),
      authorization: this.credentialFormat.basicAuthHeader(credential.username, credential.secret),
    };

    return this.host.parts.upstream.send(
      target,
      method,
      headers,
      body,
      isBinaryRecording ? 'base64' : 'text',
      generation,
      undefined,
      undefined,
      signal,
      allowPreTlsRetries,
      undefined,
      isBinaryRecording ? MAX_STREAM_BYTES : undefined,
    );
  }

  private buildResponseHeaders(
    result: BrokerExecuteResponse,
    accountId: string,
    credential: ResolvedTwilioCredential,
    isWrite: boolean,
    isBinaryRecording: boolean,
  ): Record<string, string> {
    const headers: Record<string, string> = {};
    const contentType = this.headerValue(result.headers, 'content-type');
    if (contentType) {
      headers['content-type'] = BrokerCredentialFields.redactText(contentType, credential.redactionSecrets);
    }
    if (isBinaryRecording) {
      const contentLength = this.headerValue(result.headers, 'content-length');
      if (contentLength && /^\d+$/.test(contentLength.trim())) {
        headers['content-length'] = contentLength.trim();
      }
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

  private decodeResponseBody(
    result: BrokerExecuteResponse,
    isBinaryRecording: boolean,
    redactionSecrets: string[],
  ): unknown {
    if (isBinaryRecording) {
      if (result.status >= 200 && result.status < 300) {
        const contentType = this.headerValue(result.headers, 'content-type')?.trim() ?? '';
        if (!ALLOWED_BINARY_RECORDING_CONTENT_TYPE.test(contentType)) {
          throw new LocalVaultError(
            'invalid_upstream_response',
            502,
            'Twilio recording download returned an unexpected Content-Type.',
          );
        }
        return typeof result.body === 'string' ? result.body : '';
      }
      const decodedError = typeof result.body === 'string'
        ? Buffer.from(result.body, 'base64').toString('utf8')
        : result.body;
      return this.redactAndDecodeBody(decodedError, redactionSecrets);
    }
    return this.redactAndDecodeBody(result.body, redactionSecrets);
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
    const budgetMs = this.retryPolicy.budgetForAction(input.twilio?.action);
    const requested = input.twilio?.deadlineAt;
    const deadlineAt = typeof requested === 'number' && Number.isFinite(requested)
      ? Math.min(requested, now + budgetMs)
      : now + budgetMs;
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
