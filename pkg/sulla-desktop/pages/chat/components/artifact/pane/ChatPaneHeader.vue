<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <header class="cpane-header">
    <button class="cpane-btn cpane-back" type="button" @click="emit('back')">← {{ backLabel }}</button>
    <span class="cpane-kind"><ChatPaneIcon :name="icon" /></span>
    <div class="cpane-id">
      <b :title="name">{{ name }}</b>
      <small :title="location">{{ location }}</small>
    </div>
    <small v-if="updatedLabel" class="cpane-update">{{ updatedLabel }}</small>
    <button
      ref="openButton"
      class="cpane-btn"
      type="button"
      title="Open in tab"
      aria-label="Open in tab"
      :aria-disabled="!canOpenInTab"
      @click="canOpenInTab && emit('open-in-tab')"
    >
      <ChatPaneIcon name="open" />
    </button>
    <button class="cpane-btn" type="button" title="Full width" aria-label="Full width" :aria-pressed="fullWidth" @click="emit('full-width')">
      <ChatPaneIcon name="expand" />
    </button>
    <button class="cpane-btn" type="button" :title="closeLabel" :aria-label="closeLabel" @click="emit('close')">
      <ChatPaneIcon name="close" />
    </button>
  </header>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

import ChatPaneIcon from './ChatPaneIcon.vue';

const props = defineProps<{
  icon:         'document' | 'browser' | 'pdf' | 'image' | 'media';
  name:         string;
  location:     string;
  updatedLabel: string;
  canOpenInTab: boolean;
  fullWidth:    boolean;
  backLabel?:   string;
  closeLabel?:  string;
}>();
const emit = defineEmits<{ back: []; 'open-in-tab': []; 'full-width': []; close: [] }>();
const openButton = ref<HTMLButtonElement | null>(null);
const backLabel = computed(() => props.backLabel ?? 'Back to chat');
const closeLabel = computed(() => props.closeLabel ?? 'Close');

defineExpose({ focusOpenInTab: () => openButton.value?.focus({ preventScroll: true }) });
</script>

<style scoped>
.cpane-header { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 8px; min-height: 64px; padding: 0 16px; border-bottom: 1px solid var(--border-default); background: var(--bg-chrome-active); font-weight: 500; }
.cpane-kind { display: inline-flex; flex: none; }
.cpane-id { min-width: 0; flex: 1; }
.cpane-id > * { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cpane-id b { font-weight: 700; }
.cpane-id small, .cpane-update { font-size: 12px; color: var(--text-secondary); }
.cpane-update { flex: none; white-space: nowrap; }
.cpane-update::before { content: '●'; margin: 0 6px; color: var(--text-success); }
.cpane-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 7px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.cpane-btn:hover { background: var(--bg-surface-hover); }
.cpane-btn:focus-visible { outline: 2px solid var(--accent-primary); }
.cpane-btn[aria-disabled='true'] { opacity: .45; cursor: default; }
.cpane-btn[aria-disabled='true']:hover { background: transparent; }
.cpane-back { display: none; flex: none; white-space: nowrap; }
@container cpane (max-width: 1040px) {
  .cpane-back { display: inline-flex; }
}
@container cpane (max-width: 600px) {
  .cpane-header { flex-wrap: wrap; padding: 6px; }
  .cpane-id { flex-basis: 66%; }
  .cpane-back { order: -1; }
}
</style>
