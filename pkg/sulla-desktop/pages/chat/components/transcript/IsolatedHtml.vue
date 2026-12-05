<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  IsolatedHtml — renders raw HTML inside an open Shadow DOM so any
  <style> blocks or layout-heavy markup the agent emits can't leak
  out and wreck the rest of the app.

  Isolation guarantees:
    • <style> rules are scoped to the shadow tree only. The host
      app's stylesheet can't reach in (unless the agent uses
      ::part() — which we don't expose).
    • <script> tags inserted via innerHTML do NOT execute (browser
      spec), so ad-hoc <script>…</script> in agent output is inert.
    • DOMPurify still strips event handlers, iframes, object tags,
      and other dangerous attributes before insertion.

  Style access:
    • We ADOPT every stylesheet from the host document into the
      shadow root via `adoptedStyleSheets` (cached module-level so
      the work runs once per session, not per bubble). That gives
      the agent's HTML access to the full protocol-dark theme,
      global typography, component classes, etc.
    • We mirror the active `theme-*` class onto a wrapper div inside
      the shadow so descendant selectors like
      `.theme-protocol-dark .foo` still match.
    • A small :host-scoped rule defines the agent-facing token
      aliases (--bg, --surface-1..3, --text, --green, --font-*)
      that the system prompt promises — these don't exist in
      protocol-dark.css under those names.
-->
<template>
  <div ref="hostEl" class="iso-host" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import DOMPurify from 'dompurify';
import { ShortCellMarker } from './ShortCellMarker';

const props = defineProps<{ html: string }>();

const hostEl = ref<HTMLDivElement | null>(null);
const shortCellMarker = new ShortCellMarker();
let shadow: ShadowRoot | null = null;
let themeObserver: MutationObserver | null = null;
// Last markup written to the shadow root. Rewriting innerHTML tears down
// every node, which wipes interactive state (checked tabs, open details,
// hover) — so skip the write when nothing visible would change.
let lastMarkup = '';

// Agent-facing token aliases. These names are what the system prompt
// promises agents ( --bg, --surface-1..3, --text, --green, --font-* ) —
// they don't exist under these names in protocol-dark.css, so we alias
// them to the real theme tokens here. If the theme tokens resolve via
// inheritance from the document root, great; otherwise fall back to the
// hard-coded palette values.
const BASE_STYLES = `
  :host {
    display: block;
    font-family: var(--font-body);
    font-size: var(--fs-body, 14px);
    line-height: 1.55;
    --bg: var(--bg-page);
    --surface-1: var(--bg-surface);
    --surface-2: var(--bg-surface-alt);
    --surface-3: var(--bg-surface-hover);
    --text: var(--text-primary);
    --border: var(--border-default);
    --border-muted: var(--border-subtle);
    --info: var(--status-info);
    --success: var(--status-success);
    --warning: var(--status-warning);
    --danger: var(--status-error);
    --green: var(--status-success);
    --green-bright: var(--status-success);
    color: var(--text-primary);
  }
  * { box-sizing: border-box; }
  a { color: var(--text-link); }
  pre, code { font-family: var(--font-mono); }
  img, svg, video { max-width: 100%; height: auto; }
  ol { list-style-type: decimal; padding-inline-start: 1.5em; }
  ul { list-style-type: disc; padding-inline-start: 1.5em; }
  li { display: list-item; }
  table { max-width: 100%; border-collapse: collapse; table-layout: auto; }
  :is(th, td) { min-width: 0; vertical-align: top; word-break: normal; overflow-wrap: break-word; }
  .short-value-cell { white-space: nowrap; }
  :is(th[align="right"], td[align="right"]) { white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
`;

// Collected once per session — adopting the main document's sheets
// lets the agent's HTML use any class/selector the app exposes.
// Cross-origin sheets (e.g. font CDNs) throw on .cssRules access and
// are skipped.
let cachedDocumentSheets: CSSStyleSheet[] | null = null;

function collectDocumentSheets(): CSSStyleSheet[] {
  if (cachedDocumentSheets) return cachedDocumentSheets;
  const out: CSSStyleSheet[] = [];

  for (const ss of Array.from(document.styleSheets)) {
    try {
      const rules = ss.cssRules;
      const text = Array.from(rules).map(r => r.cssText).join('\n');
      const sheet = new CSSStyleSheet();

      sheet.replaceSync(text);
      out.push(sheet);
    } catch {
      // Cross-origin sheet — skip.
    }
  }
  cachedDocumentSheets = out;
  return out;
}

let cachedBaseSheet: CSSStyleSheet | null = null;
function getBaseSheet(): CSSStyleSheet {
  if (cachedBaseSheet) return cachedBaseSheet;
  cachedBaseSheet = new CSSStyleSheet();
  cachedBaseSheet.replaceSync(BASE_STYLES);
  return cachedBaseSheet;
}

// Mirror the active `theme-*` class from the document root so
// descendant selectors like `.theme-protocol-dark .foo` resolve
// inside the shadow tree.
function activeThemeClass(): string {
  return Array.from(document.documentElement.classList)
    .find(c => c.startsWith('theme-')) ?? '';
}

function syncTheme(): void {
  const themeClass = activeThemeClass();
  let wrapper = shadow?.querySelector<HTMLElement>(':scope > .isolated-theme-scope');

  if (hostEl.value) hostEl.value.style.colorScheme = themeClass.includes('light') ? 'light' : 'dark';
  if (!shadow) return;

  if (themeClass && !wrapper) {
    wrapper = document.createElement('div');
    wrapper.classList.add('isolated-theme-scope');
    while (shadow.firstChild) wrapper.appendChild(shadow.firstChild);
    shadow.appendChild(wrapper);
  } else if (!themeClass && wrapper) {
    while (wrapper.firstChild) shadow.insertBefore(wrapper.firstChild, wrapper);
    wrapper.remove();
    return;
  }
  if (!wrapper) return;

  Array.from(wrapper.classList)
    .filter(name => name.startsWith('theme-'))
    .forEach(name => wrapper.classList.remove(name));
  if (themeClass) wrapper.classList.add(themeClass);
}

function render(html: string): void {
  if (!shadow) return;
  const safe = DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    // Keep <style> — the whole point is letting the agent's CSS apply,
    // scoped by the shadow. Explicitly forbid script-ish sinks (already
    // stripped by the default profile, but belt + suspenders).
    ADD_TAGS:    ['style'],
    FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'base'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  });
  // Keep sanitized links as native anchors so Electron's window-open policy
  // can route web links to a separate in-app browser tab. Rewriting clicks
  // here would break modifier keys, Enter, and nested anchor contents.
  const container = document.createElement('template');
  container.innerHTML = safe;
  container.content.querySelectorAll<HTMLAnchorElement>('a').forEach((anchor) => {
    // Never let markup choose a browsing context (for example, _top or
    // _parent). Fragments, app-relative paths, and non-web safe schemes keep
    // their native same-context behavior.
    anchor.removeAttribute('target');
    anchor.removeAttribute('rel');

    const href = anchor.getAttribute('href');
    if (!href) return;

    let destination: URL;
    try {
      // No base URL: only absolute web URLs get the in-app new-tab behavior.
      destination = new URL(href);
    } catch {
      return;
    }
    if (destination.protocol !== 'http:' && destination.protocol !== 'https:') return;

    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
  });
  const markup = container.innerHTML;

  if (markup === lastMarkup) {
    syncTheme();
    return;
  }
  lastMarkup = markup;
  shadow.innerHTML = markup;
  shortCellMarker.mark(shadow);
  syncTheme();
}

onMounted(() => {
  if (!hostEl.value) return;
  shadow = hostEl.value.attachShadow({ mode: 'open' });
  // Adopt all app stylesheets + our base layer. adoptedStyleSheets
  // is shared by reference, so N bubbles = 1 copy in memory.
  shadow.adoptedStyleSheets = [...collectDocumentSheets(), getBaseSheet()];
  render(props.html);
  themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
});

watch(() => props.html, (v) => render(v));

onBeforeUnmount(() => {
  themeObserver?.disconnect();
  themeObserver = null;
  shadow = null;
});
</script>

<style scoped>
.iso-host {
  display: block;
  /* Give the host a sane default width so block content fills the bubble */
  width: 100%;
  /* Contain layout shifts — the shadow content can't affect siblings,
     but an enormous element inside could still reflow the bubble. */
  contain: layout paint;
}
</style>
