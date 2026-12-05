// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import IsolatedHtml from './IsolatedHtml.vue';

function stubShadowStylesheets(): void {
  class TestStyleSheet {
    replaceSync(): void {}
  }
  vi.stubGlobal('CSSStyleSheet', TestStyleSheet);
  Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
    configurable: true,
    writable:     true,
    value:        [],
  });
}

afterEach(() => {
  document.documentElement.className = '';
  vi.unstubAllGlobals();
});

describe('isolated reply rendering', () => {
  it('updates the shadow scope and native color scheme when the app theme changes', async() => {
    // risk: stale dark-mode reply — embedded HTML must follow a theme toggle without rebuilding its content.
    stubShadowStylesheets();
    document.documentElement.className = 'theme-noir-light light';

    const wrapper = mount(IsolatedHtml, { props: { html: '<p>Original reply</p>' } });
    const host = wrapper.element as HTMLElement;
    const shadow = host.shadowRoot;

    expect(shadow?.querySelector('.isolated-theme-scope')?.classList.contains('theme-noir-light')).toBe(true);
    const paragraph = shadow?.querySelector('p');
    expect(paragraph?.textContent).toBe('Original reply');

    document.documentElement.className = 'theme-noir-dark dark';
    await Promise.resolve();

    const themeScope = shadow?.querySelector('.isolated-theme-scope');
    expect(themeScope?.classList.contains('theme-noir-dark')).toBe(true);
    expect(themeScope?.classList.contains('theme-noir-light')).toBe(false);
    expect(host.style.colorScheme).toBe('dark');
    expect(shadow?.querySelector('p')?.textContent).toBe('Original reply');
    expect(shadow?.querySelector('p')).toBe(paragraph);

    wrapper.unmount();
  });

  it('routes only absolute web links and image-map areas to a new tab while preserving native links', () => {
    // risk: chat navigation — internal links must not route through Electron's new-window handler and replace the conversation.
    stubShadowStylesheets();
    const wrapper = mount(IsolatedHtml, {
      props: {
        html: [
          '<a href="https://example.test/article" target="_top" rel="opener"><span>Read secure article</span></a>',
          '<a href="http://example.test/page">Read web page</a>',
          '<a href="#details" target="_top" rel="opener">Jump to details</a>',
          '<a href="./guide" target="_parent" rel="opener">Relative guide</a>',
          '<a href="mailto:help@example.test" target="_blank" rel="opener">Email</a>',
          '<a href="//protocol.example/article" target="_top" rel="opener">Protocol-relative article</a>',
          '<map name="article-map"><area shape="rect" coords="0,0,10,10" href="https://example.test/map" target="_top" rel="opener"><area shape="rect" coords="10,0,20,10" href="./map-guide" target="_parent" rel="opener"></map>',
          '<form action="/save" target="_parent"><button type="submit" formtarget="_top">Save</button></form>',
        ].join(''),
      },
    });
    const shadow = (wrapper.element as HTMLElement).shadowRoot;
    const https = shadow?.querySelector<HTMLAnchorElement>('a[href="https://example.test/article"]');
    const http = shadow?.querySelector<HTMLAnchorElement>('a[href="http://example.test/page"]');
    const fragment = shadow?.querySelector<HTMLAnchorElement>('a[href="#details"]');
    const relative = shadow?.querySelector<HTMLAnchorElement>('a[href="./guide"]');
    const email = shadow?.querySelector<HTMLAnchorElement>('a[href="mailto:help@example.test"]');
    const protocolRelative = shadow?.querySelector<HTMLAnchorElement>('a[href="//protocol.example/article"]');
    const imageMapExternal = shadow?.querySelector<HTMLAreaElement>('map area[href="https://example.test/map"]');
    const imageMapRelative = shadow?.querySelector<HTMLAreaElement>('map area[href="./map-guide"]');
    const form = shadow?.querySelector<HTMLFormElement>('form');
    const submitButton = shadow?.querySelector<HTMLButtonElement>('button[type="submit"]');

    expect(https?.getAttribute('target')).toBe('_blank');
    expect(https?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(https?.getAttribute('href')).toBe('https://example.test/article');
    expect(http?.getAttribute('target')).toBe('_blank');
    expect(http?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(fragment?.getAttribute('href')).toBe('#details');
    expect(relative?.getAttribute('href')).toBe('./guide');
    expect(email?.getAttribute('href')).toBe('mailto:help@example.test');
    expect(protocolRelative?.getAttribute('href')).toBe('//protocol.example/article');
    expect(imageMapExternal?.getAttribute('target')).toBe('_blank');
    expect(imageMapExternal?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(imageMapRelative?.getAttribute('href')).toBe('./map-guide');
    expect(imageMapRelative?.getAttribute('target')).toBeNull();
    expect(imageMapRelative?.getAttribute('rel')).toBeNull();
    expect(form?.getAttribute('action')).toBe('/save');
    expect(form?.getAttribute('target')).toBeNull();
    expect(submitButton?.getAttribute('formtarget')).toBeNull();
    for (const nativeLink of [fragment, relative, email, protocolRelative]) {
      expect(nativeLink?.getAttribute('target')).toBeNull();
      expect(nativeLink?.getAttribute('rel')).toBeNull();
    }
    const fragmentClick = new MouseEvent('click', { bubbles: true, cancelable: true });
    fragment?.dispatchEvent(fragmentClick);
    expect(fragmentClick.defaultPrevented).toBe(false);

    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey'] as const) {
      const nestedClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        [modifier]: true,
      });
      https?.querySelector('span')?.dispatchEvent(nestedClick);
      expect(nestedClick.defaultPrevented).toBe(false);
    }

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    https?.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    wrapper.unmount();
  });

  it('keeps unsafe schemes non-navigable and removes attacker-controlled targets', () => {
    // risk: unsafe URL scheme — sanitized script URLs and author-supplied targets must not escape the app policy.
    stubShadowStylesheets();
    const wrapper = mount(IsolatedHtml, {
      props: { html: '<a href="javascript:alert(1)" target="_top" rel="opener">Unsafe</a><svg onload="alert(1)"><a href="https://example.test">SVG</a></svg>' },
    });
    const shadow = (wrapper.element as HTMLElement).shadowRoot;
    const unsafe = Array.from(shadow?.querySelectorAll<HTMLAnchorElement>('a') ?? [])
      .find(anchor => anchor.textContent?.trim() === 'Unsafe');

    expect(shadow?.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(unsafe?.getAttribute('href') ?? null).toBeNull();
    expect(unsafe?.getAttribute('target') ?? null).toBeNull();
    expect(unsafe?.getAttribute('rel') ?? null).toBeNull();
    expect(shadow?.querySelector('svg')).toBeNull();
    wrapper.unmount();
  });
});
