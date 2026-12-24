// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// F1: a vault/autofill refusal called over the relay tunnel must reach the agent as
// readable text, not "Desktop tool failed". Real worker, real BaseTool, real relay mapping.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

import type { RelayToolResult } from '@pkg/runtime/relayProtocol';

const fixture = vi.hoisted(() => ({
  tool: undefined as any,
  toolRegistry: { resolveRegisteredName: vi.fn(), getExecutionTarget: vi.fn(), createTool: vi.fn() },
}));

vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: { get: () => null } }));
vi.mock('@pkg/agent/tools', () => ({ toolRegistry: fixture.toolRegistry }));
vi.mock('@pkg/agent/services/AgentContainerRuntimeRegistry', () => ({
  containerRuntimeForExecution:          () => undefined,
  containerRuntimeForForwardedExecution: () => undefined,
  withAgentContainerRuntime: (_runtime: unknown, run: () => unknown) => run(),
}));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ getChatCompletionsServer: () => ({ getApiToken: () => '' }) }));
vi.mock('@pkg/main/deviceIdentity', () => ({ getDesktopDeviceId: vi.fn() }));
vi.mock('@pkg/main/sullaCloudAuth', () => ({ getCurrentUserId: vi.fn() }));
vi.mock('@pkg/runtime/relayTunnelClient', () => ({ RelayToolTunnel: class {} }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: console, sulla: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));
vi.mock('@pkg/vault-broker', () => ({ usesContainerVaultAuthority: () => false, configuredVaultBrokerProvider: {} }));
vi.mock('@pkg/utils/instance', () => ({ loopbackOrigin: () => 'http://localhost' }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn(() => ({ getWebContents: () => null })) } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { integrationsToolManifests } from '../../../tools/integrations/manifests';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { executeThroughRegistry } from '../../../../main/relayToolTunnel';

const USERNAME = 'synthetic-relay-user';
const PASSWORD = 'synthetic-relay-password';
const autofillManifest = integrationsToolManifests.find(manifest => manifest.name === 'vault_autofill')!;

/** One synthetic website login whose AI access level forbids autofill. */
class ClosedWebsiteLoginService {
  private readonly values: Record<string, string> = {
    website_url: 'https://login.example.test/', llm_access: 'none', agents: JSON.stringify(['allowed-agent']),
    username: USERNAME, password: PASSWORD,
  };

  async initialize(): Promise<void> {}

  async getAccounts() {
    return [{ integration_id: 'website', account_id: 'synthetic-account', label: 'Synthetic login', active: false, connected: true }];
  }

  async getIntegrationValue(_integrationId: string, property: string, accountId: string) {
    const value = this.values[property];
    return value === undefined ? null : { value_id: -1, integration_id: 'website', account_id: accountId, property, value, is_default: false, created_at: new Date(0), updated_at: new Date(0) };
  }
}

const relayWebContents = {
  id: 92,
  getURL: () => 'https://login.example.test/',
  mainFrame: { origin: 'https://login.example.test' },
};
const relayTabs = {
  getWebContents: () => relayWebContents,
  executeJavaScript: vi.fn(),
  wakeView: vi.fn(),
};

class RelayedVaultAutofillWorker extends VaultAutofillWorker {
  constructor(service: ClosedWebsiteLoginService) {
    super(() => service as any, (websiteService, access) => new WebsiteLoginAutofillHandler(
      () => websiteService, relayTabs as any, () => true, access, () => ({}) as any,
    ), new AgentCredentialAccess(), undefined, undefined, relayTabs as any);
    this.name = autofillManifest.name;
    this.schemaDef = autofillManifest.schemaDef ?? {};
    this.metadata = { category: 'vault', operationTypes: autofillManifest.operationTypes };
  }
}

function relayContext() {
  return { v: 1, iss: 'sulla-tools', aud: 'sulla-tools', sub: 'owner', scopes: [], iat: 1, exp: 2, jti: 'jti', request_id: 'request' } as any;
}

async function relay(tool: unknown, args: Record<string, unknown>): Promise<RelayToolResult> {
  fixture.toolRegistry.resolveRegisteredName.mockReturnValue('vault_autofill');
  fixture.toolRegistry.getExecutionTarget.mockReturnValue('desktop-local');
  fixture.toolRegistry.createTool.mockImplementation(async() => tool);
  return executeThroughRegistry(relayContext(), 'vault', 'autofill', args, new AbortController().signal);
}

describe('vault/autofill refusals over the relay tunnel', () => {
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: async() => false, request: async() => { throw new Error('not expected') } } as any);
  });

  afterEach(() => {
    toolDecisionPort.register(new UnavailableToolDecisionPort());
    vi.clearAllMocks();
  });

  // risk: sign-in — the agent must learn why autofill refused instead of a generic failure.
  it('delivers the not-allowed reason as the relay error message', async() => {
    const result = await relay(new RelayedVaultAutofillWorker(new ClosedWebsiteLoginService()), {
      assetId: 'tab-one', origin: 'https://login.example.test',
    });

    expect(result.success).toBe(false);
    const message = (result as any).error.message as string;
    expect(message).toMatch(/^Not allowed: this login's AI access level does not permit autofill for https:\/\/login\.example\.test/);
    expect(message).not.toContain(USERNAME);
    expect(message).not.toContain(PASSWORD);
    expect(message).not.toContain('synthetic-account');
  });

  // risk: unrelated tools — a failure without error text keeps the existing relay fallbacks.
  it('keeps the existing fallbacks for tools that set no error text', async() => {
    const structured = { invoke: vi.fn(async() => ({ toolName: 'x', success: false, result: { done: false } })) };
    const text = { invoke: vi.fn(async() => ({ toolName: 'x', success: false, result: 'plain failure text' })) };

    expect(await relay(structured, {})).toEqual({ success: false, error: { code: 'desktop_tool_failed', message: 'Desktop tool failed' } });
    expect(await relay(text, {})).toEqual({ success: false, error: { code: 'desktop_tool_failed', message: 'plain failure text' } });
  });
});
