<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<template>
  <div class="files-app-frame">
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

import type {
  FilesAppErrorCode,
  FilesAppInspectResult,
  FilesAppSessionInfo,
  FilesAppSessionRevokedEvent,
} from '@pkg/shared/filesAppBridge';

import { FilesAppHostBridge } from './FilesAppHostBridge';
import type { FilesAppIpcClient } from './FilesAppIpcClient';
import { FilesAppNavigationError, FilesAppPageNavigator } from './FilesAppPageNavigator';

const props = defineProps<{
  fileId:  string;
  inspect: FilesAppInspectResult;
  ipc:     FilesAppIpcClient;
}>();

const emit = defineEmits<{
  'open-external':   [href: string];
  navigated:         [target: { fileId: string; name: string; path: string }];
  'session-revoked': [reason: FilesAppSessionRevokedEvent['reason']];
  'open-failed':     [detail: { code: FilesAppErrorCode; error: string }];
}>();

const iframeRef = ref<HTMLIFrameElement | null>(null);
const activeSession = shallowRef<FilesAppSessionInfo | null>(null);
const activePreviewUrl = ref('');
let openSequence = 0;
let disposed = false;

const frameTitle = computed(() => props.inspect.manifest?.name || 'Sulla Files App');

const pageNavigator = new FilesAppPageNavigator();

const bridge = new FilesAppHostBridge(props.ipc, {
  onNavigate: page => navigateToPage(page),
  onRevoked:  event => handleSessionRevoked(event),
});

async function activateSession(session: FilesAppSessionInfo, fallbackSuffix = ''): Promise<void> {
  if (!iframeRef.value) {
    await nextTick();
  }
  const frame = iframeRef.value;
  if (!frame || disposed) {
    void props.ipc.closeSession({ sessionId: session.sessionId });
    return;
  }

  const targetUrl = pageNavigator.withPreservedQueryHash(session, fallbackSuffix);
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
  const previousSessionId = activeSession.value?.sessionId;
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
    const attachedSessionId = bridge.currentSessionId;
    await bridge.detach({ closeRemoteSession: true });
    if (previousSessionId && attachedSessionId !== previousSessionId) {
      void props.ipc.closeSession({ sessionId: previousSessionId });
    }
    if (disposed || seq !== openSequence) return;
    activeSession.value = null;
    activePreviewUrl.value = '';
    emit('open-failed', { code: result.code, error: result.error });
    return;
  }
  await activateSession(result.data);
}

async function navigateToPage(rawPage: string): Promise<void> {
  const current = activeSession.value;
  const collectionId = current?.collectionId || props.inspect.collectionId;
  const rootFolder = current?.rootFolder || props.inspect.rootFolder;
  const currentPage = current?.activePage || props.inspect.requestedPage;
  const resolvedPage = pageNavigator.resolveRelativePage(currentPage, rawPage);
  const { suffix } = pageNavigator.splitPageAndSuffix(resolvedPage);
  const seq = ++openSequence;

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
    throw new FilesAppNavigationError(result.code, result.error);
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
  emit('session-revoked', event.reason);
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
  height: 100%;
  min-height: 0;
  border: 0;
  background: #fff;
}
</style>
