// SPDX-License-Identifier: GPL-2.0-or-later
// Loads a Files App page into JSDOM with the mocked bridge injected before any page
// script runs, and records every console error, uncaught exception and unhandled rejection.
import fs from 'node:fs';
import path from 'node:path';

import { JSDOM, VirtualConsole } from 'jsdom';
import { PackagePaths } from './PackagePaths.mjs';

export class PageHarness {
  constructor({ appDir, page, bridge, hash = '', clock = null }) {
    this.appDir = appDir;
    this.clock = clock;
    this.page = page;
    this.bridge = bridge;
    this.hash = hash;
    this.errors = [];
    this.logs = [];
    this.dom = null;
  }

  get window() { return this.dom.window; }

  get document() { return this.dom.window.document; }

  /** Fills Web APIs Chromium/Electron provide but jsdom lacks (not page behavior). */
  stubBrowserApis(win) {
    if (!win.TextEncoder) win.TextEncoder = TextEncoder;
    if (!win.TextDecoder) win.TextDecoder = TextDecoder;
    if (!win.structuredClone) win.structuredClone = structuredClone;
    if (!win.crypto || typeof win.crypto.randomUUID !== 'function') {
      Object.defineProperty(win, 'crypto', { value: globalThis.crypto, configurable: true });
    }
    win.matchMedia = win.matchMedia || (q => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }));
    win.scrollTo = () => {};
    win.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {};
    win.HTMLElement.prototype.scrollTo = function scrollTo() {};
    class NoopObserver { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
    win.ResizeObserver = win.ResizeObserver || NoopObserver;
    win.IntersectionObserver = win.IntersectionObserver || NoopObserver;
    win.MutationObserver = win.MutationObserver || NoopObserver;
    // CSP in the real app is connect-src 'none'; a granted page must never need fetch.
    win.fetch = (url) => {
      this.logs.push(`fetch attempted: ${ url }`);

      return Promise.reject(new win.TypeError(`fetch blocked in harness: ${ url }`));
    };
  }

  shortStack(err) {
    if (!err || !err.stack) return '';

    return String(err.stack).split('\n').filter(l => !l.includes('node_modules')).slice(0, 4).join(' | ');
  }

  async open() {
    const html = fs.readFileSync(path.join(this.appDir, this.page), 'utf8');
    const virtualConsole = new VirtualConsole();

    virtualConsole.on('error', (...args) => this.errors.push(`console.error: ${ args.map(a => (a && a.stack) || String(a)).join(' ') }`));
    virtualConsole.on('jsdomError', (err) => {
      const msg = String(err?.message || err);

      if (/Not implemented: (navigation|window\.scrollTo|HTMLCanvasElement)/.test(msg)) return;
      if (/Could not parse CSS stylesheet/.test(msg)) return; // jsdom CSS parser gaps, not page bugs
      this.errors.push(`jsdomError: ${ msg }${ err?.detail ? ` :: ${ this.shortStack(err.detail) || err.detail }` : '' }`);
    });
    virtualConsole.on('warn', (...args) => this.logs.push(`warn: ${ args.join(' ') }`));
    virtualConsole.on('log', (...args) => this.logs.push(`log: ${ args.join(' ') }`));

    this.dom = new JSDOM(html, {
      url:               `https://files.sulla.test/${ PackagePaths.APP_TARGET }/${ this.page }${ this.hash }`,
      runScripts:        'dangerously',
      pretendToBeVisual: true,
      virtualConsole,
      beforeParse: (win) => {
        this.stubBrowserApis(win);
        this.clock?.install(win);
        this.bridge.install(win);
        win.addEventListener('error', ev => this.errors.push(`uncaught: ${ this.shortStack(ev.error) || ev.message }`));
        win.addEventListener('unhandledrejection', ev => this.errors.push(`unhandledrejection: ${ this.shortStack(ev.reason) || ev.reason }`));
      },
    });
    await this.settle(400);

    return this;
  }

  async settle(ms = 150) {
    await new Promise(resolve => setTimeout(resolve, ms));
  }

  async waitFor(predicate, { timeoutMs = 4000, label = 'condition' } = {}) {
    const start = Date.now();

    while (Date.now() - start < timeoutMs) {
      if (predicate()) return true;
      await this.settle(40);
    }
    throw new Error(`Timed out waiting for ${ label }`);
  }

  $(sel) { return this.document.querySelector(sel); }

  $$(sel) { return [...this.document.querySelectorAll(sel)]; }

  text(sel = 'body') { return (this.$(sel)?.textContent || '').replace(/\s+/g, ' ').trim(); }

  click(el) {
    if (typeof el === 'string') el = this.$(el);
    if (!el) throw new Error('click target missing');
    el.dispatchEvent(new this.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  }

  type(el, value) {
    const win = this.window;

    if (el instanceof win.HTMLSelectElement) {
      el.value = value;
      el.dispatchEvent(new win.Event('change', { bubbles: true }));

      return;
    }
    el.focus?.();
    el.value = value;
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
    el.dispatchEvent(new win.Event('blur', { bubbles: true }));
  }

  close() {
    try { this.dom?.window.close(); } catch (_) { /* ignore */ }
  }
}
