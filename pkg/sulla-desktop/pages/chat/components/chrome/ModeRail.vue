<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <nav
    ref="rail"
    :class="['mode-rail', { expanded }]"
    aria-label="Mode switcher"
  >
    <div
      ref="itemList"
      class="rail-items"
    >
      <span
        class="active-indicator"
        :class="{ visible: indicatorVisible }"
        :style="indicatorStyle"
        aria-hidden="true"
      />

      <template
        v-for="(item, idx) in items"
        :key="`${item.mode}:${item.subTab ?? ''}`"
      >
        <div
          v-if="item.groupStart"
          class="rail-divider"
          aria-hidden="true"
        />
        <button
          :ref="element => setItemRef(element, idx)"
          type="button"
          :class="['mode-btn', { active: isActive(item, idx) }]"
          :data-tooltip="item.label"
          :data-noir-tooltip="item.mode === 'decide' && pending.length ? `Decide · ${pending.length} waiting` : (item.tooltip ?? item.label)"
          :aria-label="item.label"
          :aria-current="isActive(item, idx) ? 'page' : undefined"
          @pointerenter="showTooltip($event)"
          @pointerleave="hideTooltip"
          @click="$emit('set-mode', item.mode, item.subTab)"
        >
          <span
            class="icon"
            v-html="item.icon"
          />
          <span
            v-if="item.mode === 'decide' && pending.length"
            class="decision-badge"
            :aria-label="`${pending.length} decisions waiting`"
          >{{ pending.length }}</span>
          <span class="item-label">{{ item.label }}</span>
          <span
            class="shortcut-hint"
            aria-hidden="true"
          >{{ item.shortcut }}</span>
        </button>
      </template>

      <template v-if="safeExtensions.length">
        <div class="rail-divider" aria-hidden="true" />
        <button
          v-for="item in safeExtensions"
          :key="`extension:${item.extensionId}:${item.id}`"
          type="button"
          class="mode-btn extension-btn"
          :data-tooltip="item.tooltip"
          :data-noir-tooltip="item.tooltip"
          :aria-label="item.tooltip"
          @pointerenter="showTooltip($event)"
          @pointerleave="hideTooltip"
          @click="$emit('open-extension', item)"
          @contextmenu.prevent="openExtensionMenu($event, item)"
        >
          <span v-if="item.extensionId.startsWith('plugin:')" class="icon plugin-icon">
            <img v-if="item.iconDataUrl" :src="item.iconDataUrl" alt="" draggable="false">
            <span v-else class="plugin-icon-fallback" aria-hidden="true">◈</span>
          </span>
          <span v-else class="icon" v-html="item.icon" />
          <span class="item-label">{{ item.label }}</span>
        </button>
      </template>

      <template v-if="safeRailApps.length">
        <div
          class="rail-divider"
          aria-hidden="true"
        />
        <button
          v-for="app in safeRailApps"
          :key="`recipe:${app.slug}`"
          type="button"
          :class="['mode-btn', 'recipe-app-btn', `status-${app.level}`]"
          :data-tooltip="app.tooltip"
          :data-noir-tooltip="app.tooltip"
          :aria-label="app.tooltip"
          @pointerenter="showTooltip($event)"
          @pointerleave="hideTooltip"
          @click="$emit('open-rail-app', app.slug)"
        >
          <span
            class="icon"
            v-html="app.icon"
          />
          <span class="item-label">{{ app.label }}</span>
        </button>
      </template>
    </div>

    <div v-if="extensionMenu" class="extension-menu" :style="{ left: `${extensionMenu.x}px`, top: `${extensionMenu.y}px` }" role="menu">
      <small>{{ extensionMenu.item.label }}</small>
      <button type="button" @click="chooseExtensionMenu('open')">Open</button>
      <button type="button" @click="chooseExtensionMenu('permissions')">Permissions…</button>
      <button type="button" class="remove" @click="chooseExtensionMenu('remove')">Remove from left bar</button>
    </div>

    <div class="rail-spacer" />

    <div class="rail-footer">
      <button
        v-if="active === 'chat'"
        type="button"
        :class="['mode-btn', { active: chatFilesOpen }]"
        data-tooltip="File Explorer"
        aria-label="File Explorer"
        :aria-pressed="chatFilesOpen"
        @pointerenter="showTooltip($event)"
        @pointerleave="hideTooltip"
        @click="$emit('toggle-chat-files')"
      >
        <span class="icon">
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
        </span>
        <span class="item-label">File Explorer</span>
      </button>

      <button
        type="button"
        :class="['mode-btn', { active: bookmarksOpen }]"
        data-tooltip="Bookmarks (⌘⇧B)"
        aria-label="Bookmarks"
        :aria-pressed="bookmarksOpen"
        @pointerenter="showTooltip($event)"
        @pointerleave="hideTooltip"
        @click="$emit('toggle-bookmarks')"
      >
        <span class="icon">
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          </svg>
        </span>
        <span class="item-label">Bookmarks</span>
      </button>

      <button
        type="button"
        class="mode-btn expand-toggle"
        :data-tooltip="expanded ? 'Collapse rail' : 'Expand rail'"
        :aria-label="expanded ? 'Collapse mode rail' : 'Expand mode rail'"
        :aria-expanded="expanded"
        @pointerenter="showTooltip($event)"
        @pointerleave="hideTooltip"
        @click="toggleExpanded"
      >
        <span class="icon expand-icon">
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <rect
              x="3"
              y="4"
              width="18"
              height="16"
              rx="4"
            />
            <path d="M9 4v16M13.5 10l2 2-2 2" />
          </svg>
        </span>
        <span class="item-label">{{ expanded ? 'Collapse' : 'Expand' }}</span>
      </button>
    </div>
  </nav>
</template>

<script setup lang="ts">
import DOMPurify from 'dompurify';
import { ipcRenderer } from 'electron';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { useDecisions } from '@pkg/composables/useDecisions';

import type { ComponentPublicInstance, CSSProperties } from 'vue';
import type { ModeRailTooltipRequest, ModeRailTooltipStyle } from '@pkg/shared/ModeRailTooltip';

const EXPANDED_STORAGE_KEY = 'sulla:mode-rail-expanded';

const { pending } = useDecisions();
const props = defineProps<{
  active?:        string;
  activeSubTab?:  string;
  activeTabKey?:  string;
  nativeContentActive?: boolean;
  bookmarksOpen?: boolean;
  chatFilesOpen?: boolean;
  railApps?:      RecipeRailApp[];
  extensions?:    ExtensionRailItem[];
}>();

const emit = defineEmits<{
  (e: 'set-mode', mode: string, subTab?: string): void;
  (e: 'toggle-bookmarks'): void;
  (e: 'toggle-chat-files'): void;
  (e: 'open-rail-app', slug: string): void;
  (e: 'open-extension', item: ExtensionRailItem): void;
  (e: 'extension-permissions', item: ExtensionRailItem): void;
  (e: 'remove-extension', item: ExtensionRailItem): void;
  (e: 'overlay-change', visible: boolean): void;
}>();

interface ExtensionRailItem { extensionId:string; id:string; label:string; icon?:string; iconDataUrl?:string; component:string; tooltip?:string }

interface RecipeRailApp {
  slug:    string;
  label:   string;
  icon:    string;
  level:   'ok' | 'warn' | 'bad' | 'unknown';
  summary: string;
}

interface ModeItem {
  mode:        string;
  label:       string;
  icon:        string;
  shortcut:    string;
  subTab?:     string;
  tooltip?:    string;
  groupStart?: boolean;
}

const rail = ref<HTMLElement>();
const itemList = ref<HTMLElement>();
const itemRefs = new Map<number, HTMLButtonElement>();
const expanded = ref(readExpandedPreference());
const indicatorTop = ref(0);
const indicatorHeight = ref(40);
const indicatorVisible = ref(false);
let resizeObserver: ResizeObserver | undefined;
let nativeTooltipRequestId: string | undefined;

const indicatorStyle = computed<CSSProperties>(() => ({
  height:    `${ indicatorHeight.value }px`,
  transform: `translateY(${ indicatorTop.value }px)`,
}));

const FALLBACK_EXTENSION_ICON = '<svg viewBox="0 0 24 24"><path d="M8 3v4M16 3v4M5 8h14v5a7 7 0 0 1-14 0z"/><path d="M12 20v2"/></svg>';
const SAFE_PLUGIN_ICON_DATA_URL = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const extensionMenu = ref<{x:number;y:number;item:ExtensionRailItem}>();
const safeExtensions = computed(() => (props.extensions ?? []).map(item => {
  const isPlugin = item.extensionId.startsWith('plugin:');
  return {
    ...item,
    tooltip: item.tooltip || item.label,
    icon: isPlugin ? '' : DOMPurify.sanitize(item.icon || FALLBACK_EXTENSION_ICON, { USE_PROFILES:{svg:true,svgFilters:false}, FORBID_TAGS:['script','style','foreignObject'], FORBID_ATTR:['style','href','xlink:href','src'] }),
    iconDataUrl: isPlugin && SAFE_PLUGIN_ICON_DATA_URL.test(item.iconDataUrl ?? '') ? item.iconDataUrl : undefined,
  };
}));
function openExtensionMenu(event:MouseEvent,item:ExtensionRailItem){ extensionMenu.value={x:event.clientX,y:event.clientY,item}; emit('overlay-change', true); }
function chooseExtensionMenu(action:'open'|'permissions'|'remove'){ const item=extensionMenu.value?.item;if(!item)return; extensionMenu.value=undefined; emit('overlay-change', false); if(action==='open') (emit as any)('open-extension',item); else if(action==='permissions') (emit as any)('extension-permissions',item); else (emit as any)('remove-extension',item); }

const safeRailApps = computed(() => (props.railApps ?? []).map(app => ({
  ...app,
  tooltip: app.summary ? `${ app.label } · ${ app.summary }` : app.label,
  icon: DOMPurify.sanitize(app.icon, {
    USE_PROFILES: { svg: true, svgFilters: false },
    FORBID_TAGS:  ['script', 'style', 'foreignObject', 'iframe', 'object', 'embed'],
    FORBID_ATTR:  ['style', 'href', 'xlink:href', 'src'],
  }),
})));

function readExpandedPreference(): boolean {
  try {
    return window.localStorage.getItem(EXPANDED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function setItemRef(element: Element | ComponentPublicInstance | null, idx: number): void {
  if (element instanceof HTMLButtonElement) {
    itemRefs.set(idx, element);
  } else {
    itemRefs.delete(idx);
  }
}

function isActive(item: ModeItem, idx: number): boolean {
  if (item.mode !== props.active) return false;
  if (item.subTab && props.activeSubTab) return item.subTab === props.activeSubTab;

  return items.findIndex(candidate => candidate.mode === props.active) === idx;
}

function updateIndicator(): void {
  const activeIdx = items.findIndex((item, idx) => isActive(item, idx));
  const activeButton = itemRefs.get(activeIdx);

  if (!activeButton || !itemList.value) {
    indicatorVisible.value = false;

    return;
  }

  indicatorTop.value = activeButton.offsetTop;
  indicatorHeight.value = activeButton.offsetHeight || 40;
  indicatorVisible.value = true;
}

function scheduleIndicatorUpdate(): void {
  nextTick(() => requestAnimationFrame(updateIndicator));
}

function toggleExpanded(): void {
  hideTooltip();
  expanded.value = !expanded.value;
  try {
    window.localStorage.setItem(EXPANDED_STORAGE_KEY, String(expanded.value));
  } catch {
    // A locked-down renderer can deny storage; expansion still works for this session.
  }
  scheduleIndicatorUpdate();
}

function showTooltip(event: PointerEvent): void {
  if (!props.nativeContentActive || expanded.value || event.pointerType === 'touch') return;
  const button = event.currentTarget;

  if (!(button instanceof HTMLButtonElement)) return;
  const text = button.dataset.noirTooltip || button.dataset.tooltip || button.getAttribute('aria-label') || '';

  if (!text) return;
  hideTooltip();

  const rect = button.getBoundingClientRect();
  const pseudo = getComputedStyle(button, '::after');
  const style: ModeRailTooltipStyle = {
    color:                 pseudo.color,
    backgroundColor:       pseudo.backgroundColor,
    borderColor:           pseudo.borderTopColor,
    borderRadius:          pseudo.borderTopLeftRadius,
    boxShadow:             pseudo.boxShadow,
    font:                  pseudo.font,
    letterSpacing:         pseudo.letterSpacing,
    padding:               pseudo.padding,
    transition:            pseudo.transition,
    transitionDelay:       pseudo.transitionDelay,
  };
  const dimensions = measureTooltip(text, pseudo, style);
  const requestId = crypto.randomUUID();
  const request: ModeRailTooltipRequest = {
    requestId,
    text,
    anchor: { x: rect.right + 10, centerY: rect.top + rect.height / 2 },
    ...dimensions,
    style,
  };

  nativeTooltipRequestId = requestId;
  ipcRenderer.send('mode-rail-tooltip:show', request);
}

function hideTooltip(): void {
  if (!nativeTooltipRequestId) return;
  ipcRenderer.send('mode-rail-tooltip:hide', nativeTooltipRequestId);
  nativeTooltipRequestId = undefined;
}

function measureTooltip(text: string, style: CSSStyleDeclaration, tooltipStyle: ModeRailTooltipStyle): Pick<ModeRailTooltipRequest, 'width' | 'height'> {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const fontSize = numericCssLength(style.fontSize, 11);
  const measuredText = context ? (context.font = tooltipStyle.font, context.measureText(text).width) : text.length * fontSize * 0.65;
  const letterSpacing = numericCssLength(style.letterSpacing, 0);
  const width = measuredText + Math.max(text.length - 1, 0) * letterSpacing
    + numericCssLength(style.paddingLeft, 10) + numericCssLength(style.paddingRight, 10)
    + numericCssLength(style.borderLeftWidth, 1) + numericCssLength(style.borderRightWidth, 1);
  const height = fontSize * 1.2 + numericCssLength(style.paddingTop, 5) + numericCssLength(style.paddingBottom, 5)
    + numericCssLength(style.borderTopWidth, 1) + numericCssLength(style.borderBottomWidth, 1);

  return { width: Math.ceil(width), height: Math.ceil(height) };
}

function numericCssLength(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? '');

  return Number.isFinite(parsed) ? parsed : fallback;
}

watch(() => [props.active, props.activeSubTab, props.activeTabKey, props.nativeContentActive, expanded.value], () => {
  hideTooltip();
  scheduleIndicatorUpdate();
}, { flush: 'post' });

onMounted(() => {
  scheduleIndicatorUpdate();
  window.addEventListener('resize', scheduleIndicatorUpdate);
  window.addEventListener('blur', hideTooltip);
  if (typeof ResizeObserver !== 'undefined' && rail.value) {
    resizeObserver = new ResizeObserver(scheduleIndicatorUpdate);
    resizeObserver.observe(rail.value);
  }
});

onBeforeUnmount(() => {
  hideTooltip();
  window.removeEventListener('resize', scheduleIndicatorUpdate);
  window.removeEventListener('blur', hideTooltip);
  resizeObserver?.disconnect();
});

const items: readonly ModeItem[] = Object.freeze([
  {
    mode: 'decide', label: 'Decide', shortcut: '⌘1', tooltip: 'Decide', icon: '<svg viewBox="0 0 24 24"><path d="M9 12l2 2 4-4"/><rect x="3" y="3" width="18" height="18" rx="4"/></svg>',
  },
  {
    mode: 'chat', label: 'Chat', shortcut: '⌘2', icon: '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
  },
  {
    mode: 'browser', label: 'Browser', shortcut: '⌘3', icon: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  },
  {
    mode: 'files', label: 'Files', shortcut: '⌘⇧F', icon: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M8 12h8M8 16h5"/></svg>',
  },
  {
    mode: 'routines', subTab: 'workflows', label: 'Workflows', shortcut: '⌘6', groupStart: true, icon: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-3.2-6.8"/><polyline points="21 3.5 21 9 15.5 9"/></svg>',
  },
  {
    mode: 'conversations', label: 'Conversations', shortcut: '⌘7', tooltip: 'Conversations · Secretary ⌘⇧S', icon: '<svg viewBox="0 0 24 24"><path d="M21 11.5a8.4 8.4 0 0 1-9 8.5 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z"/></svg>',
  },
  {
    mode: 'marketplace', subTab: 'browse', label: 'Abilities', shortcut: '⌘9', icon: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.5"/><path d="M11 5.5L7.5 10.5h3l-1 4 3.5-5h-3z"/></svg>',
  },
  {
    mode: 'vault', label: 'Password Vault', shortcut: '⌘0', groupStart: true, icon: '<svg viewBox="0 0 24 24"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  },
]);
</script>

<style scoped>
.mode-rail {
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  padding: 40px 0 10px;
  background: var(--accent-glow);
  border-right: 1px solid var(--accent-dim);
  backdrop-filter: blur(10px);
  flex-shrink: 0;
  gap: 4px;
  overflow-x: visible;
  overflow-y: auto;
  scrollbar-width: none;
}

.mode-rail::-webkit-scrollbar { display: none; }

.rail-items,
.rail-footer {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.active-indicator {
  display: none;
}

.mode-btn {
  position: relative;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 8px;
  color: var(--primary-color-text-override, var(--accent));
  background: transparent;
  cursor: pointer;
  transition: color .2s ease, background .2s ease;
}

.mode-btn:hover {
  color: var(--text-primary);
  background: var(--accent-dim);
}

.icon {
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: filter .2s ease, transform .15s ease;
}

.icon :deep(svg) {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.item-label,
.shortcut-hint {
  display: none;
}

.rail-divider {
  display: none;
}

.decision-badge {
  position: absolute;
  top: 0;
  right: 0;
  padding: 1px 5px;
  border-radius: 12px;
  color: var(--text-on-accent);
  background: var(--accent, var(--accent));
  box-shadow: 0 0 8px var(--accent, var(--accent));
  font-size: 10px;
}

.rail-spacer {
  flex: 1;
  min-height: 8px;
}

.mode-btn::after {
  content: attr(data-tooltip);
  position: absolute;
  left: calc(100% + 10px);
  top: 50%;
  padding: 5px 10px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  color: var(--text-primary);
  background: var(--bg-surface);
  box-shadow: 0 6px 22px color-mix(in srgb, var(--text-primary) 15%, transparent);
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: .08em;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  transform: translateY(-50%) translateX(-4px);
  transition: opacity .12s ease, transform .12s ease;
  z-index: 1000;
}

.mode-btn:hover::after {
  opacity: 1;
  transform: translateY(-50%) translateX(0);
}

.expand-toggle {
  display: none;
}

.mode-rail {
  box-sizing: border-box;
  width: 64px;
  padding: 12px 10px 10px;
  overflow: visible;
  color: var(--text-muted);
  transition: width var(--dur-move) var(--spring);
  z-index: 20;
}

.mode-rail.expanded {
  width: 212px;
}

.rail-items,
.rail-footer {
  position: relative;
}

.active-indicator {
  display: none;
}

.active-indicator.visible {
  opacity: 1;
}

.active-indicator::before {
  content: '';
  position: absolute;
  left: -10px;
  top: 50%;
  width: 3px;
  height: 22px;
  margin-top: -11px;
  border-radius: 0 3px 3px 0;
  background: var(--accent-hover);
  box-shadow: 0 0 10px var(--accent-hover);
}

.mode-btn {
  width: 100%;
  height: 40px;
  min-height: 40px;
  margin: 0;
  padding: 0 12px;
  justify-content: flex-start;
  gap: 0;
  overflow: visible;
  border-radius: 20px;
  color: var(--text-muted);
  white-space: nowrap;
  user-select: none;
  transition: color .16s cubic-bezier(.22, 1, .36, 1), background .16s cubic-bezier(.22, 1, .36, 1), transform var(--dur-move) var(--spring);
  z-index: 1;
}

.mode-btn:hover {
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.mode-btn:active {
  transform: scale(.92);
  transition-duration: .08s;
}

.mode-btn:focus-visible {
  outline: 2px solid var(--accent-hover);
  outline-offset: 2px;
}

/*
 * Active state keeps the same 44x40 .mode-btn box as every other item, so
 * its icon sits on the same axis. The accent square is a 34px pseudo-element
 * centred inside that box; the expanded rail fills the row instead.
 */
.mode-btn.active,
.mode-btn.active:hover {
  color: var(--text-on-accent);
  background: transparent;
}

.mode-btn.active::before {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 34px;
  height: 34px;
  transform: translate(-50%, -50%);
  border-radius: 7px;
  background: var(--accent);
  z-index: -1;
  pointer-events: none;
}

.mode-rail.expanded .mode-btn.active::before {
  width: 100%;
  height: 100%;
  border-radius: 20px;
}

/* Own stacking context so the -1 accent square sits above the rail background. */
.mode-btn.active {
  isolation: isolate;
}

.mode-btn:hover .icon {
  transform: none;
}

.mode-btn.active .icon {
  filter: none;
}

.recipe-app-btn.status-ok { color: var(--status-success); }
.recipe-app-btn.status-warn { color: var(--status-warning); }
.recipe-app-btn.status-bad { color: var(--status-error); }
.recipe-app-btn.status-bad .icon {
  animation: recipe-danger-pulse 2.4s ease-in-out infinite;
}

@keyframes recipe-danger-pulse {
  0%, 100% { filter: drop-shadow(0 0 3px color-mix(in srgb, var(--status-error) 35%, transparent)); }
  50% { filter: drop-shadow(0 0 10px color-mix(in srgb, var(--status-error) 75%, transparent)); }
}

.expanded .mode-btn {
  gap: 12px;
}

.mode-rail { background: var(--bg-surface-alt); border-right: 1px solid var(--border-default); }

.icon {
  width: 20px;
  height: 20px;
  flex: none;
}

.item-label {
  max-width: 0;
  display: inline;
  overflow: hidden;
  font-size: 13.5px;
  font-weight: 500;
  opacity: 0;
  filter: blur(6px);
  transform: translateX(-6px);
  transition: opacity .24s cubic-bezier(.22, 1, .36, 1), filter .24s cubic-bezier(.22, 1, .36, 1), transform var(--dur-move) var(--spring);
}

.expanded .item-label {
  max-width: 120px;
  opacity: 1;
  filter: blur(0);
  transform: none;
}

.shortcut-hint {
  margin-left: auto;
  color: var(--text-dim);
  font-family: var(--font-mono);
  font-size: 10.5px;
  opacity: 0;
  transition: opacity .2s ease;
}

.expanded .shortcut-hint {
  display: inline;
  opacity: 1;
}

.rail-divider {
  height: 1px;
  margin: 6px 8px;
  display: block;
  flex: none;
  background: var(--border-subtle);
}

.decision-badge {
  left: 25px;
  right: auto;
  top: 3px;
  min-width: 16px;
  height: 16px;
  display: grid;
  place-items: center;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--accent);
  box-shadow: 0 0 8px var(--accent), 0 0 0 2px var(--bg-surface-alt);
  font-weight: 650;
}

.decision-badge::after {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: var(--accent-hover);
  animation: decision-ping 2.2s cubic-bezier(.22, 1, .36, 1) infinite;
  z-index: -1;
}

@keyframes decision-ping {
  0% { transform: scale(1); opacity: .6; }
  70%, 100% { transform: scale(2.2); opacity: 0; }
}

.mode-btn::after {
  content: attr(data-noir-tooltip);
  left: 52px;
  padding: 6px 10px;
  border-radius: 8px;
  color: var(--text-primary);
  font-family: var(--font-mono);
  transform: translate(-4px, -50%) scale(.96);
  transition: opacity .14s cubic-bezier(.22, 1, .36, 1), transform .3s var(--dur-move) var(--spring);
}

.mode-rail:not(.expanded) .mode-btn:hover::after {
  transform: translate(0, -50%) scale(1);
  transition-delay: .25s;
}

.expanded .mode-btn::after {
  display: none;
}

.expand-toggle {
  display: flex;
}

.expand-icon {
  transition: transform var(--dur-move) var(--spring);
}

.expanded .expand-icon {
  transform: scaleX(-1);
}

@media (prefers-reduced-motion: reduce) {
  .mode-rail,
  .active-indicator,
  .mode-btn,
  .item-label,
  .shortcut-hint,
  .expand-icon {
    transition: none;
  }

  .item-label {
    filter: none;
  }

  .decision-badge::after {
    animation: none;
  }
}
</style>

<style scoped>
.extension-menu{position:fixed;z-index:10000;min-width:190px;padding:6px;background:var(--surface-2,var(--accent));border:1px solid var(--border,var(--accent-dim));border-radius:9px;box-shadow:0 14px 38px var(--bg-overlay)}.extension-menu small{display:block;padding:5px 9px;color:var(--text-muted,var(--accent))}.extension-menu button{display:block;width:100%;border:0;background:transparent;color:var(--text,var(--text-primary));text-align:left;padding:7px 9px;border-radius:6px}.extension-menu button:hover{background:var(--surface-3,var(--bg-hover))}.extension-menu .remove{color:var(--status-error,var(--status-error))}
</style>
