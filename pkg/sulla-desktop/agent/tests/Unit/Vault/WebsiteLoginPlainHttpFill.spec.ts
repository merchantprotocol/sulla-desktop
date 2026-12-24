// SPDX-License-Identifier: GPL-2.0-or-later
// A8: a website login fills on a plain-http page of the same hostname. Plain-http
// pages are not secure contexts (no WebCrypto), so the page-key exchange cannot run
// there; main fills from the trusted side through an isolated world instead.
import { createContext, runInContext, runInNewContext, type Context } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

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

const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import type { IntegrationAccount, IntegrationValue } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import type { ToolResponse } from '../../../tools/ToolTypes';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { TabFillSingleFlight } from '../../../../main/startup/TabFillSingleFlight';
import { MainProcessFillKey } from '../../../../main/startup/MainProcessFillKey';
import { WebsiteLoginFillEnvelopeCipher } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillEnvelopeCipher';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';

const username = 'synthetic-user-marker@example.test';
const password = 'synthetic-password-marker-91c2';

/** Minimal DOM input: `value` is a prototype accessor, as on a real HTMLInputElement. */
class FakeInput {
  readonly dispatched: unknown[] = [];
  private current = '';

  constructor(
    readonly type: string,
    readonly name: string,
    readonly id: string,
    readonly form: FakeForm,
    readonly placeholder = '',
  ) {}

  get value(): string { return this.current; }
  set value(next: string) { this.current = next; }

  getAttribute(name: string): string | null { return name === 'autocomplete' ? '' : null; }
  setAttribute(_name: string, _value: string): void {}
  closest(selector: string): FakeForm | null { return selector === 'form' ? this.form : null; }
  getClientRects(): unknown[] { return [{}]; }
  get parentElement(): null { return null; }
  dispatchEvent(event: unknown): boolean {
    this.dispatched.push(event);
    this.form.page.observeEvent(event, this);
    return true;
  }
}

class FakeEvent {
  constructor(readonly type: string, init?: { bubbles?: boolean }) {
    (this as any).bubbles = Boolean(init?.bubbles);
  }
}

class FakeForm {
  readonly inputs: FakeInput[] = [];
  submissions = 0;
  constructor(readonly page: FakeLoginPage) {}
  querySelectorAll(selector: string): FakeInput[] { return selector === 'input' ? this.inputs : []; }
  requestSubmit(): void { this.submissions++; }
}

/**
 * One browser tab. The page's main world is `pageWindow` (where scripts from
 * executeJavaScript run, including a page-owned listener that records every event it
 * sees). executeJavaScriptInIsolatedWorld runs in a separate global scope that shares
 * only the DOM (document, inputs, location), like a Chromium isolated world.
 */
class FakeLoginPage {
  readonly mainWorldScripts: string[] = [];
  readonly isolatedRuns: Array<{ worldId: number; code: string }> = [];
  readonly pageObservedEvents: Array<{ type: string; payload: string }> = [];
  readonly bridgeSetValueCalls: string[] = [];
  readonly form = new FakeForm(this);
  readonly usernameInput: FakeInput;
  readonly passwordInput: FakeInput;
  readonly pageWindow: Record<string, any>;
  navigateBeforeIsolatedRun: string | null = null;
  isolatedCrypto: unknown;
  private url: URL;
  private readonly isolatedWorlds = new Map<number, Context>();
  private readonly stableWebContents: Record<string, any>;

  constructor(targetUrl: string, readonly tabId = 'tab-one') {
    this.url = new URL(targetUrl);
    this.isolatedCrypto = this.isSecureContext() ? webcrypto : undefined;
    this.usernameInput = new FakeInput('email', 'email', 'login-email', this.form);
    this.passwordInput = new FakeInput('password', 'password', 'login-password', this.form);
    this.form.inputs.push(this.usernameInput, this.passwordInput);
    const page = this;
    this.pageWindow = {
      // Plain-http pages outside loopback are not secure contexts: no crypto.subtle.
      crypto: this.isSecureContext() ? webcrypto : {},
      atob: globalThis.atob,
      get location() { return page.locationParts(); },
      sullaBridge: {
        detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
        setValue: (handle: string, value: string) => {
          page.bridgeSetValueCalls.push(handle);
          (handle === 'username' ? page.usernameInput : page.passwordInput).value = value;
          return true;
        },
      },
    };
    this.stableWebContents = {
      id: 731,
      getURL: () => this.url.href,
      get mainFrame() { return { origin: page.url.origin }; },
      executeJavaScriptInIsolatedWorld: async(worldId: number, scripts: Array<{ code: string }>) => {
        page.isolatedRuns.push({ worldId, code: scripts.map(script => script.code).join('\n') });
        if (page.navigateBeforeIsolatedRun) page.navigate(page.navigateBeforeIsolatedRun);
        let context = page.isolatedWorlds.get(worldId);
        if (!context) {
          const world = {
            get location() { return page.locationParts(); },
            get crypto() { return page.isolatedCrypto; },
            atob: globalThis.atob, TextDecoder,
            document: { querySelectorAll: (selector: string) => page.form.querySelectorAll(selector), body: page.form },
            HTMLInputElement: FakeInput,
            Event: FakeEvent,
            getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
          };
          context = createContext(Object.assign(world, { window: world }));
          page.isolatedWorlds.set(worldId, context);
        }
        return runInContext(scripts[0].code, context);
      },
    };
  }

  navigate(next: string): void {
    this.url = new URL(next);
    this.isolatedWorlds.clear();
  }

  observeEvent(event: unknown, target: FakeInput): void {
    // What a page listener can read from the event object itself (not target.value).
    const own: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(event)) own[key] = (event as any)[key];
    this.pageObservedEvents.push({ type: String((event as any).type), payload: JSON.stringify(own) + target.name });
  }

  webContents() {
    return this.stableWebContents;
  }

  /** BrowserTabViewManager.executeJavaScript: always the page's main world. */
  async executeJavaScript(_tabId: string, script: string): Promise<unknown> {
    this.mainWorldScripts.push(script);
    const result = await runInNewContext(script, { window: this.pageWindow, TextDecoder, URL });
    return result && typeof result === 'object' ? JSON.parse(JSON.stringify(result)) : result;
  }

  private isSecureContext(): boolean {
    return this.url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(this.url.hostname);
  }

  private locationParts() {
    return { href: this.url.href, origin: this.url.origin, protocol: this.url.protocol, hostname: this.url.hostname, port: this.url.port };
  }
}

class FakeTabs {
  /** Each wakeView call with how many isolated fills had already run at that moment. */
  readonly wakes: Array<{ tabId: string; isolatedRunsBefore: number }> = [];
  constructor(private readonly page: FakeLoginPage) {}
  wakeView(tabId: string): void { this.wakes.push({ tabId, isolatedRunsBefore: this.page.isolatedRuns.length }); }
  getWebContents(tabId: string) { return tabId === this.page.tabId ? this.page.webContents() : null; }
  executeJavaScript(tabId: string, script: string) { return this.page.executeJavaScript(tabId, script); }
}

class InMemoryWebsiteLoginService {
  llmAccess = 'autofill';
  agents: string[] = ['qa-agent'];

  constructor(private readonly savedUrl: string, private readonly humanItem = false) {}
  async initialize(): Promise<void> {}
  async getAccounts(): Promise<IntegrationAccount[]> {
    return [{ integration_id: 'website', account_id: 'account-17', label: 'Staging admin', active: false, connected: true, humanItem: this.humanItem }];
  }

  async getIntegrationValue(_integrationId: string, property: string): Promise<IntegrationValue | null> {
    const values: Record<string, string> = {
      website_url: this.savedUrl,
      llm_access: this.llmAccess,
      agents: JSON.stringify(this.agents),
      ...(this.humanItem ? {
        website_urls: JSON.stringify([this.savedUrl]),
        agent_policy: JSON.stringify({ level: 'autofill' }),
      } : {}),
    };
    const value = values[property];
    return value === undefined ? null : {
      value_id: -1, integration_id: 'website', account_id: 'account-17', property, value, is_default: false, created_at: new Date(0), updated_at: new Date(0),
    };
  }
}

/** Mirrors the vault's prepare step: site recheck, then the real envelope cipher. */
class InMemoryFillBroker {
  readonly requests: Array<{ tabOrigin: string; publicKey: Record<string, unknown> }> = [];
  beforeReturn: (() => void) | null = null;
  gate: Promise<void> | null = null;
  tamper = false;
  private readonly cipher = new WebsiteLoginFillEnvelopeCipher();
  private readonly metadata = new WebsiteLoginMetadata();

  constructor(private readonly savedUrl: string, private readonly service: InMemoryWebsiteLoginService) {}

  async prepareWebsiteLoginFill(
    _accountId: string, publicKey: unknown, tabOrigin: string, _displayNameCandidate?: string, _agentId?: string, humanItem?: boolean,
  ) {
    this.requests.push({ tabOrigin, publicKey: publicKey as Record<string, unknown> });
    if (this.gate) await this.gate;
    if (this.service.llmAccess !== 'autofill' && this.service.llmAccess !== 'full') return null;
    const matches = humanItem
      ? this.metadata.matchesHumanLoginSite(this.savedUrl, tabOrigin)
      : this.metadata.matchesSite(this.savedUrl, tabOrigin);
    if (!matches) throw new Error('Website login is unavailable');
    const action = { ...this.cipher.prepare(publicKey, username, password), accountNameSafe: true };
    if (this.tamper) action.ciphertext = `${ action.ciphertext.slice(0, -4) }AAAA`;
    this.beforeReturn?.();
    return action;
  }
}

/** Identity as #3246 resolves it: verified broker claim, else graph agentId; routedAgentId is only a routing hint. */
class TestVaultAutofillWorker extends VaultAutofillWorker {
  stateMetadata: Record<string, unknown> = { agentId: 'qa-agent', wsChannel: 'sulla-desktop' };
  verifiedAgentId: string | null = null;

  constructor(serviceProvider: any, handlerFactory: any, access: AgentCredentialAccess, tabs: FakeTabs) {
    super(serviceProvider, handlerFactory, access, new WebsiteLoginMetadata(), undefined, tabs as any);
  }

  async fill(input: unknown) {
    this.setState({ metadata: this.stateMetadata } as any);
    this.executionContext = (this.verifiedAgentId ? { agent_id: this.verifiedAgentId } : undefined) as any;
    return this._validatedCall(input) as Promise<ToolResponse & { error?: string }>;
  }
}

function setup(savedUrl: string, targetUrl: string, options: { deadlineMs?: number; humanItem?: boolean; tabAliases?: string[] } = {}) {
  const page = new FakeLoginPage(targetUrl);
  const tabs = new FakeTabs(page);
  const service = new InMemoryWebsiteLoginService(savedUrl, options.humanItem);
  const broker = new InMemoryFillBroker(savedUrl, service);
  const singleFlight = new TabFillSingleFlight<any>({ deadlineMs: options.deadlineMs });
  // Real main-process keys; only counts how often an envelope is opened (decrypted) in main.
  const envelopeOpens: string[] = [];
  const fillKeyFactory = async() => {
    const key = await MainProcessFillKey.create();
    const open = key.open.bind(key);
    key.open = (action) => { envelopeOpens.push(page.webContents().getURL()); return open(action); };
    return key;
  };
  const resolvedWebContents = Object.assign(page.webContents(), { id: 731 });
  const tabResolver = {
    resolve: vi.fn(async(tabId: string) => ['tab-one', ...(options.tabAliases ?? [])].includes(tabId)
      ? { webContents: resolvedWebContents, wake: () => tabs.wakeView(tabId) }
      : null),
  };
  const handlerFactory = (websiteService: any, access: AgentCredentialAccess) => new WebsiteLoginAutofillHandler(
    () => websiteService, tabs as any, () => true, access, () => broker as any, new WebsiteLoginMetadata(), singleFlight, undefined, fillKeyFactory,
    undefined, undefined, undefined, undefined, tabResolver as any,
  );
  const worker = new TestVaultAutofillWorker(() => service as any, handlerFactory, new AgentCredentialAccess(), tabs);
  return { page, tabs, broker, service, worker, envelopeOpens, handler: handlerFactory(service, new AgentCredentialAccess()) };
}

function loggedText(): string {
  return JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);
}

describe('Website login fill on plain-http pages (A8)', () => {
  beforeEach(() => {
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
  });

  // risk: sign-in — same-host http page must fill for both saved schemes
  it.each([
    ['https-saved', 'https://app.example.test/login'],
    ['http-saved', 'http://app.example.test/login'],
  ])('fills an http page of the same hostname from a %s login', async(_label, savedUrl) => {
    const { page, broker, worker } = setup(savedUrl, 'http://app.example.test/sign-in');

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, accountName: 'Staging admin' });
    expect(page.usernameInput.value).toBe(username);
    expect(page.passwordInput.value).toBe(password);
    expect(broker.requests.map(request => request.tabOrigin)).toEqual(['http://app.example.test']);
    // Filled from a dedicated isolated world, never the page world (0) or the preload world (999).
    expect(page.isolatedRuns).toHaveLength(2);
    expect(page.form.submissions).toBe(1);
    expect([0, 999]).not.toContain(page.isolatedRuns[0].worldId);
    expect(page.mainWorldScripts).toHaveLength(0);
  });

  // risk: sign-in — an HTTP-saved login must still fill after a same-host, same-port HTTPS upgrade.
  it('fills an https page from an http-saved login on the same hostname and port', async() => {
    const { page, broker, worker } = setup('http://app.example.test:8443/login', 'https://app.example.test:8443/sign-in', { humanItem: true });

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, accountName: 'Staging admin' });
    expect(page.usernameInput.value).toBe(username);
    expect(page.passwordInput.value).toBe(password);
    expect(broker.requests.map(request => request.tabOrigin)).toEqual(['https://app.example.test:8443']);
    expect(page.isolatedRuns).toHaveLength(3);
    expect(page.form.submissions).toBe(1);
  });

  // risk: sign-in to a different host — every A8 refusal still refuses on http
  it.each([
    'http://example.test/sign-in', // parent domain
    'http://www.app.example.test/sign-in', // www.
    'http://login.app.example.test/sign-in', // login.
    'http://app.example.test.evil.test/sign-in', // .evil.test suffix
    'http://app.example.test:8080/sign-in', // other port
    'http://app.example.test:443/sign-in', // explicit non-default port for http
    'http://app-example.test/sign-in', // lookalike
    'http://app.examp1e.test/sign-in', // lookalike
    'javascript:alert(document.cookie)', // javascript: origin
  ])('refuses %s and sends nothing to the page', async(targetUrl) => {
    const { page, broker, worker } = setup('https://app.example.test/login', targetUrl);

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(broker.requests).toHaveLength(0);
    expect(page.isolatedRuns).toHaveLength(0);
    expect(page.mainWorldScripts).toHaveLength(0);
    expect(page.usernameInput.value).toBe('');
    expect(page.passwordInput.value).toBe('');
  });

  // risk: sign-in into a page that navigated away while the vault prepared the login
  it('refuses with origin_changed when the tab navigates during the vault request', async() => {
    const { page, broker, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    broker.beforeReturn = () => page.navigate('http://app.example.test.evil.test/');

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_changed' });
    expect(result.error).toContain('Page changed');
    expect(page.isolatedRuns).toHaveLength(0);
    expect(page.passwordInput.value).toBe('');
  });

  // risk: sign-in into a page that navigated between main's check and the fill itself
  it('re-checks the live frame location inside the isolated world at fill time', async() => {
    const { page, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    page.navigateBeforeIsolatedRun = 'http://evil.test/phish';

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_changed' });
    expect(page.isolatedRuns).toHaveLength(1);
    expect(page.form.submissions).toBe(0);
    expect(page.usernameInput.value).toBe('');
    expect(page.passwordInput.value).toBe('');
    expect(JSON.stringify(result)).not.toContain(password);
  });

  // risk: tampered vault envelope must not write anything
  it('fills nothing when the envelope fails authentication', async() => {
    const { page, broker, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    broker.tamper = true;

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'fill_failed' });
    expect(page.isolatedRuns).toHaveLength(0);
    expect(page.passwordInput.value).toBe('');
  });

  // risk: sign-in — a same-host http page is never refused as "not secure" (A8)
  it('reports fill_failed, never insecure_page, when a same-host http page has no login form', async() => {
    const { page, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    page.form.inputs.length = 0;

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'fill_failed' });
    expect(JSON.stringify(result)).not.toContain('insecure_page');
    expect(String(result.error)).not.toContain('not secure');
    expect(page.passwordInput.value).toBe('');
  });

  // RR-05: an https page without a usable form gets no page key, no envelope and no sticky taint.
  it('prepares nothing and does not taint an https page that has no login form', async() => {
    const { page, broker, handler } = setup('https://app.example.test/login', 'https://app.example.test/sign-in');
    page.form.inputs.length = 0;

    const result = await handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' });

    expect(result).toMatchObject({ filled: false, reason: 'fill_failed' });
    // Only the key-setup probe (and its slot cleanup) ran; it refused before generating a key,
    // so the vault was never asked and no fill script ran.
    expect(broker.requests).toHaveLength(0);
    expect(page.isolatedRuns.map(run => run.code.includes('generateKey'))).toEqual([true, false]);
    expect(page.isolatedRuns[1].code).toMatch(/^delete window\[/);
  });

  // risk: permissions — legacy caller identity metadata is not an extra gate above the Vault access level
  it('fills on http when only the chat-routing hint names an agent', async() => {
    const { page, broker, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    worker.stateMetadata = { routedAgentId: 'qa-agent', wsChannel: 'sulla-desktop' };

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true });
    expect(broker.requests).toHaveLength(1);
    expect(page.passwordInput.value).toBe(password);
  });

  // risk: permissions — no legacy caller allow-list can override the Vault's item access level
  it.each([
    ['claim outside the legacy allow-list', 'other-agent', 'qa-agent'],
    ['claim inside the legacy allow-list', 'qa-agent', 'other-agent'],
  ])('on http, a verified %s does not add another gate', async(_label, claim, graphAgentId) => {
    const { page, broker, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    worker.stateMetadata = { agentId: graphAgentId, wsChannel: 'sulla-desktop' };
    worker.verifiedAgentId = claim;

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true });
    expect(broker.requests).toHaveLength(1);
    expect(page.passwordInput.value).toBe(password);
  });

  // risk: permissions — the human's access level governs the http fill like the https one
  it.each(['none', 'metadata'])('refuses on http when the login allows only %s', async(level) => {
    const { page, broker, service, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    service.llmAccess = level;

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'fill_failed' });
    expect(broker.requests).toHaveLength(1);
    expect(page.isolatedRuns).toHaveLength(0);
  });

  // risk: https behaviour must not change — still the page-key path, now through the isolated world
  it.each([
    'https://app.example.test/sign-in',
    'http://localhost:3000/sign-in',
  ])('keeps the existing encrypted page-key path on secure page %s', async(targetUrl) => {
    const savedUrl = targetUrl.startsWith('https:') ? 'https://app.example.test/login' : 'http://localhost:3000/login';
    const { page, worker } = setup(savedUrl, targetUrl);

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true });
    expect(page.isolatedRuns).toHaveLength(3);
    expect(page.isolatedRuns[0].code).toContain('exportKey');
    expect(page.isolatedRuns[1].code).toContain('RSA-OAEP');
    expect(page.mainWorldScripts).toHaveLength(0);
    expect(page.bridgeSetValueCalls).toEqual([]);
    expect(page.passwordInput.value).toBe(password);
  });

  // risk: duplicate sign-in — concurrent calls for one tab write the page once
  it.each([
    ['http', 'http://app.example.test/sign-in'],
    ['https', 'https://app.example.test/sign-in'],
  ])('fills once for two concurrent identical calls on one %s tab', async(_label, targetUrl) => {
    const { page, broker, worker } = setup('https://app.example.test/login', targetUrl);
    let release!: () => void;
    broker.gate = new Promise(resolve => { release = resolve; });

    const first = worker.fill({ assetId: 'tab-one', account_id: 'account-17' });
    const second = worker.fill({ assetId: 'tab-one', account_id: 'account-17' });
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    const results = await Promise.all([first, second]);

    expect(broker.requests).toHaveLength(1);
    expect(page.form.submissions).toBe(1);
    for (const result of results) expect(result.result).toMatchObject({ filled: true });
  });

  // risk: duplicate sign-in — a different login cannot interleave with a running fill
  it('refuses a concurrent fill for a different login on the same tab with fill_in_progress', async() => {
    const { broker, handler } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    let release!: () => void;
    broker.gate = new Promise(resolve => { release = resolve; });

    const first = handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' });
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = await handler.handle({ accountId: 'account-99', tabId: 'tab-one', agentId: 'qa-agent' });
    release();

    expect(second).toMatchObject({ allowed: true, filled: false, accountNameSafe: false, reason: 'fill_in_progress' });
    expect((await first).filled).toBe(true);
    expect(broker.requests).toHaveLength(1);
  });

  // Story: Jonathon's assetId and sessionId for one inline tab share a single fill lock so credentials cannot interleave.
  // Asked: 2026-12-23 · Source: issue #4519 independent review follow-up
  // Catches: aliases for one webContents bypassing the tab single-flight guard.
  it('returns fill_in_progress for concurrent assetId and sessionId fills on the same inline tab', async() => {
    const { broker, handler } = setup('https://app.example.test/login', 'http://app.example.test/sign-in', {
      tabAliases: ['inline-asset', 'inline-session'],
    });
    let release!: () => void;
    broker.gate = new Promise(resolve => { release = resolve; });

    const first = handler.handle({ accountId: 'account-17', tabId: 'inline-asset', agentId: 'qa-agent' });
    await Promise.resolve();
    const second = handler.handle({ accountId: 'account-99', tabId: 'inline-session', agentId: 'qa-agent' });
    await Promise.resolve();
    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.filled).toBe(true);
    expect(secondResult).toMatchObject({ allowed: true, filled: false, accountNameSafe: false, reason: 'fill_in_progress' });
    expect(broker.requests).toHaveLength(1);
  });

  // risk: duplicate sign-in — A10, sequential calls still each fill
  it('fills again on a sequential second call', async() => {
    const { page, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');

    await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });
    page.passwordInput.value = '';
    const second = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(second.result).toMatchObject({ filled: true });
    expect(page.isolatedRuns).toHaveLength(4);
    expect(page.passwordInput.value).toBe(password);
  });

  // risk: credential egress — tool response, logs, page globals, page events, page bridge
  it('keeps the secret out of the response, logs and everything the page world can read', async() => {
    const { page, broker, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true });
    for (const secret of [username, password]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(loggedText()).not.toContain(secret);
      expect(page.mainWorldScripts.join('\n')).not.toContain(secret);
      expect(JSON.stringify(page.pageWindow)).not.toContain(secret);
      expect(JSON.stringify(page.pageObservedEvents)).not.toContain(secret);
    }
    // The page-owned bridge (replaceable by the page with context isolation off) is never handed the secret.
    expect(page.bridgeSetValueCalls).toEqual([]);
    expect(page.pageObservedEvents.map(event => event.type)).toEqual(['input', 'change', 'input', 'change']);
    // Only a public key leaves main for the vault.
    expect(broker.requests[0].publicKey).not.toHaveProperty('d');
    expect(broker.requests[0].publicKey).toMatchObject({ kty: 'RSA', alg: 'RSA-OAEP-256' });
  });

  // risk: sign-in — a page that redirected to https while the vault prepared must not get plaintext (F3)
  it('refuses with origin_changed when the page went https during the vault request', async() => {
    const { page, broker, worker, envelopeOpens } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    broker.beforeReturn = () => page.navigate('https://app.example.test/sign-in');

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_changed' });
    // Refused before the envelope is opened: no plaintext exists in main for an https page.
    expect(envelopeOpens).toEqual([]);
    expect(page.isolatedRuns).toHaveLength(0);
    expect(page.mainWorldScripts).toHaveLength(0);
    expect(page.passwordInput.value).toBe('');
  });

  // risk: sign-in — the isolated world itself refuses an https frame (redirect between main's check and the write)
  it('refuses inside the isolated world when the frame is https at fill time', async() => {
    const { page, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');
    page.navigateBeforeIsolatedRun = 'https://app.example.test/sign-in';

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: false, reason: 'origin_changed' });
    expect(page.usernameInput.value).toBe('');
    expect(page.passwordInput.value).toBe('');
  });

  // risk: sign-in into a slept tab — the trusted path wakes the view before writing, like the https path (F5)
  it('wakes the tab before the isolated fill', async() => {
    const { page, tabs, worker } = setup('https://app.example.test/login', 'http://app.example.test/sign-in');

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toMatchObject({ filled: true });
    expect(tabs.wakes).toEqual([{ tabId: 'tab-one', isolatedRunsBefore: 0 }]);
    expect(page.isolatedRuns).toHaveLength(2);
    expect(page.form.submissions).toBe(1);
  });

  // risk: availability of the main process — RSA keygen must not block the Electron main thread (F4)
  it('creates the main-process fill key without blocking the event loop', async() => {
    let loopTurned = false;
    setImmediate(() => { loopTurned = true; });

    const key = await MainProcessFillKey.create();

    expect(loopTurned).toBe(true);
    expect(key.publicJwk()).toMatchObject({ kty: 'RSA', alg: 'RSA-OAEP-256' });
    expect(key.publicJwk()).not.toHaveProperty('d');
    key.dispose();
  });

  describe('a fill that never settles (F1)', () => {
    // Long enough for a real RSA keygen + fill on a slow CI runner, short enough to keep the spec fast.
    const fillDeadlineMs = 750;
    const neverSettles = () => new Promise<void>(() => undefined);
    const outcomeWithin = <T>(promise: Promise<T>, ms: number) => Promise.race([
      promise,
      new Promise<'still-hanging'>(resolve => setTimeout(() => resolve('still-hanging'), ms)),
    ]);

    // risk: duplicate sign-in / availability — a hung vault call must not hold the tab forever
    it.each([
      ['http', 'http://app.example.test/sign-in'],
      ['https', 'https://app.example.test/sign-in'],
    ])('times out on %s, frees the tab, and later calls fill', async(_label, targetUrl) => {
      const { page, broker, handler } = setup('https://app.example.test/login', targetUrl, { deadlineMs: fillDeadlineMs });
      broker.gate = neverSettles();

      const first = await outcomeWithin(handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' }), 5_000);
      expect(first).toMatchObject({ allowed: true, filled: false, accountNameSafe: false, reason: 'fill_failed' });

      broker.gate = null;
      const otherLogin = await outcomeWithin(handler.handle({ accountId: 'account-99', tabId: 'tab-one', agentId: 'qa-agent' }), 5_000);
      expect(otherLogin).toMatchObject({ filled: true });
      expect(otherLogin).not.toHaveProperty('reason');
      page.passwordInput.value = '';
      const sameLogin = await outcomeWithin(handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' }), 5_000);
      expect(sameLogin).toMatchObject({ filled: true });
      expect(page.passwordInput.value).toBe(password);
    });

    // risk: duplicate sign-in — a caller that joined a hung fill is released at the same deadline
    it('releases an identical caller that joined the hung fill', async() => {
      const { broker, handler } = setup('https://app.example.test/login', 'http://app.example.test/sign-in', { deadlineMs: fillDeadlineMs });
      broker.gate = neverSettles();

      const results = await outcomeWithin(Promise.all([
        handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' }),
        handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' }),
      ]), 5_000);

      const timedOut = {
        allowed: true, filled: false, accountNameSafe: false, reason: 'fill_failed',
        fields: { username: false, password: false }, authenticated: false,
        outcome: 'timed_out', outcome_reason: 'none', visible_error: '',
      };
      expect(results).toEqual([timedOut, timedOut]);
      expect(broker.requests).toHaveLength(1);
    });

    // risk: availability — a page that overrides SubtleCrypto.generateKey and never answers cannot wedge the tab
    it('times out when the https page key setup never returns', async() => {
      const { page, handler } = setup('https://app.example.test/login', 'https://app.example.test/sign-in', { deadlineMs: fillDeadlineMs });
      const realCrypto = page.isolatedCrypto;
      page.isolatedCrypto = { subtle: { generateKey: neverSettles } };

      const first = await outcomeWithin(handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' }), 5_000);
      expect(first).toMatchObject({ filled: false, reason: 'fill_failed' });

      page.isolatedCrypto = realCrypto;
      const second = await outcomeWithin(handler.handle({ accountId: 'account-99', tabId: 'tab-one', agentId: 'qa-agent' }), 5_000);
      expect(second).toMatchObject({ filled: true });
    });

    // risk: credential written after the caller was told it failed (and after another fill may own the tab)
    it.each([
      ['http', 'http://app.example.test/sign-in'],
      ['https', 'https://app.example.test/sign-in'],
    ])('never writes the page on %s when the vault answers after the deadline', async(_label, targetUrl) => {
      const { page, broker, handler } = setup('https://app.example.test/login', targetUrl, { deadlineMs: fillDeadlineMs });
      let release!: () => void;
      broker.gate = new Promise(resolve => { release = resolve; });

      const first = await handler.handle({ accountId: 'account-17', tabId: 'tab-one', agentId: 'qa-agent' });
      expect(first).toMatchObject({ filled: false, reason: 'fill_failed' });
      release();
      await new Promise(resolve => setTimeout(resolve, 200));

      expect(broker.requests).toHaveLength(1);
      // HTTPS generates and discards the key in the isolated world; it must not run a write.
      if (targetUrl.startsWith('https:')) {
        expect(page.isolatedRuns.map(run => run.worldId)).toEqual([7311, 7311]);
        expect(page.isolatedRuns[0].code).toContain('exportKey');
        expect(page.isolatedRuns[1].code).toMatch(/^delete window\[/);
      } else {
        expect(page.isolatedRuns).toHaveLength(0);
      }
      expect(page.mainWorldScripts).toEqual([]);
      expect(page.bridgeSetValueCalls).toEqual([]);
      expect(page.usernameInput.value).toBe('');
      expect(page.passwordInput.value).toBe('');
    });
  });
});
