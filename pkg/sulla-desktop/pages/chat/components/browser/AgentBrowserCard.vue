<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section
    v-if="isSummaryRow"
    class="browser-summary ab-row"
    :data-kind="summaryKind"
    :aria-label="summaryLabel"
  >
    <span class="browser-globe" aria-hidden="true"><svg class="browser-icon" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11"/></svg></span>
    <b :title="presenter.site(session)">{{ presenter.site(session) }}</b>
    <span class="browser-last" :class="{ 'browser-closed': session.status === 'closed' }">{{ summaryText }}</span>
    <span class="browser-grow" />
    <time v-if="session.status !== 'closed'" :datetime="new Date(session.lastActionAt).toISOString()">{{ presenter.time(session.lastActionAt) }}</time>
    <button
      v-if="session.placement === 'pane'"
      class="browser-action"
      type="button"
      @click="setPlacement('chat')"
    >Back in chat</button>
    <button
      v-else-if="session.placement === 'tab'"
      class="browser-action"
      type="button"
      @click="setPlacement('chat')"
    >Back in chat</button>
    <button
      v-else-if="session.status !== 'closed'"
      class="browser-action"
      type="button"
      :aria-expanded="expanded"
      @click="$emit('toggle')"
    >{{ expanded ? 'Collapse' : 'Expand' }}</button>
    <button
      v-if="session.status !== 'closed'"
      class="browser-close"
      type="button"
      aria-label="Close browser"
      title="Close browser"
      @click="close"
    >×</button>
  </section>

  <section
    v-else
    class="agent-browser-card"
    :data-state="visualState"
    :aria-label="`Agent browser · ${presenter.site(session)}`"
  >
    <div class="browser-toolbar">
    <span class="browser-globe" aria-hidden="true"><svg class="browser-icon" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5.5"/><path d="M2.5 8h11M8 2.5c2 2 2 9 0 11M8 2.5c-2 2-2 9 0 11"/></svg></span>
      <span class="browser-site" :title="presenter.site(session)">{{ presenter.site(session) }}</span>
      <div class="browser-url" :title="session.url" aria-label="Current address, read only">
        <svg class="browser-lock-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>
        <b>{{ address.host }}</b>
        <span>{{ address.path }}</span>
      </div>
      <div class="browser-activity" aria-live="polite">
        <span class="browser-who" aria-hidden="true">{{ presenter.agentInitial(session) }}</span>
        <i aria-hidden="true" />
        <em>{{ presenter.activity(session) }}</em>
      </div>
      <span class="browser-grow" />
      <button
        v-if="presenter.controlAction(session) === 'take_control' && session.status === 'acting'"
        class="browser-icon-action"
        type="button"
        title="Take control"
        aria-label="Take control"
        @click="takeControl"
      ><svg class="browser-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M5.5 8V3.5a1 1 0 0 1 2 0v4M7.5 7V2.8a1 1 0 0 1 2 0v4.7M9.5 7.5V3.8a1 1 0 0 1 2 0v5.7a4 4 0 0 1-4 4H7a4 4 0 0 1-3.3-1.7l-1.4-2.2a1 1 0 0 1 1.6-1.2L5.5 10"/></svg></button>
      <button
        v-if="session.placement === 'chat'"
        class="browser-action"
        type="button"
        title="Show in side pane"
        @click="setPlacement('pane')"
      ><svg class="browser-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/><path d="M9.5 3v10"/></svg><span>Side pane</span></button>
      <button
        v-if="session.placement === 'chat'"
        class="browser-action"
        type="button"
        title="Open in tab"
        @click="openInTab"
      ><svg class="browser-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M9 2.5h4.5V7M13.5 2.5 8 8M6.5 3.5h-4v10h10v-4"/></svg><span>Open in tab</span></button>
      <button
        class="browser-icon-action"
        type="button"
        :aria-label="expanded ? 'Collapse browser card' : 'Expand browser card'"
        :title="expanded ? 'Collapse browser card' : 'Expand browser card'"
        @click="$emit('toggle')"
      >{{ expanded ? '−' : '+' }}</button>
      <button class="browser-close" type="button" aria-label="Close browser" title="Close browser" @click="close">×</button>
      <div v-if="session.status === 'loading'" class="browser-progress" aria-hidden="true" />
    </div>

    <div v-if="session.status === 'needs_you' || session.status === 'human_control'" class="browser-strip" :class="`browser-strip-${visualState}`">
      <p>
        <b v-if="session.status === 'human_control'">You're in control.</b>
        <b v-else>Needs you:</b>
        {{ presenter.attention(session) }}
      </p>
      <button
        v-if="presenter.controlAction(session) === 'hand_back'"
        class="browser-primary-action"
        type="button"
        @click="handBack"
      >Hand back to agent</button>
      <button
        v-else
        class="browser-primary-action"
        type="button"
        @click="takeControl"
      >Take over</button>
    </div>

    <div class="browser-stage" :class="{ 'browser-stage-loading': session.status === 'loading' }">
      <InlineBrowserView v-if="showLivePage" :session-id="session.sessionId" />
      <div v-if="session.status === 'loading'" class="browser-skeleton" aria-hidden="true">
        <i style="width: 28%" /><i class="browser-skeleton-title" style="width: 46%" />
        <i style="width: 62%" /><i style="width: 90%" /><i style="width: 90%" /><i style="width: 74%" />
      </div>
      <div v-if="session.status === 'error'" class="browser-error" role="alert">
        <svg class="browser-warn-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5 14 13H2zM8 6.5v3M8 11.2v.1"/></svg>
        <h4>The page didn't load</h4>
        <p>{{ presenter.attention(session) }}</p>
        <button class="browser-action" type="button" @click="takeControl">Take over</button>
      </div>
      <div v-if="session.status === 'acting'" class="browser-takeover-hint" aria-hidden="true">Click into the page to take control · Sulla waits</div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import InlineBrowserView from './InlineBrowserView.vue';
import { InlineBrowserCardPresenter } from '../../services/browser/InlineBrowserCardPresenter';
import type { InlineBrowserSessionStore } from '../../services/browser/InlineBrowserSessionStore';
import type { ChatActionToastController } from '../../services/browser/ChatActionToastController';

const props = defineProps<{
  session: InlineBrowserSessionSnapshot;
  expanded: boolean;
  store: InlineBrowserSessionStore;
  toastController: ChatActionToastController;
}>();
defineEmits<{ toggle: [] }>();

const presenter = new InlineBrowserCardPresenter();
const visualState = computed(() => presenter.state(props.session.status));
const address = computed(() => presenter.address(props.session));
const showLivePage = computed(() => props.expanded && props.session.placement === 'chat' &&
  props.session.status !== 'closed' && props.session.status !== 'loading' && props.session.status !== 'error');
const isSummaryRow = computed(() => !props.expanded || props.session.placement !== 'chat' || props.session.status === 'closed');
const summaryKind = computed(() => props.session.status === 'closed' ? 'closed' : props.session.placement);
const summaryLabel = computed(() => props.session.status === 'closed'
  ? `Closed browser at ${presenter.site(props.session)}`
  : props.session.placement === 'pane' ? 'Browser showing in the side pane' : 'Browser opened in a tab');
const summaryText = computed(() => {
  if (props.session.status === 'closed') return 'You closed this browser';
  if (props.session.placement === 'pane') return 'Showing in the side pane';
  if (props.session.placement === 'tab') return 'Opened in a browser tab';
  return props.session.lastAction || presenter.activity(props.session);
});

async function takeControl(): Promise<void> {
  await runAction(() => props.store.takeControl(props.session.sessionId), 'Could not take control of the browser.');
}

async function handBack(): Promise<void> {
  await runAction(() => props.store.handBack(props.session.sessionId), 'Could not hand the browser back to Sulla.');
}

async function close(): Promise<void> {
  await runAction(() => props.store.close(props.session.sessionId), 'Could not close the browser.');
}

async function setPlacement(placement: 'chat' | 'pane'): Promise<void> {
  await runAction(() => props.store.setPlacement(props.session.sessionId, placement), 'Could not move the browser.');
}

async function openInTab(): Promise<void> {
  const result = await runAction(() => props.store.openInTab(props.session.sessionId), 'Could not open the browser in a tab.');
  if (result) props.toastController.show('Opened in a browser tab. Sulla keeps working there; this card links to it.');
}

async function runAction<T>(action: () => Promise<T>, failureMessage: string): Promise<T | undefined> {
  try {
    return await action();
  } catch {
    props.toastController.show(failureMessage);
    return undefined;
  }
}
</script>

<style scoped>
.agent-browser-card, .browser-summary {
  --ab-bg: #fff;
  --ab-soft: #f3f6f9;
  --ab-line: #dfe6ee;
  --ab-line2: #c9d4df;
  --ab-text: #1c2630;
  --ab-text2: #55626f;
  --ab-text3: #8593a1;
  --ab-ac: #2b7694;
  --ab-ac-dark: #235f78;
  --ab-warn: #a8660a;
  --ab-warn-fill: #f0a020;
  --ab-bad: #b3362b;
  --ab-round: ui-rounded, "SF Pro Rounded", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: var(--ab-text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  box-sizing: border-box;
}

.agent-browser-card {
  container-type: inline-size;
  position: relative;
  margin-top: 10px;
  overflow: hidden;
  border: 1px solid var(--ab-line);
  border-radius: 12px;
  background: var(--ab-bg);
  transition: border-color .24s cubic-bezier(.22, 1, .36, 1), box-shadow .24s cubic-bezier(.22, 1, .36, 1);
}
.agent-browser-card[data-state="needs"] { border-color: color-mix(in oklab, var(--ab-warn-fill) 70%, var(--ab-bg)); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ab-warn-fill) 14%, transparent); }
.agent-browser-card[data-state="control"] { border-color: color-mix(in oklab, var(--ab-ac) 55%, var(--ab-bg)); box-shadow: 0 0 0 3px color-mix(in oklab, var(--ab-ac) 14%, transparent); }
.browser-toolbar { position: relative; display: flex; align-items: center; gap: 6px; min-width: 0; height: 40px; padding: 0 6px 0 8px; color: var(--ab-text2); }
.browser-icon, .browser-lock-icon, .browser-warn-icon { width: 16px; height: 16px; flex: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.browser-globe { display: inline-flex; align-items: center; color: var(--ab-text2); }
.browser-site { flex: 0 1 auto; min-width: 48px; overflow: hidden; color: var(--ab-text); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.browser-url { display: flex; align-items: center; gap: 6px; height: 28px; min-width: 76px; max-width: 440px; padding: 0 8px; overflow: hidden; border-radius: 7px; background: var(--ab-soft); color: var(--ab-text3); font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; user-select: all; }
.browser-lock-icon { width: 12px; height: 12px; }
.browser-url b { min-width: 0; overflow: hidden; color: var(--ab-text); font-weight: 400; text-overflow: ellipsis; white-space: nowrap; }
.browser-url span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browser-activity { display: flex; align-items: center; gap: 7px; min-width: 0; padding: 0 4px; color: var(--ab-text2); font-size: 12.5px; white-space: nowrap; }
.browser-who { display: inline-grid; width: 18px; height: 18px; flex: none; place-items: center; border-radius: 50%; background: var(--ab-ac); color: #fff; font: 600 10px/1 var(--ab-round); }
.browser-activity i { width: 6px; height: 6px; flex: none; border-radius: 50%; background: var(--ab-ac); animation: browser-breathe 1.9s ease-in-out infinite; }
.browser-activity em { min-width: 0; overflow: hidden; color: var(--ab-text); font-style: normal; font-weight: 500; text-overflow: ellipsis; }
.agent-browser-card[data-state="idle"] .browser-activity i, .agent-browser-card[data-state="control"] .browser-activity i, .agent-browser-card[data-state="error"] .browser-activity i, .agent-browser-card[data-state="closed"] .browser-activity i { animation: none; background: var(--ab-text3); }
.agent-browser-card[data-state="needs"] .browser-activity i { animation: none; background: var(--ab-warn-fill); }
.agent-browser-card[data-state="needs"] .browser-activity em { color: var(--ab-warn); }
.agent-browser-card[data-state="error"] .browser-activity i { background: var(--ab-bad); }
.agent-browser-card[data-state="error"] .browser-activity em { color: var(--ab-bad); }
.browser-grow { flex: 1; min-width: 8px; }
.browser-action, .browser-icon-action, .browser-close, .browser-primary-action { display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 5px; min-height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; color: var(--ab-text2); cursor: pointer; font: inherit; font-size: 12px; white-space: nowrap; }
.browser-action:hover, .browser-icon-action:hover, .browser-close:hover { background: var(--ab-soft); color: var(--ab-text); }
.browser-icon-action { width: 28px; padding: 0; font-size: 18px; }
.browser-close { width: 28px; padding: 0; font-size: 21px; line-height: 1; }
.browser-action:focus-visible, .browser-icon-action:focus-visible, .browser-close:focus-visible, .browser-primary-action:focus-visible { outline: 0; box-shadow: 0 0 0 3px color-mix(in oklab, var(--ab-ac) 28%, transparent); }
.browser-progress { position: absolute; right: 0; bottom: -1px; left: 0; height: 2px; overflow: hidden; }
.browser-progress::before { position: absolute; inset: 0; width: 40%; border-radius: 2px; background: var(--ab-ac); content: ""; animation: browser-progress 1.2s ease-in-out infinite; }
.browser-strip { display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 14px; border-top: 1px solid var(--ab-line); font-size: 13px; }
.browser-strip p { flex: 1; min-width: 0; margin: 0; color: var(--ab-text2); }
.browser-strip p b { margin-right: 4px; color: var(--ab-text); font-weight: 500; }
.browser-strip-needs { background: color-mix(in srgb, var(--ab-warn-fill) 10%, var(--ab-bg)); }
.browser-strip-control { background: color-mix(in oklab, var(--ab-ac) 7%, var(--ab-bg)); }
.browser-primary-action { min-height: 30px; padding: 0 12px; background: var(--ab-ac); color: #fff; font-weight: 500; }
.browser-primary-action:hover { background: var(--ab-ac-dark); }
.browser-stage { position: relative; height: 360px; overflow: hidden; border-top: 1px solid var(--ab-line); background: var(--ab-bg); }
.browser-stage > :deep(.inline-browser-view) { position: absolute; inset: 0; }
.browser-skeleton, .browser-error { position: absolute; inset: 0; background: var(--ab-bg); }
.browser-skeleton { padding: 28px 32px; pointer-events: none; }
.browser-skeleton i { display: block; height: 12px; margin: 0 0 14px; border-radius: 6px; background: linear-gradient(90deg, var(--ab-soft) 0 40%, #eef3f8 50%, var(--ab-soft) 60% 100%); background-size: 300% 100%; animation: browser-skeleton 1.4s linear infinite; }
.browser-skeleton i.browser-skeleton-title { height: 20px; }
.browser-error { z-index: 1; display: grid; align-content: center; justify-items: center; padding: 24px; text-align: center; }
.browser-warn-icon { width: 22px; height: 22px; color: var(--ab-bad); }
.browser-error h4 { margin: 10px 0 4px; font-size: 15px; font-weight: 600; }
.browser-error p { max-width: 380px; margin: 0 0 14px; color: var(--ab-text2); font-size: 13px; }
.browser-takeover-hint { position: absolute; z-index: 2; right: 12px; bottom: 12px; padding: 6px 12px; border-radius: 999px; background: #fff; box-shadow: 0 1px 2px rgba(20,26,44,.08), 0 4px 12px rgba(20,26,44,.06); color: var(--ab-text2); font-size: 12px; pointer-events: none; }

.browser-summary { display: flex; align-items: center; gap: 10px; min-width: 0; height: 40px; margin-top: 10px; padding: 0 6px 0 12px; border: 1px solid var(--ab-line); border-radius: 12px; color: var(--ab-text2); font-size: 13px; }
.browser-summary[data-kind="pane"], .browser-summary[data-kind="tab"] { border-style: dashed; background: var(--ab-soft); }
.browser-summary b { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--ab-text); font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; text-overflow: ellipsis; white-space: nowrap; }
.browser-last { flex: 0 3 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.browser-last::before { margin-right: 8px; color: var(--ab-text3); content: "·"; }
.browser-closed { color: #237a47; }
.browser-summary time { flex: none; color: var(--ab-text3); font-size: 12px; font-variant-numeric: tabular-nums; }
.browser-summary .browser-grow { flex: 1; }
.browser-summary .browser-action { flex: none; }
@keyframes browser-breathe { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
@keyframes browser-progress { from { transform: translateX(-100%); } to { transform: translateX(260%); } }
@keyframes browser-skeleton { from { background-position: 100% 0; } to { background-position: 0 0; } }
@container (max-width: 720px) {
  .browser-url { max-width: none; }
  .browser-action span, .browser-who { display: none; }
  .browser-action { padding: 0; }
  .browser-site { display: none; }
}
@container (max-width: 520px) {
  .browser-url { display: none; }
  .browser-activity em { max-width: 120px; }
  .browser-stage { height: 300px; }
  .browser-summary { gap: 6px; padding-inline: 8px; }
}
@media (prefers-reduced-motion: reduce) {
  .browser-activity i, .browser-progress::before, .browser-skeleton i { animation: none; }
}
</style>
