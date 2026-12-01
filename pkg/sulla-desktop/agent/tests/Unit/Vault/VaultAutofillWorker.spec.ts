// SPDX-License-Identifier: GPL-2.0-or-later
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import type { IntegrationAccount, IntegrationValue } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { integrationsToolManifests } from '../../../tools/integrations/manifests';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { WebsiteLoginFillEnvelopeCipher } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillEnvelopeCipher';

interface LoginFixture {
  accountId: string;
  label: string;
  values: Record<string, string>;
}

class InMemoryWebsiteLoginService {
  private readonly fixtures: LoginFixture[];

  constructor(...fixtures: LoginFixture[]) {
    this.fixtures = fixtures;
  }

  async initialize(): Promise<void> {}

  async getAccounts(_integrationId: string): Promise<IntegrationAccount[]> {
    return this.fixtures.map(fixture => ({
      integration_id: 'website',
      account_id: fixture.accountId,
      label: fixture.label,
      active: false,
      connected: true,
    }));
  }

  async getIntegrationValue(_integrationId: string, property: string, accountId?: string): Promise<IntegrationValue | null> {
    const fixture = this.fixtures.find(candidate => candidate.accountId === accountId) ?? this.fixtures[0];
    const value = fixture?.values[property];
    return value === undefined ? null : this.value(fixture.accountId, property, value);
  }

  private value(accountId: string, property: string, value: string): IntegrationValue {
    return {
      value_id: -1,
      integration_id: 'website',
      account_id: accountId,
      property,
      value,
      is_default: false,
      created_at: new Date(0),
      updated_at: new Date(0),
    };
  }
}

class FakeTabViewManager {
  readonly scripts: Array<{ tabId: string; script: string }> = [];
  readonly filledFields = { username: '', password: '' };
  executeResult: unknown;
  private executionCount = 0;
  private readonly pageWindow: Record<string, any>;

  constructor(
    public targetUrl = 'https://login.example.test/sign-in',
    private readonly availableAssetId = 'tab-one',
    secureContext = true,
  ) {
    const location = new URL(targetUrl);
    this.pageWindow = {
      // Plain-http pages are not secure contexts, so the page has no WebCrypto.
      crypto: secureContext ? webcrypto : undefined,
      atob: globalThis.atob,
      location: {
        origin: location.origin,
        href: targetUrl,
        protocol: location.protocol,
        hostname: location.hostname,
        port: location.port,
      },
      sullaBridge: {
        detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
        setValue: (handle: string, value: string) => {
          if (handle === 'username') this.filledFields.username = value;
          if (handle === 'password') this.filledFields.password = value;
          return true;
        },
      },
    };
  }

  getWebContents(tabId: string): { getURL: () => string } | null {
    return tabId === this.availableAssetId ? { getURL: () => this.targetUrl } : null;
  }

  async executeJavaScript(tabId: string, script: string): Promise<unknown> {
    this.scripts.push({ tabId, script });
    this.executionCount++;
    if (this.executeResult !== undefined && this.executionCount === 2) return this.executeResult;
    const result = await runInNewContext(script, { window: this.pageWindow, TextDecoder, URL });
    return result && typeof result === 'object' ? JSON.parse(JSON.stringify(result)) : result;
  }
}

class InMemoryWebsiteLoginFillBroker {
  readonly requests: Array<{ accountId: string; tabOrigin: string; displayNameCandidate?: string }> = [];
  private readonly cipher = new WebsiteLoginFillEnvelopeCipher();

  async prepareWebsiteLoginFill(accountId: string, publicKey: unknown, tabOrigin: string, displayNameCandidate?: string) {
    this.requests.push({ accountId, tabOrigin, displayNameCandidate });
    if (accountId !== 'account-17') throw new Error('Website login unavailable');
    const encrypted = this.cipher.prepare(publicKey, username, password);
    const label = displayNameCandidate?.trim() ?? '';
    const accountNameSafe = Boolean(label && label.toLowerCase() !== accountId.toLowerCase() && !label.toLowerCase().includes(username.toLowerCase()));
    return { ...encrypted, accountNameSafe };
  }
}

const autofillManifest = integrationsToolManifests.find(manifest => manifest.name === 'vault_autofill')!;

class TestVaultAutofillWorker extends VaultAutofillWorker {
  async fill(input: unknown, agentId = 'qa-agent') {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return this._validatedCall(input);
  }

  /** The real BaseTool entry point ToolExecutor and the relay tunnel call. */
  async invokeAs(input: unknown, agentId = 'qa-agent') {
    this.name = autofillManifest.name;
    this.schemaDef = autofillManifest.schemaDef ?? {};
    this.metadata = { category: 'vault', operationTypes: autofillManifest.operationTypes };
    return this.invoke(input, { metadata: { routedAgentId: agentId } } as any);
  }
}

const username = 'private-username-marker@example.test';
const password = 'private-password-marker';

function createWorker(options: {
  access?: string;
  agents?: string;
  label?: string;
  savedUrl?: string;
  targetUrl?: string;
  unlocked?: boolean;
  executeResult?: unknown;
  secureContext?: boolean;
  extraLogins?: LoginFixture[];
} = {}) {
  const service = new InMemoryWebsiteLoginService({
    accountId: 'account-17',
    label: options.label ?? 'Personal mail',
    values: {
      website_url: options.savedUrl ?? 'https://login.example.test/sign-in',
      llm_access: options.access ?? 'autofill',
      agents: options.agents ?? JSON.stringify(['qa-agent']),
      username,
      password,
    },
  });
  const loginService = options.extraLogins
    ? new InMemoryWebsiteLoginService(...options.extraLogins, ...(service as any).fixtures)
    : service;
  const tabs = new FakeTabViewManager(options.targetUrl, 'tab-one', options.secureContext ?? true);
  if (options.executeResult !== undefined) tabs.executeResult = options.executeResult;
  const access = new AgentCredentialAccess();
  const broker = new InMemoryWebsiteLoginFillBroker();
  const handlerFactory = (websiteService: any, credentialAccess: AgentCredentialAccess) => new WebsiteLoginAutofillHandler(
    () => websiteService,
    tabs as any,
    () => options.unlocked ?? true,
    credentialAccess,
    () => broker,
  );
  const worker = new TestVaultAutofillWorker(() => loginService as any, handlerFactory, access);

  return { worker, service: loginService, tabs, broker };
}

describe('VaultAutofillWorker', () => {
  beforeEach(() => {
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
    // The human already allowed vault/autofill; these tests cover what the tool returns after that.
    toolDecisionPort.register({ requiresApproval: async() => false, request: async() => { throw new Error('not expected in this test') } } as any);
  });

  afterEach(() => {
    toolDecisionPort.register(new UnavailableToolDecisionPort());
  });

  // risk: sign-in and credential egress
  it('fills with autofill access and returns only filled, safe account name, and origin', async() => {
    const { worker, tabs, broker } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test/' });

    expect(result.successBoolean).toBe(true);
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(result.responseString).toContain('filled=true');
    expect(result.responseString).not.toContain(username);
    expect(result.responseString).not.toContain(password);
    const logOutput = JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);
    expect(logOutput).not.toContain(username);
    expect(logOutput).not.toContain(password);
    expect(tabs.scripts).toHaveLength(2);
    expect(tabs.filledFields).toEqual({ username, password });
    expect(broker.requests).toHaveLength(1);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(username);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(password);
    expect(tabs.scripts[0].script).toContain('exportKey');
    expect(tabs.scripts[1].script).toContain('RSA-OAEP');
    expect(tabs.scripts[1].script).not.toContain('.usernameField.value');
    expect(tabs.scripts[1].script).not.toContain('.passwordField.value');
  });

  // risk: sign-in and credential egress
  it('fills with full access through the same main-process path', async() => {
    const { worker, tabs } = createWorker({ access: 'full' });

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(2);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: permissions/RBAC and credential egress
  it.each(['none', 'metadata'])('refuses %s access with not allowed and no fill', async(access) => {
    const { worker, tabs } = createWorker({ access });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('not allowed');
    expect(result.result).toEqual({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'policy_denied' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: permissions/RBAC
  it('refuses an agent outside the allow-list', async() => {
    const { worker, tabs } = createWorker({ access: 'full', agents: JSON.stringify(['other-agent']) });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.responseString).toContain('not allowed');
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in to a different host or explicit non-default port
  it.each([
    'https://sub.login.example.test',
    'https://login.example.test:8443',
  ])('does not fill a tab whose canonical host or port differs: %s', async(targetUrl) => {
    const { worker, tabs } = createWorker({ targetUrl });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toEqual({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in across schemes — an explicitly accepted same-host HTTP tab can match a saved HTTPS login.
  it('fills on HTTP when the saved URL is HTTPS on the same canonical hostname and port', async() => {
    const { worker, tabs, broker } = createWorker({ targetUrl: 'http://login.example.test/sign-in' });
    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.filledFields).toEqual({ username, password });
    expect(broker.requests).toEqual([{ accountId: 'account-17', tabOrigin: 'http://login.example.test', displayNameCandidate: 'Personal mail' }]);
  });

  // risk: sign-in with a credential selected for a different origin
  it('does not fill when the requested origin does not identify the saved account', async() => {
    const { worker, tabs } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://other.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in to the wrong tab
  it('fails cleanly for missing, empty, and unknown assetIds', async() => {
    const { worker, tabs } = createWorker();

    const missing = await worker.fill({ origin: 'https://login.example.test' });
    const empty = await worker.fill({ assetId: '   ', origin: 'https://login.example.test' });
    const unknown = await worker.fill({ assetId: 'unknown-tab', origin: 'https://login.example.test' });

    expect(missing.successBoolean).toBe(false);
    expect(empty.successBoolean).toBe(false);
    expect(unknown.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in with a missing, empty, or unknown account
  it('fails cleanly for missing, empty, and unknown account ids at the handler boundary', async() => {
    const { service, tabs, broker } = createWorker();
    const handler = new WebsiteLoginAutofillHandler(
      () => service as any,
      tabs as any,
      () => true,
      new AgentCredentialAccess(),
      () => broker,
    );

    for (const accountId of [undefined, '   ', 'missing-account']) {
      const result = await handler.handle({ accountId, tabId: 'tab-one', agentId: 'qa-agent', origin: 'https://login.example.test' });
      expect(result.filled).toBe(false);
    }
    expect(tabs.scripts).toHaveLength(2);
    expect(broker.requests).toEqual([{ accountId: 'missing-account', tabOrigin: 'https://login.example.test', displayNameCandidate: undefined }]);
  });

  // risk: duplicate sign-in and credential egress
  it('fills again on a second call and never returns the secret values', async() => {
    const { worker, tabs } = createWorker();

    const first = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const second = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(tabs.scripts).toHaveLength(4);
    for (const result of [first, second]) {
      expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
      expect(JSON.stringify(result)).not.toContain(username);
      expect(JSON.stringify(result)).not.toContain(password);
    }
  });

  // risk: credential egress through account metadata
  it('uses a generic name when the stored label contains the username', async() => {
    const { worker } = createWorker({ label: `${ username } @ login.example.test` });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.result).toEqual({ filled: true, accountName: 'Website login', origin: 'https://login.example.test' });
    expect(JSON.stringify(result)).not.toContain(username);
  });

  // risk: credential egress through the page execution result
  it('returns only booleans from the main-process handler even if executeJavaScript returns secrets', async() => {
    const { tabs, service, broker } = createWorker({ executeResult: { username, password } });
    const handler = new WebsiteLoginAutofillHandler(
      () => service as any,
      tabs as any,
      () => true,
      new AgentCredentialAccess(),
      () => broker,
    );

    const result = await handler.handle({
      accountId: 'account-17',
      tabId: 'tab-one',
      agentId: 'qa-agent',
      origin: 'https://login.example.test',
      displayNameCandidate: 'Personal mail',
    });

    expect(Object.keys(result).sort()).toEqual(['accountNameSafe', 'allowed', 'filled', 'reason']);
    expect(Object.entries(result).every(([key, value]) => key === 'reason' ? value === 'fill_failed' : typeof value === 'boolean')).toBe(true);
    expect(result).not.toHaveProperty('username');
    expect(result).not.toHaveProperty('password');
    expect(result).toEqual({ allowed: true, filled: false, accountNameSafe: true, reason: 'fill_failed' });
    expect(JSON.stringify(result)).not.toContain(username);
    expect(JSON.stringify(result)).not.toContain(password);
  });

  // risk: sign-in while locked and secret-bearing logs
  it('fails while the vault is locked and logs no credential value', async() => {
    const { worker, tabs } = createWorker({ unlocked: false });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const logOutput = JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
    expect(logOutput).not.toContain(username);
    expect(logOutput).not.toContain(password);
  });

  // risk: secret egress through a resurrected environment-controlled path
  it('does not enable a server environment mode', async() => {
    const oldMode = process.env.SULLA_VAULT_MODE;
    process.env.SULLA_VAULT_MODE = 'server';
    const { worker, tabs } = createWorker();

    try {
      const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

      expect(result.successBoolean).toBe(true);
      expect(tabs.scripts).toHaveLength(2);
    } finally {
      if (oldMode === undefined) delete process.env.SULLA_VAULT_MODE;
      else process.env.SULLA_VAULT_MODE = oldMode;
    }
  });
  // risk: sign-in — every refusal must tell the calling agent why, not a generic tool failure (F1).
  it.each([
    ['not allowed', { access: 'none' }, { assetId: 'tab-one', origin: 'https://login.example.test' }, /^Not allowed: /],
    ['not allowed for a named login', { access: 'metadata' }, { assetId: 'tab-one', account_id: 'account-17' }, /^Not allowed: /],
    ['no matching login', {}, { assetId: 'tab-one', account_id: 'missing-account' }, /^No matching login: /],
    ['wrong site', { targetUrl: 'https://sub.login.example.test/sign-in' }, { assetId: 'tab-one', origin: 'https://login.example.test' }, /^Wrong site: /],
    ['page not secure', { targetUrl: 'http://login.example.test/sign-in', secureContext: false }, { assetId: 'tab-one', origin: 'https://login.example.test' }, /^Page not secure: /],
    ['fill failed', { executeResult: false }, { assetId: 'tab-one', origin: 'https://login.example.test' }, /^Fill failed: /],
  ] as const)('returns readable refusal text through BaseTool for %s', async(_label, options, input, expected) => {
    const { worker, tabs } = createWorker(options as any);

    const result = await worker.invokeAs(input);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(expected);
    expect(result.error).not.toBe('Desktop tool failed');
    for (const secretOrId of [username, password, 'account-17']) {
      expect(result.error).not.toContain(secretOrId);
      expect(JSON.stringify(result)).not.toContain(username);
      expect(JSON.stringify(result)).not.toContain(password);
    }
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
  });

  // risk: sign-in — a successful fill keeps its structured result and adds no error text.
  it('returns the structured fill result without error text when the fill succeeds', async() => {
    const { worker } = createWorker();

    const result = await worker.invokeAs({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
  });

  // risk: permissions/RBAC — choosing a login must skip ones this agent may not autofill (findTarget).
  it('skips metadata-only and no-access logins for the host and fills the one this agent may autofill', async() => {
    const restricted = (accountId: string, access: string): LoginFixture => ({
      accountId,
      label: `Restricted ${ access }`,
      values: { website_url: 'https://login.example.test/', llm_access: access, agents: JSON.stringify(['qa-agent']), username, password },
    });
    const { worker, tabs, broker } = createWorker({ extraLogins: [restricted('metadata-login', 'metadata'), restricted('none-login', 'none')] });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(broker.requests.map(request => request.accountId)).toEqual(['account-17']);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: permissions/RBAC — skipping must not turn a refused login into someone else's, and the agent learns why.
  it('refuses with not allowed when every login for the host is closed to this agent', async() => {
    const { worker, tabs, broker } = createWorker({ agents: JSON.stringify(['other-agent']), extraLogins: [{
      accountId: 'metadata-login', label: 'Restricted', values: { website_url: 'https://login.example.test/', llm_access: 'metadata', username, password },
    }] });

    const result = await worker.invokeAs({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Not allowed: /);
    expect(broker.requests).toHaveLength(0);
    expect(tabs.scripts).toHaveLength(0);
  });
});
