// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { webcrypto } from 'node:crypto';
import { TextDecoder, TextEncoder } from 'node:util';
import { createContext, runInContext, type Context } from 'node:vm';

import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { GetFormValuesWorker } from '../../../tools/browser/form';
import { ExecInPageWorker } from '../../../tools/browser/exec';
import { GetPageSnapshotWorker } from '../../../tools/browser/snapshot';
import { GetPageTextWorker } from '../../../tools/browser/text';
import { BrowserTabWorker } from '../../../tools/browser/tab';
import { ClickElementWorker } from '../../../tools/browser/click';
import { ScreenshotWorker } from '../../../tools/browser/screenshot';
import { MoveMouseWorker } from '../../../tools/browser/hover';
import { ClickCoordinatesWorker } from '../../../tools/browser/click_at';
import { saveScreenshot } from '../../../tools/browser/screenshot_store';
import { SynthesizeTabsWorker } from '../../../tools/browser/synthesize_tabs';
import { SetFieldWorker } from '../../../tools/browser/fill';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';
import { BrowserGuestConsoleForwarder } from '../../../../main/browserTabs/BrowserGuestConsoleForwarder';
import { GuestBridge } from '../../../../main/browserTabs/GuestBridge';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { ListTabsWorker } from '../../../tools/browser/list';
import { MonitorNetworkWorker } from '../../../tools/browser/monitor_network';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/WebsiteLoginAutofillHandler';
import { TabFillSingleFlight } from '../../../../main/startup/TabFillSingleFlight';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { buildGuestBridgeScript } from '../../../scripts/injected/GuestBridgePreload';

const SYNTHETIC_USERNAME = 'synthetic-user-49f5@example.test';
const SYNTHETIC_PASSWORD = 'synthetic-password-83cd-never-transcript';
const SYNTHETIC_OTHER_FIELD = 'synthetic-other-field-39ba-never-transcript';
const TAB_ID = 'credential-egress-test';

const bridgeSlot = vi.hoisted(() => ({ bridge: null as GuestBridge | null }));
const tabViewSlot = vi.hoisted(() => ({ webContents: null as any, views: new Map<string, any>() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('../../../tools/browser/resolve_bridge', () => ({
  resolveBridge: async(_assetId: string, _caller: unknown) => ({ bridge: bridgeSlot.bridge, assetId: TAB_ID }),
  isBridgeResolved: (result: unknown) => !!result && typeof result === 'object' && 'bridge' in result,
}));
vi.mock('../../../tools/browser/screenshot_store', () => ({
  LIVE_VIEW_NOTE: '',
  saveScreenshot: vi.fn(),
}));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: vi.fn() }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => ({
  createView: (assetId: string) => tabViewSlot.views.set(assetId, tabViewSlot.webContents),
  destroyView: (assetId: string) => tabViewSlot.views.delete(assetId),
  getWebContents: (assetId: string) => tabViewSlot.views.get(assetId) ?? null,
  wakeView: vi.fn(),
  agentScreenshots: { capture: vi.fn() },
  beginTabCapture: vi.fn(),
}) } }));

class SyntheticWebContents extends EventEmitter {
  readonly id = 42;
  window: any;
  document: any;
  readonly credentialAttributeWrites = new Map<string, number>();
  private context: Context;
  private readonly isolatedContexts = new Map<number, Context>();
  private currentUrl: URL;

  constructor(url = 'http://example.test/login', html?: string) {
    super();
    this.currentUrl = new URL(url);
    const parsed = parseHTML(html ?? `<html><head><title>Test sign in</title></head><body><form><label for="username">Email</label><input id="username" name="username" type="email"><label for="password">Password</label><input id="password" name="password" type="password"><textarea id="credential-textarea">${ SYNTHETIC_OTHER_FIELD }</textarea><button type="submit">Sign in</button></form></body></html>`);
    // Linkedom's window proxy shares globals across documents. Use a fresh VM
    // global per tab so each guest bridge registers its own observer.
    this.window = {
      Event: parsed.window.Event,
      CustomEvent: parsed.window.CustomEvent,
      HTMLInputElement: parsed.window.HTMLInputElement,
      HTMLTextAreaElement: parsed.window.HTMLTextAreaElement,
    };
    this.document = parsed.document;
    this.window.window = this.window;
    this.window.document = this.document;
    Object.defineProperty(this.window, 'location', { configurable: true, value: this.currentUrl });
    Object.defineProperty(this.window, 'crypto', { configurable: true, value: webcrypto });
    this.window.atob = globalThis.atob;
    this.window.TextDecoder = TextDecoder;
    this.window.TextEncoder = TextEncoder;
    this.window.getComputedStyle = () => ({ display: 'block', visibility: 'visible' });
    let currentTime = 0;
    this.window.performance = { now: () => ++currentTime };
    this.window.setTimeout = globalThis.setTimeout;
    this.window.clearTimeout = globalThis.clearTimeout;
    this.window.setInterval = () => 1;
    this.window.clearInterval = () => undefined;
    this.window.console = console;
    this.context = createContext(this.window);
    const mutationObservers: Array<{ callback: (records: unknown[]) => void; filter?: string[] }> = [];
    this.window.MutationObserver = class {
      constructor(private readonly callback: (records: unknown[]) => void) {}
      observe(_target: unknown, options: { attributes?: boolean; attributeFilter?: string[] } = {}): void {
        if (!options.attributes && !options.attributeFilter) return;
        mutationObservers.push({ callback: this.callback, filter: options.attributeFilter });
      }
      disconnect(): void {}
    };
    this.document.defaultView.HTMLElement.prototype.getClientRects = () => [{ width: 120, height: 24 }];
    for (const input of Array.from(this.document.querySelectorAll('input')) as any[]) {
      const setAttribute = input.setAttribute.bind(input);
      input.setAttribute = (name: string, value: string) => {
        const oldValue = input.getAttribute(name);
        if (name === 'data-sulla-credential-field') {
          const writes = (this.credentialAttributeWrites.get(input.id) ?? 0) + 1;
          this.credentialAttributeWrites.set(input.id, writes);
          if (writes > 32) throw new Error('synthetic observer recurrence cap reached');
        }
        setAttribute(name, value);
        for (const observer of mutationObservers) {
          if (!observer.filter || observer.filter.includes(name)) {
            observer.callback([{ attributeName: name, oldValue, target: input }]);
          }
        }
      };
    }
    runInContext(buildGuestBridgeScript(), this.context);
  }

  getURL(): string { return this.currentUrl.href; }
  get mainFrame(): { origin: string } { return { origin: this.currentUrl.origin }; }

  async executeJavaScript(code: string): Promise<unknown> {
    return await runInContext(code, this.context);
  }

  async executeJavaScriptInIsolatedWorld(worldId: number, scripts: Array<{ code: string }>): Promise<unknown> {
    let context = this.isolatedContexts.get(worldId);
    if (!context) {
      const world = {
        document: this.document, location: this.currentUrl, getComputedStyle: this.window.getComputedStyle,
        Event: this.window.Event, InputEvent: this.window.Event, HTMLInputElement: this.window.HTMLInputElement,
        crypto: this.window.crypto, atob: this.window.atob, TextDecoder, setTimeout,
      };
      context = createContext(Object.assign(world, { window: world }));
      this.isolatedContexts.set(worldId, context);
    }
    return await runInContext(scripts[0]?.code ?? 'undefined', context);
  }

  navigate(url: string, html?: string): void {
    if (html !== undefined) {
      // Replace the renderer world without replacing the Electron event target.
      const page = new SyntheticWebContents(url, html);
      this.window = page.window;
      this.document = page.document;
      this.context = page.context;
    }
    this.currentUrl = new URL(url);
    Object.defineProperty(this.window, 'location', { configurable: true, value: this.currentUrl });
    this.isolatedContexts.clear();
    this.emit('did-navigate', {}, this.currentUrl.href);
  }
}

class SyntheticWebsiteLoginService {
  private readonly values: Record<string, string> = {
    website_url: 'http://example.test/login',
    llm_access: 'autofill',
    agents: JSON.stringify(['qa-agent']),
  };

  async initialize(): Promise<void> {}

  async getIntegrationValue(_integrationId: string, property: string): Promise<any> {
    const value = this.values[property];
    return value === undefined ? null : { property, value };
  }
}

class SyntheticFillBroker {
  calls = 0;

  async prepareWebsiteLoginFill(): Promise<any> {
    this.calls++;
    return { version: 1, encryptedKey: 'AA', iv: 'AA', ciphertext: 'AA', accountNameSafe: true };
  }
}

class SyntheticEncryptedFillBroker {
  async prepareWebsiteLoginFill(_accountId: string, publicJwk: JsonWebKey): Promise<any> {
    const rsaKey = await webcrypto.subtle.importKey('jwk', publicJwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const aesKey = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const rawAesKey = await webcrypto.subtle.exportKey('raw', aesKey);
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await webcrypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, aesKey,
      new TextEncoder().encode(JSON.stringify({ username: SYNTHETIC_USERNAME, password: SYNTHETIC_PASSWORD })),
    );
    const encryptedKey = await webcrypto.subtle.encrypt({ name: 'RSA-OAEP' }, rsaKey, rawAesKey);
    const encode = (value: ArrayBuffer | Uint8Array) => Buffer.from(value).toString('base64url');
    return { version: 1, encryptedKey: encode(encryptedKey), iv: encode(iv), ciphertext: encode(ciphertext), accountNameSafe: true };
  }
}

function createHandler(webContents: SyntheticWebContents, broker: SyntheticFillBroker): WebsiteLoginAutofillHandler {
  const tabs = {
    getWebContents: (tabId: string) => tabId === TAB_ID ? webContents : null,
    executeJavaScript: (tabId: string, code: string) => tabId === TAB_ID ? webContents.executeJavaScript(code) : Promise.resolve(undefined),
    wakeView: vi.fn(),
  };
  const fillKeyFactory = async() => ({
    publicJwk: () => ({ kty: 'RSA', alg: 'RSA-OAEP-256', n: 'AQ', e: 'AQAB' }),
    open: () => ({ username: SYNTHETIC_USERNAME, password: SYNTHETIC_PASSWORD }),
    dispose: vi.fn(),
  } as any);

  return new WebsiteLoginAutofillHandler(
    () => new SyntheticWebsiteLoginService() as any,
    tabs as any,
    () => true,
    new AgentCredentialAccess(),
    () => broker as any,
    new WebsiteLoginMetadata(),
    new TabFillSingleFlight({ deadlineMs: 2_000 }),
    undefined,
    fillKeyFactory,
  );
}

function createBridge(webContents: SyntheticWebContents): GuestBridge {
  return new GuestBridge(webContents as any, TAB_ID, {
    capture: vi.fn(async(contents: SyntheticWebContents) => ({
      metadata: { fieldsRedacted: Boolean(contents.document.querySelector('[data-sulla-field-redaction]')) },
    })),
  } as any, vi.fn() as any);
}

async function withinDeadline<T>(operation: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('same-tab operation exceeded its deadline')), ms); }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

function setToolState(worker: { setState: (state: unknown) => void }): void {
  worker.setState({ metadata: { threadId: 'synthetic-browser-egress' } });
}

async function callWorker(worker: any, args: Record<string, unknown>): Promise<any> {
  setToolState(worker);
  return worker._validatedCall({ assetId: TAB_ID, ...args });
}

describe('credential-filled browser tool egress', () => {
  let webContents: SyntheticWebContents;
  let bridge: GuestBridge;

  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabViewSlot.views.clear();
    webContents = new SyntheticWebContents();
    tabViewSlot.webContents = webContents;
    bridge = createBridge(webContents);
    bridgeSlot.bridge = bridge;
  });

  afterEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    webContents?.removeAllListeners();
    bridgeSlot.bridge = null;
    tabViewSlot.webContents = null;
    tabViewSlot.views.clear();
  });

  // risk: sign-in — vault-filled values must never appear in agent tool output.
  it('fills a synthetic login, then redacts form/snapshot output and refuses eval_js', async() => {
    const broker = new SyntheticFillBroker();
    const fill = await createHandler(webContents, broker).handle({
      accountId: 'synthetic-account-id', tabId: TAB_ID, agentId: 'qa-agent', origin: 'http://example.test',
    });
    expect(fill).toMatchObject({ allowed: true, filled: true });
    expect(webContents.document.querySelector('#username').value).toBe(SYNTHETIC_USERNAME);
    expect(webContents.document.querySelector('#password').value).toBe(SYNTHETIC_PASSWORD);
    const runtimeForms = await webContents.executeJavaScript('window.__sulla.forms()') as Array<{ fields: Array<{ name: string }> }>;
    const runtimeLoginFields = runtimeForms[0].fields.filter((field: any) => ['username', 'password'].includes(field.name));

    const form = await callWorker(new GetFormValuesWorker(), {});
    const snapshot = await callWorker(new GetPageSnapshotWorker(), { mode: 'full' });
    const dehydrated = await callWorker(new GetPageSnapshotWorker(), { mode: 'dehydrated' });
    const tabState = await callWorker(new BrowserTabWorker(), { action: 'upsert', url: 'http://example.test/login', active: false });
    const markdown = await bridge.getActionableMarkdown();
    const buttonHandle = markdown.match(/\*\*(@btn-[^*]+)\*\*/)![1];
    const clicked = await callWorker(new ClickElementWorker(), { handle: buttonHandle });
    const fieldSet = await callWorker(new SetFieldWorker(), { handle: '@field-username', value: 'synthetic-safe-value', submit: true });
    const text = await callWorker(new GetPageTextWorker(), {});
    const html = await bridge.getPageHtml();
    const reader = await bridge.getReaderContent();
    const evalJs = await callWorker(new ExecInPageWorker(), { code: "document.querySelector('input[type=password]').value" });
    const outputs = JSON.stringify({ form, snapshot, dehydrated, tabState, clicked, fieldSet, text, html, reader, evalJs });

    expect(outputs).not.toContain(SYNTHETIC_PASSWORD);
    expect(outputs).not.toContain(SYNTHETIC_USERNAME);
    expect(outputs).not.toContain(SYNTHETIC_OTHER_FIELD);
    expect(form.successBoolean).toBe(false);
    expect(form.responseString).toContain('Form values are unavailable on a vault-filled page.');
    expect(html).toMatch(/<pre>.*?@btn-\d+/s);
    expect(dehydrated.responseString).toContain('[hidden]');
    expect(JSON.stringify(runtimeLoginFields)).not.toContain(SYNTHETIC_PASSWORD);
    expect(JSON.stringify(runtimeLoginFields)).not.toContain(SYNTHETIC_USERNAME);
    expect(reader).toMatchObject({ title: 'Credential-filled page', content: expect.stringContaining('Sign in') });
    expect(evalJs.responseString).toContain('blocked for a tab filled by the vault');
    expect(evalJs.successBoolean).toBe(false);
  });

  // risk: sign-in — the page-key fill must not starve the same renderer's bridge or expose fields.
  it('keeps an HTTPS tab responsive after fill and refuses form-value reads immediately', async() => {
    webContents = new SyntheticWebContents('https://example.test/login');
    tabViewSlot.webContents = webContents;
    bridge = createBridge(webContents);
    bridgeSlot.bridge = bridge;

    const result = await withinDeadline(createHandler(webContents, new SyntheticEncryptedFillBroker() as any).handle({
      accountId: 'synthetic-account-id', tabId: TAB_ID, agentId: 'qa-agent', origin: 'https://example.test',
    }));
    expect(result).toMatchObject({ allowed: true, filled: true });

    // Deliver the actual observed attribute event, independent of how the bridge
    // stamped this field's handle. An observer must not enqueue a repeat.
    expect(webContents.credentialAttributeWrites.get('username')).toBe(1);
    expect(webContents.credentialAttributeWrites.get('password')).toBe(1);
    await withinDeadline(bridge.exec("document.querySelector('#username').setAttribute('data-sulla-credential-field', '1')"));
    expect(webContents.credentialAttributeWrites.get('username')).toBe(2);

    const snapshot = await withinDeadline(callWorker(new GetPageSnapshotWorker(), { mode: 'dehydrated' }));
    const text = await withinDeadline(callWorker(new GetPageTextWorker(), {}));
    const markdown = await withinDeadline(bridge.getActionableMarkdown());
    const buttonHandle = markdown.match(/\*\*(@btn-[^*]+)\*\*/)![1];
    const click = await withinDeadline(callWorker(new ClickElementWorker(), { handle: buttonHandle }));
    const screenshot = await withinDeadline(callWorker(new ScreenshotWorker(), {}));
    const form = await withinDeadline(callWorker(new GetFormValuesWorker(), {}));

    const safeResults = JSON.stringify({ snapshot, text, click, screenshot, form });
    expect(safeResults).not.toContain(SYNTHETIC_USERNAME);
    expect(safeResults).not.toContain(SYNTHETIC_PASSWORD);
    expect(snapshot.responseString).toContain('[hidden]');
    expect(text.responseString).not.toContain(SYNTHETIC_USERNAME);
    expect(text.responseString).not.toContain(SYNTHETIC_PASSWORD);
    expect(click.successBoolean).toBe(true);
    expect(screenshot).toMatchObject({ successBoolean: false, responseString: 'Screenshots are unavailable on a vault-filled tab.' });
    expect(form).toMatchObject({ successBoolean: false, responseString: expect.stringContaining('Form values are unavailable on a vault-filled page.') });
  });

  it('keeps Continue clickable without echoing reflected text or attributes from the filled tab (R5-05)', async() => {
    const fill = await createHandler(webContents, new SyntheticFillBroker()).handle({
      accountId: 'synthetic-account-id', tabId: TAB_ID, agentId: 'qa-agent', origin: 'http://example.test',
    });
    expect(fill).toMatchObject({ allowed: true, filled: true });

    const marker = 'synthetic-reflected-marker';
    const form = webContents.document.querySelector('form');
    form.querySelector('#password').value = '';
    form.innerHTML = `
      <input id="${ marker }" name="${ marker }" placeholder="${ marker }" data-sulla-handle="${ marker }">
      <a href="/next?token=${ marker }">${ marker }</a>
      <textarea>${ marker }</textarea><p>${ marker }</p>
      <button type="button" data-sulla-handle="${ marker }">Continue</button>
    `;
    webContents.document.title = marker;
    const button = form.querySelector('button');
    const continued = vi.fn(() => {
      webContents.navigate(`https://example.test/result?token=${ marker }#return`, '<html><body><p>Signed in</p></body></html>');
    });
    button.addEventListener('click', continued);

    const snapshot = await withinDeadline(callWorker(new GetPageSnapshotWorker(), { mode: 'dehydrated' }));
    const full = await withinDeadline(callWorker(new GetPageSnapshotWorker(), { mode: 'full' }));
    const text = await withinDeadline(callWorker(new GetPageTextWorker(), {}));
    for (const output of [snapshot, full, text]) {
      expect(output.successBoolean).toBe(true);
      expect(output.responseString).not.toContain(marker);
      expect(output.responseString).toContain('Credential-filled page');
    }
    const handle = snapshot.responseString.match(/(@btn-\d+) "Continue"/)?.[1];
    expect(handle).toBeTruthy();

    // A guest-world override must not replace the trusted action snapshot or click.
    webContents.window.__sulla.dehydrate = () => ({ tree: marker });
    webContents.window.sullaBridge.click = () => false;
    const clicked = await withinDeadline(callWorker(new ClickElementWorker(), { handle }));
    expect(continued).toHaveBeenCalledOnce();
    expect(clicked.successBoolean).toBe(true);
    expect(clicked.responseString).toContain('**URL**: https://example.test');
    expect(clicked.responseString).toContain('Credential-filled page');
    expect(clicked.responseString).not.toContain('/result');
    expect(clicked.responseString).not.toContain(marker);
  });

  it('denies raw captures and skips annotation evaluation on a tainted redirect (R6-02)', async() => {
    const capture = vi.fn();
    bridge = new GuestBridge(webContents as any, TAB_ID, { capture } as any, vi.fn());
    bridgeSlot.bridge = bridge;
    bridge.markCredentialFilledDocument();
    webContents.navigate('http://example.test/redirect', '<button>synthetic-reflected-label</button>');
    const execute = vi.spyOn(webContents, 'executeJavaScript');

    for (const worker of [new ScreenshotWorker(), new ClickCoordinatesWorker(), new MoveMouseWorker()]) {
      expect(await callWorker(worker, { x: 1, y: 1, annotate: true })).toMatchObject({
        successBoolean: false, responseString: 'Screenshots are unavailable on a vault-filled tab.',
      });
    }
    await expect(bridge.captureScreenshot()).rejects.toThrow('Screenshots are unavailable');
    expect(await bridge.annotateElements()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });

  it('drops screenshot pixels during a fill and rechecks before persisting (R6-02)', async() => {
    let startCapture!: () => void;
    let complete!: (screenshot: any) => void;
    const started = new Promise<void>((resolve) => { startCapture = resolve });
    const capture = vi.fn(() => {
      startCapture();
      return new Promise<any>((resolve) => { complete = resolve });
    });
    bridge = new GuestBridge(webContents as any, TAB_ID, { capture } as any, vi.fn());
    const pending = expect(bridge.captureScreenshot()).rejects.toThrow('Screenshots are unavailable');
    await started;
    bridge.markCredentialFilledDocument();
    webContents.navigate('http://example.test/result');
    complete({ base64: 'synthetic-pixels' });
    await pending;

    // Separately exercise a fill after capture returned, while building the tool result.
    const clean = new SyntheticWebContents();
    bridge = createBridge(clean);
    bridgeSlot.bridge = bridge;
    clean.window.sullaBridge.getPageTitle = () => {
      bridge.markCredentialFilledDocument();
      return 'synthetic-reflected-title';
    };
    const result = await callWorker(new ScreenshotWorker(), { grid: false });
    expect(result).toMatchObject({ successBoolean: false, responseString: 'Screenshots are unavailable on a vault-filled tab.' });
    expect(saveScreenshot).not.toHaveBeenCalled();
  });

  it('keeps content and eval restricted through redirects while a fresh agent tab reads normally (R6-03)', async() => {
    const marker = 'synthetic-redirect-reflection';
    const open = await callWorker(new BrowserTabWorker(), { action: 'upsert', url: 'http://example.test/login', active: false });
    expect(open.successBoolean).toBe(true);
    const fill = await createHandler(webContents, new SyntheticFillBroker()).handle({
      accountId: 'synthetic-account-id', tabId: TAB_ID, agentId: 'qa-agent', origin: 'http://example.test',
    });
    expect(fill).toMatchObject({ allowed: true, filled: true });

    webContents.navigate(`http://example.test/${ marker }?state=${ marker }`,
      `<html><head><title>${ marker }</title></head><body><main><p>${ marker.repeat(15) }</p><button>Continue</button></main></body></html>`);

    const exec = await callWorker(new ExecInPageWorker(), { code: 'document.title' });
    const synthesis = await callWorker(new SynthesizeTabsWorker(), { assetIds: [TAB_ID] });
    const output = {
      text: await bridge.getPageText(),
      html: await bridge.getPageHtml(),
      reader: await bridge.getReaderContent(),
      search: await bridge.searchInPage(marker.slice(0, 10)),
      scroll: await bridge.scrollAndCapture(),
      snapshot: await bridge.getDehydratedSnapshot(),
      markdown: await bridge.getActionableMarkdown(),
      exec, synthesis,
    };
    expect(JSON.stringify(output)).not.toContain(marker);
    expect(output.snapshot?.tree).toMatch(/@btn-\d+ "Continue"/);
    expect(output.markdown).toContain('Continue');
    expect(output.text).toContain('Continue');
    expect(output.html).toContain('Continue');
    expect(output.reader?.content).toContain('Continue');
    expect(output.scroll.newContent).toContain('Continue');
    expect((await bridge.searchInPage('Continue')).matches[0]?.context).toContain('Continue');
    expect(exec.successBoolean).toBe(false);
    expect(exec.responseString).toContain('Title: Credential-filled page');
    expect(synthesis.successBoolean).toBe(true);
    expect(synthesis.responseString).toContain('Source 1: Credential-filled page');
    expect(await bridge.getPageUrl()).toBe('http://example.test');

    tabViewSlot.webContents = new SyntheticWebContents('http://example.test/dashboard',
      '<html><head><title>Dashboard</title></head><body><main><p>Orders ready for review</p></main></body></html>');
    const freshId = 'fresh-agent-tab';
    expect((await callWorker(new BrowserTabWorker(), {
      action: 'upsert', assetId: freshId, url: 'http://example.test/dashboard', active: false,
    })).successBoolean).toBe(true);
    const fresh = tabRegistry.bridge(freshId, new TabCaller('synthetic-browser-egress'));
    expect(await fresh?.getPageText()).toContain('Orders ready for review');
    expect(await fresh?.getPageTitle()).toBe('Dashboard');
    expect(await fresh?.authorizeAgentJavaScript()).toBe('allowed');
  });

  it('projects headers and drops buffered output if a tab fills before publication (R6-03)', async() => {
    const marker = 'synthetic-buffered-title';
    webContents.navigate(`http://example.test/${ marker }`, `<html><head><title>${ marker }</title></head><body><article><p>${
      'A readable synthetic article with a distinct title and a long text body. '.repeat(12)
    }</p></article></body></html>`);
    await callWorker(new BrowserTabWorker(), { action: 'upsert', active: false, url: 'http://example.test/login' });
    const synthesis = new SynthesizeTabsWorker();
    const normal = await callWorker(synthesis, { assetIds: [TAB_ID] });
    expect(normal.responseString).toContain(`Source 1: ${ marker }`);
    expect(normal.responseString).toContain('A readable synthetic article');

    const other = new SyntheticWebContents();
    tabViewSlot.webContents = other;
    await callWorker(new BrowserTabWorker(), { action: 'upsert', assetId: 'other', active: false, url: 'http://example.test/other' });
    let signalReader!: () => void;
    let releaseReader!: () => void;
    const started = new Promise<void>(resolve => { signalReader = resolve; });
    other.window.sullaBridge.getPageHtml = () => '';
    other.window.sullaBridge.getReaderContent = () => {
      signalReader();
      return new Promise<null>(resolve => { releaseReader = () => resolve(null); });
    };
    const pending = callWorker(synthesis, { assetIds: [TAB_ID, 'other'] });
    await started;
    // Let the first tab's extraction finish while the other tab is pending.
    await new Promise<void>(resolve => setImmediate(resolve));
    bridge.markCredentialFilledDocument();
    webContents.navigate(`http://example.test/redirect/${ marker }`);
    releaseReader();

    const projected = await pending;
    expect(projected.successBoolean).toBe(true);
    expect(projected.responseString).not.toContain(marker);
    expect(projected.responseString).not.toContain('A readable synthetic article');
    expect(projected.responseString).toContain('Source 1: Credential-filled page');
  });

  it.each([false, true])('discards a pending page-world read after a fill (navigation=%s)', async(navigate) => {
    let finishRead!: (text: string) => void;
    const pendingRead = new Promise<string>((resolve) => { finishRead = resolve });
    webContents.window.sullaBridge.getPageText = () => pendingRead;

    const read = bridge.getPageText();
    bridge.markCredentialFilledDocument();
    if (navigate) webContents.navigate('http://example.test/dashboard');
    finishRead('synthetic-reflected-content');

    expect(await read).toBe('');
  });

  it.each([false, true])('rejects a pending form read through a fill (navigation=%s) (R6-07)', async(navigate) => {
    let startRead!: () => void;
    let finishRead!: (values: Record<string, string>) => void;
    const started = new Promise<void>((resolve) => { startRead = resolve });
    const pending = new Promise<Record<string, string>>((resolve) => { finishRead = resolve });
    webContents.window.sullaBridge.getFormValues = () => {
      startRead();
      return pending;
    };

    const result = callWorker(new GetFormValuesWorker(), {});
    await started;
    const bridgeResult = expect(bridge.getFormValues()).rejects.toThrow('Form values are unavailable');
    bridge.markCredentialFilledDocument();
    if (navigate) webContents.navigate('http://example.test/dashboard');
    finishRead({ email: SYNTHETIC_USERNAME, other: SYNTHETIC_OTHER_FIELD });

    await bridgeResult;
    expect(await result).toMatchObject({
      successBoolean: false,
      responseString: `[${ TAB_ID }] Form values are unavailable on a vault-filled page.`,
    });
  });

  // risk: sign-in — arbitrary page code before fill could install a value-capturing listener.
  it('refuses vault autofill if eval_js already ran in the current document', async() => {
    const evalResult = await callWorker(new ExecInPageWorker(), { code: "window.syntheticEvalRan = true" });
    expect(evalResult.successBoolean).toBe(true);
    expect(webContents.window.syntheticEvalRan).toBe(true);

    const broker = new SyntheticFillBroker();
    const result = await createHandler(webContents, broker).handle({
      accountId: 'synthetic-account-id', tabId: TAB_ID, agentId: 'qa-agent', origin: 'http://example.test',
    });
    expect(result).toMatchObject({ filled: false, reason: 'page_scripted' });
    expect(broker.calls).toBe(0);
    expect(webContents.document.querySelector('#password').value).toBe('');
  });

  // risk: sign-in — top-level document navigation resets both per-document security marks.
  it('clears the credential-filled and scripted marks only on cross-document navigation', () => {
    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
    guard.markCredentialFilled();
    expect(guard.isCredentialFillTainted()).toBe(true);
    expect(guard.authorizeAgentJavaScript(false)).toBe('credential_filled');

    const unfilled = new SyntheticWebContents();
    const unfilledGuard = CredentialFilledDocumentGuard.forWebContents(unfilled as any);
    expect(unfilledGuard.authorizeAgentJavaScript(false)).toBe('allowed');
    unfilled.emit('did-navigate-in-page', {}, 'http://example.test/login#section');
    expect(unfilledGuard.isScriptedDocument()).toBe(true);
    unfilled.navigate('http://example.test/next-document');
    expect(unfilledGuard.isScriptedDocument()).toBe(false);
    webContents.navigate('http://example.test/next-document');
    expect(guard.isCredentialFilledDocument()).toBe(false);
    expect(guard.isCredentialFillTainted()).toBe(true);
    expect(guard.isScriptedDocument()).toBe(false);
    expect(guard.authorizeAgentJavaScript(false)).toBe('credential_filled');
  });

  it('suppresses guest console message and source URL after a fill, including a redirect', () => {
    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
    const logger = { log: vi.fn() };
    new BrowserGuestConsoleForwarder(guard, logger).attach(webContents as any, TAB_ID);
    guard.markCredentialFilled();
    webContents.navigate('https://example.test/redirect?password=synthetic-secret-marker#token');
    webContents.emit('console-message', {
      level: 'error', message: 'validation rejected synthetic-secret-marker',
      sourceId: 'https://example.test/app.js?password=synthetic-secret-marker', lineNumber: 7,
    });

    expect(JSON.stringify(logger.log.mock.calls)).not.toContain('synthetic-secret-marker');
    expect(logger.log.mock.calls[0][0]).toContain('credential-filled-document-console-event-suppressed');
  });

  it('redacts tab-list and network URLs after redirects from credential-filled documents', async() => {
    const caller = TabCaller.fromToolState({ metadata: { threadId: 'synthetic-browser-egress' } });
    tabRegistry.open({ assetId: TAB_ID, url: webContents.getURL(), title: 'Sign in', origin: 'agent', caller });
    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
    guard.markCredentialFilled();
    webContents.navigate('https://example.test/redirect?password=synthetic-password-marker#auth-token');

    const list = new ListTabsWorker(tabRegistry, { getWebContents: () => webContents } as any);
    setToolState(list);
    const listed = await (list as any)._validatedCall({});
    expect(listed.responseString).toContain('Credential-filled page');
    expect(listed.responseString).toContain('https://example.test');
    expect(listed.responseString).not.toContain('/redirect');
    expect(listed.responseString).not.toContain('synthetic-password-marker');
    expect(listed.responseString).not.toContain('auth-token');

    class NetworkEvent {
      private readonly listeners = new Set<(details: any) => void>();
      addListener = (listener: (details: any) => void) => this.listeners.add(listener);
      removeListener = (listener: (details: any) => void) => this.listeners.delete(listener);
      emit(details: any): void { for (const listener of this.listeners) listener(details); }
    }
    const completed = new NetworkEvent();
    const failed = new NetworkEvent();
    const monitor = new MonitorNetworkWorker(
      () => ({ webRequest: { onCompleted: completed, onErrorOccurred: failed } }) as any,
      { list: () => [{ assetId: TAB_ID }] } as any,
      () => webContents as any,
    );
    setToolState(monitor);
    vi.useFakeTimers();
    try {
      const pending = (monitor as any)._validatedCall({ action: 'capture', durationSeconds: 1 });
      await Promise.resolve();
      completed.emit({
        webContentsId: webContents.id, url: 'https://example.test/submit?password=synthetic-password-marker#auth-token',
        method: 'GET', statusCode: 200, type: 'main_frame',
      });
      failed.emit({
        webContentsId: webContents.id, url: 'https://example.test/failed?password=synthetic-password-marker#auth-token',
        method: 'GET', error: 'net::ERR_PRIVATE_DETAIL', type: 'main_frame',
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const response = await pending;
      expect(response.responseString).toContain('https://example.test');
      expect(response.responseString).not.toContain('/submit');
      expect(response.responseString).toContain('request_failed');
      expect(response.responseString).not.toContain('synthetic-password-marker');
      expect(response.responseString).not.toContain('auth-token');
      expect(response.responseString).not.toContain('ERR_PRIVATE_DETAIL');
    } finally {
      vi.useRealTimers();
    }
  });

  // risk: sign-in — changing a password input to text must not make it readable.
  it('keeps a field redacted after its type changes away from password', async() => {
    const passwordInput = webContents.document.querySelector('#password');
    passwordInput.value = SYNTHETIC_PASSWORD;
    passwordInput.setAttribute('type', 'text');
    await Promise.resolve();

    const values = await bridge.getFormValues();
    const markdown = await bridge.getActionableMarkdown();
    expect(values.password).toBe('[hidden]');
    expect(markdown).not.toContain(SYNTHETIC_PASSWORD);
  });
});
