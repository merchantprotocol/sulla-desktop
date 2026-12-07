// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const viewManager = vi.hoisted(() => ({ createView: vi.fn(), destroyView: vi.fn() }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: viewManager.createView,
  destroyView: viewManager.destroyView,
  getWebContents: (assetId: string) => assetId === 'caller-own-login'
    ? { getURL: () => 'https://login.example.test/' }
    : null,
  wakeView: vi.fn(),
}) } }));
vi.mock('@pkg/main/startup/VaultTransferIpc', () => ({ WebsiteLoginAutofillHandler: class {} }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn() }));

import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';

class VaultAutofillProbe extends VaultAutofillWorker {
  runValidation(input: unknown) { return this._validatedCall(input); }
}

describe('vault/autofill caller-scoped tabs', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    viewManager.createView.mockClear();
    viewManager.destroyView.mockClear();
    tabRegistry.open({ assetId: 'human-login', origin: 'user', url: 'https://login.example.test/' });
    tabRegistry.open({ assetId: 'other-agent-login', origin: 'agent', url: 'https://login.example.test/', caller: new TabCaller('other-agent') });
    tabRegistry.open({ assetId: 'caller-own-login', origin: 'agent', url: 'https://login.example.test/', caller: new TabCaller('autofill-agent') });
  });

  it('refuses human/foreign tabs before vault or handler work while its own tab still fills', async() => {
    // risk: sign-in and tenant isolation — an agent must not place credentials into another caller's or the human's page.
    const service = {
      initialize: vi.fn(async() => undefined),
      getAccounts: vi.fn(async() => [{ account_id: 'synthetic-account', label: 'Synthetic login' }]),
      getIntegrationValue: vi.fn(async(_kind: string, property: string) => ({
        property,
        value: property === 'website_url' ? 'https://login.example.test/'
          : property === 'llm_access' ? 'autofill' : JSON.stringify(['synthetic-agent']),
      })),
    };
    const handler = { handle: vi.fn(async() => ({ allowed: true, filled: true, accountNameSafe: true })) };
    const worker = new VaultAutofillProbe(() => service as any, () => handler as any);
    worker.setState({ metadata: { threadId: 'autofill-agent', agentId: 'synthetic-agent' } });

    for (const assetId of ['human-login', 'other-agent-login']) {
      const refusal = await worker.runValidation({ assetId });
      expect(refusal.successBoolean).toBe(false);
      expect(refusal.responseString).toBe('Browser tab is not available to this caller.');
    }
    expect(service.initialize).not.toHaveBeenCalled();
    expect(handler.handle).not.toHaveBeenCalled();

    const ownTab = await worker.runValidation({ assetId: 'caller-own-login' });
    expect(ownTab.successBoolean).toBe(true);
    expect(handler.handle).toHaveBeenCalledWith(expect.objectContaining({ tabId: 'caller-own-login' }));
  });
});
