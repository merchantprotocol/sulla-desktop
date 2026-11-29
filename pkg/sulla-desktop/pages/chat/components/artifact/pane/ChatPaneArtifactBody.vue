<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-artifact">
    <ChatPaneNotice v-if="!view" tone="loading" message="Loading artifact…" />
    <ChatPaneNotice v-else-if="view.status === 'notice'" tone="error" :message="view.message" />
    <div v-else class="cpane-report"><ArtifactBody :artifact="view.artifact" /></div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowRef } from 'vue';

import type { ChatPaneArtifactView } from '@pkg/pages/chat/services/pane/ChatPaneArtifactSource';
import type { ChatPaneBodyMeta } from '@pkg/pages/chat/services/pane/ChatPaneBodyMeta';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';

import ArtifactBody from '../ArtifactBody.vue';
import ChatPaneNotice from './ChatPaneNotice.vue';

const props = defineProps<{ threadId: string; artifactId: string; title?: string; services: ChatPaneServices }>();
const emit = defineEmits<{ meta: [meta: ChatPaneBodyMeta] }>();

const view = shallowRef<ChatPaneArtifactView | null>(null);
let stopWatching: () => void = () => undefined;
let disposed = false;

function apply(next: ChatPaneArtifactView): void {
  view.value = next;
  if (next.status !== 'ready') {
    emit('meta', { name: props.title || 'Artifact', location: 'Chat artifact', canOpenInTab: false, icon: 'document' });
    return;
  }
  const { record } = next;
  emit('meta', {
    name:         record.name || props.title || 'Artifact',
    location:     record.filesPath || 'Chat artifact',
    updatedAt:    record.updatedAt,
    icon:         'document',
    canOpenInTab: !!record.filesFileId,
  });
}

onMounted(async() => {
  stopWatching = props.services.artifacts.watch(props.threadId, props.artifactId, apply);
  const loaded = await props.services.artifacts.load(props.threadId, props.artifactId);
  if (!disposed) apply(loaded);
});
onBeforeUnmount(() => {
  disposed = true;
  stopWatching();
});
</script>

<style scoped>
.cpane-artifact { display: flex; flex: 1; flex-direction: column; min-height: 0; }
.cpane-report { width: 100%; max-width: 1040px; margin: 0 auto; padding: 48px clamp(16px, 4cqw, 64px); }
.cpane-report :deep(.artifact-body) { overflow: visible; }
.cpane-report :deep(.artifact-pane) { padding: 0; }
.cpane-report :deep(h1) { margin: 12px 0; font: 600 clamp(28px, 3.2cqw, 46px)/1.12 var(--font-display, var(--font-sans)); letter-spacing: -.045em; }
.cpane-report :deep(h2) { margin: 32px 0 12px; font-size: 21px; letter-spacing: -.025em; }
@container cpane (max-width: 600px) {
  .cpane-report { padding: 24px 12px; }
}
</style>
