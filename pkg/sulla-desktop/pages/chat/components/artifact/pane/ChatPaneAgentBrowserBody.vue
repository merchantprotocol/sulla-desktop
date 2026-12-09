<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-agent-browser">
    <header v-if="session" class="cpane-agent-browser-toolbar">
      <span class="cpane-agent-browser-url" :title="session.url">{{ session.url }}</span>
      <span class="cpane-agent-browser-action" :title="session.lastAction">{{ session.lastAction }}</span>
    </header>
    <InlineBrowserControlStrip
      v-if="session && store && toastController"
      :session="session"
      :store="store"
      :toast-controller="toastController"
    />
    <ChatPaneNotice v-if="!session" tone="loading" message="Loading the browser session…" />
    <ChatPaneNotice v-else-if="session.status === 'closed'" message="This browser session is closed." />
    <ChatPaneNotice v-else-if="session.placement !== 'pane'" message="This browser has moved back into the chat." />
    <ChatPaneNotice v-else-if="session.status === 'error'" tone="error" :message="session.errorMessage || 'The page could not be loaded.'" />
    <div v-else class="cpane-agent-browser-stage" :class="{ 'cpane-agent-browser-stage--loading': session.status === 'loading' }">
      <InlineBrowserView :session-id="session.sessionId" />
      <span v-if="session.status === 'loading'" class="cpane-agent-browser-loading" role="status">Loading page…</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { inject, watch } from 'vue';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { ChatPaneBodyMeta } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import { INLINE_BROWSER_SESSION_STORE_KEY } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import { CHAT_ACTION_TOAST_KEY } from '@pkg/pages/chat/services/browser/ChatActionToastController';

import ChatPaneNotice from './ChatPaneNotice.vue';
import InlineBrowserView from '../../browser/InlineBrowserView.vue';
import InlineBrowserControlStrip from '../../browser/InlineBrowserControlStrip.vue';

const props = defineProps<{ session: InlineBrowserSessionSnapshot | null }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta] }>();
const store = inject(INLINE_BROWSER_SESSION_STORE_KEY, null);
const toastController = inject(CHAT_ACTION_TOAST_KEY, undefined);

watch(() => props.session, session => {
  emit('meta', session ? {
    name: session.title || 'Agent browser',
    location: session.url,
    address: session.url,
    updatedAt: new Date(session.lastActionAt).toISOString(),
    icon: 'browser',
    canOpenInTab: session.status !== 'closed',
  } : { name: 'Agent browser', location: 'Loading browser session…', icon: 'browser', canOpenInTab: false });
}, { immediate: true });
</script>

<style scoped>
.cpane-agent-browser { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-agent-browser-toolbar { display: flex; align-items: center; gap: 8px; min-height: 42px; padding: 6px 12px; border-bottom: 1px solid var(--border-default); color: var(--text-secondary); }
.cpane-agent-browser-url { flex: 1 1 auto; min-width: 0; overflow: hidden; color: var(--text-primary); font: 12px var(--font-mono, ui-monospace, monospace); text-overflow: ellipsis; white-space: nowrap; }
.cpane-agent-browser-action { flex: 0 1 180px; min-width: 0; overflow: hidden; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.cpane-agent-browser-stage { position: relative; display: flex; flex: 1; min-height: 240px; overflow: hidden; }
.cpane-agent-browser-stage :deep(.inline-browser-view) { flex: 1; }
.cpane-agent-browser-stage--loading { background: var(--bg-page); }
.cpane-agent-browser-loading { position: absolute; top: 12px; left: 12px; padding: 3px 8px; border-radius: 99px; background: var(--bg-surface); color: var(--text-secondary); font-size: 11px; }
@media (max-width: 700px) { .cpane-agent-browser-action { display: none; } .cpane-agent-browser-toolbar { flex-wrap: wrap; } }
</style>
