// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { providerFetchMock } = vi.hoisted(() => ({
  providerFetchMock: vi.fn(),
}));

vi.mock('../../../languagemodels/providerBroker', () => ({
  providerFetch: providerFetchMock,
}));

import { QuotaExceeded } from '../../../languagemodels/failures';
import { OpenAICompatibleService } from '../../../languagemodels/OpenAICompatibleService';

class TestOpenAICompatibleService extends OpenAICompatibleService {
  constructor() {
    super({
      id:           'grok',
      name:         'Grok',
      model:        'grok-4.7',
      defaultModel: 'grok-4.7',
      baseUrl:      'https://example.invalid/v1',
      apiKey:       'test-key',
    } as any);
  }

  checkQuotaExhausted(text: string): boolean {
    return this.isQuotaExhausted429(text);
  }

  checkRetryAfter(header: string | null | undefined): number | null {
    return this.parseRetryAfterMs(header);
  }

  invokeRawRequest(messages: any[], options: any = {}) {
    return this.sendRawRequest(messages, options);
  }

  invokeStreamRequest(messages: any[], options: any = {}) {
    return this.sendStreamRequest(messages, options);
  }

  invokeSleepWithAbort(delayMs: number, signal?: AbortSignal) {
    return this.sleepWithAbort(delayMs, signal);
  }
}

describe('OpenAICompatibleService 429 quota & Retry-After handling', () => {
  const service = new TestOpenAICompatibleService();

  beforeEach(() => {
    providerFetchMock.mockReset();
  });

  it('recognizes Grok rolling-usage and OpenAI quota exhaustion errors as non-retryable', () => {
    expect(service.checkQuotaExhausted('{"code":"subscription:free-usage-exhausted","error":"You have used all included free usage"}')).toBe(true);
    expect(service.checkQuotaExhausted('{"error":{"code":"insufficient_quota"}}')).toBe(true);
    expect(service.checkQuotaExhausted('{"code":"quota_exceeded"}')).toBe(true);
    expect(service.checkQuotaExhausted('{"error":"Rate limit reached, try again in 5s"}')).toBe(false);
  });

  it('parses Retry-After seconds and clamps interactive sleep within 1s..15s', () => {
    expect(service.checkRetryAfter('12')).toBe(12_000);
    expect(service.checkRetryAfter('0.2')).toBe(1_000);
    expect(service.checkRetryAfter('600')).toBe(15_000);
    expect(service.checkRetryAfter('')).toBeNull();
    expect(service.checkRetryAfter(null)).toBeNull();
  });

  it('aborts sleepWithAbort immediately when signal aborts', async () => {
    const controller = new AbortController();
    const pending = service.invokeSleepWithAbort(15_000, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('aborts sendRawRequest immediately with typed QuotaExceeded and retry-after header', async () => {
    providerFetchMock.mockResolvedValue({
      ok:         false,
      status:     429,
      statusText: 'Too Many Requests',
      text:       async () => '{"code":"subscription:free-usage-exhausted","error":"You have used all included free usage"}',
      headers:    new Headers({ 'retry-after': '1800' }),
    });

    const err = await service.invokeRawRequest([{ role: 'user', content: 'hi' }]).catch(e => e);
    expect(err).toBeInstanceOf(QuotaExceeded);
    expect(err.message).toMatch(/Quota exhausted for grok-4\.7/);
    expect((err as QuotaExceeded).retryAfterSeconds).toBe(1800);
    expect((err as QuotaExceeded).headers?.['retry-after']).toBe('1800');
    expect(providerFetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws typed QuotaExceeded immediately from sendStreamRequest and chatStream without non-streaming fallback', async () => {
    providerFetchMock.mockResolvedValue({
      ok:         false,
      status:     429,
      statusText: 'Too Many Requests',
      text:       async () => '{"code":"subscription:free-usage-exhausted","error":"You have used all included free usage"}',
      headers:    new Headers({ 'retry-after': '900' }),
    });

    const streamErr = await service.invokeStreamRequest([{ role: 'user', content: 'hi' }]).catch(e => e);
    expect(streamErr).toBeInstanceOf(QuotaExceeded);
    expect((streamErr as QuotaExceeded).retryAfterSeconds).toBe(900);
    expect(providerFetchMock).toHaveBeenCalledTimes(1);

    providerFetchMock.mockClear();
    const chatErr = await service.chatStream(
      [{ role: 'user', content: 'hi' }],
      { onToken: () => {}, onDone: () => {} },
    ).catch(e => e);
    expect(chatErr).toBeInstanceOf(QuotaExceeded);
    expect(providerFetchMock).toHaveBeenCalledTimes(1);
  });
});
