// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';

import { renderMarkdown, sanitizeMarkdownHtml } from './markdown';

function parseHtml(html: string): DocumentFragment {
  const template = document.createElement('template');

  template.innerHTML = html;
  return template.content;
}

describe('chat Markdown links', () => {
  it('routes ordinary and autolinked web URLs through native new-tab semantics', () => {
    // risk: chat navigation — both Markdown link forms must leave the original conversation in place.
    const content = parseHtml(renderMarkdown('[ordinary](https://ordinary.example/article)\n\nhttps://autolink.example/article'));
    const links = Array.from(content.querySelectorAll<HTMLAnchorElement>('a[href]'));

    expect(links).toHaveLength(2);
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      'https://ordinary.example/article',
      'https://autolink.example/article',
    ]);
    for (const link of links) {
      expect(link.getAttribute('target')).toBe('_blank');
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  });

  it('preserves safe schemes and strips script URLs before navigation attributes are applied', () => {
    // risk: unsafe URL scheme — user-supplied Markdown must never create a navigable javascript URL.
    const content = parseHtml(sanitizeMarkdownHtml(
      '<a href="javascript:alert(1)">Unsafe</a><a href="mailto:help@example.test">Email</a><a href="#details">Details</a>',
    ));

    expect(content.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(content.querySelector('a[href="mailto:help@example.test"]')?.getAttribute('target')).toBe('_blank');
    expect(content.querySelector('a[href="#details"]')?.getAttribute('href')).toBe('#details');
  });
});
