// SPDX-License-Identifier: GPL-2.0-or-later
import { webcrypto } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({ getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: () => null })) }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({ inlineBrowserSessionService: { listForAgents: vi.fn(async() => []), getWebContents: vi.fn(() => null), waitForAgent: vi.fn(async() => true) } }));
// This suite covers vault policy/fill behavior; caller-scoped tab access is exercised with the real registry in VaultAutofillTabAccess.spec.ts.
vi.mock('@pkg/main/browserTabs/TabRegistry', () => ({ tabRegistry: { assertCanAccess: vi.fn(), updateMeta: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import type { IntegrationAccount, IntegrationValue } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { integrationsToolManifests } from '../../../tools/integrations/manifests';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { WebsiteLoginFillEnvelopeCipher } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillEnvelopeCipher';
import { AgentWebsiteLoginTestFixtureBuilder } from '../../Support/Vault/AgentWebsiteLoginTestFixture';

import { SyntheticLoginFillWorld } from '../../Support/Vault/SyntheticLoginFillWorld';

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
    const fixture = this.fixtures.find(candidate => candidate.accountId === accountId);
    if (!fixture) return null;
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

/** Reuse one synthetic page key across this spec; RSA key generation is not the behavior under test. */
class CachedWebsiteLoginPageCrypto {
  private readonly rsaKeyPair = webcrypto.subtle.generateKey({
    name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
  }, false, ['encrypt', 'decrypt']) as Promise<CryptoKeyPair>;

  readonly crypto = {
    subtle: {
      generateKey: async() => this.rsaKeyPair,
      exportKey: (format: any, key: any) => webcrypto.subtle.exportKey(format, key),
      importKey: (...args: any[]) => (webcrypto.subtle.importKey as any)(...args),
      decrypt: (...args: any[]) => (webcrypto.subtle.decrypt as any)(...args),
    },
  };
}

const cachedWebsiteLoginPageCrypto = new CachedWebsiteLoginPageCrypto();

class FakeTabViewManager {
  readonly scripts: Array<{ tabId: string; script: string }> = [];
  readonly filledFields = { username: '', password: '' };
  executeResult: unknown;
  private executionCount = 0;
  private webContents: any;
  private readonly isolatedWorld: SyntheticLoginFillWorld;

  constructor(
    public targetUrl = 'https://login.example.test/sign-in',
    private readonly availableAssetId = 'tab-one',
    secureContext = true,
  ) {
    this.isolatedWorld = new SyntheticLoginFillWorld(this.filledFields, targetUrl,
      secureContext ? cachedWebsiteLoginPageCrypto.crypto : undefined);
  }

  /** BrowserTabViewManager.wakeView: this synthetic tab never sleeps. */
  wakeView(_tabId: string): void {}

  getWebContents(tabId: string) {
    if (tabId !== this.availableAssetId) return null;
    this.webContents ??= {
      getURL: () => this.targetUrl,
      executeJavaScriptInIsolatedWorld: async(_worldId: number, [{ code }]: Array<{ code: string }>) => {
        this.scripts.push({ tabId, script: code });
        this.executionCount++;
        if (this.executeResult !== undefined && this.executionCount === 2) return this.executeResult;
        const result = await this.isolatedWorld.run(code);
        return result && typeof result === 'object' ? JSON.parse(JSON.stringify(result)) : result;
      },
    };
    return this.webContents;
  }
}

class InMemoryWebsiteLoginFillBroker {
  readonly requests: Array<{ accountId: string; tabOrigin: string; displayNameCandidate?: string }> = [];
  private readonly cipher = new WebsiteLoginFillEnvelopeCipher();

  constructor(private readonly fixtures: readonly LoginFixture[]) {}

  async prepareWebsiteLoginFill(accountId: string, publicKey: unknown, tabOrigin: string, displayNameCandidate?: string) {
    this.requests.push({ accountId, tabOrigin, displayNameCandidate });
    const fixture = this.fixtures.find(candidate => candidate.accountId === accountId);
    const level = fixture?.values.llm_access ?? 'metadata';
    if (level !== 'autofill' && level !== 'full') throw new Error('Website login unavailable');
    if (!fixture?.values.username || !fixture.values.password) throw new Error('Website login unavailable');
    const loginUsername = fixture.values.username;
    const loginPassword = fixture.values.password;
    const encrypted = this.cipher.prepare(publicKey, loginUsername, loginPassword);
    const label = displayNameCandidate?.trim() ?? '';
    const accountNameSafe = Boolean(label && label.toLowerCase() !== accountId.toLowerCase() && !label.toLowerCase().includes(loginUsername.toLowerCase()));
    return { ...encrypted, accountNameSafe };
  }
}

const autofillManifest = integrationsToolManifests.find(manifest => manifest.name === 'vault_autofill')!;

class TestVaultAutofillWorker extends VaultAutofillWorker {
  async fill(input: unknown, agentId = 'qa-agent') {
    this.setState({ metadata: { agentId } } as any);
    return this._validatedCall(input);
  }

  /** The real BaseTool entry point ToolExecutor and the relay tunnel call. */
  async fillFromDelegatedJob(input: unknown, agentId = 'delegated-qa-agent') {
    this.setState({ metadata: { agentId, jobId: 'job-synthetic', taskIndex: 0, visibility: 'hidden' } } as any);
    this.executionContext = { agent_id: agentId, job_id: 'job-synthetic', task_index: 0 } as any;
    return this._validatedCall(input);
  }

  async invokeAs(input: unknown, agentId = 'qa-agent') {
    this.name = autofillManifest.name;
    this.schemaDef = autofillManifest.schemaDef ?? {};
    this.metadata = { category: 'vault', operationTypes: autofillManifest.operationTypes };
    return this.invoke(input, { metadata: { agentId } } as any);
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
  primaryLogin?: LoginFixture;
} = {}) {
  const primaryLogin = options.primaryLogin ?? {
    accountId: 'account-17',
    label: options.label ?? 'Personal mail',
    values: {
      website_url: options.savedUrl ?? 'https://login.example.test/sign-in',
      llm_access: options.access ?? 'autofill',
      agents: options.agents ?? JSON.stringify(['qa-agent']),
      username,
      password,
    },
  };
  const loginFixtures = [...(options.extraLogins ?? []), primaryLogin];
  const loginService = new InMemoryWebsiteLoginService(...loginFixtures);
  const tabs = new FakeTabViewManager(options.targetUrl, 'tab-one', options.secureContext ?? true);
  if (options.executeResult !== undefined) tabs.executeResult = options.executeResult;
  const access = new AgentCredentialAccess();
  const broker = new InMemoryWebsiteLoginFillBroker(loginFixtures);
  const handlerFactory = (websiteService: any, credentialAccess: AgentCredentialAccess) => new WebsiteLoginAutofillHandler(
    () => websiteService,
    tabs as any,
    () => options.unlocked ?? true,
    credentialAccess,
    () => broker,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { resolve: async(tabId: string) => {
      const webContents = tabs.getWebContents(tabId);
      return webContents ? { webContents, wake: () => tabs.wakeView(tabId) } : null;
    } } as any,
  );
  const worker = new TestVaultAutofillWorker(() => loginService as any, handlerFactory, access, undefined, undefined, tabs as any);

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

  // Story: Jonathon can autofill from a delegated hidden job so sign-in is not limited to top-level chat.
  // Asked: 2026-12-23 · Source: issue #4519 acceptance A3
  // Catches: execution-context agent identity being dropped before vault authorization or fill.
  it('fills from a delegated hidden-job execution context', async() => {
    const { worker, tabs } = createWorker({ agents: JSON.stringify(['delegated-qa-agent']) });

    const result = await worker.fillFromDelegatedJob({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.result).toMatchObject({ filled: true });
    expect(tabs.filledFields).toEqual({ username, password });
    expect(JSON.stringify(result)).not.toContain(username);
    expect(JSON.stringify(result)).not.toContain(password);
  });

  // risk: sign-in and credential egress
  it('fills with autofill access and tells the caller the form was submitted', async() => {
    const { worker, tabs, broker } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test/' });

    expect(result.successBoolean).toBe(true);
    // RR-08: exact schema on success; every extra field is a fixed boolean or vocabulary value.
    expect(result.result).toEqual({
      filled: true, accountName: 'Personal mail', origin: 'https://login.example.test',
      fields: { username: true, password: true }, authenticated: false,
      outcome: 'unknown', outcome_reason: 'none', visible_error: '',
    });
    expect(result.responseString).toContain('filled=true');
    expect(result.responseString).toMatch(/submitted the login form.*vault\/login_outcome/);
    expect(result.responseString).not.toContain(username);
    expect(result.responseString).not.toContain(password);
    const logOutput = JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);
    expect(logOutput).not.toContain(username);
    expect(logOutput).not.toContain(password);
    expect(tabs.scripts).toHaveLength(3);
    expect(tabs.filledFields).toEqual({ username, password });
    expect(broker.requests).toHaveLength(1);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(username);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(password);
    expect(tabs.scripts[0].script).toContain('exportKey');
    expect(tabs.scripts[1].script).toContain('RSA-OAEP');
    expect(tabs.scripts[2].script).toContain('requestSubmit');
    expect(tabs.scripts[1].script).not.toContain('.usernameField.value');
    expect(tabs.scripts[1].script).not.toContain('.passwordField.value');
  });

  // risk: sign-in and credential egress
  it('fills with full access through the same main-process path', async() => {
    const { worker, tabs } = createWorker({ access: 'full' });

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(3);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  it('does not substitute a generic saved-login name for an explicit human item handle', async() => {
    const accountId = 'item-11111111-1111-4111-8111-111111111111';
    const service = new InMemoryWebsiteLoginService();
    const tabs = new FakeTabViewManager();
    const handlerFactory = () => ({
      handle: async() => ({ filled: true, allowed: true, accountNameSafe: true, fields: { username: true, password: true } }),
    });
    const worker = new TestVaultAutofillWorker(
      () => service as any,
      handlerFactory as any,
      new AgentCredentialAccess(),
      undefined,
      undefined,
      tabs as any,
    );

    const result = await worker.fill({ assetId: 'tab-one', account_id: accountId });

    expect(result.result).toMatchObject({ filled: true, accountName: accountId, origin: 'https://login.example.test' });
    expect((result.result as { accountName: string }).accountName).not.toBe('Saved login');
  });

  // risk: sign-in — create_password's public item ID must select the saved website account.
  it('fills a website login using the item ID returned by vault/create_password', async() => {
    const created = await new AgentWebsiteLoginTestFixtureBuilder().create();
    const { worker, tabs, broker } = createWorker({ primaryLogin: created.fixture });

    expect(created.successBoolean).toBe(true);
    expect(created.receipt).toContain(`item ${ created.itemId }`);
    expect(created.receipt).not.toContain(created.fixture.values.username);
    expect(created.receipt).not.toContain(created.fixture.values.password);
    expect(created.integrationAccountId).toBe(created.itemId);
    const result = await worker.fill({ assetId: 'tab-one', account_id: created.itemId });

    expect(result.successBoolean).toBe(true);
    expect(broker.requests.map(request => request.accountId)).toEqual([created.itemId]);
    expect(tabs.filledFields).toEqual({ username: created.fixture.values.username, password: created.fixture.values.password });
    expect(JSON.stringify(result)).not.toContain(created.fixture.values.username);
    expect(JSON.stringify(result)).not.toContain(created.fixture.values.password);
  });

  // risk: sign-in — without an account_id, select the first login whose item level allows autofill.
  it('selects the first autofillable login when account_id is omitted', async() => {
    const created = await new AgentWebsiteLoginTestFixtureBuilder().create('qa-agent');
    const sharedLogin: LoginFixture = {
      accountId: 'shared-login',
      label: 'Shared login',
      values: {
        website_url: 'https://login.example.test/sign-in',
        llm_access: 'autofill',
        agents: JSON.stringify([]),
        username: 'synthetic-shared@example.test',
        password: 'synthetic-shared-password',
      },
    };
    const { worker, tabs, broker } = createWorker({ primaryLogin: created.fixture, extraLogins: [sharedLogin] });

    const result = await worker.fill({ assetId: 'tab-one' }, 'qa-agent');

    expect(result.successBoolean).toBe(true);
    expect(broker.requests.map(request => request.accountId)).toEqual(['shared-login']);
    expect(tabs.filledFields).toEqual({ username: 'synthetic-shared@example.test', password: 'synthetic-shared-password' });
  });

  // risk: sign-in — an agent-created login is available to another agent when its Vault level allows it.
  it('fills another agent\'s website login when the item level allows autofill', async() => {
    const created = await new AgentWebsiteLoginTestFixtureBuilder().create('other-agent');
    const { worker, tabs, broker } = createWorker({ primaryLogin: created.fixture });

    const result = await worker.fill({ assetId: 'tab-one', account_id: created.itemId }, 'qa-agent');

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true });
    expect(broker.requests.map(request => request.accountId)).toEqual([created.itemId]);
    expect(tabs.filledFields).toEqual({ username: created.fixture.values.username, password: created.fixture.values.password });
  });

  // risk: sign-in — a valid item ID still cannot be used on a different host.
  it('refuses a valid item ID when the page host differs from its saved host', async() => {
    const created = await new AgentWebsiteLoginTestFixtureBuilder().create();
    const { worker, tabs, broker } = createWorker({ primaryLogin: created.fixture, targetUrl: 'https://other.example.test/sign-in' });

    const result = await worker.fill({ assetId: 'tab-one', account_id: created.itemId });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(broker.requests).toHaveLength(0);
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
    expect(JSON.stringify(result)).not.toContain(created.itemId);
  });

  // risk: permissions/RBAC and credential egress
  it.each(['none', 'metadata'])('refuses %s access with not allowed and no fill', async(access) => {
    const { worker, tabs } = createWorker({ access });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('not allowed');
    expect(result.result).toMatchObject({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'policy_denied' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in — legacy agent lists do not override an item's Autofill level.
  it('fills an Autofill-level login outside its legacy agent list', async() => {
    const { worker, tabs } = createWorker({ access: 'full', agents: JSON.stringify(['other-agent']) });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.result).toMatchObject({ filled: true });
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: sign-in to a different host or explicit non-default port
  it.each([
    'https://sub.login.example.test',
    'https://login.example.test:8443',
  ])('does not fill a tab whose canonical host or port differs: %s', async(targetUrl) => {
    const { worker, tabs } = createWorker({ targetUrl });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toMatchObject({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // Plain-http tabs are not secure contexts; that path is covered in WebsiteLoginPlainHttpFill.spec.ts.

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

    for (const accountId of [undefined, '   ']) {
      const result = await handler.handle({ accountId, tabId: 'tab-one', agentId: 'qa-agent', origin: 'https://login.example.test' });
      expect(result.filled).toBe(false);
    }
    const missing = await handler.handle({ accountId: 'missing-account', tabId: 'tab-one', agentId: 'qa-agent', origin: 'https://login.example.test' });
    expect(missing.filled).toBe(false);
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
    expect(broker.requests.map(request => request.accountId)).toEqual(['missing-account']);
  });

  // risk: duplicate sign-in and credential egress
  it('fills again on a second call and never returns the secret values', async() => {
    const { worker, tabs } = createWorker();

    const first = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const second = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(tabs.scripts).toHaveLength(6);
    for (const result of [first, second]) {
      expect(result.result).toMatchObject({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
      expect(JSON.stringify(result)).not.toContain(username);
      expect(JSON.stringify(result)).not.toContain(password);
    }
  });

  // risk: credential egress through the page execution result
  it('returns only booleans from the main-process handler even if isolated execution returns secrets', async() => {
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

    // Only fixed booleans, fixed enums and the fixed no-error message may cross this boundary.
    expect(Object.keys(result).sort()).toEqual([
      'accountNameSafe', 'allowed', 'authenticated', 'fields', 'filled', 'outcome', 'outcome_reason', 'reason', 'visible_error',
    ]);
    expect(result.fields).toEqual({ username: false, password: false });
    expect(result).toMatchObject({ outcome: 'unknown', outcome_reason: 'none', visible_error: '', authenticated: false });
    expect(result).not.toHaveProperty('submit_observed');
    expect(result).not.toHaveProperty('username');
    expect(result).not.toHaveProperty('password');
    expect(result).toMatchObject({ allowed: true, filled: false, accountNameSafe: true, reason: 'fill_failed' });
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
      expect(tabs.scripts).toHaveLength(3);
    } finally {
      if (oldMode === undefined) delete process.env.SULLA_VAULT_MODE;
      else process.env.SULLA_VAULT_MODE = oldMode;
    }
  });
  // risk: sign-in — unavailable accounts, wrong sites, and failed fills never fill the page.
  it.each([
    ['no access', { access: 'none' }, { assetId: 'tab-one', origin: 'https://login.example.test' }],
    ['metadata-only named login', { access: 'metadata' }, { assetId: 'tab-one', account_id: 'account-17' }],
    ['unknown login', {}, { assetId: 'tab-one', account_id: 'missing-account' }],
    ['wrong site', { targetUrl: 'https://sub.login.example.test/sign-in' }, { assetId: 'tab-one', origin: 'https://login.example.test' }],
    ['fill failed', { executeResult: false }, { assetId: 'tab-one', origin: 'https://login.example.test' }],
  ] as const)('does not fill for %s', async(_label, options, input) => {
    const { worker, tabs } = createWorker(options as any);

    const result = await worker.invokeAs(input);

    expect(result.success).toBe(false);
    expect(tabs.filledFields).toEqual({ username: '', password: '' });
  });

  // risk: sign-in — a successful fill keeps its structured result and adds no error text.
  it('returns the structured fill result without error text when the fill succeeds', async() => {
    const { worker } = createWorker();

    const result = await worker.invokeAs({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.result).toMatchObject({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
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

    expect(result.result).toMatchObject({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(broker.requests.map(request => request.accountId)).toEqual(['account-17']);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: permissions — Metadata remains non-autofillable without a second agent allow-list.
  it('refuses when every login is below the Autofill access level', async() => {
    const { worker, tabs, broker } = createWorker({ access: 'metadata', extraLogins: [{
      accountId: 'metadata-login', label: 'Metadata login', values: { website_url: 'https://login.example.test/', llm_access: 'none', username, password },
    }] });

    const result = await worker.invokeAs({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.success).toBe(false);
    expect(result.result).toMatchObject({ filled: false });
    expect(broker.requests).toHaveLength(0);
    expect(tabs.scripts).toHaveLength(0);
  });
});
