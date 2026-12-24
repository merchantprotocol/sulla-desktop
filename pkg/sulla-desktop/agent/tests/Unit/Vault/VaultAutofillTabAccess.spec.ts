// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

// The default tab resolver reaches Electron-backed registries. These unit specs
// supply their own synthetic tab boundary, so keep those outside dependencies inert.
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  inlineBrowserSessionService: {
    listForAgents: vi.fn(async () => []),
    getWebContents: vi.fn(() => null),
    waitForAgent: vi.fn(async () => false),
  },
}));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({
  getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: vi.fn(() => null) })),
}));

const viewManager = vi.hoisted(() => ({ createView: vi.fn(), destroyView: vi.fn() }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: viewManager.createView,
  destroyView: viewManager.destroyView,
  getWebContents: (assetId: string) => ['human-login', 'other-agent-login', 'caller-own-login'].includes(assetId)
    ? { id: assetId, getURL: () => 'https://login.example.test/', isDestroyed: () => false }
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

describe('vault/autofill across open tabs', () => {
  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    viewManager.createView.mockClear();
    viewManager.destroyView.mockClear();
    tabRegistry.open({ assetId: 'human-login', origin: 'user', url: 'https://login.example.test/' });
    tabRegistry.open({ assetId: 'other-agent-login', origin: 'agent', url: 'https://login.example.test/', caller: new TabCaller('other-agent') });
    tabRegistry.open({ assetId: 'caller-own-login', origin: 'agent', url: 'https://login.example.test/', caller: new TabCaller('autofill-agent') });
  });

  it('fills the selected open tab regardless of which caller opened it', async() => {
    // risk: sign-in — agents need to continue a login in the human's current tab or another agent's open tab.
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

    for (const assetId of ['human-login', 'other-agent-login', 'caller-own-login']) {
      const fill = await worker.runValidation({ assetId });
      expect(fill.successBoolean).toBe(true);
    }
    expect(service.initialize).toHaveBeenCalledTimes(3);
    expect(handler.handle).toHaveBeenCalledTimes(3);
    for (const [index, assetId] of ['human-login', 'other-agent-login', 'caller-own-login'].entries()) {
      expect(handler.handle).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({ tabId: assetId }),
        expect.objectContaining({ id: assetId }),
      );
    }
  });
});
