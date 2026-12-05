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

describe('isolated reply theme propagation', () => {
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

  it('routes safe raw-HTML links natively without intercepting modifiers, Enter, or nested clicks', () => {
    // risk: chat navigation — links must open separately without replacing the conversation or breaking native activation.
    stubShadowStylesheets();
    const wrapper = mount(IsolatedHtml, {
      props: {
        html: '<a href="https://example.test/article"><span>Read article</span></a><a href="#details">Jump to details</a>',
      },
    });
    const shadow = (wrapper.element as HTMLElement).shadowRoot;
    const links = Array.from(shadow?.querySelectorAll<HTMLAnchorElement>('a[href]') ?? []);
    const [external, fragment] = links;

    expect(external?.getAttribute('target')).toBe('_blank');
    expect(external?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(external?.getAttribute('href')).toBe('https://example.test/article');
    expect(fragment?.getAttribute('href')).toBe('#details');
    expect(fragment?.getAttribute('target')).toBe('_blank');

    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey'] as const) {
      const nestedClick = new MouseEvent('click', {
        bubbles: true,
        cancelable: true,
        [modifier]: true,
      });
      external?.querySelector('span')?.dispatchEvent(nestedClick);
      expect(nestedClick.defaultPrevented).toBe(false);
    }

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    external?.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);

    for (let attempt = 0; attempt < 2; attempt++) {
      const repeatedClick = new MouseEvent('click', { bubbles: true, cancelable: true });
      expect(external?.dispatchEvent(repeatedClick)).toBe(true);
      expect(repeatedClick.defaultPrevented).toBe(false);
      expect(external?.getAttribute('target')).toBe('_blank');
    }
    wrapper.unmount();
  });

  it('keeps unsafe schemes non-navigable while preserving safe mail links', () => {
    // risk: unsafe URL scheme — attacker-provided HTML must not make script URLs navigable.
    stubShadowStylesheets();
    const wrapper = mount(IsolatedHtml, {
      props: { html: '<a href="javascript:alert(1)">Unsafe</a><a href="mailto:help@example.test">Email</a>' },
    });
    const shadow = (wrapper.element as HTMLElement).shadowRoot;

    expect(shadow?.querySelector('a[href^="javascript:"]')).toBeNull();
    const email = shadow?.querySelector<HTMLAnchorElement>('a[href^="mailto:"]');
    expect(email?.getAttribute('href')).toBe('mailto:help@example.test');
    expect(email?.getAttribute('target')).toBe('_blank');
    expect(email?.getAttribute('rel')).toBe('noopener noreferrer');
    wrapper.unmount();
  });
});
