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
  it('routes ordinary and autolinked absolute web URLs through native new-tab semantics', () => {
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

  it('keeps Markdown fragments and relative links in the owning chat context', () => {
    // risk: chat navigation — rendered Markdown must not force internal destinations into the main window's new-window handler.
    const content = parseHtml(renderMarkdown('[Details](#details)\n\n[Guide](./guide)\n\n[Email](mailto:help@example.test)'));
    const links = Array.from(content.querySelectorAll<HTMLAnchorElement>('a[href]'));

    expect(links.map(link => link.getAttribute('href'))).toEqual(['#details', './guide', 'mailto:help@example.test']);
    for (const link of links) {
      expect(link.getAttribute('target')).toBeNull();
      expect(link.getAttribute('rel')).toBeNull();
    }
  });

  it('preserves native same-context links and removes author browsing-context attributes', () => {
    // risk: chat navigation — fragments, relative paths, and safe non-web schemes must not replace the owning chat window.
    const content = parseHtml(sanitizeMarkdownHtml(
      [
        '<a href="#details" target="_top" rel="opener">Details</a>',
        '<a href="./guide" target="_parent" rel="opener">Relative</a>',
        '<a href="//example.test/article" target="_blank" rel="opener">Protocol relative</a>',
        '<a href="mailto:help@example.test" target="_blank" rel="opener">Email</a>',
        '<a href="file:///tmp/report.pdf" target="_top" rel="opener">File</a>',
        '<form action="/save" target="_parent"><button type="submit" formtarget="_top">Save</button></form>',
      ].join(''),
    ));

    const nativeLinks = Array.from(content.querySelectorAll<HTMLAnchorElement>('a[href]'));

    expect(nativeLinks.map(link => link.getAttribute('href'))).toEqual([
      '#details', './guide', '//example.test/article', 'mailto:help@example.test', 'file:///tmp/report.pdf',
    ]);
    for (const link of nativeLinks) {
      expect(link.getAttribute('target')).toBeNull();
      expect(link.getAttribute('rel')).toBeNull();
    }
    expect(content.querySelector('form')?.getAttribute('action')).toBe('/save');
    expect(content.querySelector('form')?.getAttribute('target')).toBeNull();
    expect(content.querySelector('button')?.getAttribute('formtarget')).toBeNull();
  });

  it('applies the same external-only policy to image-map areas without changing image URLs', () => {
    // risk: chat navigation — image-map author targets cannot send app routes through Electron's new-window handler.
    const content = parseHtml(sanitizeMarkdownHtml([
      '<img src="../images/map.png" usemap="#map">',
      '<map name="map">',
      '<area shape="rect" coords="0,0,10,10" href="https://example.test/map" target="_top" rel="opener">',
      '<area shape="rect" coords="10,0,20,10" href="./map-guide" target="_parent" rel="opener">',
      '</map>',
    ].join('')));
    const image = content.querySelector<HTMLImageElement>('img[usemap="#map"]');
    const [external, relative] = Array.from(content.querySelectorAll<HTMLAreaElement>('map area[href]'));

    expect(image?.getAttribute('src')).toBe('../images/map.png');
    expect(external?.getAttribute('href')).toBe('https://example.test/map');
    expect(external?.getAttribute('target')).toBe('_blank');
    expect(external?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(relative?.getAttribute('href')).toBe('./map-guide');
    expect(relative?.getAttribute('target')).toBeNull();
    expect(relative?.getAttribute('rel')).toBeNull();
  });

  it('keeps unsafe URLs and SVG markup out of sanitized navigation', () => {
    // risk: script injection — keeping the shared target policy post-sanitization must not broaden the HTML allowlist.
    const content = parseHtml(sanitizeMarkdownHtml(
      '<a href="javascript:alert(1)" target="_blank">Unsafe</a><svg onload="alert(1)"><a href="https://example.test">SVG</a></svg>',
    ));

    expect(content.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(content.querySelector('svg')).toBeNull();
  });
});
