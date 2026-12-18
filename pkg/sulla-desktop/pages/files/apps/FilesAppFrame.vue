<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<template>
  <div class="files-app-frame">
    <FilesAppTrustBanner
      :inspect="inspect"
      :chat-busy="chatBusy"
      :page-updated="pageUpdated"
      :busy="busy"
      :error="sessionError"
      @allow="emit('allow')"
      @deny="emit('deny')"
      @revoke="emit('revoke')"
      @stop-chat="stopChat"
      @reload-page="reloadCurrentSession"
    />
    <iframe
      ref="iframeRef"
      class="files-app-frame__iframe"
      sandbox="allow-scripts allow-forms allow-modals"
      :src="activePreviewUrl || undefined"
      :title="frameTitle"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

import type { FilesAppInspectResult, FilesAppSessionInfo, FilesAppSessionRevokedEvent } from '@pkg/shared/filesAppBridge';

import { FilesAppHostBridge } from './FilesAppHostBridge';
import type { FilesAppIpcClient } from './FilesAppIpcClient';
import FilesAppTrustBanner from './FilesAppTrustBanner.vue';

const props = defineProps<{
  fileId:       string;
  inspect:      FilesAppInspectResult;
  ipc:          FilesAppIpcClient;
  pageUpdated?: boolean;
}>();

const emit = defineEmits<{
  allow:             [];
  deny:              [];
  revoke:            [];
  'reload-page':     [];
  'open-external':   [href: string];
  navigated:         [target: { fileId: string; name: string; path: string }];
  'session-revoked': [reason: string];
}>();

const iframeRef = ref<HTMLIFrameElement | null>(null);
const activeSession = shallowRef<FilesAppSessionInfo | null>(null);
const activePreviewUrl = ref('');
const chatBusy = ref(false);
const busy = ref(false);
const sessionError = ref('');
let openSequence = 0;
let disposed = false;

const frameTitle = computed(() => props.inspect.manifest?.name || 'Sulla Files App');

const bridge = new FilesAppHostBridge(props.ipc, {
  onNavigate:           page => navigateToPage(page),
  onRevoked:            event => handleSessionRevoked(event),
  onChatActivityChange: inFlight => { chatBusy.value = inFlight; },
});

function splitPageAndSuffix(rawPage: string): { pathname: string; suffix: string } {
  const trimmed = rawPage.trim();
  const queryOrHash = trimmed.search(/[?#]/);
  if (queryOrHash < 0) return { pathname: trimmed, suffix: '' };
  return {
    pathname: trimmed.slice(0, queryOrHash),
    suffix:   trimmed.slice(queryOrHash),
  };
}

function resolveRelativePage(currentPage: string, rawHref: string): string {
  const { pathname, suffix } = splitPageAndSuffix(rawHref);
  if (!pathname) return rawHref.trim();
  if (pathname.startsWith('/')) {
    return `${ pathname.replace(/^\/+/, '') }${ suffix }`;
  }
  const baseParts = currentPage.split('/').filter(Boolean);
  baseParts.pop();
  for (const segment of pathname.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      baseParts.pop();
      continue;
    }
    baseParts.push(segment);
  }
  return `${ baseParts.join('/') }${ suffix }`;
}

function withPreservedQueryHash(session: FilesAppSessionInfo, fallbackSuffix: string): string {
  const baseUrl = session.previewUrl;
  if (!baseUrl) return '';
  if (baseUrl.includes('?') || baseUrl.includes('#')) return baseUrl;
  const sessionSuffix = `${ session.query ? (session.query.startsWith('?') ? session.query : `?${ session.query }`) : '' }${ session.hash ? (session.hash.startsWith('#') ? session.hash : `#${ session.hash }`) : '' }`;
  const suffix = sessionSuffix || fallbackSuffix;
  return suffix ? `${ baseUrl }${ suffix }` : baseUrl;
}

async function activateSession(session: FilesAppSessionInfo, fallbackSuffix = ''): Promise<void> {
  if (!iframeRef.value) {
    await nextTick();
  }
  const frame = iframeRef.value;
  if (!frame || disposed) return;

  const targetUrl = withPreservedQueryHash(session, fallbackSuffix);
  const previousUrl = activePreviewUrl.value;
  activeSession.value = session;
  // Attach the host MessageChannel listener BEFORE assigning iframe.src.
  bridge.attach(frame, session);
  activePreviewUrl.value = targetUrl;
  if (previousUrl === targetUrl && targetUrl) {
    frame.src = targetUrl;
  }
}

async function openForFile(fileId: string): Promise<void> {
  const seq = ++openSequence;
  busy.value = true;
  sessionError.value = '';
  const previousSessionId = activeSession.value?.sessionId;
  try {
    const result = await props.ipc.openSession({
      fileId,
      ...(previousSessionId ? { previousSessionId } : {}),
    });
    if (disposed || seq !== openSequence) {
      if (result.ok) {
        void props.ipc.closeSession({ sessionId: result.data.sessionId });
      }
      return;
    }
    if (!result.ok) {
      await bridge.detach({ closeRemoteSession: false });
      activeSession.value = null;
      activePreviewUrl.value = '';
      sessionError.value = result.error;
      return;
    }
    await activateSession(result.data);
  } finally {
    if (!disposed && seq === openSequence) {
      busy.value = false;
    }
  }
}

async function navigateToPage(rawPage: string): Promise<void> {
  const current = activeSession.value;
  const collectionId = current?.collectionId || props.inspect.collectionId;
  const rootFolder = current?.rootFolder || props.inspect.rootFolder;
  const currentPage = current?.activePage || props.inspect.requestedPage;
  const resolvedPage = resolveRelativePage(currentPage, rawPage);
  const { suffix } = splitPageAndSuffix(resolvedPage);
  const seq = ++openSequence;

  busy.value = true;
  sessionError.value = '';
  try {
    const result = await props.ipc.openSession({
      collectionId,
      rootFolder,
      page: resolvedPage,
      ...(current ? { previousSessionId: current.sessionId } : {}),
    });
    if (disposed || seq !== openSequence) {
      if (result.ok) {
        void props.ipc.closeSession({ sessionId: result.data.sessionId });
      }
      return;
    }
    if (!result.ok) {
      sessionError.value = result.error;
      throw new Error(result.error);
    }
    const nextSession = result.data;
    await activateSession(nextSession, suffix);
    const name = nextSession.activePage.split('/').at(-1) || nextSession.activePage;
    const path = nextSession.rootFolder
      ? `${ nextSession.rootFolder }/${ nextSession.activePage }`
      : nextSession.activePage;
    emit('navigated', {
      fileId: nextSession.resolvedFileId,
      name,
      path,
    });
  } finally {
    if (!disposed && seq === openSequence) {
      busy.value = false;
    }
  }
}

function handleWindowMessage(event: MessageEvent): void {
  const frameWindow = iframeRef.value?.contentWindow;
  if (!frameWindow || event.source !== frameWindow) return;
  if (!event.data || typeof event.data !== 'object') return;
  const payload = event.data as { type?: unknown; kind?: unknown; href?: unknown };
  if (payload.type !== 'sulla-files-nav' || typeof payload.href !== 'string') return;
  if (payload.kind === 'relative') {
    void navigateToPage(payload.href).catch(() => undefined);
    return;
  }
  if (payload.kind === 'external' && /^https?:\/\//i.test(payload.href)) {
    emit('open-external', payload.href);
  }
}

function handleSessionRevoked(event: FilesAppSessionRevokedEvent): void {
  activeSession.value = null;
  activePreviewUrl.value = '';
  chatBusy.value = false;
  emit('session-revoked', event.reason);
}

function reloadCurrentSession(): void {
  emit('reload-page');
  const targetFileId = activeSession.value?.resolvedFileId || props.fileId;
  void openForFile(targetFileId);
}

async function stopChat(): Promise<void> {
  await bridge.stopActiveChats();
}

watch(
  () => props.fileId,
  nextFileId => {
    if (!nextFileId) return;
    if (activeSession.value?.resolvedFileId === nextFileId) return;
    void openForFile(nextFileId);
  },
);

onMounted(() => {
  window.addEventListener('message', handleWindowMessage);
  if (props.fileId) {
    void openForFile(props.fileId);
  }
});

onBeforeUnmount(() => {
  disposed = true;
  openSequence += 1;
  window.removeEventListener('message', handleWindowMessage);
  void bridge.detach({ closeRemoteSession: true });
});
</script>

<style scoped>
.files-app-frame {
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  background: var(--bg-page);
}

.files-app-frame__iframe {
  flex: 1 1 0;
  width: 100%;
  min-height: 0;
  border: 0;
  background: #fff;
}
</style>
