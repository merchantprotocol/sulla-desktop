// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import {
  TwilioVoiceDefaults,
  type TwilioStreamTokenBinding,
  type TwilioWebhookSignatureVerifier,
} from '../TwilioVoiceTypes';

export interface TwilioVoiceSecurityGuardConfig {
  accountSid: string;
  phoneNumberE164: string;
  allowedCallersE164: readonly string[];
  forwardToE164?: string;
  preservedVoiceUrl?: string;
  preservedVoiceMethod?: 'GET' | 'POST';
  signatureVerifier: TwilioWebhookSignatureVerifier;
  webhookToken?: string;
  outboundNonceTtlMs?: number;
  streamTokenTtlMs?: number;
  now?: () => number;
  randomBytes?: (n: number) => Buffer;
}

export type OutboundDestinationValidationResult =
  | { ok: true; normalizedTo: string }
  | { ok: false; statusCode: 400 | 403; reason: string };

export interface IssuedOutboundNonce {
  nonce: string;
  expiresAt: number;
}

export interface InboundWebhookAuthInput {
  pathToken: string;
  canonicalUrl: string;
  signatureHeader?: string;
  params: Record<string, string>;
}

export type InboundWebhookAuthResult =
  | { ok: true; decision: 'stream'; streamToken: string; binding: TwilioStreamTokenBinding }
  | { ok: true; decision: 'forward'; forwardToE164: string }
  | { ok: true; decision: 'redirect'; redirectUrl: string; redirectMethod: 'GET' | 'POST' }
  | { ok: true; decision: 'reject' }
  | { ok: false; statusCode: 401 | 403; reason: string };

export interface OutboundWebhookAuthInput {
  pathToken: string;
  outboundNonce: string;
  canonicalUrl: string;
  signatureHeader?: string;
  params: Record<string, string>;
}

export type OutboundWebhookAuthResult =
  | { ok: true; decision: 'stream'; streamToken: string; binding: TwilioStreamTokenBinding }
  | { ok: false; statusCode: 401 | 403; reason: string };

export type StreamTokenConsumeResult =
  | { ok: true; binding: TwilioStreamTokenBinding }
  | { ok: false; statusCode: 401 | 403; reason: string };

export type StreamStartVerifyResult =
  | { ok: true }
  | { ok: false; reason: string };

interface OutboundNonceRecord {
  nonce: string;
  targetToE164: string;
  threadId?: string;
  issuedAt: number;
  expiresAt: number;
}

/**
 * Enforces fail-closed webhook authentication, Vault-driven caller allow-list
 * enforcement, single-use target-bound expiring outbound nonces, single-use
 * CallSid-bound WebSocket stream tokens, and Twilio Media Streams `start` frame
 * binding checks.
 */
export class TwilioVoiceSecurityGuard {
  private static readonly ACCOUNT_SID_RE = /^AC[0-9a-fA-F]{32}$/;
  private static readonly CALL_SID_RE = /^CA[0-9a-fA-F]{32}$/;
  private static readonly E164_RE = /^\+[1-9]\d{6,14}$/;
  private static readonly URL_SAFE_TOKEN_RE = /^[A-Za-z0-9_-]+$/;
  private static readonly TWILIO_VOICE_PATH_RE = /\/twilio\/voice\/(?:inbound|outbound|stream)/i;
  private static readonly TRYCLOUDFLARE_HOST = 'trycloudflare.com';
  private static readonly TRYCLOUDFLARE_DOMAIN_SUFFIX = '.trycloudflare.com';

  private readonly accountSid: string;
  private readonly phoneNumberE164: string;
  private readonly allowedCallersE164: readonly string[];
  private readonly allowedCallersSet: ReadonlySet<string>;
  private readonly forwardToE164?: string;
  private readonly preservedVoiceUrl?: string;
  private readonly preservedVoiceMethod: 'GET' | 'POST';
  private readonly signatureVerifier: TwilioWebhookSignatureVerifier;
  private readonly webhookToken: string;
  private readonly outboundNonceTtlMs: number;
  private readonly streamTokenTtlMs: number;
  private readonly now: () => number;
  private readonly randomBytes: (n: number) => Buffer;

  private readonly outboundNonces = new Map<string, OutboundNonceRecord>();
  private readonly streamTokens = new Map<string, TwilioStreamTokenBinding>();

  constructor(config: TwilioVoiceSecurityGuardConfig) {
    if (!TwilioVoiceSecurityGuard.ACCOUNT_SID_RE.test(config.accountSid)) {
      throw new Error('Invalid Twilio AccountSid format');
    }
    if (!TwilioVoiceSecurityGuard.E164_RE.test(config.phoneNumberE164)) {
      throw new Error('Invalid Twilio phoneNumberE164 format');
    }
    const normalizedCallers = TwilioVoiceSecurityGuard.normalizeAllowedCallers(config.allowedCallersE164);
    if (normalizedCallers.length === 0) {
      throw new Error('allowedCallersE164 must contain at least one valid E.164 phone number');
    }
    let normalizedForwardTo: string | undefined;
    if (config.forwardToE164 !== undefined) {
      if (typeof config.forwardToE164 !== 'string' || !TwilioVoiceSecurityGuard.E164_RE.test(config.forwardToE164)) {
        throw new Error('Invalid forwardToE164 format');
      }
      normalizedForwardTo = config.forwardToE164;
    }
    const preservedVoiceUrl = config.preservedVoiceUrl !== undefined
      ? TwilioVoiceSecurityGuard.validatePreservedVoiceUrl(config.preservedVoiceUrl)
      : undefined;
    const preservedVoiceMethod = config.preservedVoiceMethod ?? 'POST';
    if (preservedVoiceMethod !== 'GET' && preservedVoiceMethod !== 'POST') {
      throw new Error('preservedVoiceMethod must be GET or POST');
    }
    if (!config.signatureVerifier) {
      throw new Error('signatureVerifier is required');
    }

    const outboundNonceTtlMs = config.outboundNonceTtlMs ?? TwilioVoiceDefaults.DEFAULT_OUTBOUND_NONCE_TTL_MS;
    const streamTokenTtlMs = config.streamTokenTtlMs ?? TwilioVoiceDefaults.DEFAULT_STREAM_TOKEN_TTL_MS;
    if (!Number.isFinite(outboundNonceTtlMs) || outboundNonceTtlMs <= 0) {
      throw new Error('outboundNonceTtlMs must be a positive finite number');
    }
    if (!Number.isFinite(streamTokenTtlMs) || streamTokenTtlMs <= 0) {
      throw new Error('streamTokenTtlMs must be a positive finite number');
    }

    this.accountSid = config.accountSid;
    this.phoneNumberE164 = config.phoneNumberE164;
    this.allowedCallersE164 = Object.freeze(normalizedCallers);
    this.allowedCallersSet = new Set(normalizedCallers);
    this.forwardToE164 = normalizedForwardTo;
    this.preservedVoiceUrl = preservedVoiceUrl;
    this.preservedVoiceMethod = preservedVoiceMethod;
    this.signatureVerifier = config.signatureVerifier;
    this.outboundNonceTtlMs = outboundNonceTtlMs;
    this.streamTokenTtlMs = streamTokenTtlMs;
    this.now = config.now ?? (() => Date.now());
    this.randomBytes = config.randomBytes ?? ((n: number) => crypto.randomBytes(n));

    if (config.webhookToken !== undefined) {
      if (!TwilioVoiceSecurityGuard.URL_SAFE_TOKEN_RE.test(config.webhookToken)) {
        throw new Error('Injected webhookToken must be a non-empty URL-safe token');
      }
      this.webhookToken = config.webhookToken;
    } else {
      this.webhookToken = this.generateHighEntropyToken();
    }
  }

  /**
   * Returns the bridge webhook path token strictly for internal server wiring.
   * Callers must never emit this value into logs, status snapshots, or tool output.
   */
  getWebhookToken(): string {
    return this.webhookToken;
  }

  getAccountSid(): string {
    return this.accountSid;
  }

  getPhoneNumberE164(): string {
    return this.phoneNumberE164;
  }

  getAllowedCallersE164(): readonly string[] {
    return this.allowedCallersE164;
  }

  getAllowedCallerE164(): string | undefined {
    return this.allowedCallersE164.length === 1 ? this.allowedCallersE164[0] : undefined;
  }

  getForwardToE164(): string | undefined {
    return this.forwardToE164;
  }

  getPreservedVoiceUrl(): string | undefined {
    return this.preservedVoiceUrl;
  }

  getPreservedVoiceMethod(): 'GET' | 'POST' {
    return this.preservedVoiceMethod;
  }

  validateOutboundDestination(to?: string): OutboundDestinationValidationResult {
    if (to === undefined || (typeof to === 'string' && to.trim().length === 0)) {
      if (this.allowedCallersE164.length === 1) {
        return {
          ok: true,
          normalizedTo: this.allowedCallersE164[0],
        };
      }
      return {
        ok: false,
        statusCode: 400,
        reason: 'Multiple authorized voice callers are configured; specify "to" matching one of the configured voice_allowed_callers in Integrations -> Twilio.',
      };
    }

    if (typeof to !== 'string') {
      return {
        ok: false,
        statusCode: 400,
        reason: 'Outbound destination must be a valid E.164 phone number',
      };
    }

    const normalized = to.trim();
    if (!TwilioVoiceSecurityGuard.E164_RE.test(normalized)) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'Outbound destination must be a valid E.164 phone number',
      };
    }

    if (!this.allowedCallersSet.has(normalized)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound interactive voice call destination is not permitted by this Twilio account\'s voice_allowed_callers policy in Integrations -> Twilio.',
      };
    }

    return {
      ok: true,
      normalizedTo: normalized,
    };
  }

  issueOutboundNonce(targetToE164: string, threadId?: string): IssuedOutboundNonce {
    const normalizedTarget = typeof targetToE164 === 'string' ? targetToE164.trim() : '';
    if (!TwilioVoiceSecurityGuard.E164_RE.test(normalizedTarget)) {
      const err = new Error('Outbound destination must be a valid E.164 phone number') as Error & { statusCode: number };
      err.statusCode = 400;
      throw err;
    }
    if (!this.allowedCallersSet.has(normalizedTarget)) {
      const err = new Error(
        'Outbound interactive voice call destination is not permitted by this Twilio account\'s voice_allowed_callers policy in Integrations -> Twilio.',
      ) as Error & { statusCode: number };
      err.statusCode = 403;
      throw err;
    }

    const currentTime = this.now();
    this.pruneExpiredOutboundNonces(currentTime);

    const nonce = this.generateUniqueToken(this.outboundNonces);
    const expiresAt = currentTime + this.outboundNonceTtlMs;

    this.outboundNonces.set(nonce, {
      nonce,
      targetToE164: normalizedTarget,
      threadId,
      issuedAt: currentTime,
      expiresAt,
    });

    return { nonce, expiresAt };
  }

  async authorizeInboundWebhook(input: InboundWebhookAuthInput): Promise<InboundWebhookAuthResult> {
    if (!input.pathToken || !this.timingSafeEquals(input.pathToken, this.webhookToken)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Invalid webhook path token',
      };
    }

    if (this.signatureVerifier.isConfigured()) {
      const signatureValid = await this.signatureVerifier.verify({
        url: input.canonicalUrl,
        params: input.params,
        signatureHeader: input.signatureHeader,
      });
      if (!signatureValid) {
        return {
          ok: false,
          statusCode: 401,
          reason: 'Invalid Twilio webhook signature',
        };
      }
    }

    const params = input.params;
    if (params.AccountSid !== this.accountSid) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Twilio AccountSid does not match pinned account',
      };
    }

    if (params.To !== this.phoneNumberE164) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Twilio To number does not match pinned business number',
      };
    }

    if (!params.CallSid || !TwilioVoiceSecurityGuard.CALL_SID_RE.test(params.CallSid)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Missing or invalid Twilio CallSid',
      };
    }

    const direction = (params.Direction ?? '').toLowerCase();
    if (direction.startsWith('outbound')) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound call direction is not permitted on the inbound webhook',
      };
    }

    const from = params.From ?? '';
    if (!TwilioVoiceSecurityGuard.E164_RE.test(from)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Missing or invalid caller From number',
      };
    }

    if (this.allowedCallersSet.has(from)) {
      const { streamToken, binding } = this.issueStreamToken({
        callSid: params.CallSid,
        accountSid: params.AccountSid,
        direction: 'inbound',
        from,
        to: params.To,
      });

      return {
        ok: true,
        decision: 'stream',
        streamToken,
        binding,
      };
    }

    if (this.forwardToE164 !== undefined) {
      return {
        ok: true,
        decision: 'forward',
        forwardToE164: this.forwardToE164,
      };
    }

    if (this.preservedVoiceUrl !== undefined) {
      return {
        ok: true,
        decision: 'redirect',
        redirectUrl: this.preservedVoiceUrl,
        redirectMethod: this.preservedVoiceMethod,
      };
    }

    return {
      ok: true,
      decision: 'reject',
    };
  }

  async authorizeOutboundWebhook(input: OutboundWebhookAuthInput): Promise<OutboundWebhookAuthResult> {
    if (!input.pathToken || !this.timingSafeEquals(input.pathToken, this.webhookToken)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Invalid webhook path token',
      };
    }

    if (this.signatureVerifier.isConfigured()) {
      const signatureValid = await this.signatureVerifier.verify({
        url: input.canonicalUrl,
        params: input.params,
        signatureHeader: input.signatureHeader,
      });
      if (!signatureValid) {
        return {
          ok: false,
          statusCode: 401,
          reason: 'Invalid Twilio webhook signature',
        };
      }
    }

    const consumedNonce = this.consumeOutboundNonce(input.outboundNonce);
    if (!consumedNonce) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Missing, expired, or already used outbound webhook nonce',
      };
    }

    const params = input.params;
    if (params.AccountSid !== this.accountSid) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Twilio AccountSid does not match pinned account',
      };
    }

    if (params.Direction !== 'outbound-api') {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound webhook requires Direction=outbound-api',
      };
    }

    if (params.From !== this.phoneNumberE164) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound webhook From number does not match pinned business number',
      };
    }

    if (params.To !== consumedNonce.targetToE164 || !this.allowedCallersSet.has(params.To)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound webhook To number does not match authorized nonce target',
      };
    }

    if (!params.CallSid || !TwilioVoiceSecurityGuard.CALL_SID_RE.test(params.CallSid)) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Missing or invalid Twilio CallSid',
      };
    }

    const { streamToken, binding } = this.issueStreamToken({
      callSid: params.CallSid,
      accountSid: params.AccountSid,
      direction: 'outbound',
      from: params.From,
      to: params.To,
      threadId: consumedNonce.threadId,
    });

    return {
      ok: true,
      decision: 'stream',
      streamToken,
      binding,
    };
  }

  consumeStreamToken(token: string): StreamTokenConsumeResult {
    const currentTime = this.now();
    this.pruneExpiredStreamTokens(currentTime);

    if (typeof token !== 'string' || token.length === 0) {
      return {
        ok: false,
        statusCode: 401,
        reason: 'Missing Media Streams token',
      };
    }

    let matchedKey: string | null = null;
    for (const storedKey of this.streamTokens.keys()) {
      if (this.timingSafeEquals(storedKey, token)) {
        matchedKey = storedKey;
      }
    }

    if (matchedKey === null) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Invalid, expired, or already used Media Streams token',
      };
    }

    const binding = this.streamTokens.get(matchedKey);
    this.streamTokens.delete(matchedKey);

    if (!binding || binding.expiresAt <= currentTime) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Expired Media Streams token',
      };
    }

    return {
      ok: true,
      binding: { ...binding },
    };
  }

  verifyStreamStart(
    binding: TwilioStreamTokenBinding,
    start: { accountSid?: string; callSid?: string },
  ): StreamStartVerifyResult {
    if (typeof start.accountSid !== 'string' || start.accountSid !== binding.accountSid || start.accountSid !== this.accountSid) {
      return {
        ok: false,
        reason: 'Twilio Media Streams start accountSid mismatch',
      };
    }

    if (
      typeof start.callSid !== 'string' ||
      !TwilioVoiceSecurityGuard.CALL_SID_RE.test(start.callSid) ||
      start.callSid !== binding.callSid
    ) {
      return {
        ok: false,
        reason: 'Twilio Media Streams start callSid mismatch',
      };
    }

    return { ok: true };
  }

  toString(): string {
    return `TwilioVoiceSecurityGuard(accountSid=${ this.accountSid }, phoneNumberE164=${ this.phoneNumberE164 })`;
  }

  toJSON(): {
    accountSid: string;
    phoneNumberE164: string;
    allowedCallersE164: string[];
    forwardToE164?: string;
  } {
    return {
      accountSid: this.accountSid,
      phoneNumberE164: this.phoneNumberE164,
      allowedCallersE164: [...this.allowedCallersE164],
      ...(this.forwardToE164 !== undefined ? { forwardToE164: this.forwardToE164 } : {}),
    };
  }

  private static normalizeAllowedCallers(rawCallers: readonly string[]): string[] {
    if (!Array.isArray(rawCallers) || rawCallers.length === 0) {
      throw new Error('allowedCallersE164 must be a non-empty array of valid E.164 phone numbers');
    }

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const entry of rawCallers) {
      if (typeof entry !== 'string') {
        throw new Error('Invalid E.164 phone number in allowedCallersE164');
      }
      const trimmed = entry.trim();
      if (!TwilioVoiceSecurityGuard.E164_RE.test(trimmed)) {
        throw new Error('Invalid E.164 phone number in allowedCallersE164');
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        deduped.push(trimmed);
      }
    }
    return deduped;
  }

  private static validatePreservedVoiceUrl(rawUrl: string): string {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('preservedVoiceUrl must be a non-empty http:// or https:// URL');
    }
    const trimmed = rawUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('preservedVoiceUrl must be a valid http:// or https:// URL');
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      throw new Error('preservedVoiceUrl must use the http: or https: protocol with a valid host');
    }
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (
      !host ||
      host === TwilioVoiceSecurityGuard.TRYCLOUDFLARE_HOST ||
      host.endsWith(TwilioVoiceSecurityGuard.TRYCLOUDFLARE_DOMAIN_SUFFIX) ||
      TwilioVoiceSecurityGuard.TWILIO_VOICE_PATH_RE.test(parsed.pathname)
    ) {
      throw new Error('preservedVoiceUrl must not point to a tunnel or Twilio voice bridge webhook');
    }
    return trimmed;
  }

  private consumeOutboundNonce(nonce: string): OutboundNonceRecord | null {
    const currentTime = this.now();
    this.pruneExpiredOutboundNonces(currentTime);

    if (typeof nonce !== 'string' || nonce.length === 0) {
      return null;
    }

    let matchedKey: string | null = null;
    for (const storedKey of this.outboundNonces.keys()) {
      if (this.timingSafeEquals(storedKey, nonce)) {
        matchedKey = storedKey;
      }
    }

    if (matchedKey === null) {
      return null;
    }

    const record = this.outboundNonces.get(matchedKey) ?? null;
    this.outboundNonces.delete(matchedKey);

    if (!record || record.expiresAt <= currentTime) {
      return null;
    }

    return record;
  }

  private issueStreamToken(input: {
    callSid: string;
    accountSid: string;
    direction: 'inbound' | 'outbound';
    from: string;
    to: string;
    threadId?: string;
  }): { streamToken: string; binding: TwilioStreamTokenBinding } {
    const currentTime = this.now();
    this.pruneExpiredStreamTokens(currentTime);

    const streamToken = this.generateUniqueToken(this.streamTokens);
    const binding: TwilioStreamTokenBinding = {
      callSid: input.callSid,
      accountSid: input.accountSid,
      direction: input.direction,
      from: input.from,
      to: input.to,
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      issuedAt: currentTime,
      expiresAt: currentTime + this.streamTokenTtlMs,
    };

    this.streamTokens.set(streamToken, binding);
    return {
      streamToken,
      binding: { ...binding },
    };
  }

  private pruneExpiredOutboundNonces(currentTime: number): void {
    for (const [key, record] of this.outboundNonces.entries()) {
      if (record.expiresAt <= currentTime) {
        this.outboundNonces.delete(key);
      }
    }
  }

  private pruneExpiredStreamTokens(currentTime: number): void {
    for (const [key, record] of this.streamTokens.entries()) {
      if (record.expiresAt <= currentTime) {
        this.streamTokens.delete(key);
      }
    }
  }

  private generateHighEntropyToken(): string {
    const raw = this.randomBytes(TwilioVoiceDefaults.DEFAULT_TOKEN_BYTES);
    if (!Buffer.isBuffer(raw) || raw.length < TwilioVoiceDefaults.MIN_TOKEN_BYTES) {
      throw new Error(`Token generator must produce at least ${ TwilioVoiceDefaults.MIN_TOKEN_BYTES } random bytes`);
    }
    return raw.toString('base64url');
  }

  private generateUniqueToken(existingMap: Map<string, unknown>): string {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = this.generateHighEntropyToken();
      if (!existingMap.has(candidate) && candidate !== this.webhookToken) {
        return candidate;
      }
    }
    throw new Error('Failed to generate a distinct high-entropy token');
  }

  private timingSafeEquals(a: string, b: string): boolean {
    const aBuffer = Buffer.from(a, 'utf8');
    const bBuffer = Buffer.from(b, 'utf8');
    if (aBuffer.length !== bBuffer.length) {
      return false;
    }
    return crypto.timingSafeEqual(aBuffer, bBuffer);
  }
}
