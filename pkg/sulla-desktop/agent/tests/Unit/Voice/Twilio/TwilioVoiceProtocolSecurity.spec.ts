// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import {
  HmacTwilioSignatureVerifier,
  TwilioMediaStreamSession,
  TwilioVoiceDefaults,
  TwilioVoiceHttpServer,
  TwilioVoiceSecurityGuard,
  TwilioVoiceTokenRedactor,
  TwilioVoiceTwimlBuilder,
  type TwilioMediaFrameEvent,
  type TwilioMediaMarkEvent,
  type TwilioMediaStartEvent,
  type TwilioMediaStopEvent,
} from '@pkg/main/voice/twilio/protocol';

const ACCOUNT_SID = 'AC11111111111111111111111111111111';
const OTHER_ACCOUNT_SID = 'AC22222222222222222222222222222222';
const CALL_SID = 'CA11111111111111111111111111111111';
const OTHER_CALL_SID = 'CA22222222222222222222222222222222';
const STREAM_SID = 'MZ11111111111111111111111111111111';
const BUSINESS_NUMBER = '+15550100200';
const ALLOWED_CALLER = '+15550100100';
const ALLOWED_CALLER_2 = '+15550100101';
const OTHER_CALLER = '+15550100999';
const PUBLIC_ORIGIN = 'https://synthetic-voice-test.trycloudflare.com';
const AUTH_TOKEN = 'synthetic-twilio-auth-token-0123456789abcdef';

function computeTwilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const sortedKeys = Object.keys(params).sort();
  let payload = url;
  for (const key of sortedKeys) {
    payload += key + (params[key] ?? '');
  }
  return crypto.createHmac('sha1', authToken).update(payload, 'utf8').digest('base64');
}

interface HttpResponseSnapshot {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function sendLoopbackHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<HttpResponseSnapshot> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

function encodeForm(params: Record<string, string>): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    search.set(k, v);
  }
  return search.toString();
}

function waitForWsOpen(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

function waitForWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
}

function waitForWsUnexpectedStatus(ws: WebSocket): Promise<number> {
  return new Promise((resolve, reject) => {
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    ws.once('open', () => reject(new Error('Expected WebSocket upgrade rejection, but it opened')));
  });
}

function waitForWsMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    ws.once('message', (data) => {
      try {
        resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    ws.once('error', reject);
  });
}

const activeServers: TwilioVoiceHttpServer[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await srv.stop();
  }
});

describe('Epic F Story 1 & 7 — TwilioVoiceTwimlBuilder', () => {
  // Story: Allowed inbound/outbound calls receive valid XML-escaped <Connect><Stream> TwiML and other callers forward via <Dial timeout="30">
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#1, #7)
  // Catches: unescaped XML injection in TwiML attributes/parameters or invalid protocol/phone number accepted
  it('generates strictly XML-escaped <Connect><Stream> and <Dial timeout="30"> TwiML and rejects invalid inputs', () => {
    const builder = new TwilioVoiceTwimlBuilder();

    const connectXml = builder.buildConnectStream({
      streamWssUrl: 'wss://voice.trycloudflare.com/twilio/voice/stream/tok_123?a=1&b="x"',
      callSid: CALL_SID,
      direction: 'inbound',
      customParameters: {
        callSid: 'CA00000000000000000000000000000000', // must not overwrite bound callSid
        direction: 'outbound', // must not overwrite bound direction
        note: `<script>&"'</script>`,
      },
    });

    expect(connectXml).toContain('<Connect><Stream url="wss://voice.trycloudflare.com/twilio/voice/stream/tok_123?a=1&amp;b=&quot;x&quot;">');
    expect(connectXml).toContain(`<Parameter name="callSid" value="${ CALL_SID }"/>`);
    expect(connectXml).toContain('<Parameter name="direction" value="inbound"/>');
    expect(connectXml).toContain('<Parameter name="note" value="&lt;script&gt;&amp;&quot;&apos;&lt;/script&gt;"/>');
    expect(connectXml).not.toContain('CA00000000000000000000000000000000');

    const forwardXml = builder.buildForwardDial(ALLOWED_CALLER);
    expect(forwardXml).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="30">${ ALLOWED_CALLER }</Dial></Response>`,
    );

    // Rejects insecure schemes, malformed CallSids, and XML-injection phone numbers.
    expect(() => builder.buildConnectStream({
      streamWssUrl: 'ws://127.0.0.1/twilio/voice/stream/tok',
      callSid: CALL_SID,
      direction: 'inbound',
    })).toThrow(/wss:\/\//);
    expect(() => builder.buildConnectStream({
      streamWssUrl: 'wss://voice.trycloudflare.com/twilio/voice/stream/tok',
      callSid: 'BAD_SID',
      direction: 'inbound',
    })).toThrow(/CallSid/);
    expect(() => builder.buildForwardDial('+15550100100</Dial><Redirect>https://evil.test</Redirect>')).toThrow(/E\.164/);
    expect(() => builder.buildForwardDial(ALLOWED_CALLER, 0)).toThrow(/timeoutSeconds/);
    expect(() => builder.buildForwardDial(ALLOWED_CALLER, 601)).toThrow(/timeoutSeconds/);

    // buildRedirect escapes XML, respects GET/POST, and rejects tunnel or voice bridge URLs.
    expect(builder.buildRedirect('https://pbx.example.test/ivr?a=1&b="2"', 'GET')).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="GET">https://pbx.example.test/ivr?a=1&amp;b=&quot;2&quot;</Redirect></Response>',
    );
    expect(builder.buildRedirect('https://pbx.example.test/ivr')).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="POST">https://pbx.example.test/ivr</Redirect></Response>',
    );
    expect(() => builder.buildRedirect('https://stale.trycloudflare.com/ivr')).toThrow(/tunnel|webhook/i);
    expect(() => builder.buildRedirect('https://abc.trycloudflare.com./hook')).toThrow(/tunnel|webhook/i);
    expect(() => builder.buildRedirect('https://trycloudflare.com./hook')).toThrow(/tunnel|webhook/i);
    expect(() => builder.buildRedirect('https://pbx.example.test/twilio/voice/inbound/tok')).toThrow(/tunnel|webhook/i);
    expect(() => builder.buildRedirect('ftp://pbx.example.test/ivr')).toThrow(/http:|https:/);

    // buildReject emits polite <Say><Hangup/> TwiML.
    expect(builder.buildReject()).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>This line is not configured to accept calls from your number.</Say><Hangup/></Response>',
    );
  });
});

describe('Epic F Story 7 — HmacTwilioSignatureVerifier', () => {
  // Story: When a Twilio Auth Token is configured, webhook requests fail closed unless X-Twilio-Signature matches canonical HTTPS HMAC-SHA1
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: broken HMAC-SHA1 canonicalization, missing signature accepted, or Auth Token leaked in serialization
  it('verifies valid canonical HMAC-SHA1 signatures, fails closed on missing/tampered signatures, and never serializes the secret', () => {
    const verifier = new HmacTwilioSignatureVerifier(AUTH_TOKEN);
    expect(verifier.isConfigured()).toBe(true);

    const url = `${ PUBLIC_ORIGIN }/twilio/voice/inbound/path-token-123`;
    const params = { To: BUSINESS_NUMBER, From: ALLOWED_CALLER, AccountSid: ACCOUNT_SID, CallSid: CALL_SID };
    const validSig = computeTwilioSignature(AUTH_TOKEN, url, params);

    expect(verifier.verify({ url, params, signatureHeader: validSig })).toBe(true);
    expect(verifier.verify({ url, params, signatureHeader: undefined })).toBe(false);
    expect(verifier.verify({ url, params, signatureHeader: '' })).toBe(false);
    expect(verifier.verify({ url, params, signatureHeader: `${ validSig }X` })).toBe(false);
    expect(verifier.verify({ url, params: { ...params, From: OTHER_CALLER }, signatureHeader: validSig })).toBe(false);
    expect(verifier.verify({ url: url.replace('https://', 'http://'), params, signatureHeader: validSig })).toBe(false);

    // Must never leak Auth Token in string/JSON representations.
    expect(verifier.toString()).not.toContain(AUTH_TOKEN);
    expect(JSON.stringify(verifier)).not.toContain(AUTH_TOKEN);

    // Unconfigured verifier (API-key-only account) reports isConfigured()=false.
    const unconfigured = new HmacTwilioSignatureVerifier('');
    expect(unconfigured.isConfigured()).toBe(false);
    expect(unconfigured.verify({ url, params, signatureHeader: undefined })).toBe(true);
  });
});

describe('Epic F Story 1 & 7 — TwilioVoiceSecurityGuard', () => {
  // Story: Only authorized callers in voice_allowed_callers get Media Streams while non-allowed callers forward/redirect/reject safely, and tampered/replayed/expired/swapped tokens fail closed
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#1, #7) & Epic F Option B
  // Catches: unknown callers accessing Media Streams, weak path tokens, swapped outbound To targets, or replayed/expired nonces and stream tokens succeeding
  it('enforces high-entropy path token, multi-caller inbound routing, target-bound single-use expiring outbound nonces, and CallSid-bound stream tokens', async () => {
    let clock = 1_700_000_000_000;
    const verifier = new HmacTwilioSignatureVerifier(AUTH_TOKEN);

    // Fail-closed constructor: empty allowedCallersE164 or tunnel preservedVoiceUrl rejected.
    expect(() => new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [],
      signatureVerifier: verifier,
    })).toThrow(/non-empty/);
    expect(() => new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      preservedVoiceUrl: 'https://stale.trycloudflare.com/voice',
      signatureVerifier: verifier,
    })).toThrow(/tunnel|webhook/i);
    expect(() => new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      preservedVoiceUrl: 'https://abc.trycloudflare.com./hook',
      signatureVerifier: verifier,
    })).toThrow(/tunnel|webhook/i);
    expect(() => new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      preservedVoiceUrl: 'https://trycloudflare.com./hook',
      signatureVerifier: verifier,
    })).toThrow(/tunnel|webhook/i);

    const guard = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER, ALLOWED_CALLER_2],
      forwardToE164: ALLOWED_CALLER,
      signatureVerifier: verifier,
      outboundNonceTtlMs: 5_000,
      streamTokenTtlMs: 3_000,
      now: () => clock,
    });

    // Generated path token must have >= 24 bytes of entropy (>= 32 base64url characters).
    const pathToken = guard.getWebhookToken();
    expect(Buffer.from(pathToken, 'base64url').length).toBeGreaterThanOrEqual(TwilioVoiceDefaults.MIN_TOKEN_BYTES);
    expect(guard.toString()).not.toContain(pathToken);
    expect(JSON.stringify(guard)).not.toContain(pathToken);

    const inboundUrl = `${ PUBLIC_ORIGIN }/twilio/voice/inbound/${ pathToken }`;
    const allowedParams = {
      AccountSid: ACCOUNT_SID,
      To: BUSINESS_NUMBER,
      From: ALLOWED_CALLER,
      CallSid: CALL_SID,
      Direction: 'inbound',
    };

    // Every caller in allowedCallersE164 gets a stream token bound to exact CallSid & AccountSid.
    const allowedAuth = await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, allowedParams),
      params: allowedParams,
    });
    expect(allowedAuth.ok).toBe(true);
    if (!allowedAuth.ok || allowedAuth.decision !== 'stream') throw new Error('expected stream decision');
    expect(allowedAuth.binding.callSid).toBe(CALL_SID);
    expect(allowedAuth.binding.accountSid).toBe(ACCOUNT_SID);

    const allowedParams2 = { ...allowedParams, From: ALLOWED_CALLER_2, CallSid: OTHER_CALL_SID };
    const allowedAuth2 = await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, allowedParams2),
      params: allowedParams2,
    });
    expect(allowedAuth2.ok).toBe(true);
    if (!allowedAuth2.ok || allowedAuth2.decision !== 'stream') throw new Error('expected stream decision for 2nd allowed caller');
    expect(allowedAuth2.binding.from).toBe(ALLOWED_CALLER_2);

    // Stream token works once before expiry; replay fails closed (403).
    clock += 2_999;
    const consumed = guard.consumeStreamToken(allowedAuth.streamToken);
    expect(consumed.ok).toBe(true);
    const replayed = guard.consumeStreamToken(allowedAuth.streamToken);
    expect(replayed).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    // Expired stream token fails closed at exact TTL boundary.
    const expiringAuth = await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, allowedParams),
      params: allowedParams,
    });
    if (!expiringAuth.ok || expiringAuth.decision !== 'stream') throw new Error('expected stream decision');
    clock += 3_000;
    expect(guard.consumeStreamToken(expiringAuth.streamToken)).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    // Any non-allowed caller forwards to configured voice_forward_to (never streams).
    const otherParams = { ...allowedParams, From: OTHER_CALLER };
    const forwardAuth = await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, otherParams),
      params: otherParams,
    });
    expect(forwardAuth).toEqual({ ok: true, decision: 'forward', forwardToE164: ALLOWED_CALLER });

    // Break-it checks: wrong path token, invalid signature, mismatched AccountSid, wrong To, missing From, outbound direction on inbound.
    const wrongPath = await guard.authorizeInboundWebhook({
      pathToken: 'wrong-path-token',
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, allowedParams),
      params: allowedParams,
    });
    expect(wrongPath).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    const badSig = await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: 'invalid-signature',
      params: allowedParams,
    });
    expect(badSig).toEqual(expect.objectContaining({ ok: false, statusCode: 401 }));

    const badAccount = { ...allowedParams, AccountSid: OTHER_ACCOUNT_SID };
    expect(await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, badAccount),
      params: badAccount,
    })).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    const missingFrom = { AccountSid: ACCOUNT_SID, To: BUSINESS_NUMBER, CallSid: CALL_SID, Direction: 'inbound' };
    expect(await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, missingFrom),
      params: missingFrom,
    })).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    const wrongDirection = { ...allowedParams, Direction: 'outbound-api' };
    expect(await guard.authorizeInboundWebhook({
      pathToken,
      canonicalUrl: inboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, inboundUrl, wrongDirection),
      params: wrongDirection,
    })).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    // Multi-caller outbound destination validation: omitting `to` fails 400 (no phone numbers echoed); non-member fails 403 (no phone numbers echoed).
    const omittedMulti = guard.validateOutboundDestination(undefined);
    expect(omittedMulti).toEqual(expect.objectContaining({ ok: false, statusCode: 400 }));
    if (!omittedMulti.ok) {
      expect(omittedMulti.reason).not.toContain(ALLOWED_CALLER);
      expect(omittedMulti.reason).not.toContain(ALLOWED_CALLER_2);
    }

    const forbiddenDest = guard.validateOutboundDestination(OTHER_CALLER);
    expect(forbiddenDest).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));
    if (!forbiddenDest.ok) {
      expect(forbiddenDest.reason).not.toContain(OTHER_CALLER);
      expect(forbiddenDest.reason).not.toContain(ALLOWED_CALLER);
    }
    expect(guard.validateOutboundDestination(ALLOWED_CALLER)).toEqual({ ok: true, normalizedTo: ALLOWED_CALLER });
    expect(guard.validateOutboundDestination(ALLOWED_CALLER_2)).toEqual({ ok: true, normalizedTo: ALLOWED_CALLER_2 });
    expect(guard.validateOutboundDestination('not-a-phone')).toEqual(expect.objectContaining({ ok: false, statusCode: 400 }));

    // Single-caller guard auto-selects when `to` is omitted.
    const singleGuard = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      signatureVerifier: verifier,
    });
    expect(singleGuard.validateOutboundDestination(undefined)).toEqual({ ok: true, normalizedTo: ALLOWED_CALLER });

    // Outbound nonce bound to exact targetToE164: swapping params.To even to another allowed caller MUST fail closed 403!
    const { nonce: swappedNonce } = guard.issueOutboundNonce(ALLOWED_CALLER, 'thread-swap-test');
    const swappedUrl = `${ PUBLIC_ORIGIN }/twilio/voice/outbound/${ pathToken }/${ swappedNonce }`;
    const swappedParams = {
      AccountSid: ACCOUNT_SID,
      Direction: 'outbound-api',
      From: BUSINESS_NUMBER,
      To: ALLOWED_CALLER_2, // valid allowed caller, but NOT the nonce's targetToE164!
      CallSid: CALL_SID,
    };
    expect(await guard.authorizeOutboundWebhook({
      pathToken,
      outboundNonce: swappedNonce,
      canonicalUrl: swappedUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, swappedUrl, swappedParams),
      params: swappedParams,
    })).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    const { nonce } = guard.issueOutboundNonce(ALLOWED_CALLER, 'thread-voice-1');
    const outboundUrl = `${ PUBLIC_ORIGIN }/twilio/voice/outbound/${ pathToken }/${ nonce }`;
    const outboundParams = {
      AccountSid: ACCOUNT_SID,
      Direction: 'outbound-api',
      From: BUSINESS_NUMBER,
      To: ALLOWED_CALLER,
      CallSid: CALL_SID,
    };
    const outboundAuth = await guard.authorizeOutboundWebhook({
      pathToken,
      outboundNonce: nonce,
      canonicalUrl: outboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, outboundUrl, outboundParams),
      params: outboundParams,
    });
    expect(outboundAuth.ok).toBe(true);
    if (!outboundAuth.ok) throw new Error('expected outbound stream');
    expect(outboundAuth.binding.threadId).toBe('thread-voice-1');

    // Replaying the same outbound nonce fails closed.
    const replayOutbound = await guard.authorizeOutboundWebhook({
      pathToken,
      outboundNonce: nonce,
      canonicalUrl: outboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, outboundUrl, outboundParams),
      params: outboundParams,
    });
    expect(replayOutbound).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    // Expired outbound nonce fails closed.
    const expiredNonce = guard.issueOutboundNonce(ALLOWED_CALLER);
    clock += 5_000;
    const expiredOutboundUrl = `${ PUBLIC_ORIGIN }/twilio/voice/outbound/${ pathToken }/${ expiredNonce.nonce }`;
    expect(await guard.authorizeOutboundWebhook({
      pathToken,
      outboundNonce: expiredNonce.nonce,
      canonicalUrl: expiredOutboundUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, expiredOutboundUrl, outboundParams),
      params: outboundParams,
    })).toEqual(expect.objectContaining({ ok: false, statusCode: 403 }));

    // verifyStreamStart requires exact CallSid & AccountSid match.
    expect(guard.verifyStreamStart(outboundAuth.binding, { accountSid: ACCOUNT_SID, callSid: CALL_SID })).toEqual({ ok: true });
    expect(guard.verifyStreamStart(outboundAuth.binding, { accountSid: OTHER_ACCOUNT_SID, callSid: CALL_SID }).ok).toBe(false);
    expect(guard.verifyStreamStart(outboundAuth.binding, { accountSid: ACCOUNT_SID, callSid: OTHER_CALL_SID }).ok).toBe(false);
  });

  // Story: When voice_forward_to is blank (Case B), non-allowed inbound callers redirect to the preserved non-tunnel voiceUrl or politely hang up if none existed
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: silently streaming unknown callers or crashing when voice_forward_to is unset
  it('Case B (no voice_forward_to): redirects non-allowed callers to preservedVoiceUrl when present or rejects when absent', async () => {
    const verifier = new HmacTwilioSignatureVerifier(AUTH_TOKEN);
    const otherParams = {
      AccountSid: ACCOUNT_SID,
      To: BUSINESS_NUMBER,
      From: OTHER_CALLER,
      CallSid: CALL_SID,
      Direction: 'inbound',
    };

    const redirectGuard = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      preservedVoiceUrl: 'https://pbx.example.test/ivr',
      preservedVoiceMethod: 'GET',
      signatureVerifier: verifier,
    });
    const rUrl = `${ PUBLIC_ORIGIN }/twilio/voice/inbound/${ redirectGuard.getWebhookToken() }`;
    expect(await redirectGuard.authorizeInboundWebhook({
      pathToken: redirectGuard.getWebhookToken(),
      canonicalUrl: rUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, rUrl, otherParams),
      params: otherParams,
    })).toEqual({
      ok: true,
      decision: 'redirect',
      redirectUrl: 'https://pbx.example.test/ivr',
      redirectMethod: 'GET',
    });

    const rejectGuard = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      signatureVerifier: verifier,
    });
    const jUrl = `${ PUBLIC_ORIGIN }/twilio/voice/inbound/${ rejectGuard.getWebhookToken() }`;
    expect(await rejectGuard.authorizeInboundWebhook({
      pathToken: rejectGuard.getWebhookToken(),
      canonicalUrl: jUrl,
      signatureHeader: computeTwilioSignature(AUTH_TOKEN, jUrl, otherParams),
      params: otherParams,
    })).toEqual({ ok: true, decision: 'reject' });
  });
});

describe('Epic F Story 7 — TwilioVoiceTokenRedactor', () => {
  // Story: Bridge logs, errors, and metadata never expose webhook tokens, outbound nonces, stream tokens, or Vault secrets
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: secret tokens or credentials leaking into Desktop logs or error traces
  it('redacts path tokens, stream URLs, KV/JSON credential fields, Authorization headers, registered secrets, and circular metadata', () => {
    const rawSecret = 'sk_secret_token+with/special=chars';
    const redactor = new TwilioVoiceTokenRedactor([rawSecret]);

    const inbound = `${ PUBLIC_ORIGIN }/twilio/voice/inbound/pathSecretABC123`;
    const outbound = `${ PUBLIC_ORIGIN }/twilio/voice/outbound/pathSecretABC123/nonceXYZ789`;
    const stream = `wss://synthetic-voice-test.trycloudflare.com/twilio/voice/stream/streamTok999`;

    expect(redactor.redactUrl(inbound)).toBe(`${ PUBLIC_ORIGIN }/twilio/voice/inbound/<REDACTED>`);
    expect(redactor.redactUrl(outbound)).toBe(`${ PUBLIC_ORIGIN }/twilio/voice/outbound/<REDACTED>/<REDACTED>`);
    expect(redactor.redactUrl(stream)).toBe('wss://synthetic-voice-test.trycloudflare.com/twilio/voice/stream/<REDACTED>');

    const mixedLog = `Authorization: Basic dXNlcjpwYXNz; authToken=myTok; secret=${ rawSecret }; encoded=${ encodeURIComponent(rawSecret) }`;
    const redactedLog = redactor.redactString(mixedLog);
    expect(redactedLog).not.toContain('dXNlcjpwYXNz');
    expect(redactedLog).not.toContain('myTok');
    expect(redactedLog).not.toContain(rawSecret);
    expect(redactedLog).not.toContain(encodeURIComponent(rawSecret));

    // Nested metadata, circular references, and wrapped logger output stay redacted.
    const meta: Record<string, unknown> = {
      voiceUrl: inbound,
      apiKeySecret: 'super-secret',
      nested: { err: new Error(`Failed hitting ${ stream } with ${ rawSecret }`) },
    };
    meta.self = meta;

    const infoSpy = vi.fn();
    const wrapped = redactor.wrapLogger({ info: infoSpy });
    wrapped.info(`Webhook ${ outbound }`, meta);

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const [loggedMsg, loggedMeta] = infoSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(loggedMsg).not.toContain('pathSecretABC123');
    expect(loggedMsg).not.toContain('nonceXYZ789');
    expect(loggedMeta.voiceUrl).toBe('<REDACTED>');
    expect(loggedMeta.apiKeySecret).toBe('<REDACTED>');
    expect(JSON.stringify(loggedMeta)).not.toContain('streamTok999');
    expect(JSON.stringify(loggedMeta)).not.toContain(rawSecret);
  });

  // Story: Serialized JSON HTTP headers containing Basic/Bearer Authorization credentials are redacted before logging
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7)
  // Catches: JSON-stringified request headers leaking Twilio Basic Auth credentials through redactString()
  it('redacts JSON-encoded Authorization header credentials in redactString()', () => {
    const redactor = new TwilioVoiceTokenRedactor();
    const serializedHeaders = '{"authorization":"Basic dXNlcjpzZWNyZXQ=","x-twilio-signature":"sig123"}';
    const redacted = redactor.redactString(serializedHeaders);

    expect(redacted).not.toContain('dXNlcjpzZWNyZXQ=');
    expect(redacted).not.toContain('sig123');
  });
});

describe('Epic F Story 1, 7 & 8a — TwilioVoiceHttpServer & TwilioMediaStreamSession (Loopback)', () => {
  function createLoopbackStack(options?: {
    authToken?: string | null;
    startTimeoutMs?: number;
    maxBodyBytes?: number;
    forwardToE164?: string | null;
    preservedVoiceUrl?: string;
    preservedVoiceMethod?: 'GET' | 'POST';
  }) {
    const verifier = new HmacTwilioSignatureVerifier(options?.authToken ?? AUTH_TOKEN);
    const resolvedForwardTo = options?.forwardToE164 === undefined ? ALLOWED_CALLER : (options.forwardToE164 ?? undefined);
    const guard = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER, ALLOWED_CALLER_2],
      ...(resolvedForwardTo !== undefined ? { forwardToE164: resolvedForwardTo } : {}),
      ...(options?.preservedVoiceUrl !== undefined
        ? { preservedVoiceUrl: options.preservedVoiceUrl, preservedVoiceMethod: options.preservedVoiceMethod ?? 'POST' }
        : {}),
      signatureVerifier: verifier,
    });
    const twimlBuilder = new TwilioVoiceTwimlBuilder();
    const sessions: TwilioMediaStreamSession[] = [];
    const server = new TwilioVoiceHttpServer({
      securityGuard: guard,
      twimlBuilder,
      onSessionConnected: session => sessions.push(session),
      startTimeoutMs: options?.startTimeoutMs ?? 500,
      maxBodyBytes: options?.maxBodyBytes,
    });
    server.setCanonicalPublicOrigin(PUBLIC_ORIGIN);
    activeServers.push(server);
    return { guard, server, sessions };
  }

  // Story: The voice HTTP/WS server binds strictly to loopback and ignores spoofed Host/X-Forwarded headers
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#1, #7)
  // Catches: binding on 0.0.0.0 LAN interfaces or trusting attacker-controlled Host/X-Forwarded headers in TwiML/signature checks
  it('refuses non-loopback host binding and routes inbound allowed caller to Media Streams while forwarding other callers', async () => {
    const verifier = new HmacTwilioSignatureVerifier(AUTH_TOKEN);
    const guardForReject = new TwilioVoiceSecurityGuard({
      accountSid: ACCOUNT_SID,
      phoneNumberE164: BUSINESS_NUMBER,
      allowedCallersE164: [ALLOWED_CALLER],
      forwardToE164: ALLOWED_CALLER,
      signatureVerifier: verifier,
    });
    expect(() => new TwilioVoiceHttpServer({
      securityGuard: guardForReject,
      twimlBuilder: new TwilioVoiceTwimlBuilder(),
      onSessionConnected: () => undefined,
      host: '0.0.0.0',
    })).toThrow(/loopback/);

    const { guard, server, sessions } = createLoopbackStack();
    const addr = await server.start();
    expect(addr.host).toBe('127.0.0.1');
    expect(addr.port).toBeGreaterThan(0);

    const pathToken = guard.getWebhookToken();
    const inboundPath = `/twilio/voice/inbound/${ pathToken }`;
    const canonicalUrl = `${ PUBLIC_ORIGIN }${ inboundPath }`;

    // 1) Other business caller forwards to configured voice_forward_to even with spoofed Host/X-Forwarded headers.
    const otherParams = {
      AccountSid: ACCOUNT_SID,
      To: BUSINESS_NUMBER,
      From: OTHER_CALLER,
      CallSid: CALL_SID,
      Direction: 'inbound',
    };
    const otherRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: inboundPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'Host': 'evil.attacker.invalid',
        'X-Forwarded-Host': 'evil.attacker.invalid',
        'X-Forwarded-Proto': 'http',
        'X-Twilio-Signature': computeTwilioSignature(AUTH_TOKEN, canonicalUrl, otherParams),
      },
      body: encodeForm(otherParams),
    });
    expect(otherRes.statusCode).toBe(200);
    expect(otherRes.headers['content-type']).toContain('text/xml');
    expect(otherRes.body).toBe(
      `<?xml version="1.0" encoding="UTF-8"?><Response><Dial timeout="30">${ ALLOWED_CALLER }</Dial></Response>`,
    );

    // 2) Allowed caller receives <Connect><Stream> with pinned PUBLIC_ORIGIN (ignoring spoofed Host) and connects over WS.
    const allowedParams = { ...otherParams, From: ALLOWED_CALLER };
    const allowedRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: inboundPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Host': 'evil.attacker.invalid',
        'X-Forwarded-Host': 'evil.attacker.invalid',
        'X-Twilio-Signature': computeTwilioSignature(AUTH_TOKEN, canonicalUrl, allowedParams),
      },
      body: encodeForm(allowedParams),
    });
    expect(allowedRes.statusCode).toBe(200);
    const streamMatch = /<Stream url="wss:\/\/synthetic-voice-test\.trycloudflare\.com\/twilio\/voice\/stream\/([^"]+)"/.exec(allowedRes.body);
    expect(streamMatch).not.toBeNull();
    const streamToken = streamMatch![1];

    // Connect WebSocket using the single-use stream token and verify full Twilio Media Streams framing.
    const ws = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ streamToken }`);
    await waitForWsOpen(ws);
    expect(sessions).toHaveLength(1);
    expect(server.getActiveSessionCount()).toBe(1);

    const session = sessions[0];
    const receivedStarts: TwilioMediaStartEvent[] = [];
    const receivedMedia: TwilioMediaFrameEvent[] = [];
    const receivedMarks: TwilioMediaMarkEvent[] = [];
    const receivedStops: TwilioMediaStopEvent[] = [];
    session.setHandlers({
      onStart: evt => receivedStarts.push(evt),
      onMedia: evt => receivedMedia.push(evt),
      onMark: evt => receivedMarks.push(evt),
      onStop: evt => receivedStops.push(evt),
    });

    // Outbound send calls before start return false without throwing.
    expect(session.sendMediaFrame('////')).toBe(false);
    expect(session.sendClear()).toBe(false);

    // Pre-start media frame is ignored.
    ws.send(JSON.stringify({ event: 'media', streamSid: STREAM_SID, media: { track: 'inbound', payload: 'AAAA' } }));

    // Valid start event binds streamSid.
    ws.send(JSON.stringify({
      event: 'start',
      streamSid: STREAM_SID,
      start: { streamSid: STREAM_SID, accountSid: ACCOUNT_SID, callSid: CALL_SID, tracks: ['inbound'] },
    }));

    // Inbound media passes through; outbound track is filtered out; mark & stop pass through.
    ws.send(JSON.stringify({ event: 'media', streamSid: STREAM_SID, media: { track: 'outbound', payload: 'BBBB' } }));
    ws.send(JSON.stringify({ event: 'media', streamSid: STREAM_SID, media: { track: 'inbound', payload: 'CCCC' } }));
    ws.send(JSON.stringify({ event: 'mark', streamSid: STREAM_SID, mark: { name: 'tts-done-1' } }));

    // Wait briefly for frames to process on loopback, then verify outbound sendMediaFrame / sendClear / sendMark.
    await vi.waitFor(() => {
      expect(receivedMarks).toHaveLength(1);
    });

    expect(receivedStarts).toHaveLength(1);
    expect(receivedMedia).toHaveLength(1);
    expect(receivedMedia[0].media.payload).toBe('CCCC');
    expect(session.getStreamSid()).toBe(STREAM_SID);

    const mediaMsgPromise = waitForWsMessage(ws);
    expect(session.sendMediaFrame('////')).toBe(true);
    expect(await mediaMsgPromise).toEqual({
      event: 'media',
      streamSid: STREAM_SID,
      media: { payload: '////' },
    });

    const clearMsgPromise = waitForWsMessage(ws);
    expect(session.sendClear()).toBe(true);
    expect(await clearMsgPromise).toEqual({ event: 'clear', streamSid: STREAM_SID });

    const markMsgPromise = waitForWsMessage(ws);
    expect(session.sendMark('turn-1')).toBe(true);
    expect(await markMsgPromise).toEqual({ event: 'mark', streamSid: STREAM_SID, mark: { name: 'turn-1' } });

    ws.send(JSON.stringify({ event: 'stop', streamSid: STREAM_SID, stop: { accountSid: ACCOUNT_SID, callSid: CALL_SID } }));
    await vi.waitFor(() => expect(receivedStops).toHaveLength(1));

    // Replaying the same stream token on a second WS upgrade fails closed with 403.
    const replayWs = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ streamToken }`);
    expect(await waitForWsUnexpectedStatus(replayWs)).toBe(403);

    // Closing the WS cleans up active session tracking cleanly.
    const closePromise = waitForWsClose(ws);
    ws.close(1000, 'done');
    await closePromise;
    await vi.waitFor(() => expect(server.getActiveSessionCount()).toBe(0));
  });

  // Story: HTTP/WS security guards fail closed on invalid tokens, signatures, methods, content-types, oversized payloads, mismatched CallSid, malformed JSON, and unstarted idle sockets
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#7, #8)
  // Catches: unauthenticated webhook access, DoS body flooding, hijacked CallSid streams, or zombie unstarted WebSocket connections
  it('fails closed on HTTP/WS break-it attacks and malformed/idle Media Streams frames', async () => {
    const { guard, server } = createLoopbackStack({ startTimeoutMs: 60, maxBodyBytes: 256 });
    const addr = await server.start();
    const pathToken = guard.getWebhookToken();
    const inboundPath = `/twilio/voice/inbound/${ pathToken }`;
    const canonicalUrl = `${ PUBLIC_ORIGIN }${ inboundPath }`;

    // Wrong HTTP method -> 405 with Allow: POST.
    const getRes = await sendLoopbackHttpRequest({ port: addr.port, method: 'GET', path: inboundPath });
    expect(getRes.statusCode).toBe(405);
    expect(getRes.headers.allow).toBe('POST');

    // Non-form content-type -> 415.
    const jsonRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: inboundPath,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(jsonRes.statusCode).toBe(415);

    // Oversized body -> 413.
    const bigRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: inboundPath,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `From=${ 'x'.repeat(512) }`,
    });
    expect(bigRes.statusCode).toBe(413);

    // Missing path token -> 404; wrong path token -> 403; invalid signature -> 401.
    const missingTokenRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/twilio/voice/inbound/',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15550100100',
    });
    expect(missingTokenRes.statusCode).toBe(404);

    const wrongTokenRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: '/twilio/voice/inbound/wrong-token',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'From=%2B15550100100',
    });
    expect(wrongTokenRes.statusCode).toBe(403);

    const badSigRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: inboundPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': 'forged-signature',
      },
      body: encodeForm({ AccountSid: ACCOUNT_SID, To: BUSINESS_NUMBER, From: ALLOWED_CALLER, CallSid: CALL_SID }),
    });
    expect(badSigRes.statusCode).toBe(401);

    // Helper to mint a fresh stream token via valid inbound webhook.
    const mintStreamToken = async (): Promise<string> => {
      const params = { AccountSid: ACCOUNT_SID, To: BUSINESS_NUMBER, From: ALLOWED_CALLER, CallSid: CALL_SID, Direction: 'inbound' };
      const res = await sendLoopbackHttpRequest({
        port: addr.port,
        method: 'POST',
        path: inboundPath,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Twilio-Signature': computeTwilioSignature(AUTH_TOKEN, canonicalUrl, params),
        },
        body: encodeForm(params),
      });
      expect(res.statusCode).toBe(200);
      return /\/twilio\/voice\/stream\/([^"]+)/.exec(res.body)![1];
    };

    // Start frame with mismatched CallSid closes with 4003.
    const tokMismatch = await mintStreamToken();
    const wsMismatch = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ tokMismatch }`);
    await waitForWsOpen(wsMismatch);
    const mismatchClosed = waitForWsClose(wsMismatch);
    wsMismatch.send(JSON.stringify({
      event: 'start',
      streamSid: STREAM_SID,
      start: { streamSid: STREAM_SID, accountSid: ACCOUNT_SID, callSid: OTHER_CALL_SID },
    }));
    expect((await mismatchClosed).code).toBe(TwilioMediaStreamSession.CLOSE_CODE_START_REJECTED);

    // Malformed JSON closes with 1003.
    const tokMalformed = await mintStreamToken();
    const wsMalformed = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ tokMalformed }`);
    await waitForWsOpen(wsMalformed);
    const malformedClosed = waitForWsClose(wsMalformed);
    wsMalformed.send('{not-valid-json');
    expect((await malformedClosed).code).toBe(TwilioMediaStreamSession.CLOSE_CODE_MALFORMED_JSON);

    // Idle connection that never sends `start` closes with 4008 after startTimeoutMs.
    const tokIdle = await mintStreamToken();
    const wsIdle = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ tokIdle }`);
    await waitForWsOpen(wsIdle);
    expect((await waitForWsClose(wsIdle)).code).toBe(TwilioMediaStreamSession.CLOSE_CODE_START_TIMEOUT);

    // Sequential double start and double stop are idempotent.
    const sameAddr = await server.start();
    expect(sameAddr.port).toBe(addr.port);
    await server.stop();
    await server.stop();
    expect(server.isRunning()).toBe(false);
  });

  // Story: Outbound voice webhook requires both path token and single-use outbound nonce, returns <Connect><Stream>, and rejects replays
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#3, #7)
  // Catches: replayed outbound webhook URLs opening unauthorized Media Streams or missing nonce enforcement on HTTP endpoint
  it('authorizes outbound webhook once per nonce over HTTP and rejects replayed outbound nonces with 403', async () => {
    const { guard, server, sessions } = createLoopbackStack();
    const addr = await server.start();

    const { nonce } = guard.issueOutboundNonce(ALLOWED_CALLER, 'thread-out-1');
    const outboundUrl = server.getOutboundWebhookUrl(nonce);
    const outboundPath = new URL(outboundUrl).pathname;
    const outboundParams = {
      AccountSid: ACCOUNT_SID,
      Direction: 'outbound-api',
      From: BUSINESS_NUMBER,
      To: ALLOWED_CALLER,
      CallSid: CALL_SID,
    };
    const sig = computeTwilioSignature(AUTH_TOKEN, outboundUrl, outboundParams);

    const firstRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: outboundPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': sig,
      },
      body: encodeForm(outboundParams),
    });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.body).toContain('<Parameter name="direction" value="outbound"/>');

    const streamToken = /\/twilio\/voice\/stream\/([^"]+)/.exec(firstRes.body)![1];
    const ws = new WebSocket(`ws://127.0.0.1:${ addr.port }/twilio/voice/stream/${ streamToken }`);
    await waitForWsOpen(ws);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].getBinding().threadId).toBe('thread-out-1');
    ws.close(1000);
    await waitForWsClose(ws);

    // Replaying the exact same signed outbound webhook URL fails closed with 403.
    const replayRes = await sendLoopbackHttpRequest({
      port: addr.port,
      method: 'POST',
      path: outboundPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': sig,
      },
      body: encodeForm(outboundParams),
    });
    expect(replayRes.statusCode).toBe(403);
  });

  // Story: Over live loopback HTTP when voice_forward_to is blank (Case B), non-allowed inbound callers receive <Redirect> to preservedVoiceUrl or polite <Say><Hangup/> when absent
  // Asked: 2026-12-18 · Source: Epic F Option B Vault-driven voice policy
  // Catches: TwilioVoiceHttpServer failing to serialize redirect or reject TwiML decisions over HTTP
  it('returns <Redirect> or <Say><Hangup/> TwiML over HTTP for non-allowed inbound callers when voice_forward_to is blank', async () => {
    const otherParams = {
      AccountSid: ACCOUNT_SID,
      To: BUSINESS_NUMBER,
      From: OTHER_CALLER,
      CallSid: CALL_SID,
      Direction: 'inbound',
    };

    const redirectStack = createLoopbackStack({
      forwardToE164: null,
      preservedVoiceUrl: 'https://pbx.example.test/ivr',
      preservedVoiceMethod: 'GET',
    });
    const redirectAddr = await redirectStack.server.start();
    const redirectPath = `/twilio/voice/inbound/${ redirectStack.guard.getWebhookToken() }`;
    const redirectRes = await sendLoopbackHttpRequest({
      port: redirectAddr.port,
      method: 'POST',
      path: redirectPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': computeTwilioSignature(AUTH_TOKEN, `${ PUBLIC_ORIGIN }${ redirectPath }`, otherParams),
      },
      body: encodeForm(otherParams),
    });
    expect(redirectRes.statusCode).toBe(200);
    expect(redirectRes.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Redirect method="GET">https://pbx.example.test/ivr</Redirect></Response>',
    );

    const rejectStack = createLoopbackStack({ forwardToE164: null });
    const rejectAddr = await rejectStack.server.start();
    const rejectPath = `/twilio/voice/inbound/${ rejectStack.guard.getWebhookToken() }`;
    const rejectRes = await sendLoopbackHttpRequest({
      port: rejectAddr.port,
      method: 'POST',
      path: rejectPath,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Twilio-Signature': computeTwilioSignature(AUTH_TOKEN, `${ PUBLIC_ORIGIN }${ rejectPath }`, otherParams),
      },
      body: encodeForm(otherParams),
    });
    expect(rejectRes.statusCode).toBe(200);
    expect(rejectRes.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Say>This line is not configured to accept calls from your number.</Say><Hangup/></Response>',
    );
  });

  // Story: Concurrent double start() calls on TwilioVoiceHttpServer deduplicate cleanly without leaking an orphaned listening socket
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#8)
  // Catches: two concurrent start() calls binding two loopback ports and leaking the first server socket permanently after stop()
  it('deduplicates concurrent start() calls onto a single loopback socket and closes it completely on stop()', async () => {
    const { server } = createLoopbackStack();

    const [addr1, addr2] = await Promise.all([server.start(), server.start()]);
    expect(addr1.port).toBe(addr2.port);

    await server.stop();
    expect(server.isRunning()).toBe(false);

    // Neither bound port may still accept connections after stop().
    await expect(sendLoopbackHttpRequest({ port: addr1.port, method: 'GET', path: '/' })).rejects.toThrow();
  });
});
