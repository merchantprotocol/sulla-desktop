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
  allowedCallerE164: string;
  forwardToE164?: string;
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
  threadId?: string;
  issuedAt: number;
  expiresAt: number;
}

/**
 * Enforces fail-closed webhook authentication, outbound destination pinning,
 * single-use expiring outbound nonces, single-use CallSid-bound WebSocket
 * stream tokens, and Twilio Media Streams `start` frame binding checks.
 */
export class TwilioVoiceSecurityGuard {
  private static readonly ACCOUNT_SID_RE = /^AC[0-9a-fA-F]{32}$/;
  private static readonly CALL_SID_RE = /^CA[0-9a-fA-F]{32}$/;
  private static readonly E164_RE = /^\+[1-9]\d{6,14}$/;
  private static readonly URL_SAFE_TOKEN_RE = /^[A-Za-z0-9_-]+$/;

  private readonly accountSid: string;
  private readonly phoneNumberE164: string;
  private readonly allowedCallerE164: string;
  private readonly forwardToE164: string;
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
      throw new Error('Invalid pinned Twilio phoneNumberE164 format');
    }
    if (!TwilioVoiceSecurityGuard.E164_RE.test(config.allowedCallerE164)) {
      throw new Error('Invalid pinned allowedCallerE164 format');
    }
    if (config.forwardToE164 !== undefined && !TwilioVoiceSecurityGuard.E164_RE.test(config.forwardToE164)) {
      throw new Error('Invalid pinned forwardToE164 format');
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
    this.allowedCallerE164 = config.allowedCallerE164;
    this.forwardToE164 = config.forwardToE164 ?? config.allowedCallerE164;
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

  getAllowedCallerE164(): string {
    return this.allowedCallerE164;
  }

  getForwardToE164(): string {
    return this.forwardToE164;
  }

  validateOutboundDestination(to: string): OutboundDestinationValidationResult {
    const normalized = typeof to === 'string' ? to.trim() : '';
    if (!TwilioVoiceSecurityGuard.E164_RE.test(normalized)) {
      return {
        ok: false,
        statusCode: 400,
        reason: 'Outbound destination must be a valid E.164 phone number',
      };
    }

    if (normalized !== this.allowedCallerE164) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound destination is not authorized for the pinned caller',
      };
    }

    return {
      ok: true,
      normalizedTo: normalized,
    };
  }

  issueOutboundNonce(options?: { threadId?: string }): IssuedOutboundNonce {
    const currentTime = this.now();
    this.pruneExpiredOutboundNonces(currentTime);

    const nonce = this.generateUniqueToken(this.outboundNonces);
    const expiresAt = currentTime + this.outboundNonceTtlMs;

    this.outboundNonces.set(nonce, {
      nonce,
      threadId: options?.threadId,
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

    if (from === this.allowedCallerE164) {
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

    return {
      ok: true,
      decision: 'forward',
      forwardToE164: this.forwardToE164,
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

    if (params.To !== this.allowedCallerE164) {
      return {
        ok: false,
        statusCode: 403,
        reason: 'Outbound webhook To number does not match pinned allowed caller',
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

  toJSON(): { accountSid: string; phoneNumberE164: string; allowedCallerE164: string; forwardToE164: string } {
    return {
      accountSid: this.accountSid,
      phoneNumberE164: this.phoneNumberE164,
      allowedCallerE164: this.allowedCallerE164,
      forwardToE164: this.forwardToE164,
    };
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
