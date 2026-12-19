<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <template v-if="item">
    <DocumentEditorShell
      :data-source="dataSource"
      :collection-id="activeCollectionId || documentFile.collectionId"
      :item="item"
      :files="[item]"
      :reload-key="documentFile.reloadNonce"
      :can-back="canBack"
      :can-forward="canForward"
      @back="backToFiles"
      @navigate="navigateFile"
      @open-external="openExternal"
      @navigate-history="navigateHistory"
      @saved="onSaved"
    />
    <div v-if="notice" class="document-notice" role="alert" @click="clearNotice">
      {{ notice }}
      <button type="button" aria-label="Dismiss notice" @click.stop="clearNotice">×</button>
    </div>
  </template>
  <div v-else-if="waiting" class="document-state-shell" role="status" aria-live="polite">
    <div class="document-state-card">
      <div class="document-progress-track" aria-hidden="true">
        <div class="document-progress-bar" />
      </div>
      <p class="document-state-message">
        {{ waiting === 'connecting' ? 'Starting Sulla Files…' : 'Loading document…' }}
      </p>
      <button
        v-if="waiting === 'connecting'"
        type="button"
        class="document-refresh"
        @click="refresh"
      >
        Refresh
      </button>
    </div>
  </div>
  <div v-else class="document-state-shell">
    <div class="document-state-card" role="alert">
      <p class="document-state-message">{{ loadError || 'This file is no longer available' }}</p>
      <button type="button" class="document-refresh" @click="refresh">Refresh</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { openWorkspaceTab, useBrowserTabs, type BrowserTab } from '@pkg/composables/useBrowserTabs';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import { DesktopFilesDataSource } from './files/DesktopFilesDataSource';
import { DocumentTabLoader } from './files/DocumentTabLoader';
import DocumentEditorShell from './files/editor/DocumentEditorShell.vue';
import { HtmlNavigation, type HtmlNavigationSnapshot } from './files/editor/htmlNavigation';
import type { FilesItem } from './files/types';

type DocumentFileProp = NonNullable<BrowserTab['documentFile']> & { reloadNonce?: number };
const props = defineProps<{ tabId: string; documentFile: DocumentFileProp }>();

const dataSource = new DesktopFilesDataSource();
const loader = new DocumentTabLoader(ipcRenderer);
const navigation = new HtmlNavigation();
let committedNavSnapshot: HtmlNavigationSnapshot = navigation.snapshot();

const item = ref<FilesItem | null>(null);
const activeCollectionId = ref(props.documentFile.collectionId ?? '');
const loadError = ref('');
const notice = ref('');
const waiting = ref<'' | 'opening' | 'connecting'>('opening');
const canBack = ref(false);
const canForward = ref(false);

const { updateTab } = useBrowserTabs();

let requestGeneration = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let noticeTimer: ReturnType<typeof setTimeout> | undefined;

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = undefined;
}

function syncNavigationState(): void {
  canBack.value = navigation.canBack;
  canForward.value = navigation.canForward;
}

function commitNavigationState(): void {
  committedNavSnapshot = navigation.snapshot();
  syncNavigationState();
}

function resetNavigation(initialPath?: string): void {
  navigation.reset(initialPath);
  commitNavigationState();
}

function isCurrentDocument(fileId: string, collectionId?: string): boolean {
  if (!item.value || item.value.id !== fileId) return false;
  if (!activeCollectionId.value) return false;
  if (!collectionId) return true;
  return collectionId === activeCollectionId.value;
}

function syncTabDocument(target: FilesItem, collectionId?: string): void {
  updateTab(props.tabId, {
    title: target.path.split('/').at(-1) || 'Paper',
    documentFile: {
      fileId: target.id,
      path: target.path,
      ...(collectionId ? { collectionId } : {}),
      ...(props.documentFile.reloadNonce !== undefined ? { reloadNonce: props.documentFile.reloadNonce } : {}),
    },
  });
}

async function load(attempt = 0): Promise<void> {
  // A newer document switch or link navigation owns the page; older responses never paint over it.
  const generation = ++requestGeneration;
  cancelRetry();
  const target = { ...props.documentFile };
  item.value = null;
  loadError.value = '';
  if (attempt === 0) waiting.value = 'opening';
  try {
    const resolved = await loader.resolveDocument({
      fileId: target.fileId,
      collectionId: target.collectionId,
    });
    if (generation !== requestGeneration) return;
    waiting.value = '';
    if (!resolved) return;

    const collectionChanged = Boolean(activeCollectionId.value && activeCollectionId.value !== resolved.collectionId);
    dataSource.selectCollection(resolved.collectionId);
    activeCollectionId.value = resolved.collectionId;
    item.value = resolved.item;
    clearNotice();

    if (collectionChanged || !navigation.current) {
      resetNavigation(resolved.item.path);
    } else if (navigation.current !== resolved.item.path) {
      navigation.push(resolved.item.path);
      commitNavigationState();
    } else {
      commitNavigationState();
    }

    syncTabDocument(resolved.item, resolved.collectionId);
  } catch (error) {
    if (generation !== requestGeneration) return;
    if (loader.isTransientStartupError(error)) {
      waiting.value = 'connecting';
      const delay = loader.retryDelayMs(attempt);
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        void load(attempt + 1);
      }, delay);
      return;
    }
    waiting.value = '';
    loadError.value = loader.sanitizeErrorMessage(error);
  }
}

function refresh(): void {
  void load(0);
}

async function navigateFile(href: string): Promise<void> {
  const current = item.value;
  const path = current && navigation.resolve(current.path, href);
  if (!path) return;
  const generation = ++requestGeneration;
  // Discard any speculative uncommitted history step before starting a fresh link navigation.
  navigation.restore(committedNavSnapshot);
  syncNavigationState();
  try {
    const target = await dataSource.resolveFile({ path });
    if (generation !== requestGeneration) return;
    if (!target) {
      showNotice(`File not found: ${path}`);
      return;
    }
    navigation.restore(committedNavSnapshot);
    navigation.push(target.path);
    commitNavigationState();
    item.value = target;
    loadError.value = '';
    clearNotice();
    syncTabDocument(target, activeCollectionId.value || props.documentFile.collectionId);
  } catch (error) {
    if (generation !== requestGeneration) return;
    showNotice(loader.sanitizeErrorMessage(error, `File not found: ${path}`));
  }
}

async function navigateHistory(direction: 'back' | 'forward'): Promise<void> {
  const path = direction === 'back' ? navigation.back() : navigation.forward();
  if (!path) return;
  syncNavigationState();
  await openPath(path);
}

async function openPath(path: string): Promise<void> {
  const generation = ++requestGeneration;
  try {
    const target = await dataSource.resolveFile({ path });
    if (generation !== requestGeneration) return;
    if (!target) {
      navigation.restore(committedNavSnapshot);
      syncNavigationState();
      showNotice(`File not found: ${path}`);
      return;
    }
    commitNavigationState();
    item.value = target;
    loadError.value = '';
    clearNotice();
    syncTabDocument(target, activeCollectionId.value || props.documentFile.collectionId);
  } catch (error) {
    if (generation !== requestGeneration) return;
    navigation.restore(committedNavSnapshot);
    syncNavigationState();
    showNotice(loader.sanitizeErrorMessage(error, `File not found: ${path}`));
  }
}

function showNotice(message: string): void {
  notice.value = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(clearNotice, 5_000);
}

function clearNotice(): void {
  notice.value = '';
  clearTimeout(noticeTimer);
  noticeTimer = undefined;
}

function openExternal(url: string): void {
  if (typeof url !== 'string' || !url.trim()) return;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
  const normalizedUrl = parsed.toString();
  void openWorkspaceTab({ mode: 'browser', url: normalizedUrl, title: normalizedUrl })
    .catch(error => console.warn('[DocumentPage] Could not open external link:', error));
}

function backToFiles(): void {
  const currentPath = (item.value?.path ?? props.documentFile.path ?? '').replace(/^\/+|\/+$/g, '');
  const slash = currentPath.lastIndexOf('/');
  const folderPath = slash < 0 ? '' : currentPath.slice(0, slash);
  const collectionId = activeCollectionId.value || props.documentFile.collectionId;
  void openWorkspaceTab({
    mode: 'files',
    title: 'File Manager',
    filesNavigation: {
      path: folderPath,
      section: 'files',
      ...(collectionId ? { collectionId } : {}),
    },
  }).catch(error => console.warn('[DocumentPage] Could not open File Manager tab:', error));
}

function onSaved(saved: FilesItem): void {
  const previousPath = item.value?.path;
  item.value = saved;
  if (previousPath && saved.path !== previousPath) {
    navigation.replaceCurrent(saved.path);
    commitNavigationState();
  }
  syncTabDocument(saved, activeCollectionId.value || props.documentFile.collectionId);
}

watch(
  () => `${props.documentFile.collectionId ?? ''}|${props.documentFile.fileId}`,
  () => {
    if (isCurrentDocument(props.documentFile.fileId, props.documentFile.collectionId)) {
      return;
    }
    if (
      props.documentFile.collectionId &&
      activeCollectionId.value &&
      props.documentFile.collectionId !== activeCollectionId.value
    ) {
      activeCollectionId.value = '';
      resetNavigation();
    }
    void load(0);
  },
);

watch(
  () => props.documentFile.reloadNonce,
  (next, prev) => {
    if (next === undefined || next === prev) return;
    if (!item.value) void load(0);
  },
);

onMounted(() => void load(0));
onBeforeUnmount(() => {
  requestGeneration++;
  cancelRetry();
  clearTimeout(noticeTimer);
  noticeTimer = undefined;
});
</script>

<style scoped>
.document-state-shell {
  display: grid;
  place-items: center;
  height: 100%;
  padding: 24px;
  box-sizing: border-box;
  background: var(--bg-page, var(--surface-1));
  color: var(--text-primary, var(--text));
  font: 14px/1.5 var(--font-body);
}

.document-state-card {
  display: grid;
  justify-items: center;
  gap: 14px;
  width: min(360px, 100%);
  padding: 24px 28px;
  border: 1px solid var(--border-default, var(--border));
  border-radius: 12px;
  background: var(--bg-surface, var(--surface-2));
  text-align: center;
}

.document-progress-track {
  position: relative;
  width: 100%;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--border-default, var(--border)) 55%, transparent);
}

.document-progress-bar {
  position: absolute;
  inset: 0 auto 0 0;
  width: 42%;
  border-radius: 999px;
  background: var(--accent, var(--accent-primary));
  animation: document-progress-slide 1.4s ease-in-out infinite;
}

@keyframes document-progress-slide {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(250%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .document-progress-bar {
    width: 100%;
    opacity: 0.45;
    animation: none;
  }
}

.document-state-message {
  margin: 0;
  color: var(--text-muted, var(--text-secondary));
  font-size: 14px;
}

.document-refresh {
  padding: 6px 14px;
  border: 1px solid var(--border-default, var(--border));
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary, var(--text));
  font: inherit;
  cursor: pointer;
}

.document-refresh:hover {
  background: var(--bg-hover, var(--bg-surface-hover, transparent));
}

.document-notice {
  position: fixed;
  z-index: 20;
  right: 20px;
  bottom: 20px;
  padding: 10px 14px;
  border: 1px solid var(--border-default, var(--border));
  border-radius: 8px;
  background: var(--bg-surface, var(--surface-1));
  color: var(--text-primary, var(--text));
  font: 13px var(--font-body);
}

.document-notice button {
  margin-left: 8px;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
</style>
