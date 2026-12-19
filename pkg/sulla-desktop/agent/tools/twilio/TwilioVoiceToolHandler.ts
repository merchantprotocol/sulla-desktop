// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TwilioClient, type TwilioCaller } from '../../integrations/twilio/TwilioClient';
import {
  TWILIO_ACCOUNT_ID_PATTERN,
  TWILIO_ACCOUNT_SID_PATTERN,
} from '../../integrations/twilio/TwilioEndpoints';
import { TwilioError } from '../../integrations/twilio/TwilioError';
import { VaultBrokerError } from '../../../vault-broker';
import {
  TwilioVoiceBridgePortRegistry,
  type TwilioVoiceBridgePort,
  type TwilioVoiceBridgePortCallStartOptions,
  type TwilioVoiceBridgePortStartOptions,
} from './TwilioVoiceBridgePort';

const VOICE_BRIDGE_UNAVAILABLE_MESSAGE = 'Twilio live voice bridge is not initialized on this Desktop instance.';
const INTERACTIVE_MAKE_CALL_CONFLICT_MESSAGE = 'make_call with mode="interactive" cannot be combined with url, twiml, or applicationSid.';
const VOICE_POLICY_IMMUTABLE_MESSAGE = 'Voice caller allow-list and forwarding settings are configured owner-only in Integrations -> Twilio and cannot be overridden via tool arguments.';
const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const MAX_CALL_TIMEOUT_SECONDS = 600;

const FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS = Object.freeze([
  'allowedCallerE164',
  'allowedCallersE164',
  'allowedCallers',
  'voiceAllowedCallers',
  'voice_allowed_callers',
  'forwardToE164',
  'voiceForwardTo',
  'voice_forward_to',
] as const);

const SENSITIVE_OUTPUT_KEYS = Object.freeze([
  'voiceurl',
  'webhooktoken',
  'streamtoken',
  'outboundnonce',
  'authtoken',
  'authtokenforsignature',
  'apikeysecret',
  'authorization',
  'xtwiliosignature',
] as const);

const VOICE_OUTBOUND_TWO_SEGMENT_PATTERN = /((?:\/|%2f)twilio(?:\/|%2f)voice(?:\/|%2f)outbound(?:\/|%2f))((?:(?!%2f|%3f|%23|%26)[^/?#\s"'<>()[\]{},;&])+)((?:\/|%2f))((?:(?!%2f|%3f|%23|%26)[^/?#\s"'<>()[\]{},;&])+)/gi;
const VOICE_OUTBOUND_ONE_SEGMENT_PATTERN = /((?:\/|%2f)twilio(?:\/|%2f)voice(?:\/|%2f)outbound(?:\/|%2f))(?!\[REDACTED\])((?:(?!%2f|%3f|%23|%26)[^/?#\s"'<>()[\]{},;&])+)/gi;
const VOICE_INBOUND_PATH_PATTERN = /((?:\/|%2f)twilio(?:\/|%2f)voice(?:\/|%2f)inbound(?:\/|%2f))((?:(?!%2f|%3f|%23|%26)[^/?#\s"'<>()[\]{},;&])+)/gi;
const VOICE_STREAM_PATH_PATTERN = /((?:\/|%2f)twilio(?:\/|%2f)voice(?:\/|%2f)stream(?:\/|%2f))((?:(?!%2f|%3f|%23|%26)[^/?#\s"'<>()[\]{},;&])+)/gi;
const VOICE_JSON_SECRET_PATTERN = /(["'])(voice_url|voiceUrl|stream_token|streamToken|webhook_token|webhookToken|outbound_nonce|outboundNonce|auth_token|authToken|authTokenForSignature|api_key_secret|apiKeySecret|authorization|x-twilio-signature|xTwilioSignature)\1(\s*:\s*)(["'])(?:\\.|(?!\4).)*\4/gi;
const VOICE_KV_SECRET_PATTERN = /\b(voice_url|voiceUrl|stream_token|streamToken|webhook_token|webhookToken|outbound_nonce|outboundNonce|auth_token|authToken|authTokenForSignature|api_key_secret|apiKeySecret|authorization|x-twilio-signature|xTwilioSignature)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;'"<>()[\]{}]+)/gi;
const VOICE_AUTH_HEADER_PATTERN = /\b(authorization\s*:\s*)(?:basic|bearer)\s+[^\s,;'"<>]+/gi;

const CANONICAL_TWILIO_FAILURE_CODES = Object.freeze([
  'approval_denied',
  'approval_rejected',
  'approval_expired',
  'approval_not_pending',
  'approval_unavailable',
  'request_too_large',
  'response_too_large',
] as const);

/** Error thrown when Desktop main has not registered a live TwilioVoiceBridgePort. */
export class TwilioVoiceBridgeUnavailableError extends TwilioError {
  constructor(message = VOICE_BRIDGE_UNAVAILABLE_MESSAGE) {
    super(503, message);
    this.name = 'TwilioVoiceBridgeUnavailableError';
  }
}

/**
 * Pure agent-side handler for the live two-way Twilio voice bridge CLI tools
 * and `twilio_make_call` with `mode: "interactive"`. Delegates strictly through
 * the decoupled `TwilioVoiceBridgePort` without importing Desktop main modules.
 */
export class TwilioVoiceToolHandler {
  static readonly VOICE_BRIDGE_ACTIONS = Object.freeze([
    'start_voice_bridge',
    'stop_voice_bridge',
    'voice_bridge_status',
    'start_voice_call',
  ] as const);

  static readonly FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS = FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS;

  /**
   * Preserves undeclared voice policy override keys from raw tool input onto the
   * schema-parsed object for policy-protected voice actions so `assertNoPolicyOverrides`
   * reliably rejects them with HTTP 403 instead of letting `BaseTool.parseInput` drop them.
   */
  static preserveForbiddenVoicePolicyOverrideKeys(
    raw: unknown,
    parsed: Record<string, unknown>,
    action: string,
    schemaDef?: Readonly<Record<string, unknown>>,
  ): Record<string, unknown> {
    const normalizedAction = typeof action === 'string' ? action.trim().replace(/^twilio_/, '') : '';
    const isPolicyProtectedAction =
      normalizedAction === 'start_voice_bridge'
      || normalizedAction === 'start_voice_call'
      || (
        normalizedAction === 'make_call'
        && typeof parsed?.mode === 'string'
        && parsed.mode.trim().toLowerCase() === 'interactive'
      );
    if (!isPolicyProtectedAction) {
      return parsed;
    }

    let source: unknown = raw;
    if (typeof source === 'string') {
      try {
        source = JSON.parse(source);
      } catch {
        return parsed;
      }
    }
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      return parsed;
    }

    let sourceRecord = source as Record<string, unknown>;
    const nestedInput = sourceRecord.input;
    if (nestedInput && typeof nestedInput === 'object' && !Array.isArray(nestedInput)) {
      const nestedRecord = nestedInput as Record<string, unknown>;
      const knownKeys = schemaDef ? Object.keys(schemaDef) : Object.keys(parsed);
      const topLevelHasKnownFields = knownKeys.some(key => sourceRecord[key] !== undefined)
        || FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS.some(key => sourceRecord[key] !== undefined);
      const nestedHasKnownFields = knownKeys.some(key => nestedRecord[key] !== undefined)
        || FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS.some(key => nestedRecord[key] !== undefined);
      if (!topLevelHasKnownFields && nestedHasKnownFields) {
        sourceRecord = nestedRecord;
      }
    }

    let preserved: Record<string, unknown> | null = null;
    for (const key of FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(sourceRecord, key) && sourceRecord[key] !== undefined) {
        if (!preserved) {
          preserved = { ...parsed };
        }
        preserved[key] = sourceRecord[key];
      }
    }
    return preserved ?? parsed;
  }

  constructor(
    private readonly getBridgePort: () => TwilioVoiceBridgePort | null = () => TwilioVoiceBridgePortRegistry.get(),
  ) {}

  handlesAction(action: string, input: Record<string, unknown>): boolean {
    const normalized = this.normalizeAction(action);
    if ((TwilioVoiceToolHandler.VOICE_BRIDGE_ACTIONS as readonly string[]).includes(normalized)) {
      return true;
    }
    return normalized === 'make_call'
      && typeof input?.mode === 'string'
      && input.mode.trim().toLowerCase() === 'interactive';
  }

  async execute(action: string, input: Record<string, unknown>, caller: TwilioCaller): Promise<unknown> {
    const normalized = this.normalizeAction(action);
    const safeInput = input && typeof input === 'object' ? input : {};
    const validRequestedAccountId = typeof safeInput.accountId === 'string' && TWILIO_ACCOUNT_ID_PATTERN.test(safeInput.accountId)
      ? safeInput.accountId
      : undefined;
    const verifiedCaller = await this.enforceSessionFence(caller, validRequestedAccountId);

    if (normalized === 'make_call') {
      if (typeof safeInput.mode !== 'string' || safeInput.mode.trim().toLowerCase() !== 'interactive') {
        throw new TwilioError(400, 'TwilioVoiceToolHandler only handles make_call when mode is "interactive".');
      }
      if (
        this.hasPresentValue(safeInput.url)
        || this.hasPresentValue(safeInput.twiml)
        || this.hasPresentValue(safeInput.applicationSid)
      ) {
        throw new TwilioError(400, INTERACTIVE_MAKE_CALL_CONFLICT_MESSAGE);
      }
      const bridge = this.requireBridgePort();
      const options = this.buildVoiceCallOptions(safeInput, verifiedCaller, true);
      const result = await bridge.startVoiceCall(options, verifiedCaller);
      return TwilioVoiceToolHandler.sanitizeOutput(result);
    }

    if (!(TwilioVoiceToolHandler.VOICE_BRIDGE_ACTIONS as readonly string[]).includes(normalized)) {
      throw new TwilioError(404, 'Unknown Twilio voice bridge tool.');
    }

    const bridge = this.requireBridgePort();

    switch (normalized) {
    case 'start_voice_bridge': {
      const options = this.buildStartBridgeOptions(safeInput, verifiedCaller);
      const status = await bridge.startBridge(options, verifiedCaller);
      return TwilioVoiceToolHandler.sanitizeOutput(status);
    }
    case 'stop_voice_bridge': {
      const reason = this.optionalString(safeInput.reason, 'reason');
      const result = await bridge.stopBridge(reason);
      return TwilioVoiceToolHandler.sanitizeOutput(result);
    }
    case 'voice_bridge_status': {
      const status = bridge.getStatus();
      return TwilioVoiceToolHandler.sanitizeOutput(status);
    }
    case 'start_voice_call': {
      const options = this.buildVoiceCallOptions(safeInput, verifiedCaller, false);
      const result = await bridge.startVoiceCall(options, verifiedCaller);
      return TwilioVoiceToolHandler.sanitizeOutput(result);
    }
    default:
      throw new TwilioError(404, 'Unknown Twilio voice bridge tool.');
    }
  }

  static sanitizeErrorMessage(message: string): string {
    return TwilioError.sanitizeMessage(TwilioVoiceToolHandler.redactInlineSecrets(message));
  }

  static mapFailure(error: unknown): TwilioError {
    if (error instanceof TwilioError) {
      const cleaned = TwilioVoiceToolHandler.sanitizeErrorMessage(error.message);
      return cleaned === error.message
        ? error
        : new TwilioError(error.status, cleaned || 'Twilio voice bridge request failed.', error.retryAfter, error.twilioCode);
    }

    const errorCode = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined;

    if (
      error instanceof VaultBrokerError
      || (errorCode && (CANONICAL_TWILIO_FAILURE_CODES as readonly string[]).includes(errorCode))
    ) {
      const mapped = TwilioClient.mapFailure(error);
      const cleaned = TwilioVoiceToolHandler.sanitizeErrorMessage(mapped.message);
      return cleaned === mapped.message
        ? mapped
        : new TwilioError(mapped.status, cleaned || 'Twilio voice bridge request failed.', mapped.retryAfter, mapped.twilioCode);
    }

    const statusCandidate = error && typeof error === 'object'
      ? ((error as { status?: unknown; statusCode?: unknown }).status ?? (error as { statusCode?: unknown }).statusCode)
      : undefined;
    if (
      typeof statusCandidate === 'number'
      && Number.isInteger(statusCandidate)
      && statusCandidate >= 400
      && statusCandidate <= 599
    ) {
      const rawMessage = error instanceof Error
        ? error.message
        : (typeof (error as { message?: unknown }).message === 'string' ? (error as { message: string }).message : '');
      const cleaned = TwilioVoiceToolHandler.sanitizeErrorMessage(rawMessage);
      const retryAfter = TwilioError.safeRetryAfter((error as { retryAfter?: unknown }).retryAfter);
      return new TwilioError(
        statusCandidate,
        cleaned || 'Twilio voice bridge request failed.',
        retryAfter,
      );
    }

    const fallback = TwilioClient.mapFailure(error);
    const cleaned = TwilioVoiceToolHandler.sanitizeErrorMessage(fallback.message);
    return cleaned === fallback.message
      ? fallback
      : new TwilioError(fallback.status, cleaned || 'Twilio voice bridge request failed.', fallback.retryAfter, fallback.twilioCode);
  }

  static sanitizeOutput(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof value === 'string') {
      return TwilioVoiceToolHandler.redactInlineSecrets(value);
    }
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    if (seen.has(value)) {
      return undefined;
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    if (value instanceof URL) {
      return TwilioVoiceToolHandler.redactInlineSecrets(value.toString());
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map(item => TwilioVoiceToolHandler.sanitizeOutput(item, seen));
    }
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const normalizedKey = key.replace(/[-_]/g, '').toLowerCase();
      if ((SENSITIVE_OUTPUT_KEYS as readonly string[]).includes(normalizedKey)) {
        continue;
      }
      sanitized[key] = TwilioVoiceToolHandler.sanitizeOutput(entry, seen);
    }
    return sanitized;
  }

  private static redactInlineSecrets(input: string): string {
    return input
      .replace(VOICE_JSON_SECRET_PATTERN, '$1$2$1$3$4[REDACTED]$4')
      .replace(VOICE_AUTH_HEADER_PATTERN, '$1[REDACTED]')
      .replace(VOICE_KV_SECRET_PATTERN, '$1$2[REDACTED]')
      .replace(VOICE_OUTBOUND_TWO_SEGMENT_PATTERN, '$1[REDACTED]$3[REDACTED]')
      .replace(VOICE_OUTBOUND_ONE_SEGMENT_PATTERN, '$1[REDACTED]')
      .replace(VOICE_INBOUND_PATH_PATTERN, '$1[REDACTED]')
      .replace(VOICE_STREAM_PATH_PATTERN, '$1[REDACTED]');
  }

  private async enforceSessionFence(
    caller: TwilioCaller,
    requestedAccountId?: string,
  ): Promise<TwilioCaller> {
    let execution = caller?.execution;
    if (caller?.revalidate) {
      execution = await caller.revalidate();
    }
    if (!execution) {
      throw new TwilioError(403, 'This Twilio call is missing a trusted agent context.');
    }
    const existing = execution.credential_scope;
    if (
      !execution.sub ||
      !execution.agent_id?.trim() ||
      !execution.pod_id?.trim() ||
      typeof execution.exp !== 'number' ||
      !Number.isFinite(execution.exp) ||
      execution.exp <= Math.floor(Date.now() / 1_000) ||
      (existing?.integration_id && existing.integration_id !== 'twilio') ||
      (existing?.account_id && requestedAccountId && existing.account_id !== requestedAccountId) ||
      existing?.item_id ||
      existing?.repository
    ) {
      throw new TwilioError(403, 'This tool session is not authorized for Twilio.');
    }
    return execution === caller.execution ? caller : { ...caller, execution };
  }

  private normalizeAction(action: string): string {
    return typeof action === 'string' ? action.trim().replace(/^twilio_/, '') : '';
  }

  private requireBridgePort(): TwilioVoiceBridgePort {
    const bridge = this.getBridgePort();
    if (!bridge) {
      throw new TwilioVoiceBridgeUnavailableError();
    }
    return bridge;
  }

  private buildStartBridgeOptions(
    input: Record<string, unknown>,
    caller: TwilioCaller,
  ): TwilioVoiceBridgePortStartOptions {
    this.assertNoPolicyOverrides(input);
    const accountId = this.optionalAccountId(input.accountId);
    const accountSid = this.optionalAccountSid(input.accountSid);
    const phoneNumberE164 = this.optionalString(input.phoneNumberE164, 'phoneNumberE164');
    const threadId = this.resolveThreadId(input.threadId, caller);
    const agentId = this.optionalString(input.agentId, 'agentId');
    const voiceId = this.optionalString(input.voiceId, 'voiceId');

    return {
      ...(accountId !== undefined ? { accountId } : {}),
      ...(accountSid !== undefined ? { accountSid } : {}),
      ...(phoneNumberE164 !== undefined ? { phoneNumberE164 } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(voiceId !== undefined ? { voiceId } : {}),
    };
  }

  private buildVoiceCallOptions(
    input: Record<string, unknown>,
    caller: TwilioCaller,
    fromMakeCall: boolean,
  ): TwilioVoiceBridgePortCallStartOptions {
    this.assertNoPolicyOverrides(input);
    const to = this.optionalString(input.to, 'to');
    if (to !== undefined && !E164_PATTERN.test(to)) {
      throw new TwilioError(400, 'Twilio to must be a valid E.164 phone number.');
    }
    const from = this.optionalString(input.from, 'from');
    const accountId = this.optionalAccountId(input.accountId);
    const threadId = this.resolveThreadId(input.threadId, caller);
    const agentId = this.optionalString(input.agentId, 'agentId');
    const timeoutRaw = fromMakeCall
      ? (input.timeout !== undefined ? input.timeout : input.timeoutSeconds)
      : input.timeoutSeconds;
    const timeoutField = fromMakeCall && input.timeout !== undefined ? 'timeout' : 'timeoutSeconds';
    const timeoutSeconds = this.optionalTimeoutSeconds(timeoutRaw, timeoutField);
    const statusCallback = this.optionalString(input.statusCallback, 'statusCallback');

    return {
      ...(to !== undefined ? { to } : {}),
      ...(from !== undefined ? { from } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(threadId !== undefined ? { threadId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
      ...(statusCallback !== undefined ? { statusCallback } : {}),
    };
  }

  private assertNoPolicyOverrides(input: Record<string, unknown>): void {
    for (const key of FORBIDDEN_VOICE_POLICY_OVERRIDE_KEYS) {
      if (this.hasPresentValue(input[key])) {
        throw new TwilioError(403, VOICE_POLICY_IMMUTABLE_MESSAGE);
      }
    }
  }

  private resolveThreadId(raw: unknown, caller: TwilioCaller): string | undefined {
    const explicit = this.optionalString(raw, 'threadId');
    if (explicit !== undefined) {
      return explicit;
    }
    const fromCaller = typeof caller?.execution?.thread_id === 'string'
      ? caller.execution.thread_id.trim()
      : '';
    return fromCaller.length > 0 ? fromCaller : undefined;
  }

  private optionalString(value: unknown, field: string): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new TwilioError(400, `Twilio ${ field } must be a string.`);
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }

  private optionalAccountId(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !TWILIO_ACCOUNT_ID_PATTERN.test(value)) {
      throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
    }
    return value;
  }

  private optionalAccountSid(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || !TWILIO_ACCOUNT_SID_PATTERN.test(value)) {
      throw new TwilioError(400, 'Provide a valid Twilio accountSid (AC...).');
    }
    return value;
  }

  private optionalTimeoutSeconds(value: unknown, field: string): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_CALL_TIMEOUT_SECONDS) {
      throw new TwilioError(400, `Twilio ${ field } must be an integer between 1 and ${ MAX_CALL_TIMEOUT_SECONDS } seconds.`);
    }
    return value;
  }

  private hasPresentValue(value: unknown): boolean {
    if (value === undefined || value === null) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    return true;
  }
}
