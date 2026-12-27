// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import createDOMPurify from 'dompurify';
import { parseHTML } from 'linkedom';

export interface SanitizerVerificationResult {
  ok:       boolean;
  stripped: string[];
}

interface DomPurifyHookData {
  tagName?:     string;
  allowedTags?: Record<string, boolean>;
  attrName?:    string;
  keepAttr?:    boolean;
}

interface DomPurifyInstance {
  isSupported?: boolean;
  addHook(entryPoint: 'uponSanitizeElement' | 'uponSanitizeAttribute', hook: (node: unknown, data: DomPurifyHookData) => void): void;
  removeAllHooks(): void;
  sanitize(source: string, config: Record<string, unknown>): string;
}

interface LinkedomNode {
  nodeType:    number;
  nodeName:    string;
  tagName?:    string;
  textContent?: string | null;
  attributes?: Iterable<{ name: string; value: string }>;
  childNodes?: Iterable<LinkedomNode>;
}

/**
 * Verifies rendered Playbook HTML against the exact chat DOMPurify policy
 * (`USE_PROFILES: { html: true }`, `ADD_TAGS: ['style']`, forbidden tags/attrs,
 * and leading `<style>` hoisting check).
 *
 * When a browser/jsdom `window` is available (or injected), runs real DOMPurify
 * 3.4.17 directly. In Electron main process where `jsdom` is not a production
 * dependency, parses the HTML with `linkedom` (already a production dependency)
 * and enforces the identical DOMPurify HTML-profile allowlist, forbidden tag/attr
 * rules, URL-scheme checks, comment rejection, and `<style>` placement check.
 */
export class PlaybookSanitizerCheck {
  private static readonly FORBID_TAGS: ReadonlySet<string> = new Set([
    'script', 'iframe', 'object', 'embed', 'base',
  ]);

  private static readonly FORBID_ATTR: ReadonlySet<string> = new Set([
    'onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur',
  ]);

  private static readonly SHELL_TAGS: ReadonlySet<string> = new Set([
    'html', 'head', 'body',
  ]);

  /** DOMPurify 3.4.17 HTML profile allowlist plus `style` (matching verify.cjs / IsolatedHtml.vue). */
  private static readonly ALLOWED_TAGS: ReadonlySet<string> = new Set([
    'a', 'abbr', 'acronym', 'address', 'area', 'article', 'aside', 'audio',
    'b', 'bdi', 'bdo', 'big', 'blink', 'blockquote', 'body', 'br', 'button',
    'canvas', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'content',
    'data', 'datalist', 'dd', 'decorator', 'del', 'details', 'dfn', 'dialog', 'dir', 'div', 'dl', 'dt',
    'element', 'em', 'fieldset', 'figcaption', 'figure', 'font', 'footer', 'form',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html',
    'i', 'img', 'input', 'ins', 'kbd', 'label', 'legend', 'li',
    'main', 'map', 'mark', 'marquee', 'menu', 'menuitem', 'meter',
    'nav', 'nobr', 'ol', 'optgroup', 'option', 'output',
    'p', 'picture', 'pre', 'progress', 'q', 'rp', 'rt', 'ruby',
    's', 'samp', 'search', 'section', 'select', 'shadow', 'small', 'source', 'spacer', 'span',
    'strike', 'strong', 'style', 'sub', 'summary', 'sup',
    'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'time', 'tr', 'track', 'tt',
    'u', 'ul', 'var', 'video', 'wbr',
  ]);

  /** DOMPurify 3.4.17 HTML attribute allowlist (plus `data-*` and `aria-*`). */
  private static readonly ALLOWED_ATTRS: ReadonlySet<string> = new Set([
    'accept', 'action', 'align', 'alt', 'autocapitalize', 'autocomplete',
    'autopictureinpicture', 'autoplay', 'background', 'bgcolor', 'border',
    'capture', 'cellpadding', 'cellspacing', 'checked', 'cite', 'class', 'clear',
    'color', 'cols', 'colspan', 'controls', 'controlslist', 'coords', 'crossorigin',
    'datetime', 'decoding', 'default', 'dir', 'disabled', 'disablepictureinpicture',
    'disableremoteplayback', 'download', 'draggable', 'enctype', 'enterkeyhint',
    'face', 'for', 'headers', 'height', 'hidden', 'high', 'href', 'hreflang', 'id',
    'inputmode', 'integrity', 'ismap', 'kind', 'label', 'lang', 'list', 'loading',
    'loop', 'low', 'max', 'maxlength', 'media', 'method', 'min', 'minlength',
    'multiple', 'muted', 'name', 'nonce', 'noshade', 'novalidate', 'nowrap', 'open',
    'optimum', 'pattern', 'placeholder', 'playsinline', 'popover', 'popovertarget',
    'popovertargetaction', 'poster', 'preload', 'pubdate', 'radiogroup', 'readonly',
    'rel', 'required', 'rev', 'reversed', 'role', 'rows', 'rowspan', 'spellcheck',
    'scope', 'selected', 'shape', 'size', 'sizes', 'slot', 'span', 'srclang', 'start',
    'src', 'srcset', 'step', 'style', 'summary', 'tabindex', 'title', 'translate',
    'type', 'usemap', 'valign', 'value', 'width', 'wrap', 'xmlns',
  ]);

  private static readonly URL_ATTRS: ReadonlySet<string> = new Set([
    'href', 'src', 'action', 'formaction', 'cite', 'poster', 'background', 'xlink:href',
  ]);

  private static readonly DATA_ATTR_RE = /^data-[\-\w.\u00B7-\uFFFF]+$/;
  private static readonly ARIA_ATTR_RE = /^aria-[\-\w]+$/;
  private static readonly EVENT_ATTR_RE = /^on/i;
  private static readonly UNSAFE_URI_RE = /^\s*(?:javascript|vbscript|data)\s*:/i;
  private static readonly UNSAFE_STYLE_RE = /<\s*\/\s*style\b|expression\s*\(|javascript\s*:|@import\b/i;

  constructor(private readonly windowFactory: () => unknown = () => (globalThis as { window?: unknown }).window ?? null) {}

  verify(html: string): SanitizerVerificationResult {
    const win = this.windowFactory();
    if (win) {
      const purifier = this.tryCreatePurifier(win);
      if (purifier) {
        return this.verifyWithDomPurify(html, purifier);
      }
    }
    return this.verifyWithLinkedom(html);
  }

  assertClean(html: string): void {
    const result = this.verify(html);
    if (!result.ok) {
      throw new Error(`sanitizer stripped content, not published: STRIPPED: ${ result.stripped.join(', ') }`);
    }
  }

  private tryCreatePurifier(win: unknown): DomPurifyInstance | null {
    try {
      const factory = createDOMPurify as unknown as (w: unknown) => DomPurifyInstance;
      const purifier = typeof factory === 'function' ? factory(win) : (createDOMPurify as unknown as DomPurifyInstance);
      if (purifier && purifier.isSupported === true && typeof purifier.sanitize === 'function') {
        return purifier;
      }
      return null;
    } catch {
      return null;
    }
  }

  private verifyWithDomPurify(html: string, purifier: DomPurifyInstance): SanitizerVerificationResult {
    const lost: string[] = [];
    purifier.addHook('uponSanitizeElement', (_node, data) => {
      const tag = data.tagName ?? '';
      if (tag && tag !== '#text' && !data.allowedTags?.[tag]) {
        lost.push(`<${ tag }>`);
      }
    });
    purifier.addHook('uponSanitizeAttribute', (_node, data) => {
      if (!data.keepAttr && data.attrName) {
        lost.push(`@${ data.attrName }`);
      }
    });

    let sanitized: string;
    try {
      sanitized = purifier.sanitize(html, {
        USE_PROFILES: { html: true },
        ADD_TAGS:     ['style'],
        FORBID_TAGS:  ['script', 'iframe', 'object', 'embed', 'base'],
        FORBID_ATTR:  ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
      });
    } finally {
      purifier.removeAllHooks();
    }

    const styleIn = (html.match(/<style\b/gi) ?? []).length;
    const styleOut = (sanitized.match(/<style\b/gi) ?? []).length;
    if (styleOut < styleIn) {
      lost.push(`<style> dropped (${ styleIn } -> ${ styleOut }); a <style> is probably the first node`);
    }
    const unique = [...new Set(lost)];
    return { ok: unique.length === 0, stripped: unique };
  }

  private verifyWithLinkedom(html: string): SanitizerVerificationResult {
    const lost: string[] = [];
    const styleIn = (html.match(/<style\b/gi) ?? []).length;
    const { document } = parseHTML(html);

    // Check for leading <style> that DOMPurify's HTML parser hoists into <head> and strips.
    const trimmed = html.replace(/^\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?(?:<body\b[^>]*>\s*)?/i, '');
    if (/^<style\b/i.test(trimmed)) {
      lost.push(`<style> dropped (${ styleIn } -> 0); a <style> is probably the first node`);
    }

    const doc = document as unknown as {
      head?:            LinkedomNode | null;
      documentElement?: LinkedomNode | null;
      childNodes?:      Iterable<LinkedomNode>;
    };

    const head = doc.head;
    if (head?.childNodes) {
      for (const child of head.childNodes) {
        if (child.nodeType === 1) {
          const tag = (child.tagName ?? child.nodeName).toLowerCase();
          if (tag === 'style') {
            lost.push(`<style> dropped (${ styleIn } -> 0); a <style> is probably the first node`);
          } else {
            lost.push(`<${ tag }>`);
          }
        }
      }
    }

    const root = doc.documentElement;
    if (root) {
      this.walkNode(root, lost, true, head ?? null);
    } else if (doc.childNodes) {
      for (const child of doc.childNodes) {
        this.walkNode(child, lost, false, head ?? null);
      }
    }

    const unique = [...new Set(lost)];
    return { ok: unique.length === 0, stripped: unique };
  }

  private walkNode(node: LinkedomNode, lost: string[], isDocumentRoot: boolean, headNode: LinkedomNode | null): void {
    if (headNode && node === headNode) return;

    if (node.nodeType === 8) {
      lost.push('<#comment>');
      return;
    }

    if (node.nodeType === 1) {
      const tag = (node.tagName ?? node.nodeName).toLowerCase();
      const skipShell = PlaybookSanitizerCheck.SHELL_TAGS.has(tag) && (isDocumentRoot || tag === 'body' || tag === 'head');
      if (!skipShell) {
        if (PlaybookSanitizerCheck.FORBID_TAGS.has(tag) || !PlaybookSanitizerCheck.ALLOWED_TAGS.has(tag)) {
          lost.push(`<${ tag }>`);
        }
        if (node.attributes) {
          for (const attr of node.attributes) {
            const name = attr.name.toLowerCase();
            if (PlaybookSanitizerCheck.FORBID_ATTR.has(name) || PlaybookSanitizerCheck.EVENT_ATTR_RE.test(name)) {
              lost.push(`@${ name }`);
              continue;
            }
            const allowed = PlaybookSanitizerCheck.ALLOWED_ATTRS.has(name)
              || PlaybookSanitizerCheck.DATA_ATTR_RE.test(name)
              || PlaybookSanitizerCheck.ARIA_ATTR_RE.test(name);
            if (!allowed) {
              lost.push(`@${ name }`);
              continue;
            }
            if (PlaybookSanitizerCheck.URL_ATTRS.has(name) && PlaybookSanitizerCheck.UNSAFE_URI_RE.test(attr.value)) {
              lost.push(`@${ name }`);
            }
            if (name === 'style' && PlaybookSanitizerCheck.UNSAFE_STYLE_RE.test(attr.value)) {
              lost.push(`@${ name }`);
            }
          }
        }
        if (tag === 'style' && PlaybookSanitizerCheck.UNSAFE_STYLE_RE.test(node.textContent ?? '')) {
          lost.push('<style>');
        }
      }
    }

    if (node.childNodes) {
      for (const child of node.childNodes) {
        this.walkNode(child, lost, false, headNode);
      }
    }
  }
}
