// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ModelRecoveryPolicy } from '../../../languagemodels/ModelRecoveryPolicy';
import { CliFaultError, isPermanentCliFailure } from '../../../languagemodels/cliFaultRecovery';
import { QuotaExceeded, RateLimited, UsageLimitReached, legacyProviderFailure } from '../../../languagemodels/failures';
import { classifyLLMFailure } from '../../../languagemodels/providerRecovery';

/**
 * During the Codex bridge outage every upstream 429 surfaced as "Codex is rate
 * limited" and was retried. OpenAI uses 429 for two different things: a short
 * `rate_limit_exceeded` (retry after a few seconds) and a ChatGPT plan cap
 * `usage_limit_reached` (no retry helps until it resets). These run the real
 * classifiers on the text the Codex CLI reports.
 */
const usageBody = JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', plan_type: 'plus', resets_in_seconds: 1800 } });
const usageCliText = `unexpected status 429 Too Many Requests: ${ usageBody }`;
const usageCliPhrase = 'You\'ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again in 2 hours 5 minutes.';
const rateCliText = 'exceeded retry limit, last status: 429 Too Many Requests, request id: req_1. Rate limit reached for gpt-5 on requests per min. Please try again in 9s.';
const policy = new ModelRecoveryPolicy();

describe('Codex 429: plan usage cap vs short rate limit', () => {
  it('classifies a usage_limit_reached 429 as quota with its reset, and never retries the same model', () => {
    // risk: a plan cap retried in a tight loop and reported as a transient rate limit
    const failure = legacyProviderFailure('codex', usageCliText);

    expect(failure).toBeInstanceOf(UsageLimitReached);
    expect(failure).toBeInstanceOf(QuotaExceeded);
    expect(failure).not.toBeInstanceOf(RateLimited);
    expect(failure.message).toBe('Codex usage limit reached on the connected ChatGPT account; resets in 30 min.');
    expect((failure as UsageLimitReached).retryAfterSeconds).toBe(1800);
    // CodexService rejects permanent failures without re-running the CLI.
    expect(isPermanentCliFailure(failure)).toBe(true);

    const recovery = classifyLLMFailure(failure);
    expect(recovery.kind).toBe('quota');
    expect(recovery.retryPrimary).toBe(false);
    expect(policy.additionalAttempts(recovery)).toBe(0);
    expect(recovery.userMessage).toBe(failure.message);
    expect(recovery.retryAfterSeconds).toBe(1800);
  });

  it('recognises the Codex CLI usage-limit sentence and its "try again in" reset', () => {
    // risk: the CLI's own plan-cap message falling through to an unknown, retried failure
    const failure = legacyProviderFailure('codex', new Error(usageCliPhrase));

    expect(failure).toBeInstanceOf(UsageLimitReached);
    expect(failure.message).toBe('Codex usage limit reached on the connected ChatGPT account; resets in 2 h 5 min.');
    expect(classifyLLMFailure(failure)).toMatchObject({ kind: 'quota', retryPrimary: false });
  });

  it('still reads a usage cap as quota when it is wrapped in a CLI fault', () => {
    // risk: a wrapped plan cap from a run with an uncertain tool losing its meaning
    const wrapped = new CliFaultError('process_exit', `Codex: ${ usageCliText }`);
    const recovery = classifyLLMFailure(wrapped);

    expect(recovery.kind).toBe('quota');
    expect(recovery.retryPrimary).toBe(false);
    expect(recovery.userMessage).toBe('Codex usage limit reached on the connected ChatGPT account; resets in 30 min.');
  });

  it('keeps a rate_limit_exceeded 429 as a retryable rate limit that names Codex and the wait', () => {
    // risk: a short rate limit turned into a hard stop, or a message that hides who is limited and for how long
    const failure = legacyProviderFailure('codex', rateCliText);

    expect(failure).toBeInstanceOf(RateLimited);
    expect(failure).not.toBeInstanceOf(QuotaExceeded);
    expect(failure.message).toBe('Codex is rate limited; it asked to wait 9 s before retrying.');
    expect((failure as RateLimited).retryAfterSeconds).toBe(9);
    // Model routing cools the provider until the provider-named time.
    expect((failure as RateLimited).headers).toEqual({ 'retry-after': '9' });

    const recovery = classifyLLMFailure(failure);
    expect(recovery.kind).toBe('rate_limit');
    expect(recovery.retryPrimary).toBe(true);
    expect(recovery.retryAfterSeconds).toBe(9);
  });

  it('does not re-run the same model inside the turn when the rate limit asks for a long wait', () => {
    // risk: same-model retries seconds apart against a provider that said to wait minutes
    const failure = legacyProviderFailure('codex', '429 Too Many Requests: rate limit exceeded, retry-after: 120');
    const recovery = classifyLLMFailure(failure);

    expect(failure).toBeInstanceOf(RateLimited);
    expect(failure.message).toBe('Codex is rate limited; it asked to wait 2 min before retrying.');
    expect(recovery).toMatchObject({ kind: 'rate_limit', retryPrimary: false, fallbackAllowed: true, retryAfterSeconds: 120 });
  });

  it('tells an account without Codex on its plan apart from a usage cap', () => {
    // risk: telling someone to wait for a reset that will never come
    const failure = legacyProviderFailure('codex', 'unexpected status 429: {"error":{"type":"usage_not_included"}}');

    expect(failure).toBeInstanceOf(QuotaExceeded);
    expect(failure.message).toBe('Codex isn\'t included in the connected ChatGPT account\'s plan. Upgrade the plan or connect another account.');
    expect(classifyLLMFailure(failure)).toMatchObject({ kind: 'quota', retryPrimary: false });
  });
});
