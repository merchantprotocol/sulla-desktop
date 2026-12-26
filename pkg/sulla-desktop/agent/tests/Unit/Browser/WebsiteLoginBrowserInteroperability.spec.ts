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
import { GuestBridge } from '../../../../main/browserTabs/GuestBridge';
import { tabRegistry } from '../../../../main/browserTabs/TabRegistry';
import { TabCaller } from '../../../../main/browserTabs/TabCaller';
import { ListTabsWorker } from '../../../tools/browser/list';
import { MonitorNetworkWorker } from '../../../tools/browser/monitor_network';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/WebsiteLoginAutofillHandler';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata.js';
import { buildGuestBridgeScript } from '../../../scripts/injected/GuestBridgePreload';

const SYNTHETIC_USERNAME = 'synthetic-user-49f5@example.test';
const SYNTHETIC_PASSWORD = 'synthetic-password-83cd-never-transcript';
const SYNTHETIC_OTHER_FIELD = 'synthetic-other-field-39ba-never-transcript';
const TAB_ID = 'credential-egress-test';

const bridgeSlot = vi.hoisted(() => ({ bridge: null as GuestBridge | null }));
const tabViewSlot = vi.hoisted(() => ({ webContents: null as any, views: new Map<string, any>() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));
const inlineSessions = vi.hoisted(() => ({
  openOrNavigate: vi.fn(async({ assetId, url }: { assetId: string; url: string }) => ({
    assetId, snapshot: { sessionId: 'inline-synthetic-session', status: 'loading', lastAction: `Opened ${ url }` },
  })),
  closeForAgent: vi.fn(async() => ({ closed: true, response: 'Closed browser session.' })),
  bridgeForAgent: vi.fn(async() => ({ error: 'No inline browser session is available.' })),
  needsHuman: vi.fn(async() => ({ success: true, message: 'Human task saved.' })),
  listForAgents: vi.fn(async() => []),
  getWebContents: vi.fn(() => null),
  runAction: vi.fn(async(_sessionId: string, _description: string, operation: () => Promise<unknown>) => operation()),
}));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  HUMAN_CLOSED_BROWSER_MESSAGE: 'The human closed the browser card.',
  inlineBrowserSessionService: inlineSessions,
}));
vi.mock('../../../tools/browser/resolve_bridge', () => ({
  resolveBridge: async(_assetId: string, _caller: unknown) => ({ bridge: bridgeSlot.bridge, assetId: TAB_ID, sessionId: 'inline-synthetic-session' }),
  isBridgeResolved: (result: unknown) => !!result && typeof result === 'object' && 'bridge' in result,
}));
vi.mock('../../../tools/browser/screenshot_store', () => ({
  LIVE_VIEW_NOTE: '',
  saveScreenshot: vi.fn(),
}));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: vi.fn() }));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({
  getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: vi.fn(() => null) })),
}));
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
        // Electron isolates JavaScript globals but exposes the page Web APIs in each world.
        crypto: this.window.crypto, atob: this.window.atob, TextDecoder: this.window.TextDecoder, TextEncoder: this.window.TextEncoder,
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
    website_url: 'https://example.test/login',
    llm_access: 'full',
    agents: JSON.stringify(['qa-agent']),
  };

  async initialize(): Promise<void> {}

  async getIntegrationValue(_integrationId: string, property: string): Promise<any> {
    const value = this.values[property];
    return value === undefined ? null : { property, value };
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
    const encode = (value: ArrayBuffer | Uint8Array<ArrayBuffer>) => Buffer.from(value as Uint8Array<ArrayBuffer>).toString('base64url');
    return { version: 1, encryptedKey: encode(encryptedKey), iv: encode(iv), ciphertext: encode(ciphertext), accountNameSafe: true };
  }
}

function createHandler(
  webContents: SyntheticWebContents,
  broker: Pick<SyntheticEncryptedFillBroker, 'prepareWebsiteLoginFill'>,
): WebsiteLoginAutofillHandler {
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
    undefined, // Use the production process-wide single-flight instance.
    undefined, // Use the production isolated-world login filler.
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

describe('website login fill browser interoperability', () => {
  let webContents: SyntheticWebContents;
  let bridge: GuestBridge;

  beforeEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    tabViewSlot.views.clear();
    webContents = new SyntheticWebContents('https://example.test/login');
    tabViewSlot.webContents = webContents;
    bridge = createBridge(webContents);
    bridgeSlot.bridge = bridge;
    vi.mocked(saveScreenshot).mockResolvedValue({
      path: '/synthetic/screenshot.png', width: 1, height: 1, bytes: 8, liveHumanView: false,
    } as any);
  });

  afterEach(() => {
    for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
    webContents?.removeAllListeners();
    bridgeSlot.bridge = null;
    tabViewSlot.webContents = null;
    tabViewSlot.views.clear();
  });

  // risk: permissions — an Autofill-level login must not create a second read/capture lock around its tab.
  it('fills a synthetic human website login without a verified context and keeps browser tools working on the same tab', async() => {
    const broker = new SyntheticEncryptedFillBroker();
    const fill = await createHandler(webContents, broker).handle({
      accountId: 'synthetic-account-id', humanItem: true, tabId: TAB_ID, agentId: 'qa-agent', origin: 'https://example.test',
    });
    expect(fill).toMatchObject({ allowed: true, filled: true });
    expect(webContents.document.querySelector('#username').value).toBe(SYNTHETIC_USERNAME);
    expect(webContents.document.querySelector('#password').value).toBe(SYNTHETIC_PASSWORD);
    const form = await callWorker(new GetFormValuesWorker(), {});
    const snapshot = await callWorker(new GetPageSnapshotWorker(), { mode: 'full' });
    const dehydrated = await callWorker(new GetPageSnapshotWorker(), { mode: 'dehydrated' });
    const tabState = await callWorker(new BrowserTabWorker(), { action: 'upsert', url: 'https://example.test/login', active: false });
    const markdown = await bridge.getActionableMarkdown();
    const buttonHandle = markdown.match(/\*\*(@btn-[^*]+)\*\*/)![1];
    const clicked = await callWorker(new ClickElementWorker(), { handle: buttonHandle });
    const text = await callWorker(new GetPageTextWorker(), {});
    const screenshot = await callWorker(new ScreenshotWorker(), { grid: false });
    const html = await bridge.getPageHtml();
    const reader = (await bridge.getReaderContent())!;
    const evalJs = await callWorker(new ExecInPageWorker(), { code: "document.querySelector('input[type=password]').value" });
    const outputs = JSON.stringify({ form, snapshot, dehydrated, tabState, clicked, text, screenshot, html, reader, evalJs });

    expect(form.successBoolean).toBe(true);
    expect(form.responseString).toContain(SYNTHETIC_USERNAME);
    expect(form.responseString).toContain(SYNTHETIC_PASSWORD);
    expect(snapshot.successBoolean).toBe(true);
    expect(dehydrated.successBoolean).toBe(true);
    expect(tabState.successBoolean).toBe(true);
    expect(tabState.responseString).toContain('Test sign in');
    expect(tabState.responseString).toContain('https://example.test/login');
    expect(clicked.successBoolean).toBe(true);
    expect(text.successBoolean).toBe(true);
    expect(screenshot.successBoolean).toBe(true);
    expect(reader.title).toBe('Test sign in');
    expect(reader).not.toMatchObject({ title: 'Credential-filled page' });
    expect(evalJs.successBoolean).toBe(true);
    expect(evalJs.responseString).toContain(SYNTHETIC_PASSWORD);
    expect(outputs).toContain(SYNTHETIC_OTHER_FIELD);
  });

  // risk: sign-in — filling must not freeze the same renderer's bridge.
  it('keeps the page-key bridge responsive after fill, including repeated field-attribute updates', async() => {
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
    const screenshot = await withinDeadline(callWorker(new ScreenshotWorker(), { grid: false }));
    const form = await withinDeadline(callWorker(new GetFormValuesWorker(), {}));

    expect(snapshot.successBoolean).toBe(true);
    expect(text.successBoolean).toBe(true);
    expect(click.successBoolean).toBe(true);
    expect(screenshot.successBoolean).toBe(true);
    expect(form.successBoolean).toBe(true);
    expect(form.responseString).toContain(SYNTHETIC_USERNAME);
    expect(form.responseString).toContain(SYNTHETIC_PASSWORD);
  });








  // risk: sign-in — arbitrary page code before fill could install a value-capturing listener.

  // risk: sign-in — top-level document navigation resets both per-document security marks.



  // risk: sign-in — changing a password input to text must not make it readable.
});
