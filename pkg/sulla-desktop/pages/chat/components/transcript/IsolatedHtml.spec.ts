// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';

import IsolatedHtml from './IsolatedHtml.vue';

afterEach(() => {
  document.documentElement.className = '';
  vi.unstubAllGlobals();
});

describe('isolated reply theme propagation', () => {
  it('updates the shadow scope and native color scheme when the app theme changes', async() => {
    // risk: stale dark-mode reply — embedded HTML must follow a theme toggle without rebuilding its content.
    class TestStyleSheet {
      replaceSync(): void {}
    }
    vi.stubGlobal('CSSStyleSheet', TestStyleSheet);
    Object.defineProperty(ShadowRoot.prototype, 'adoptedStyleSheets', {
      configurable: true,
      writable:     true,
      value:        [],
    });
    document.documentElement.className = 'theme-noir-light light';

    const wrapper = mount(IsolatedHtml, { props: { html: '<p>Original reply</p>' } });
    const host = wrapper.element as HTMLElement;
    const shadow = host.shadowRoot;

    expect(shadow?.querySelector('.isolated-theme-scope')?.classList.contains('theme-noir-light')).toBe(true);
    const originalParagraph = shadow?.querySelector('p');
    expect(originalParagraph?.textContent).toBe('Original reply');

    document.documentElement.className = 'theme-noir-dark dark';
    await Promise.resolve();

    const themeScope = shadow?.querySelector('.isolated-theme-scope');
    expect(themeScope?.classList.contains('theme-noir-dark')).toBe(true);
    expect(themeScope?.classList.contains('theme-noir-light')).toBe(false);
    expect(host.style.colorScheme).toBe('dark');
    expect(shadow?.querySelector('p')).toBe(originalParagraph);
    expect(originalParagraph?.textContent).toBe('Original reply');

    wrapper.unmount();
  });
});
