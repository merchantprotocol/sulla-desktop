// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { AuthExpired, AuthRevoked, CandidateIncompatible, QuotaExceeded, RateLimited, Transient, Unknown, legacyProviderFailure } from '../../../languagemodels/failures';
import { classifyLLMFailure } from '../../../languagemodels/providerRecovery';

describe('legacyProviderFailure', () => {
  it('does not call generic transport denial revoked authentication', () => {
    // risk: sign-in state corruption
    expect(legacyProviderFailure('codex', new Error('transport forbidden by proxy'))).not.toBeInstanceOf(AuthRevoked);
    expect(legacyProviderFailure('codex', new Error('access denied by provider bridge'))).not.toBeInstanceOf(AuthRevoked);
  });

  it('keeps explicit revocation, quota, and transient failures distinct', () => {
    // risk: actionable provider errors
    expect(legacyProviderFailure('codex', new Error('OAuth token was revoked'))).toBeInstanceOf(AuthRevoked);
    expect(legacyProviderFailure('claude-code', new Error('weekly limit exhausted'))).toBeInstanceOf(QuotaExceeded);
    expect(legacyProviderFailure('codex', new Error('network connection reset'))).toBeInstanceOf(Transient);
  });

  it('classifies Grok HTTP 429 free-usage-exhausted as QuotaExceeded and resource-exhausted RPM as RateLimited', () => {
    // risk: quota exhaustion misclassified as Unknown wastes primary retries and triggers RPM storms
    const grokQuotaError = new Error(
      'HTTP 429: {"code":"subscription:free-usage-exhausted","error":"You\'ve used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 620131/600000. Upgrade to a Grok subscription for higher limits: https://grok.com/supergrok"}',
    );
    const grokRpmError = new Error(
      'HTTP 429: {"code":"resource-exhausted","error":"Too many requests for team team-123 and model grok-4.7. Your team\'s rate limit is — Requests per Minute (actual/limit): 22/21."}',
    );

    const quotaFailure = legacyProviderFailure('grok', grokQuotaError);
    expect(quotaFailure).toBeInstanceOf(QuotaExceeded);
    expect(quotaFailure.status).toBe(429);
    const quotaRecovery = classifyLLMFailure(grokQuotaError);
    expect(quotaRecovery.kind).toBe('quota');
    expect(quotaRecovery.retryPrimary).toBe(false);
    expect(quotaRecovery.fallbackAllowed).toBe(true);

    const rpmFailure = legacyProviderFailure('grok', grokRpmError);
    expect(rpmFailure).toBeInstanceOf(RateLimited);
    expect(rpmFailure.status).toBe(429);
    const rpmRecovery = classifyLLMFailure(grokRpmError);
    expect(rpmRecovery.kind).toBe('rate_limit');
    expect(rpmRecovery.fallbackAllowed).toBe(true);
  });

  it('parses leading HTTP status prefixes before matching bare digits in error bodies', () => {
    // risk: numeric payloads (e.g. token counts containing 401 or 500) misclassifying HTTP 400/429 responses
    expect(legacyProviderFailure('grok', new Error('HTTP 429: {"tokens": 401, "limit": 500}'))).toBeInstanceOf(RateLimited);
    expect(legacyProviderFailure('grok', new Error('HTTP 400: {"error":"invalid parameter 500 at column 401"}'))).toBeInstanceOf(Unknown);
    expect(legacyProviderFailure('grok', new Error('HTTP 402: {"error":"payment required"}'))).toBeInstanceOf(QuotaExceeded);
    expect(legacyProviderFailure('grok', new Error('HTTP 401: {"error":"bad bearer"}'))).toBeInstanceOf(AuthExpired);
    expect(legacyProviderFailure('grok', new Error('HTTP 503: {"error":"upstream busy"}'))).toBeInstanceOf(Transient);
  });

  it('keeps HTTP 401 as AuthExpired even when body mentions quota text, and ignores non-HTTP numeric status', () => {
    // risk: HTTP 401 leaking into failover-eligible QuotaExceeded, or status: 0 disabling HTTP prefix parsing
    const authWithQuotaText = new Error('HTTP 401: {"error":"session limit or quota auth check failed"}');
    const authFailure = legacyProviderFailure('grok', authWithQuotaText);
    expect(authFailure).toBeInstanceOf(AuthExpired);
    expect(authFailure.status).toBe(401);
    expect(classifyLLMFailure(authWithQuotaText).fallbackAllowed).toBe(false);

    const nonHttpStatus = Object.assign(new Error('HTTP 429: Too many requests'), { status: 0 });
    const rateFailure = legacyProviderFailure('grok', nonHttpStatus);
    expect(rateFailure).toBeInstanceOf(RateLimited);
    expect(rateFailure.status).toBe(429);
  });

  it('classifies CandidateIncompatible as fallback-allowed without primary retries unless unsafeToFallback is set', () => {
    const inputLimit = new CandidateIncompatible(
      'antigravity',
      'input_limit',
      'Google Antigravity cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.',
    );
    const recovery = classifyLLMFailure(inputLimit);
    expect(recovery.kind).toBe('candidate_incompatible');
    expect(recovery.retryPrimary).toBe(false);
    expect(recovery.fallbackAllowed).toBe(true);
    expect(recovery.userMessage).toContain('cannot send this turn within its input limit');

    const unsafe = Object.assign(
      new CandidateIncompatible('antigravity', 'input_limit', 'too big'),
      { unsafeToFallback: true },
    );
    const unsafeRecovery = classifyLLMFailure(unsafe);
    expect(unsafeRecovery.fallbackAllowed).toBe(false);
  });
});
