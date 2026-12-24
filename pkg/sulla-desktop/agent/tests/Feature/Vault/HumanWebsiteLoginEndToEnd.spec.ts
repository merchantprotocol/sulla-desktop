// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createContext, runInContext, runInNewContext, type Context } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { TextDecoder, TextEncoder } from 'node:util';

import { parseHTML } from 'linkedom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const broker = vi.hoisted(() => ({ integrationMetadata: vi.fn(), integrationMetadataForAgent: vi.fn(), setActiveIntegrationAccount: vi.fn() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const viewManager = vi.hoisted(() => ({ createView: vi.fn(), destroyView: vi.fn(), wakeView: vi.fn(), getWebContents: vi.fn() }));
const browserBridgeSlot = vi.hoisted(() => ({ bridge: null as any }));

vi.mock('electron', () => {
  const app = { on: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn(), encryptString: vi.fn() };
  const session = { fromPartition: vi.fn() };
  return { default: { app, safeStorage, session }, app, safeStorage, session };
});
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  inlineBrowserSessionService: {
    listForAgents: vi.fn(async() => []),
    getWebContents: vi.fn(() => null),
    waitForAgent: vi.fn(async() => false),
  },
}));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({
  getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: vi.fn(() => null) })),
}));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => viewManager } }));
vi.mock('@pkg/agent/services/ExtensionService', () => ({
  getExtensionService: () => ({ initialize: async() => undefined, getExtensionIntegrations: () => [] }),
}));
vi.mock('../../../tools/browser/resolve_bridge', () => ({
  resolveBridge: async(assetId: string) => ({ bridge: browserBridgeSlot.bridge, assetId }),
  isBridgeResolved: (result: unknown) => !!result && typeof result === 'object' && 'bridge' in result,
}));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({
      integrationMetadata:         broker.integrationMetadata,
      integrationMetadataForAgent: broker.integrationMetadataForAgent,
      setActiveIntegrationAccount: broker.setActiveIntegrationAccount,
    }),
  },
}));

import type { ToolExecutionContext } from '../../../tools/executionContext';
import { LocalVaultBrokerClientSupport } from '../../../../vault-broker/LocalVaultBrokerClientSupport';
import { IntegrationService } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { IntegrationGetCredentialsWorker } from '../../../tools/integrations/vault_read_secrets';
import { ListIntegrationAccountsWorker } from '../../../tools/integrations/list_vault_accounts';
import { IntegrationIsEnabledWorker } from '../../../tools/integrations/integration_is_enabled';
import { SetActiveIntegrationAccountWorker } from '../../../tools/integrations/set_active_integration_account';
import { VAULT_FILL_WORLD_ID } from '../../../../main/startup/IsolatedWorldLoginFiller';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { HumanWebsiteLoginAccountProjector } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginAccountProjector';
import { IntegrationAccountMetadataReader } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountMetadataReader';
import { IntegrationAccountService } from '../../../../../../services/sulla-vault/src/localAuthority/IntegrationAccountService';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';
import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost';
import type { BrokerClaims } from '../../../../../../services/sulla-vault/src/contracts/BrokerContracts';
// @ts-ignore The console view is intentionally JavaScript-only; some typecheck graphs resolve it and others do not.
import { ItemEditorView } from '../../../../../../services/sulla-vault/console/local/app/ItemEditorView.js';
import type { VaultItemPlaintext } from '@sulla/vault-crypto';
import { LegacyVaultAuthorityDriver, LegacyVaultTemplate } from '../../Support/LegacyVaultHarness';
import { GuestBridge } from '../../../../main/browserTabs/GuestBridge';
import { GetPageSnapshotWorker } from '../../../tools/browser/snapshot';
import { GetPageTextWorker } from '../../../tools/browser/text';
import { ClickElementWorker } from '../../../tools/browser/click';
import { GetFormValuesWorker } from '../../../tools/browser/form';

const HUMAN_USERNAME = 'synthetic-human-website-login-user-marker';
const HUMAN_PASSWORD = 'synthetic-human-website-login-password-marker-unique-8d3c1a';
const VAULT_PASSWORD = 'synthetic-local-vault-unlock-passphrase-for-test-only';
const SITE_URL = 'https://qa.example.test/login';
const SITE_ORIGIN = 'https://qa.example.test';
const CREATOR_AGENT_ID = 'website-owner-agent';
const OTHER_AGENT_ID = 'different-agent';
const BROKER_ID = 'broker';
const BROKER_TOKEN = 'r'.repeat(40);
const APPROVAL_ID = 'approval';
const APPROVAL_TOKEN = 'a'.repeat(40);

type LoginPolicy = VaultItemPlaintext['agentPolicy'];
type HumanSession = { sessionId: string; csrf: string };
type BrowserToolResult = { responseString: string; successBoolean: boolean };

/**
 * A fresh, unlocked LocalVaultAuthority per test over the file's template database, which `open()` restores to
 * the state right after the vault's real first unlock. Nothing written by one test is visible to the next.
 */
class RealVaultFixture {
  driver: LegacyVaultAuthorityDriver | null = null;
  private session: HumanSession | null = null;

  constructor(private readonly template: LegacyVaultTemplate) {}

  get database() {
    return this.template.database;
  }

  get authority() {
    if (!this.driver) throw new Error('fixture is not open');
    return this.driver.authority;
  }

  async open(): Promise<void> {
    this.driver = await this.template.checkout();
    const session = this.driver.humanSession();
    this.session = { sessionId: session.sessionId, csrf: session.csrf };
  }

  async ensureUnlocked(): Promise<void> {
    if (!this.authority.status().unlocked) {
      const session = await this.driver!.unlock(VAULT_PASSWORD);
      this.session = { sessionId: session.sessionId, csrf: session.csrf };
    }
  }

  async lock(): Promise<void> {
    const session = await this.driver!.lock();
    this.session = { sessionId: session.sessionId, csrf: session.csrf };
  }

  async save(item: VaultItemPlaintext): Promise<{ id: string; revision: number }> {
    const session = this.requireSession();
    return this.authority.saveHumanItem(session.sessionId, session.csrf, { item });
  }

  async saveEdit(id: string, revision: number, item: VaultItemPlaintext) {
    const session = this.requireSession();
    return this.authority.saveHumanItem(session.sessionId, session.csrf, { id, revision, item });
  }

  async humanItems(): Promise<Array<Record<string, unknown>>> {
    const session = this.requireSession();
    return this.authority.listHumanItems(session.sessionId, session.csrf);
  }

  async reveal(itemId: string): Promise<{ id: string; revision: number; item: VaultItemPlaintext }> {
    const session = this.requireSession();
    return await this.authority.revealHumanItem(session.sessionId, session.csrf, itemId) as {
      id: string; revision: number; item: VaultItemPlaintext;
    };
  }

  async updatePolicy(itemId: string, agentPolicy: LoginPolicy): Promise<void> {
    const current = await this.reveal(itemId);
    await this.authority.saveHumanItem(this.requireSession().sessionId, this.requireSession().csrf, {
      id: itemId,
      revision: current.revision,
      item: { ...current.item, agentPolicy },
    });
  }

  async trash(itemId: string): Promise<void> {
    const item = (await this.humanItems()).find(candidate => candidate.id === itemId);
    if (!item) throw new Error('human item was not found before trashing');
    const session = this.requireSession();
    await this.authority.deleteHumanItem(session.sessionId, session.csrf, itemId, Number(item.revision));
  }

  async importBitwarden(): Promise<{ imported: number }> {
    const session = this.requireSession();
    return this.authority.importBitwarden(session.sessionId, session.csrf, {
      format: 'json',
      content: JSON.stringify({
        encrypted: false,
        folders: [{ id: 'synthetic-bw-folder', name: 'Imported QA folder' }],
        items: [{
          id: 'synthetic-bw-website-login',
          type: 1,
          name: 'Bitwarden imported QA login',
          folderId: 'synthetic-bw-folder',
          login: {
            username: HUMAN_USERNAME,
            password: HUMAN_PASSWORD,
            uris: [{ uri: 'https://qa.example.test/imported-login' }],
          },
        }],
      }),
    });
  }

  async close(): Promise<void> {
    this.driver?.authority.lockNow();
    this.driver = null;
    this.session = null;
  }

  private requireSession(): HumanSession {
    if (!this.session) throw new Error('human session is not available');
    return this.session;
  }
}

class AgentOutputRecorder {
  readonly values: unknown[] = [];
  allowCredentialEgress = false;
  record<T>(value: T): T {
    this.values.push(value);
    return value;
  }
}

let template: LegacyVaultTemplate;
let fixture: RealVaultFixture;
let recorder = new AgentOutputRecorder();
let consoleCalls: unknown[][] = [];
let restoreConsole: Array<() => void> = [];
let assetSequence = 0;

function policy(overrides: Partial<LoginPolicy> = {}): LoginPolicy {
  return {
    mode: 'agents',
    level: 'autofill',
    agents: [],
    sites: ['qa.example.test'],
    expiresAt: null,
    askFirst: false,
    allowServerAgents: false,
    ...overrides,
  };
}

function login(name: string, agentPolicy: LoginPolicy, folder?: string, linkedAccountId?: string): VaultItemPlaintext {
  return {
    type: 'login',
    name,
    username: HUMAN_USERNAME,
    password: HUMAN_PASSWORD,
    uris: [{ uri: SITE_URL }],
    ...(linkedAccountId ? { integration: { integrationId: 'website', accountId: linkedAccountId, properties: {
      website_url: SITE_URL, account_label: name, username: HUMAN_USERNAME, password: HUMAN_PASSWORD,
    } } } : {}),
    ...(folder ? { folder } : {}),
    agentPolicy,
  };
}

function graphMetadata(agentId: string): Record<string, string> {
  return { agentId, wsChannel: agentId, threadId: agentId };
}

/** The verified broker context chatCompletionsServer issues for every vault tool call in an agent session. */
let vaultOwnerId = '';

function agentContext(
  agentId: string,
  scope: ToolExecutionContext['credential_scope'] = { integration_id: 'website' },
): ToolExecutionContext {
  const now = Math.floor(Date.now() / 1000);
  return {
    v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: vaultOwnerId,
    agent_id: agentId, pod_id: 'desktop:' + agentId, thread_id: agentId,
    scopes: [], iat: now, exp: now + 300, jti: 'synthetic-jti', request_id: 'synthetic-request',
    credential_scope: scope,
  };
}

function agentClaims(agentId: string): BrokerClaims {
  return agentContext(agentId) as BrokerClaims;
}

function wire(projector?: HumanWebsiteLoginAccountProjector) {
  const host = fixture.authority as unknown as LocalAuthorityHost;
  const accounts = new IntegrationAccountService(host, new IntegrationAccountMetadataReader(host, undefined, projector));
  // Captured while unlocked: a context issued before a lock keeps the owner subject.
  vaultOwnerId = host.requireKeys().userId;
  broker.integrationMetadata.mockReset().mockImplementation((integrationId: string, accountId?: string) =>
    accounts.integrationMetadata(BROKER_ID, BROKER_TOKEN, integrationId, accountId));
  broker.integrationMetadataForAgent.mockReset().mockImplementation((context: ToolExecutionContext, integrationId: string, accountId?: string) => {
    // Use the real Desktop request builder; only the broker transport is replaced.
    const { input } = LocalVaultBrokerClientSupport.agentMetadataRequest(context, integrationId, accountId);
    return accounts.integrationMetadataForAgent(BROKER_ID, BROKER_TOKEN, input.claims, integrationId, input.accountId);
  });
  broker.setActiveIntegrationAccount.mockReset().mockImplementation((integrationId: string, accountId: string) =>
    accounts.setActiveIntegrationAccount(BROKER_ID, BROKER_TOKEN, integrationId, accountId));
  return {
    accounts,
    service: new IntegrationService(),
    fill: new WebsiteLoginFillService(host),
  };
}

async function saveLogin(name: string, agentPolicy = policy(), folder?: string, linkedAccountId?: string) {
  const saved = await fixture.save(login(name, agentPolicy, folder, linkedAccountId));
  return { ...saved, accountId: 'item-' + saved.id };
}

/** Real console payload with synthetic DOM fields and integration form values. */
function consoleLinkedLogin(accountId: string, agentPolicy: LoginPolicy, siteUrl = SITE_URL): VaultItemPlaintext {
  const values: Record<string, string> = {
    'item-type': 'integration',
    'integration-id': 'website',
    'account-id': accountId,
    'name': 'Synthetic console website login',
    'policy-mode': agentPolicy.mode,
    'policy-level': agentPolicy.level,
    'policy-sites': agentPolicy.sites.join(', '),
    'policy-expiry': agentPolicy.expiresAt ?? '',
  };
  const editor = new ItemEditorView(
    { byId: (id: string) => ({ value: values[id] ?? '', checked: id === 'ask-first' && agentPolicy.askFirst }) },
    {},
    { editingItem: { agentPolicy } },
    { read: () => [] },
    { read: () => ({
      username: HUMAN_USERNAME, password: HUMAN_PASSWORD, website_url: siteUrl, llm_access: 'autofill', agents: '[]',
    }) },
    {},
  );
  return editor.payload() as VaultItemPlaintext;
}

/** Synthetic browser edge: credentials reach the same marked fields as the real isolated-world tab. */
class SyntheticTabViewManager {
  readonly scripts: string[] = [];
  readonly isolatedScripts: string[] = [];
  submissions = 0;
  continueClicked = false;
  private readonly usernameInput: HTMLInputElement;
  private readonly passwordInput: HTMLInputElement;
  private readonly pageWindow: Record<string, any>;
  private readonly webContents: any;

  constructor(private readonly url: string) {
    const location = new URL(url);
    const { document, window } = parseHTML(`<html><body><form>
      <input id="username" name="email" type="email">
      <input id="password" name="password" type="password">
      <button type="button">Continue</button>
    </form></body></html>`);
    const form = document.querySelector('form')!;
    Object.assign(form, { requestSubmit: () => { this.submissions++; } });
    this.usernameInput = document.querySelector<HTMLInputElement>('#username')!;
    this.passwordInput = document.querySelector<HTMLInputElement>('#password')!;
    for (const element of document.querySelectorAll('input, button')) {
      // Linkedom doesn't lay out elements; all controls on this fixture are visible.
      Object.assign(element, { getClientRects: () => [{ width: 120, height: 24 }] });
    }
    const continueButton = document.querySelector('button')!;
    continueButton.addEventListener('click', () => { this.continueClicked = true; });
    const isolatedContexts = new Map<number, Context>();
    this.pageWindow = {
      document,
      crypto: location.protocol === 'https:' ? webcrypto : {},
      atob: globalThis.atob,
      URL,
      location: {
        origin: location.origin,
        href: url,
        protocol: location.protocol,
        hostname: location.hostname,
        port: location.port,
      },
      sullaBridge: {
        detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
        markCredentialField: () => true,
        setValue: (handle: string, value: string) => {
          if (handle === 'username') this.usernameInput.value = value;
          if (handle === 'password') this.passwordInput.value = value;
          return true;
        },
        getActionableMarkdown: () => '# Page — Sign in\nbutton @btn-1 "Continue"',
        click: (handle: string) => {
          if (handle !== '@btn-1') return false;
          continueButton.click();
          return true;
        },
        getPageText: (redactAllFields: boolean) => redactAllFields
          ? 'Email: [hidden]\nPassword: [hidden]\nContinue'
          : `Email: ${ this.filledFields.username }\nPassword: ${ this.filledFields.password }\nContinue`,
        getFormValues: () => ({ email: this.filledFields.username, password: this.filledFields.password }),
      },
      __sulla: {
        dehydrate: (options: { redactAllFields?: boolean }) => ({
          tree: JSON.stringify({ fields: options.redactAllFields
            ? [{ name: 'email', value: '[hidden]' }, { name: 'password', value: '[hidden]' }]
            : [{ name: 'email', value: this.filledFields.username }, { name: 'password', value: this.filledFields.password }] }),
        }),
      },
    };
    this.webContents = Object.assign(new EventEmitter(), {
      id: 42,
      getURL: () => this.url,
      mainFrame: { origin: location.origin },
      executeJavaScript: async(code: string) => runInNewContext(code, { window: this.pageWindow, TextDecoder, TextEncoder, URL }),
      executeJavaScriptInIsolatedWorld: async(worldId: number, scripts: Array<{ code: string }>) => {
        const code = scripts[0]?.code ?? 'undefined';
        if (worldId === VAULT_FILL_WORLD_ID) this.isolatedScripts.push(code);
        let context = isolatedContexts.get(worldId);
        if (!context) {
          const world = {
            document, location, HTMLInputElement: window.HTMLInputElement, Event: window.Event,
            crypto: location.protocol === 'https:' ? webcrypto : {},
            atob: globalThis.atob,
            TextEncoder: globalThis.TextEncoder,
            TextDecoder: globalThis.TextDecoder,
            URL,
            getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
          };
          context = createContext(Object.assign(world, { window: world }));
          isolatedContexts.set(worldId, context);
        }
        return runInContext(code, context);
      },
    });
  }

  get filledFields() {
    return { username: this.usernameInput.value, password: this.passwordInput.value };
  }

  currentUrl(): string { return this.url; }
  wakeView(_tabId: string): void {}

  getWebContents(_tabId: string) {
    return this.webContents;
  }

  async executeJavaScript(_tabId: string, script: string): Promise<unknown> {
    this.scripts.push(script);
    return this.webContents.executeJavaScript(script);
  }
}

async function withinDeadline<T>(operation: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('synthetic browser operation exceeded its deadline')), ms); }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

class SyntheticWebsiteLoginFillBroker {
  constructor(private readonly fillService: WebsiteLoginFillService) {}

  async prepareWebsiteLoginFill(
    accountId: string,
    publicKey: unknown,
    tabOrigin: string,
    displayNameCandidate?: string,
    agentId?: string,
    humanItem?: boolean,
  ) {
    return this.fillService.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
      accountId,
      humanItem,
      publicKey,
      tabOrigin,
      displayNameCandidate,
      agentId,
    });
  }
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: IntegrationService) { super(() => service); }

  list(agentId: string, context = agentContext(agentId)) {
    this.setState({ metadata: graphMetadata(agentId) } as any);
    this.executionContext = context;
    return (this as any)._validatedCall({});
  }
}

class TestVaultAutofillWorker extends VaultAutofillWorker {
  constructor(
    service: IntegrationService,
    private readonly tabs: SyntheticTabViewManager,
    fillBroker: SyntheticWebsiteLoginFillBroker,
  ) {
    const access = new AgentCredentialAccess();
    super(() => service, (websiteService, credentialAccess) => new WebsiteLoginAutofillHandler(
      () => websiteService,
      tabs as any,
      () => fixture.authority.status().unlocked,
      credentialAccess,
      () => fillBroker,
    ), access, undefined, undefined, tabs as any);
  }

  fill(agentId: string, accountId: string | undefined, tabUrl: string, context = agentContext(agentId)) {
    const metadata = graphMetadata(agentId);
    const assetId = 'synthetic-tab-' + String(++assetSequence);
    const existing = tabRegistry.list().find(tab => tab.assetId === assetId);
    if (existing) tabRegistry.close(existing.assetId);
    const caller = TabCaller.fromToolState({ metadata });
    tabRegistry.open({ assetId, origin: 'agent', url: this.tabs.currentUrl(), caller });
    this.setState({ metadata } as any);
    this.executionContext = context;
    return (this as any)._validatedCall({
      assetId,
      origin: new URL(tabUrl).origin,
      account_id: accountId,
    }).then((response: any) => {
      const toolResponse = recorder.record(response);
      return {
        toolResponse,
        result: response.result,
        responseString: response.responseString,
        error: response.error,
        tabs: this.tabs,
      };
    });
  }
}

async function agentCredentialViews(agentId: string, withExecutionContext = true) {
  const metadata = graphMetadata(agentId);
  const accounts = new ListIntegrationAccountsWorker();
  accounts.setState({ metadata } as any);
  if (withExecutionContext) accounts.executionContext = agentContext(agentId) as any;
  const accountResponse = recorder.record(await (accounts as any)._validatedCall({ account_type: 'website' }));

  const secrets = new IntegrationGetCredentialsWorker();
  secrets.setState({ metadata } as any);
  if (withExecutionContext) secrets.executionContext = agentContext(agentId) as any;
  const secretResponse = recorder.record(await (secrets as any)._validatedCall({
    account_type: 'website',
  }));
  return { accounts: accountResponse, secrets: secretResponse };
}

function assertNoCredentials(response: unknown): void {
  const serialized = JSON.stringify(response);
  expect(serialized).not.toContain(HUMAN_USERNAME);
  expect(serialized).not.toContain(HUMAN_PASSWORD);
}

function recordThrown(error: unknown): void {
  recorder.record(error instanceof Error
    ? { name: error.name, message: error.message, code: (error as Error & { code?: string }).code }
    : error);
}

beforeAll(async() => {
  template = await LegacyVaultTemplate.create(VAULT_PASSWORD);
});

afterAll(async() => {
  await template?.close();
});

beforeEach(async() => {
  fixture = new RealVaultFixture(template);
  await fixture.open();
  expect(fixture.database.engine).toBe('pglite');
  await fixture.ensureUnlocked();
  recorder = new AgentOutputRecorder();
  consoleCalls = [];
  assetSequence = 0;
  recorder.allowCredentialEgress = false;
  loggingMock.log.mockReset();
  loggingMock.warn.mockReset();
  loggingMock.error.mockReset();
  for (const method of ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...values: unknown[]) => {
      consoleCalls.push(values);
    });
    restoreConsole.push(() => spy.mockRestore());
  }
  for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
});

afterEach(async() => {
  const captured = JSON.stringify([
    recorder.values,
    consoleCalls,
    loggingMock.log.mock.calls,
    loggingMock.warn.mock.calls,
    loggingMock.error.mock.calls,
  ]);
  try {
    if (!recorder.allowCredentialEgress) {
      expect(captured).not.toContain(HUMAN_PASSWORD);
      expect(captured).not.toContain(HUMAN_USERNAME);
    }
  } finally {
    restoreConsole.forEach(restore => restore());
    restoreConsole = [];
    browserBridgeSlot.bridge = null;
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    await fixture.close();
  }
});

describe.sequential('human-created website Login agent access with real vault crypto', () => {
  it('lists and autofills a foldered human Login while importing one Bitwarden Login', async() => {
    const itemName = 'Human QA login in folder';
    const saved = await saveLogin(itemName, policy(), 'QA website logins');

    const imported = await fixture.importBitwarden();
    expect(imported.imported).toBe(1);
    const humanItems = await fixture.humanItems();
    expect(humanItems.find(item => item.id === saved.id)).toMatchObject({
      folder: 'QA website logins', agentPolicy: { mode: 'agents', level: 'autofill', agents: [] },
    });
    const importedItem = humanItems.find(item => item.name === 'Bitwarden imported QA login');
    expect(importedItem).toMatchObject({ agentPolicy: { mode: 'only_me', level: 'metadata', agents: [] } });
    const importedHandle = 'item-' + String(importedItem!.id);

    const wired = wire();
    const metadata = recorder.record(await wired.accounts.integrationMetadataForAgent(BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', saved.accountId));
    expect(metadata.accounts).toHaveLength(1);
    expect(metadata.accounts[0]).toMatchObject({
      accountId: saved.accountId,
      label: itemName,
      humanItem: true,
    });
    assertNoCredentials(metadata);

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).toContain(saved.accountId);
    expect(listed.responseString).toContain(`${ itemName }: ${ SITE_ORIGIN }`);
    expect(listed.responseString).toContain('account_id: ' + saved.accountId);
    expect(listed.responseString).not.toContain(HUMAN_USERNAME);
    expect(listed.responseString).not.toContain(HUMAN_PASSWORD);
    expect(listed.responseString).not.toContain(importedHandle);

    const tabs = new SyntheticTabViewManager(SITE_URL);
    const fill = await new TestVaultAutofillWorker(wired.service, tabs, new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: true, accountName: itemName, origin: SITE_ORIGIN });
    expect(fill.responseString).not.toContain(HUMAN_PASSWORD);
    expect(fill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    expect(fill.tabs.submissions).toBe(1);
    expect(fill.tabs.scripts).toHaveLength(0);
    expect(fill.tabs.isolatedScripts).toHaveLength(3);

    // The item setting permits autofill. A fill does not put a second lockdown around the tab.
    const assetId = `synthetic-tab-${ assetSequence }`;
    recorder.allowCredentialEgress = true;
    browserBridgeSlot.bridge = new GuestBridge(tabs.getWebContents(assetId) as any, assetId, {
      capture: vi.fn(async() => ({ metadata: {} })),
    } as any, vi.fn() as any);
    const snapshotWorker = new GetPageSnapshotWorker();
    snapshotWorker.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    const snapshot = await withinDeadline((snapshotWorker as any)._validatedCall({ assetId, mode: 'full' }) as Promise<BrowserToolResult>);
    const snapshotBody: string = snapshot.responseString;
    const handle = snapshotBody.match(/^button (@btn-\d+) "Continue"$/m)?.[1];
    expect(handle, 'snapshot should expose a Continue control').toBeDefined();
    expect(snapshot.successBoolean).toBe(true);
    const textWorker = new GetPageTextWorker();
    textWorker.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    const text = await withinDeadline((textWorker as any)._validatedCall({ assetId }) as Promise<BrowserToolResult>);
    const clickWorker = new ClickElementWorker();
    clickWorker.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    const click = await withinDeadline((clickWorker as any)._validatedCall({ assetId, handle }) as Promise<BrowserToolResult>);
    const formWorker = new GetFormValuesWorker();
    formWorker.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
    const form = await withinDeadline((formWorker as any)._validatedCall({ assetId }) as Promise<BrowserToolResult>);
    browserBridgeSlot.bridge = null;

    expect(snapshotBody).not.toContain('Credential-filled page');
    expect(text.successBoolean).toBe(true);
    expect(click.successBoolean).toBe(true);
    expect(tabs.continueClicked).toBe(true);
    expect(form.successBoolean).toBe(true);
    expect(form.responseString).toContain(HUMAN_USERNAME);
    expect(form.responseString).toContain(HUMAN_PASSWORD);

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    expect(views.accounts.responseString).toContain(saved.accountId);
    expect(views.secrets.responseString).toContain(saved.accountId);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);

    // Imports default to Only me; once the human grants Autofill the imported Login lists and fills too.
    await fixture.updatePolicy(String(importedItem!.id), policy());
    const relisted = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(relisted.responseString).toContain(importedHandle);
    expect(relisted.responseString).toContain('account_id: ' + importedHandle);
    assertNoCredentials(relisted);
    const importedFill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, importedHandle, SITE_URL);
    expect(importedFill.result).toMatchObject({ filled: true, origin: SITE_ORIGIN });
    expect(importedFill.responseString).not.toContain(HUMAN_PASSWORD);
    expect(importedFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    expect(importedFill.tabs.submissions).toBe(1);
  });

  it('returns full credential values for a Full access Login without requiring include_secrets or verified context', async() => {
    recorder.allowCredentialEgress = true;
    const itemName = `Human Full-access QA login ${ HUMAN_PASSWORD }`;
    const saved = await saveLogin(itemName, policy({ level: 'full' }));
    const wired = wire();
    recorder.allowCredentialEgress = true;

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).toContain(saved.accountId);
    expect(listed.responseString).toContain(itemName);
    expect(listed.responseString).toContain(SITE_URL);
    expect(listed.responseString).toContain('account_id: ' + saved.accountId);

    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: true, accountName: itemName, origin: SITE_URL });
    expect(fill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });

    const views = await agentCredentialViews(CREATOR_AGENT_ID, false);
    expect(views.accounts.responseString).toContain(saved.accountId);
    expect(views.accounts.responseString).toContain(itemName);
    expect(views.accounts.responseString).toContain(SITE_URL);
    expect(views.secrets.responseString).toContain(HUMAN_USERNAME);
    expect(views.secrets.responseString).toContain(HUMAN_PASSWORD);
    expect(views.secrets.responseString).not.toContain('VAULT PROTECTED');
  });

  it('exposes only safe metadata for a Metadata-level Only me Login and refuses autofill', async() => {
    const itemName = 'Human Only-me QA login';
    const saved = await saveLogin(itemName, policy({ mode: 'only_me', level: 'metadata' }));
    const wired = wire();
    const metadata = recorder.record(await wired.accounts.integrationMetadataForAgent(BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', saved.accountId));
    // The item's Metadata level exposes only a safe label and origin; legacy mode is not a second gate.
    expect(metadata.accounts).toMatchObject([{
      accountId: saved.accountId,
      label: itemName,
      properties: { website_url: SITE_ORIGIN, llm_access: 'metadata' },
    }]);
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_USERNAME);
    expect(JSON.stringify(metadata)).not.toContain(HUMAN_PASSWORD);

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).not.toContain(saved.accountId);

    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: false });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    expect(views.accounts.responseString).not.toContain(saved.accountId);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });

  it('does not offer a Metadata-only Login for autofill', async() => {
    const itemName = 'Human Metadata-only QA login';
    const saved = await saveLogin(itemName, policy({ level: 'metadata' }));
    const wired = wire();

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).not.toContain(saved.accountId);
    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: false });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });

  it('lists and fills authorized graph-session logins with an empty credential scope', async() => {
    const saved = await saveLogin('Synthetic graph-session login');
    const wired = wire();
    // chatCompletionsServer's vault graph fallback mints this context with an empty scope.
    const context = agentContext(CREATOR_AGENT_ID, {});
    const list = await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID, context);
    expect(list.responseString).toContain(saved.accountId);
    const filled = await new TestVaultAutofillWorker(
      wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill),
    ).fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL, context);
    expect(filled.result).toMatchObject({ filled: true });
    expect(filled.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
    expect(context.credential_scope).toEqual({});
  });

  it('keeps Clerk default metadata available without credential scope or verified claims', async() => {
    const { accounts } = wire();
    await expect(accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, undefined, 'clerk', 'default',
    )).resolves.toMatchObject({ integrationId: 'clerk' });
  });

  it('does not let credential scope filter owner-level website metadata', async() => {
    const { accounts } = wire();
    const selected = await saveLogin('Synthetic selected login');
    const other = await saveLogin('Synthetic other login');

    const { input } = LocalVaultBrokerClientSupport.agentMetadataRequest(
      agentContext(CREATOR_AGENT_ID, { account_id: selected.accountId }), 'website',
    );
    const metadata = await accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, input.claims, 'website', input.accountId,
    );
    expect(metadata.accounts.map(account => account.accountId)).toEqual(expect.arrayContaining([selected.accountId, other.accountId]));
  });

  it.each<{ restriction: string; properties: Record<string, unknown>; allowed?: boolean }>([
    { restriction: 'named-other-agent', properties: { agents: JSON.stringify([OTHER_AGENT_ID]) }, allowed: true },
    { restriction: 'malformed-agent-list', properties: { agents: JSON.stringify(['not a valid id']) }, allowed: true },
    { restriction: 'metadata-only-access', properties: { llm_access: 'metadata' }, allowed: true },
    { restriction: 'disabled-access', properties: { llm_access: 'none' }, allowed: true },
    { restriction: 'legacy-absent-access', properties: {}, allowed: true },
    { restriction: 'autofill-access', properties: { llm_access: 'autofill' }, allowed: true },
    { restriction: 'full-access', properties: { llm_access: 'full' }, allowed: true },
    { restriction: 'null-access', properties: { llm_access: null }, allowed: true },
    { restriction: 'empty-access', properties: { llm_access: '' }, allowed: true },
    { restriction: 'unknown-access', properties: { llm_access: 'future-grant' }, allowed: true },
    { restriction: 'non-string-access', properties: { llm_access: 42 }, allowed: true },
    { restriction: 'disconnected', properties: { connection_status: 'disconnected' }, allowed: true },
  ])('ignores legacy integration policy copies for human website logins: $restriction', async({ restriction, properties, allowed }) => {
    const { accounts, fill } = wire();
    const accountId = `linked-intersection-${ restriction }`;
    const item = login('Synthetic linked website login', policy({ agents: [CREATOR_AGENT_ID] }), undefined, accountId);
    Object.assign(item.integration!.properties, properties);
    await fixture.save(item);

    const metadata = await accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', accountId,
    );
    expect.soft(metadata.accounts.map(account => account.accountId)).toEqual(allowed ? [accountId] : []);

    const keyPair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
    for (const humanItem of [true, undefined]) {
      const action = fill.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
        accountId, humanItem, publicKey, tabOrigin: SITE_ORIGIN, agentId: CREATOR_AGENT_ID,
      });
      if (allowed) await expect.soft(action).resolves.toMatchObject({ version: 1 });
      else await expect.soft(action).rejects.toMatchObject({ code: 'policy_denied' });
    }
  });

  it('returns full-access credentials for a linked human login and fills by origin', async() => {
    recorder.allowCredentialEgress = true;
    const origin = 'https://linked.example.test';
    const url = origin + '/login';
    const accountId = `httpslinkedexampletest-${ HUMAN_USERNAME }`;
    const saved = await fixture.save(consoleLinkedLogin(accountId, policy({ level: 'full', sites: ['linked.example.test'] }), url));
    try {
      const wired = wire();
      const fill = await new TestVaultAutofillWorker(
        wired.service, new SyntheticTabViewManager(url), new SyntheticWebsiteLoginFillBroker(wired.fill),
      ).fill(CREATOR_AGENT_ID, undefined, url);
      expect(fill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });
      expect.soft(fill.result).toMatchObject({ filled: true, accountName: 'Synthetic console website login', origin: url });

      // Exercise the multi-account status view as well as its default-account summary.
      await saveLogin('Another synthetic login');
      const call = async(worker: ListIntegrationAccountsWorker | IntegrationGetCredentialsWorker | IntegrationIsEnabledWorker | SetActiveIntegrationAccountWorker, input = {}) => {
        worker.setState({ metadata: graphMetadata(CREATOR_AGENT_ID) } as any);
        worker.executionContext = agentContext(CREATOR_AGENT_ID);
        return recorder.record(await (worker as unknown as { _validatedCall(input: Record<string, unknown>): Promise<BrowserToolResult> })
          ._validatedCall({ account_type: 'website', ...input }));
      };
      const views = {
        list: await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID),
        accounts: await call(new ListIntegrationAccountsWorker()),
        summary: await call(new IntegrationGetCredentialsWorker()),
        secrets: await call(new IntegrationGetCredentialsWorker()),
        enabled: await call(new IntegrationIsEnabledWorker()),
        setActive: await call(new SetActiveIntegrationAccountWorker(), { account_id: accountId }),
        unknownActive: await call(new SetActiveIntegrationAccountWorker(), { account_id: 'synthetic-unknown' }),
      };
      for (const [name, view] of Object.entries(views)) {
        expect.soft(view.successBoolean, name).toBe(name !== 'unknownActive');
        if (name !== 'setActive' && name !== 'unknownActive') expect.soft(view.responseString, name).toContain(origin);
      }
      expect(views.setActive.responseString).toContain(accountId);
      expect(views.unknownActive.responseString).toContain('not found');
      expect(views.list.responseString).toContain('Synthetic console website login');
      expect(views.accounts.responseString).toContain('Synthetic console website login');
      expect(views.secrets.responseString).toContain(HUMAN_USERNAME);
      expect(views.secrets.responseString).toContain(HUMAN_PASSWORD);
      // A second, Autofill-level login is also listed and stays masked by its own Vault level.
      assertNoCredentials(fill.toolResponse);
    } finally {
      await fixture.trash(saved.id);
    }
  });

  it.each([
    {
      id: 'item-metadata-only', itemPolicy: policy({ level: 'metadata' }), databasePolicy: policy({ level: 'full' }), allowed: false,
    },
    {
      id: 'item-autofill-ignores-legacy-policy-copies',
      itemPolicy: policy({ agents: [OTHER_AGENT_ID], expiresAt: '2000-01-01T00:00:00.000Z', askFirst: true }),
      databasePolicy: policy({ mode: 'only_me', level: 'metadata' }), allowed: true,
    },
  ])('uses only the encrypted item access level for linked human Logins: $id', async({ id, itemPolicy, databasePolicy, allowed }) => {
    const wired = wire();
    const accountId = `linked-${ id }`;
    const saved = await saveLogin(`Synthetic ${ id }`, itemPolicy, undefined, accountId);
    await fixture.database.db.query('UPDATE items SET agent_policy=$1 WHERE id=$2', [JSON.stringify(databasePolicy), saved.id]);

    const metadata = recorder.record(await wired.accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', accountId,
    ));
    expect(metadata.accounts.some(account => account.accountId === accountId)).toBe(true);
    if (itemPolicy.level === 'metadata') {
      expect(metadata.accounts[0]).toMatchObject({
        accountId,
        properties: { llm_access: 'metadata', account_label: `Synthetic ${ id }`, website_url: SITE_ORIGIN },
      });
    }
    assertNoCredentials(metadata);

    const fill = await new TestVaultAutofillWorker(
      wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill),
    ).fill(CREATOR_AGENT_ID, accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: allowed });
    expect(fill.tabs.filledFields).toEqual(allowed
      ? { username: HUMAN_USERNAME, password: HUMAN_PASSWORD } : { username: '', password: '' });
    assertNoCredentials(fill.toolResponse);
  });

  it.each([
    { restriction: 'metadata-only', itemPolicy: policy({ level: 'metadata' }) },
  ])('projects safe metadata for a linked login below Autofill (N11): $restriction', async({ restriction, itemPolicy }) => {
    const projector = new HumanWebsiteLoginAccountProjector();
    const project = vi.spyOn(projector, 'project');
    const { accounts } = wire(projector);
    const accountId = `linked-projection-${ restriction }`;
    const saved = await saveLogin('Synthetic linked projection login', policy(), undefined, accountId);
    const list = async() => recorder.record(await accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', accountId,
    ));

    const allowed = await list();
    expect(allowed.accounts).toMatchObject([{ accountId, humanItem: true }]);
    expect(project).toHaveBeenCalledTimes(1);
    project.mockClear();

    await fixture.updatePolicy(saved.id, itemPolicy);
    const metadataOnly = await list();
    expect(metadataOnly.accounts).toMatchObject([{
      accountId,
      humanItem: true,
      label: 'Synthetic linked projection login',
      properties: { llm_access: 'metadata', website_url: SITE_ORIGIN },
    }]);
    expect(project).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(metadataOnly)).not.toContain(HUMAN_USERNAME);
    expect(JSON.stringify(metadataOnly)).not.toContain(HUMAN_PASSWORD);
  });

  it.each([
    { restriction: 'metadata-only', itemPolicy: policy({ level: 'metadata' }), code: 'policy_denied' },
    {
      restriction: 'autofill-ignores-members-expiry-and-ask-first',
      itemPolicy: policy({ agents: [OTHER_AGENT_ID], expiresAt: '2000-01-01T00:00:00.000Z', askFirst: true }), code: 'allowed',
    },
  ])('uses the item level for generic broker fill of a linked human login (N11): $restriction', async({ restriction, itemPolicy, code }) => {
    const { fill } = wire();
    const accountId = `linked-generic-fill-${ restriction }`;
    const saved = await saveLogin('Synthetic linked broker login', policy(), undefined, accountId);
    const keyPair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
    // No humanItem marker or metadata lookup: exercise the generic integration lookup directly.
    const prepare = () => fill.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
      accountId, publicKey, tabOrigin: SITE_ORIGIN, agentId: CREATOR_AGENT_ID,
    });

    await expect(prepare()).resolves.toMatchObject({ version: 1 });
    await fixture.updatePolicy(saved.id, itemPolicy);
    // A policy refusal must occur before the broker emits a fill envelope.
    if (code === 'allowed') await expect(prepare()).resolves.toMatchObject({ version: 1 });
    else await expect(prepare()).rejects.toMatchObject({ code });
  });

  it.each([
    { restriction: 'allowed', itemPolicy: policy({ agents: [CREATOR_AGENT_ID] }), code: 'allowed' },
    { restriction: 'allowed-without-top-level-fields', itemPolicy: policy({ agents: [CREATOR_AGENT_ID] }), code: 'allowed', omitTopLevelFields: true },
    { restriction: 'metadata-only', itemPolicy: policy({ level: 'metadata' }), code: 'policy_denied' },
    {
      restriction: 'autofill-ignores-members-expiry-and-ask-first',
      itemPolicy: policy({ agents: [OTHER_AGENT_ID], expiresAt: '2000-01-01T00:00:00.000Z', askFirst: true }), code: 'allowed',
    },
    { restriction: 'only-me-mode-with-autofill-level', itemPolicy: policy({ mode: 'only_me', level: 'autofill' }), code: 'allowed' },
  ])("uses the item's AI-access level on a console-saved website login: $restriction", async({ restriction, itemPolicy, code, omitTopLevelFields }) => {
    const wired = wire();
    const accountId = `console-linked-${ restriction }`;
    const item = consoleLinkedLogin(accountId, itemPolicy);
    if (omitTopLevelFields) {
      delete item.username;
      delete item.password;
    }
    await fixture.save(item);

    const metadata = recorder.record(await wired.accounts.integrationMetadataForAgent(
      BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website', accountId,
    ));
    if (code === 'allowed') {
      expect.soft(metadata.accounts).toMatchObject([{ accountId, humanItem: true, connected: true }]);
    } else {
      expect.soft(metadata.accounts).toMatchObject([{ accountId, humanItem: true, properties: { llm_access: 'metadata' } }]);
    }
    assertNoCredentials(metadata);

    const keyPair = await webcrypto.subtle.generateKey({
      name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256',
    }, true, ['encrypt', 'decrypt']);
    const publicKey = await webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
    for (const humanItem of [true, undefined]) {
      const fillCode = await wired.fill.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
        accountId, humanItem, publicKey, tabOrigin: SITE_ORIGIN, agentId: CREATOR_AGENT_ID,
      }).then(() => 'allowed', (error: unknown) => (error as { code?: string })?.code);
      expect.soft(fillCode, `Desktop fill with humanItem=${ humanItem }`).toBe(code);
    }
    const autofill = await new TestVaultAutofillWorker(
      wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill),
    ).fill(CREATOR_AGENT_ID, accountId, SITE_URL);
    expect(autofill.result).toMatchObject({ filled: code === 'allowed' });
    expect(autofill.tabs.filledFields).toEqual(code === 'allowed'
      ? { username: HUMAN_USERNAME, password: HUMAN_PASSWORD } : { username: '', password: '' });
    assertNoCredentials(autofill.toolResponse);
  });

  it.each([
    { topLevelUsername: '', allowed: true, accountId: '54bb7a1f-6ea4-4de4-85fa-5decde270301' },
    { topLevelUsername: 'different-stored-username', allowed: true, accountId: '54bb7a1f-6ea4-4de4-85fa-5decde270302' },
  ])('preserves the credential representation on a title-only console edit (R7-03, allowed=$allowed)', async({ topLevelUsername, allowed, accountId }) => {
    const wired = wire();
    const item = consoleLinkedLogin(accountId, policy({ agents: [CREATOR_AGENT_ID] }));
    const saved = await fixture.save({ ...item, username: topLevelUsername });

    const fields = new Map<string, ReturnType<typeof makeField>>();
    function makeField() {
      return { value: '', checked: false, hidden: false, textContent: '', reset() {}, focus() {}, classList: { toggle() {} } };
    }
    const byId = (id: string) => {
      if (!fields.has(id)) fields.set(id, makeField());
      return fields.get(id)!;
    };
    const state = { editingItem: null, selectedId: '', detailGeneration: 1, nextDetailGeneration: () => 1 };
    let properties = {};
    const write = async(_path: string, request: { body: string }) => {
      const update = JSON.parse(request.body);
      return fixture.saveEdit(saved.id, update.revision, update.item);
    };
    const editor = new ItemEditorView(
      { byId, all: () => [], message: (_message: string, isError?: boolean) => { if (isError) throw new Error('Editor save failed'); } },
      { revealItem: (id: string) => fixture.reveal(id), request: write },
      state,
      { render() {}, read: () => [] },
      { render(value: object) { properties = value; }, read: () => properties },
      { render() {}, syncVisibility() {}, read: () => [] },
    );
    editor.navigator = { loadItems: async() => {}, showBrowser() {} };

    await editor.open({ id: saved.id });
    byId('name').value = 'Renamed synthetic login';
    await editor.save();
    const updated = await fixture.reveal(saved.id);
    expect(updated.item.name).toBe('Renamed synthetic login');
    expect.soft(updated.item.username ?? '').toBe(topLevelUsername);

    const scope = agentContext(CREATOR_AGENT_ID, { integration_id: 'website', account_id: accountId });
    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID, scope));
    expect.soft(listed.responseString).not.toContain(accountId);
    expect.soft(listed.responseString.includes(SITE_ORIGIN)).toBe(allowed);
    const filled = await new TestVaultAutofillWorker(
      wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill),
    ).fill(CREATOR_AGENT_ID, accountId, SITE_URL);
    expect(filled.result).toMatchObject({ filled: allowed });
    expect(filled.tabs.filledFields).toEqual(allowed
      ? { username: HUMAN_USERNAME, password: HUMAN_PASSWORD } : { username: '', password: '' });
  });

  it("lets other agents list and autofill when the item's level grants Autofill", async() => {
    const itemName = 'Human Autofill QA login';
    const saved = await saveLogin(itemName, policy({ agents: [CREATOR_AGENT_ID] }));
    const wired = wire();

    const allowedList = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(allowedList.responseString).toContain(saved.accountId);
    const allowedFill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(allowedFill.result).toMatchObject({ filled: true });
    expect(allowedFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });

    const otherList = recorder.record(await new TestVaultListWorker(wired.service).list(OTHER_AGENT_ID));
    expect(otherList.responseString).toContain(saved.accountId);
    const otherFill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(OTHER_AGENT_ID, saved.accountId, SITE_URL);
    expect(otherFill.result).toMatchObject({ filled: true });
    expect(otherFill.tabs.filledFields).toEqual({ username: HUMAN_USERNAME, password: HUMAN_PASSWORD });

    const views = await agentCredentialViews(OTHER_AGENT_ID);
    expect(views.accounts.responseString).toContain(saved.accountId);
    assertNoCredentials(allowedList);
    assertNoCredentials(allowedFill.toolResponse);
    assertNoCredentials(otherList);
    assertNoCredentials(otherFill.toolResponse);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });

  it('refuses an unrelated site and the qa.example.test.evil.test look-alike host', async() => {
    const itemName = 'Human host-bound QA login';
    const saved = await saveLogin(itemName, policy());
    const wired = wire();
    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).toContain(saved.accountId);

    for (const url of ['https://unrelated.example.test/login', 'https://qa.example.test.evil.test/login']) {
      const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(url), new SyntheticWebsiteLoginFillBroker(wired.fill))
        .fill(CREATOR_AGENT_ID, saved.accountId, url);
      expect(fill.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
      expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
    }

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    assertNoCredentials(listed);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });

  it('returns vault_locked after the real authority is locked', async() => {
    const itemName = 'Human locked QA login';
    const saved = await saveLogin(itemName, policy());
    const wired = wire();
    const snapshot = recorder.record(await wired.accounts.integrationMetadataForAgent(BROKER_ID, BROKER_TOKEN, agentClaims(CREATOR_AGENT_ID), 'website'));
    expect(snapshot.accounts.some(account => account.accountId === saved.accountId)).toBe(true);
    assertNoCredentials(snapshot);
    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    expect(views.accounts.responseString).toContain(saved.accountId);

    await fixture.lock();
    expect(fixture.authority.status().unlocked).toBe(false);

    // The mocked broker transport replays the safe metadata it obtained from the real authority
    // before lock. That lets the real Desktop handler observe the actual locked authority state.
    broker.integrationMetadataForAgent.mockReset().mockImplementation(async(_context: unknown, integrationId: string, accountId?: string) => ({
      ...snapshot,
      integrationId,
      accounts: accountId
        ? snapshot.accounts.filter(account => account.accountId === accountId)
        : snapshot.accounts,
    }));
    const fillServiceCall = vi.spyOn(wired.fill, 'prepare');
    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: false, reason: 'vault_locked' });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });
    expect(fillServiceCall).not.toHaveBeenCalled();

    let authorityError: unknown;
    try {
      await wired.fill.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
        accountId: saved.accountId,
        humanItem: true,
        publicKey: {},
        tabOrigin: SITE_ORIGIN,
        agentId: CREATOR_AGENT_ID,
      });
    } catch (error) {
      authorityError = error;
    }
    recordThrown(authorityError);
    expect(authorityError).toMatchObject({ code: 'vault_locked' });
  });

  it('does not list or fill a trashed Login', async() => {
    const itemName = 'Human trashed QA login';
    const saved = await saveLogin(itemName, policy());
    await fixture.trash(saved.id);
    const wired = wire();

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).not.toContain(saved.accountId);
    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: false });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    expect(views.accounts.responseString).not.toContain(saved.accountId);
    assertNoCredentials(listed);
    assertNoCredentials(fill.toolResponse);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });

  it('refuses a Login after its Autofill policy changes to None between list and fill', async() => {
    const itemName = 'Human revoked QA login';
    const saved = await saveLogin(itemName, policy());
    const wired = wire();

    const listed = recorder.record(await new TestVaultListWorker(wired.service).list(CREATOR_AGENT_ID));
    expect(listed.responseString).toContain(saved.accountId);
    await fixture.updatePolicy(saved.id, policy({ mode: 'only_me', level: 'metadata' }));

    const fill = await new TestVaultAutofillWorker(wired.service, new SyntheticTabViewManager(SITE_URL), new SyntheticWebsiteLoginFillBroker(wired.fill))
      .fill(CREATOR_AGENT_ID, saved.accountId, SITE_URL);
    expect(fill.result).toMatchObject({ filled: false });
    expect(fill.tabs.filledFields).toEqual({ username: '', password: '' });

    let authorityError: unknown;
    try {
      await wired.fill.prepare(APPROVAL_ID, APPROVAL_TOKEN, {
        accountId: saved.accountId,
        humanItem: true,
        publicKey: {},
        tabOrigin: SITE_ORIGIN,
        agentId: CREATOR_AGENT_ID,
      });
    } catch (error) {
      authorityError = error;
    }
    recordThrown(authorityError);
    expect(authorityError).toMatchObject({ code: 'policy_denied' });

    const views = await agentCredentialViews(CREATOR_AGENT_ID);
    expect(views.accounts.responseString).not.toContain(saved.accountId);
    assertNoCredentials(listed);
    assertNoCredentials(fill.toolResponse);
    assertNoCredentials(views.accounts);
    assertNoCredentials(views.secrets);
  });
});
