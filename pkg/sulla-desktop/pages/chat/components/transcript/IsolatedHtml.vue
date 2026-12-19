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
import { ChatLinkTargetPolicy } from '../../messages/ChatLinkTargetPolicy';
import { CopyableCodeBlockEnhancer } from './CopyableCodeBlockEnhancer';
import { ShortCellMarker } from './ShortCellMarker';

const props = defineProps<{ html: string }>();

const hostEl = ref<HTMLDivElement | null>(null);
const shortCellMarker = new ShortCellMarker();
const codeBlockEnhancer = new CopyableCodeBlockEnhancer();
const chatLinkTargetPolicy = new ChatLinkTargetPolicy();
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
  table { width: 100%; max-width: 100%; border-collapse: collapse; table-layout: auto; font-size: 13.5px; line-height: 1.5; text-align: left; }
  :is(th, td) { min-width: 0; padding: 9px 12px; vertical-align: top; text-align: left; border-bottom: 1px solid var(--border); word-break: normal; overflow-wrap: break-word; }
  thead th { font-size: 12px; font-weight: 600; background: var(--surface-1); border-bottom: 1px solid var(--border-default); white-space: nowrap; }
  tbody tr:last-child :is(th, td) { border-bottom: 0; }
  .short-value-cell { white-space: nowrap; }
  :is(th[align="right"], td[align="right"]) { white-space: nowrap; text-align: right; font-variant-numeric: tabular-nums; }
  .sulla-code-block { margin: 12px 0 16px; border: 1px solid var(--border); border-radius: 10px; background: var(--bg); overflow: hidden; }
  .sulla-code-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 4px 10px 4px 14px; border-bottom: 1px solid var(--border); background: var(--surface-2); }
  .sulla-code-lang { font: 500 11.5px/1.2 var(--font-mono); color: color-mix(in srgb, var(--text) 62%, var(--surface-1)); text-transform: lowercase; }
  .sulla-code-copy { appearance: none; display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface-1); color: var(--text); font: 500 12px/1.2 var(--font-body); cursor: pointer; flex: 0 0 auto; }
  .sulla-code-copy:hover { background: color-mix(in srgb, var(--accent, #4fc3f7) 12%, var(--surface-1)); border-color: var(--border-strong, var(--border)); }
  .sulla-code-copy:focus-visible { outline: 2px solid var(--accent, #4fc3f7); outline-offset: 2px; }
  .sulla-code-copy[data-copied="true"] { color: var(--success); border-color: color-mix(in srgb, var(--success) 40%, transparent); background: color-mix(in srgb, var(--success) 10%, var(--surface-1)); }
  .sulla-code-block > pre { margin: 0; padding: 12px 14px; border: 0; border-radius: 0; background: transparent; color: var(--text); overflow-x: auto; font: 12px/1.7 var(--font-mono); }
  .sulla-cmd-block { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 10px 0 14px; padding: 8px 10px 8px 14px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); }
  .sulla-cmd-block > p { margin: 0; min-width: 0; overflow-x: auto; }
  .sulla-cmd-block > p > code { padding: 0; border: 0; background: transparent; color: var(--text); white-space: pre; }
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
  const container = document.createElement('template');
  container.innerHTML = safe;
  // Preserve native activation while sharing the sanitized URL policy with
  // ordinary Markdown replies.
  chatLinkTargetPolicy.apply(container.content);
  const markup = container.innerHTML;

  if (markup === lastMarkup) {
    syncTheme();
    return;
  }
  lastMarkup = markup;
  shadow.innerHTML = markup;
  shortCellMarker.mark(shadow);
  codeBlockEnhancer.enhance(shadow);
  syncTheme();
}

function onShadowClick(event: Event): void {
  codeBlockEnhancer.handleClick(event);
}

onMounted(() => {
  if (!hostEl.value) return;
  shadow = hostEl.value.attachShadow({ mode: 'open' });
  shadow.addEventListener('click', onShadowClick);
  // Adopt all app stylesheets + our base layer. adoptedStyleSheets
  // is shared by reference, so N bubbles = 1 copy in memory.
  shadow.adoptedStyleSheets = [...collectDocumentSheets(), getBaseSheet()];
  render(props.html);
  themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
});

watch(() => props.html, (v) => render(v));

onBeforeUnmount(() => {
  shadow?.removeEventListener('click', onShadowClick);
  codeBlockEnhancer.dispose();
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
