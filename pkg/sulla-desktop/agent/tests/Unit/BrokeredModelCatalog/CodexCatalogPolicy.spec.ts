// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { BrokerCredentialFields } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerCredentialFields';
import { assertBrokeredModelCatalogUrl } from '../../../app/Services/BrokeredModelCatalogAdapters';
import { CODEX_MODELS_URL, CodexCatalogStrategy } from '../../../app/Services/BrokeredModelCatalogStrategies';

const injections = new CodexCatalogStrategy().lane().injections;
const versionedUrl = `${ CODEX_MODELS_URL }?client_version=0.170.0`;

describe('Codex model catalog policy', () => {
  it('provides the Codex subscription lane for model catalog requests', () => {
    const strategy = new CodexCatalogStrategy();
    expect(strategy.lane()).toEqual({ url: CODEX_MODELS_URL, injections, headers: { originator: 'codex_cli_rs' }, oauth: true });
  });

  it('rejects caller-controlled Codex catalog URLs before vault work', () => {
    expect(() => assertBrokeredModelCatalogUrl({ providerId: 'codex', url: versionedUrl })).not.toThrow();
    expect(() => assertBrokeredModelCatalogUrl({ providerId: 'codex', url: `${ CODEX_MODELS_URL }?client_version=attacker` })).toThrow('route is not allowed');
    expect(() => assertBrokeredModelCatalogUrl({ providerId: 'codex', url: 'https://evil.example/backend-api/codex/models' })).toThrow('route is not allowed');
    expect(() => assertBrokeredModelCatalogUrl({ providerId: 'codex', url: CODEX_MODELS_URL })).toThrow('route is not allowed');
  });

  it('derives only the bounded ChatGPT account routing header for provider.models', () => {
    const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-subscription-1' } })).toString('base64url');
    const properties: Record<string, string> = { access_token: `header.${ payload }.signature` };
    BrokerCredentialFields.deriveChatgptAccountRoutingForRequest({ operation: 'provider.models', ref: { integrationId: 'codex' } } as never, { integration: { properties } } as never);
    expect(properties).toEqual({ access_token: `header.${ payload }.signature`, chatgpt_account_id: 'acct-subscription-1' });
    expect(BrokerCredentialFields.safeIntegrationMetadata({ access_token: 'secret-token', chatgpt_account_id: 'acct-subscription-1' }, 'codex')).toEqual({});
  });
});
