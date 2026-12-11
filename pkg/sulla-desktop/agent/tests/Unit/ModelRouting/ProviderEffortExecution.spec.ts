// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../vault-broker', () => ({ usesContainerVaultAuthority: () => false, configuredVaultBrokerProvider: {} }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => ({ getFormValues: async() => [], getActiveAccountId: async() => undefined }) }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async(_key: string, fallback: unknown) => fallback } }));
vi.mock('../../../database/models/MeterableUsageModel', () => ({ MeterableUsageModel: {} }));
vi.mock('@pkg/main/cloud/byoUsageSync', () => ({ ByoUsageSync: {} }));
vi.mock('../../../languagemodels/providerBroker', () => ({ providerFetch: vi.fn() }));

import { AnthropicService } from '../../../languagemodels/AnthropicService';
import { GoogleService } from '../../../languagemodels/GoogleService';
import { OpenAICompatibleService } from '../../../languagemodels/OpenAICompatibleService';

class RequestBodyOpenAIService extends OpenAICompatibleService {
  requestBody() { return this.buildRequestBody([{ role: 'user', content: 'hello' }], { model: this.getModel() }) }
  responsesBody() { return this.transformToResponsesAPI(this.requestBody()) }
}

describe('provider effort execution', () => {
  it('sends advertised effort for a generic API-compatible model', () => {
    const service = new RequestBodyOpenAIService({ id: 'custom', model: 'reasoning-model', baseUrl: 'https://example.test' });
    (service as any).setEffort('high');
    expect(service.requestBody()).toMatchObject({ model: 'reasoning-model', reasoning_effort: 'high' });
  });

  it('preserves advertised effort when converting to the Responses API', () => {
    const service = new RequestBodyOpenAIService({ id: 'openai', model: 'gpt-5.2', baseUrl: 'https://example.test' });
    (service as any).setEffort('high');
    expect(service.responsesBody()).toMatchObject({ model: 'gpt-5.2', reasoning: { effort: 'high' } });
  });

  it('isolates each provider/model pin from the provider default and other pins', () => {
    const defaultService = new RequestBodyOpenAIService({ id: 'custom', model: 'default-model', baseUrl: 'https://example.test' });
    const pinned = (defaultService as any).createModelOverride('reasoning-model') as RequestBodyOpenAIService;
    pinned.setEffort('high');
    expect(pinned).not.toBe(defaultService);
    expect(defaultService.getModel()).toBe('default-model');
    expect(defaultService.requestBody()).toMatchObject({ model: 'default-model' });
    expect(pinned.requestBody()).toMatchObject({ model: 'reasoning-model', reasoning_effort: 'high' });
  });

  it('sends advertised Anthropic effort in the provider request', () => {
    const service = new AnthropicService({ id: 'anthropic', model: 'claude-sonnet', baseUrl: 'https://example.test' });
    (service as any).setEffort('high');
    const body = (service as any).buildRequestBody([{ role: 'user', content: 'hello' }], {});
    expect(body.output_config).toEqual({ effort: 'high' });
  });

  it('sends advertised Gemini effort in generation configuration', () => {
    const service = new GoogleService({ id: 'google', model: 'gemini-reasoning', baseUrl: 'https://example.test' });
    (service as any).setEffort('high');
    const body = (service as any).buildRequestBody([{ role: 'user', content: 'hello' }], {});
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'HIGH' });
  });
});
