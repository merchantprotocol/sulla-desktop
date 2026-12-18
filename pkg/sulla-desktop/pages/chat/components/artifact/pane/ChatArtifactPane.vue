<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Chat artifact pane (mockup revision 2): the chat column, a resizable divider
  and one large pane showing a single item. Mount it around the chat:

    <ChatArtifactPane :thread-id="backendThreadId">
      <template #chat>…transcript and composer…</template>
    </ChatArtifactPane>

  Each chat (backend thread id) keeps its own split, item and closed state.
-->
<template>
  <div
    class="cpane"
    :class="{ 'cpane--open': isOpen, 'cpane--full': isOpen && state.fullWidth, 'cpane--drawer-open': drawerOpen }"
    :style="{ '--cpane-split': paneServices.split.cssBasis(state.ratio, lead) }"
  >
    <div ref="body" class="cpane-body">
      <div class="cpane-chat"><slot name="chat" /></div>
      <ChatPaneDivider
        v-if="isOpen && !state.fullWidth"
        :ratio="state.ratio"
        :container="body"
        :geometry="paneServices.split"
        @resize="controller?.setRatio($event)"
        @nudge="controller?.nudgeRatio($event)"
      />
      <main v-if="isOpen && item" ref="main" class="cpane-main" :aria-label="'Showing ' + header.name">
        <ChatPaneHeader
          ref="headerRef"
          :icon="header.icon"
          :name="header.name"
          :location="header.location"
          :updated-label="updatedLabel"
          :can-open-in-tab="header.canOpenInTab"
          :back-label="item?.kind === 'inline-browser' ? 'Back in chat' : 'Back to chat'"
          :close-label="item?.kind === 'inline-browser' ? 'Close browser' : 'Close pane'"
          :full-width="state.fullWidth"
          @back="onBack"
          @close="item?.kind === 'inline-browser' ? closeBrowser() : close()"
          @full-width="controller?.toggleFullWidth()"
          @open-in-tab="openInTab"
        />
        <div class="cpane-content">
          <ChatPaneFileBody
            v-if="item.kind === 'file'"
            :key="itemKey"
            :file-id="item.fileId"
            :services="paneServices"
            @meta="onMeta"
            @active-file="onActiveFile"
            @open-in-tab="openInTab"
          />
          <ChatPaneWebBody
            v-else-if="item.kind === 'url'"
            :key="itemKey"
            :url="item.url"
            :title="item.title"
            :services="paneServices"
            @meta="onMeta"
            @open-in-tab="openInTab"
          />
          <ChatPaneArtifactBody
            v-else-if="item.kind === 'artifact'"
            :key="itemKey"
            :thread-id="threadId"
            :artifact-id="item.artifactId"
            :title="item.title"
            :services="paneServices"
            @meta="onMeta"
          />
          <ChatPaneAgentBrowserBody
            v-else
            :key="itemKey"
            :session="browserSession"
            @meta="onMeta"
          />
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, shallowRef, watch } from 'vue';

import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';
import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { ChatPaneBodyMeta, ChatPaneIconName } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import type { ChatPaneController, ChatPaneShowOutcome, ChatPaneViewState } from '@pkg/pages/chat/services/pane/ChatPaneController';
import { CHAT_PANE_CONTROLLER_KEY } from '@pkg/pages/chat/services/pane/ChatPaneInjection';
import { ChatPaneRendererServices } from '@pkg/pages/chat/services/pane/ChatPaneRendererServices';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';
import type { ChatPaneShowListener } from '@pkg/pages/chat/services/pane/ChatPaneShowListener';
import { ChatPaneStateStore } from '@pkg/pages/chat/services/pane/ChatPaneStateStore';
import { INLINE_BROWSER_SESSION_STORE_KEY } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import { InlineBrowserPanePlacementCoordinator } from '@pkg/pages/chat/services/InlineBrowserPanePlacementCoordinator';
import { CHAT_ACTION_TOAST_KEY } from '@pkg/pages/chat/services/browser/ChatActionToastController';

import ChatPaneArtifactBody from './ChatPaneArtifactBody.vue';
import ChatPaneDivider from './ChatPaneDivider.vue';
import ChatPaneFileBody from './ChatPaneFileBody.vue';
import ChatPaneHeader from './ChatPaneHeader.vue';
import ChatPaneWebBody from './ChatPaneWebBody.vue';
import ChatPaneAgentBrowserBody from './ChatPaneAgentBrowserBody.vue';

const props = defineProps<{ threadId: string; services?: ChatPaneServices; drawerOpen?: boolean }>();
const emit = defineEmits<{
  /** The user closed the pane; restore focus to the chip for `item` (mockup behaviour). */
  closed: [item: ChatPaneItem | null];
  shown: [outcome: ChatPaneShowOutcome, event: ChatPaneShowEvent];
}>();

const paneServices = props.services ?? new ChatPaneRendererServices().create();
const inlineBrowserSessions = inject(INLINE_BROWSER_SESSION_STORE_KEY, null);
const toast = inject(CHAT_ACTION_TOAST_KEY, undefined);
const browserPlacementCoordinator = new InlineBrowserPanePlacementCoordinator();
const controller = shallowRef<ChatPaneController | null>(null);
const state = shallowRef<ChatPaneViewState>({ ...ChatPaneStateStore.defaults(), threadId: '', fullWidth: false, showCount: 0 });
const body = ref<HTMLElement | null>(null);
const main = ref<HTMLElement | null>(null);
const headerRef = ref<InstanceType<typeof ChatPaneHeader> | null>(null);
const meta = reactive<{ fileId: string; name: string; location: string; updatedAt: string | null; icon: ChatPaneIconName; canOpenInTab: boolean; address: string }>({ fileId: '', name: '', location: '', updatedAt: null, icon: 'document', canOpenInTab: false, address: '' });
// The rail-sized left offset the mockup's split includes (see ChatPaneSplitGeometry).
const lead = ref(0);
let leadObserver: ResizeObserver | null = null;
let listener: ChatPaneShowListener | null = null;
let unsubscribe: () => void = () => undefined;

const item = computed(() => state.value.item);
const browserSession = computed<InlineBrowserSessionSnapshot | null>(() => {
  if (item.value?.kind !== 'inline-browser' || !inlineBrowserSessions) return null;
  return inlineBrowserSessions.forThread(props.threadId).find(session => session.sessionId === item.value?.sessionId) ?? null;
});
const isOpen = computed(() => state.value.open && !!state.value.item);
const itemKey = computed(() => (item.value ? `${ paneServices.identity.key(item.value) }#${ state.value.showCount }` : ''));
const updatedLabel = computed(() => paneServices.clock.label(meta.updatedAt ?? state.value.shownAt));
const header = computed(() => ({
  name:         meta.name || fallbackName(item.value),
  location:     meta.location || fallbackLocation(item.value),
  icon:         meta.icon,
  canOpenInTab: meta.canOpenInTab || (item.value?.kind === 'inline-browser' && browserSession.value !== null && browserSession.value.status !== 'closed'),
}));

function fallbackName(value: ChatPaneItem | null): string {
  if (!value) return '';
  if (value.kind === 'file') return value.name;
  if (value.kind === 'url') return value.title || paneServices.address.display(value.url);
  if (value.kind === 'inline-browser') return value.title || browserSession.value?.title || 'Agent browser';
  return value.title || 'Artifact';
}
function fallbackLocation(value: ChatPaneItem | null): string {
  if (!value) return '';
  if (value.kind === 'file') return value.path;
  if (value.kind === 'url') return paneServices.address.display(value.url);
  if (value.kind === 'inline-browser') return browserSession.value?.url || 'Agent browser';
  return 'Chat artifact';
}
function resetMeta(value: ChatPaneItem | null): void {
  const isBrowser = value?.kind === 'inline-browser';
  Object.assign(meta, {
    fileId: '', name: '', location: '', updatedAt: null,
    icon: value?.kind === 'url' || isBrowser ? 'browser' : 'document',
    canOpenInTab: false,
    address: value?.kind === 'url' ? value.url : isBrowser ? browserSession.value?.url ?? '' : '',
  });
}
function onMeta(next: ChatPaneBodyMeta): void {
  Object.assign(meta, Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)));
}
function onActiveFile(fileId: string): void {
  meta.fileId = fileId;
}

function bind(threadId: string): void {
  listener?.stop();
  unsubscribe();
  listener = null;
  if (!threadId) {
    controller.value = null;
    state.value = { ...ChatPaneStateStore.defaults(), threadId: '', fullWidth: false, showCount: 0 };
    return;
  }
  const next = paneServices.createController(threadId);
  controller.value = next;
  state.value = next.snapshot();
  resetMeta(state.value.item);
  unsubscribe = next.subscribe(snapshot => {
    const itemChanged = snapshot.showCount !== state.value.showCount || !paneServices.identity.same(snapshot.item, state.value.item);
    state.value = snapshot;
    if (itemChanged) resetMeta(snapshot.item);
  });
  listener = paneServices.createListener(next, (outcome, event) => emit('shown', outcome, event));
  listener.start();
  reconcileBrowserPlacements();
}

function reconcileBrowserPlacements(): void {
  const activeController = controller.value;
  const threadId = props.threadId;
  if (!activeController || !threadId) return;
  for (const session of inlineBrowserSessions?.forThread(threadId) ?? []) {
    const current = activeController.snapshot();
    const action = browserPlacementCoordinator.observe(session, current.item, current.userClosed, threadId);
    if (action?.kind === 'show') activeController.apply(action.event);
    else if (action?.kind === 'close') activeController.close();
  }
}

function close(): void {
  const shown = state.value.item;
  controller.value?.close();
  emit('closed', shown);
}

function onBack(): void {
  if (item.value?.kind === 'inline-browser') void backInChat();
  else close();
}

async function backInChat(): Promise<void> {
  const session = browserSession.value;
  if (!session || !inlineBrowserSessions) { close(); return; }
  try {
    await inlineBrowserSessions.setPlacement(session.sessionId, 'chat');
    controller.value?.close();
  } catch {
    toast?.show('Could not move the browser back into chat.');
  }
}

async function closeBrowser(): Promise<void> {
  const session = browserSession.value;
  if (!session || !inlineBrowserSessions) return;
  try {
    await inlineBrowserSessions.close(session.sessionId);
    controller.value?.close();
  } catch {
    toast?.show('Could not close the browser.');
  }
}

async function openInTab(): Promise<void> {
  const value = item.value;
  if (!value) return;
  if (value.kind === 'inline-browser') {
    const session = browserSession.value;
    if (!session || !inlineBrowserSessions) return;
    try {
      await inlineBrowserSessions.openInTab(session.sessionId);
      toast?.show('Opened this page in a new tab. The agent keeps working here.');
    } catch {
      toast?.show('Could not open the browser in a tab.');
    }
    return;
  }
  if (value.kind === 'file') await paneServices.tabs.openFile(meta.fileId || value.fileId);
  else if (value.kind === 'url') await paneServices.tabs.openUrl(meta.address || value.url);
  else {
    const loaded = await paneServices.artifacts.load(props.threadId, value.artifactId);
    if (loaded.status === 'ready' && loaded.record.filesFileId) await paneServices.tabs.openFile(loaded.record.filesFileId);
  }
}

watch(() => props.threadId, () => { browserPlacementCoordinator.reset(); }, { flush: 'sync' });
watch(() => inlineBrowserSessions?.forThread(props.threadId) ?? [], reconcileBrowserPlacements, { immediate: true });

/** Chip clicks (S3) call this with origin 'user'; it also focuses Open in tab like the mockup. */
async function show(event: ChatPaneShowEvent): Promise<ChatPaneShowOutcome> {
  const outcome = controller.value?.apply(event) ?? 'other-thread';
  if (event.origin === 'user' && (outcome === 'shown' || outcome === 'unchanged')) {
    await nextTick();
    if (main.value) main.value.scrollTop = 0;
    headerRef.value?.focusOpenInTab();
  }
  return outcome;
}

watch(() => props.threadId, bind, { immediate: true });
watch(() => state.value.showCount, async() => {
  await nextTick();
  if (main.value) main.value.scrollTop = 0;
});
function measureLead(): void {
  if (body.value) lead.value = paneServices.split.lead(body.value.getBoundingClientRect().left);
}
onMounted(() => {
  measureLead();
  if (typeof ResizeObserver !== 'undefined' && body.value) {
    leadObserver = new ResizeObserver(measureLead);
    leadObserver.observe(body.value);
  }
  window.addEventListener('resize', measureLead);
});
onBeforeUnmount(() => {
  leadObserver?.disconnect();
  window.removeEventListener('resize', measureLead);
  listener?.stop();
  unsubscribe();
});

provide(CHAT_PANE_CONTROLLER_KEY, { show, controller });
defineExpose({ show, controller });
</script>

<style scoped>
.cpane { container: cpane / inline-size; display: flex; flex: 1; flex-direction: column; min-width: 0; min-height: 0; height: 100%; }
.cpane-body { position: relative; display: flex; flex: 1; min-width: 0; min-height: 0; }
.cpane-chat { display: flex; flex: 1 1 auto; flex-direction: column; min-width: 0; min-height: 0; }
.cpane--open .cpane-chat { flex: 0 0 var(--cpane-split, 30%); }
.cpane--full .cpane-chat { display: none; }
.cpane-main { position: relative; display: flex; flex: 1; flex-direction: column; min-width: 0; overflow: auto; background: var(--bg-page); color: var(--text-primary); font: 15px/1.5 var(--font-body, var(--font-sans)); }
.cpane--open.cpane--drawer-open:not(.cpane--full) .cpane-chat { flex: 0 0 max(320px, var(--cpane-split, 30%)); min-width: 320px; }
.cpane--open.cpane--drawer-open:not(.cpane--full) .cpane-main { min-width: 200px; }
.cpane-content { display: flex; flex: 1 0 auto; flex-direction: column; }
@container cpane (max-width: 1040px) {
  .cpane--open:not(.cpane--drawer-open) .cpane-chat { display: none; }
  .cpane--open.cpane--drawer-open:not(.cpane--full) .cpane-chat { display: flex; }
  .cpane--open:not(.cpane--drawer-open) .cpane-body > :deep(.cpane-grip) { display: none; }
}
@container cpane (max-width: 520px) {
  .cpane--open.cpane--drawer-open:not(.cpane--full) .cpane-chat { flex-basis: 320px; }
  .cpane--open.cpane--drawer-open:not(.cpane--full) .cpane-main { flex-basis: 200px; }
}
</style>
