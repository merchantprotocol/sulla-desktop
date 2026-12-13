// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { OpenAICompatibleService } from '../../../languagemodels/OpenAICompatibleService';

class TestOpenAICompatibleService extends OpenAICompatibleService {
  constructor() {
    super({
      id:           'test-openai-compat',
      name:         'Test',
      defaultModel: 'grok-4.7',
      baseUrl:      'https://example.invalid/v1',
    } as any);
  }

  checkQuotaExhausted(text: string): boolean {
    return this.isQuotaExhausted429(text);
  }

  checkRetryAfter(header: string | null | undefined): number | null {
    return this.parseRetryAfterMs(header);
  }
}

describe('OpenAICompatibleService 429 quota & Retry-After handling', () => {
  const service = new TestOpenAICompatibleService();

  it('recognizes Grok rolling-usage and OpenAI quota exhaustion errors as non-retryable', () => {
    expect(service.checkQuotaExhausted('{"code":"subscription:free-usage-exhausted","error":"You have used all included free usage"}')).toBe(true);
    expect(service.checkQuotaExhausted('{"error":{"code":"insufficient_quota"}}')).toBe(true);
    expect(service.checkQuotaExhausted('{"code":"quota_exceeded"}')).toBe(true);
    expect(service.checkQuotaExhausted('{"error":"Rate limit reached, try again in 5s"}')).toBe(false);
  });

  it('parses Retry-After seconds and clamps within 1s..60s', () => {
    expect(service.checkRetryAfter('12')).toBe(12_000);
    expect(service.checkRetryAfter('0.2')).toBe(1_000);
    expect(service.checkRetryAfter('600')).toBe(60_000);
    expect(service.checkRetryAfter('')).toBeNull();
    expect(service.checkRetryAfter(null)).toBeNull();
  });
});
