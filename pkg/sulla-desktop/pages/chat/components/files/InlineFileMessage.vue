<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <InlineFileCard :file="file" :pdf-document-loader="pdfDocumentLoader" :download-busy="downloadAction.state.busy" :download-error="downloadAction.state.error" :can-open-in-pane="canOpenInPane" @open-in-pane="openInPane" @open-in-tab="openInTab" @show-in-files="showInFiles" @download="download">
    <template #actions>
      <button
        v-if="textKind === 'markdown' && textPreviewComponent?.canEditMarkdown && !textPreviewComponent.isEditing"
        class="file-action"
        type="button"
        aria-label="Edit Markdown"
        title="Edit"
        @click="textPreviewComponent.beginEdit()"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 13l.6-2.6 7-7 2 2-7 7zM9.5 4.5l2 2" /></svg><span>Edit</span>
      </button>
      <button
        v-if="textKind === 'code' && textPreviewComponent"
        class="file-action"
        type="button"
        :aria-label="textPreviewComponent.copyLabel"
        :title="textPreviewComponent.copyLabel"
        @click="textPreviewComponent.copyCode()"
      >
        <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" /><path d="M10.5 3.5v-1h-8v8h1" /></svg><span>{{ textPreviewComponent.copyLabel }}</span>
      </button>
    </template>
    <template #preview="{ file: previewFile }">
      <InlineTextPreview
        v-if="textKind"
        ref="textPreviewComponent"
        :kind="textKind"
        :content="String(previewFile.preview?.kind === 'custom' ? content : '')"
        :file-name="previewFile.name"
        :version-token="versionId"
        :authorized="true"
        :complete="!truncated"
        :save-outcome="saveOutcome"
        @save-request="saveMarkdown"
      />
    </template>
  </InlineFileCard>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { FileDownloadAction } from '@pkg/pages/files/FileDownloadAction';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { openWorkspaceTab } from '@pkg/composables/useBrowserTabs';
import { FilesOpenDestinationRouter } from '@pkg/pages/files/FilesOpenDestinationRouter';
import { ChatPaneChipActivation } from '@pkg/pages/chat/services/ChatPaneChipActivation';
import { CHAT_PANE_CONTROLLER_KEY } from '@pkg/pages/chat/services/pane/ChatPaneInjection';
import InlineFileCard from './InlineFileCard.vue';
import InlineTextPreview from './inline/InlineTextPreview.vue';
import { ChatFileOpenAction } from './ChatFileOpenAction';
import type { InlineFileActionReference, InlineFileCardViewModel } from './inlineFilePreview';
import type { InlinePdfDocumentLoader } from './inlinePdfPreviewController';
import type { FilesSaveSuccess } from '@pkg/pages/files/types';
import type { MarkdownSaveOutcome } from './inline/MarkdownEditSession';

type Reference = { fileId: string; collectionId: string; toolCallId: string; threadId: string };

function formatSize(bytes: unknown): string | undefined {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return undefined;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}
const props = defineProps<{ reference: Reference }>();
const pane = inject(CHAT_PANE_CONTROLLER_KEY, null);
const paneActivation = new ChatPaneChipActivation(pane);
const canOpenInPane = computed(() => Boolean(pane));
const openFileAction = new ChatFileOpenAction(new FilesOpenDestinationRouter(), {
  openHtmlInEditor: request => openWorkspaceTab({ mode: 'paper', documentFile: request }),
  openInFileManager: request => openWorkspaceTab({
    mode: 'files', title: 'File Manager',
    filesNavigation: {
      fileId: request.fileId, path: request.path, section: 'detail', collectionId: request.collectionId,
      ...(request.versionId ? { versionId: request.versionId } : {}),
    },
  }),
});
const requestId = crypto.randomUUID();
const pdfDocumentLoader = ref<InlinePdfDocumentLoader>();
const textPreviewComponent = ref<InstanceType<typeof InlineTextPreview> | null>(null);
const file = ref<InlineFileCardViewModel>({ fileId: props.reference.fileId, name: 'File', path: '', status: 'loading' });
const content = ref('');
const versionId = ref('');
const truncated = ref(false);
const textKind = ref<'markdown' | 'code' | 'csv' | undefined>();
const saveOutcome = ref<MarkdownSaveOutcome | null>(null);
let htmlPreviewToken = '';
let disposed = false;

function bytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return Uint8Array.from(value);
  if (value && typeof value === 'object' && Array.isArray((value as any).data)) return Uint8Array.from((value as any).data);
  return new Uint8Array();
}
function text(value: unknown): string { return typeof value === 'string' ? value : new TextDecoder().decode(bytes(value)); }
async function load(): Promise<void> {
  try {
    const result = await ipcRenderer.invoke('sulla-files:preview-read', { fileId: props.reference.fileId, requestId }) as any;
    if (disposed) return;
    const metadataOnly = result.state === 'metadata-only' || result.state === 'too-large' || result.state === 'unsupported';
    if (result.state !== 'ready' && !metadataOnly) {
      file.value = { ...file.value, status: result.state === 'unavailable' || result.state === 'deleted' ? 'access-denied' : 'error', message: result.reason || result.state };
      return;
    }
    const doc = result.document;
    versionId.value = doc.currentVersionId || '';
    if (metadataOnly) {
      content.value = ''; textKind.value = undefined; truncated.value = false; pdfDocumentLoader.value = undefined;
      file.value = {
        fileId: doc.id, name: doc.name, path: doc.path, mimeType: doc.mime, sizeLabel: formatSize(doc.size), status: 'ready', canOpenInTab: true,
        ...(result.state === 'too-large' && result.kind === 'pdf' ? { cap: { label: `PDF inline preview is limited to ${ formatSize(result.maxBytes) || '20 MB' }. This file exceeds that limit.`, canOpenInTab: true } } : {}),
      };
      return;
    }
    let htmlAssetBaseUrl: string | undefined;
    if (result.kind === 'html') {
      try {
        const grant = await ipcRenderer.invoke('files:preview:open', {
          collectionId: props.reference.collectionId,
          fileId: doc.id,
        }) as { token: string; url: string };
        if (disposed) {
          void ipcRenderer.invoke('files:preview:revoke', { token: grant.token }).catch(() => undefined);
          return;
        }
        htmlPreviewToken = grant.token;
        htmlAssetBaseUrl = grant.url;
      } catch {
        // The HTML remains useful without relative assets if the short-lived
        // Files capability could not be created.
        htmlAssetBaseUrl = undefined;
      }
    }
    if (disposed) return;
    const isPdf = result.kind === 'pdf';
    const mediaKind = result.kind === 'audio' || result.kind === 'video' ? result.kind : undefined;
    let mediaSource: string | undefined;
    if (mediaKind) {
      mediaSource = await ipcRenderer.invoke('files-ui:media-url', {
        fileId: doc.id,
        ...(doc.currentVersionId ? { versionId: doc.currentVersionId } : {}),
      });
      if (disposed) return;
      if (!mediaSource.startsWith('sulla-files-media://content/')) throw new Error('The media preview source is unavailable.');
    }
    pdfDocumentLoader.value = undefined;
    if (isPdf) {
      try {
        const { InlinePdfJsDocumentLoaderFactory } = await import('./inlinePdfJsRuntime');
        if (disposed) return;
        pdfDocumentLoader.value = new InlinePdfJsDocumentLoaderFactory().create();
      } catch {
        // Keep the file card ready with its Open in tab fallback if PDF.js cannot load.
      }
    }
    if (disposed) return;
    content.value = isPdf ? '' : text(result.content); truncated.value = !!result.truncated;
    file.value = { fileId: doc.id, name: doc.name, path: doc.path, mimeType: doc.mime, sizeLabel: formatSize(doc.size), status: 'ready', canOpenInTab: true,
      preview: result.kind === 'html' ? { kind: 'html', source: content.value, assetBaseUrl: htmlAssetBaseUrl } : result.kind === 'image' ? { kind: 'image', bytes: bytes(result.content), mimeType: doc.mime, altText: doc.name } : result.kind === 'pdf' ? { kind: 'pdf', bytes: bytes(result.content) } : mediaKind && mediaSource ? { kind: 'media', mediaType:mediaKind, source:mediaSource } : { kind: 'custom' } };
    textKind.value = ['markdown', 'code', 'csv'].includes(result.kind) ? result.kind : undefined;
  } catch (error) {
    if (!disposed) file.value = { ...file.value, status: 'error', message: error instanceof Error ? error.message : 'Preview unavailable.' };
  }
}
function openInPane(reference: InlineFileActionReference): void {
  paneActivation.activate(
    {
      item:     { kind: 'file', fileId: reference.fileId, path: reference.path, name: reference.name },
      threadId: props.reference.threadId,
    },
    pane?.controller?.value?.threadId,
  );
}
async function openInTab(reference: InlineFileActionReference): Promise<void> {
  await openFileAction.open({ ...reference, collectionId: props.reference.collectionId, versionId: versionId.value });
}
async function showInFiles(reference: InlineFileActionReference): Promise<void> { await openWorkspaceTab({ mode: 'files', title: 'File Manager', filesNavigation: { fileId: reference.fileId, path: reference.path, section: 'detail', collectionId: props.reference.collectionId, ...(versionId.value ? { versionId: versionId.value } : {}) } }); }
const downloadAction = FileDownloadAction.forIpc(ipcRenderer, () => file.value.fileId);
function download(reference: InlineFileActionReference): Promise<void> {
  return downloadAction.download(reference.name, versionId.value || undefined);
}
async function saveMarkdown(request: { requestId: number; content: string; baseVersionId: string }): Promise<void> {
  try {
    const result = await ipcRenderer.invoke('sulla-files:save-content', {
      fileId: props.reference.fileId, baseVersionId: request.baseVersionId || versionId.value, content: request.content,
    }) as FilesSaveSuccess | { conflict: { error: string; currentVersionId: string } };
    if ('conflict' in result && result.conflict) {
      saveOutcome.value = { requestId: request.requestId, status: 'conflict', message: result.conflict.error, currentVersionToken: result.conflict.currentVersionId };
      return;
    }
    versionId.value = result.versionId;
    saveOutcome.value = { requestId: request.requestId, status: result.status, content: result.content, versionToken: result.versionId };
  } catch (error) {
    const cause = error as any;
    saveOutcome.value = { requestId: request.requestId, status: 'error', message: cause?.message || 'Unable to save this file.' };
  }
}
onMounted(load);
onBeforeUnmount(() => {
  disposed = true;
  const token = htmlPreviewToken;
  htmlPreviewToken = '';
  if (token) void ipcRenderer.invoke('files:preview:revoke', { token }).catch(() => undefined);
  void ipcRenderer.invoke('sulla-files:preview-read-cancel', { requestId }).catch(() => undefined);
});
</script>

<style scoped>
.file-action { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 28px; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: transparent; color: var(--text-secondary); cursor: pointer; font: inherit; font-size: 12px; white-space: nowrap; }
.file-action:hover { background: var(--bg-surface-hover); color: var(--text-primary); }
.file-action:disabled { color: var(--text-muted); cursor: default; opacity: .5; }
.file-action:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 1px; }
.file-action[aria-pressed='true'] { background: color-mix(in srgb, var(--accent-primary) 12%, var(--bg-surface)); color: var(--primary-color-text-override, var(--accent-primary)); }
.file-action svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
@container (max-width: 440px) {
  .file-action span { display: none; }
  .file-action { width: 28px; padding: 0; }
}
</style>
