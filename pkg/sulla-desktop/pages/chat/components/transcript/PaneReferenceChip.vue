<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  "Showing in pane" chip: the transcript's record of something an agent
  showed in the chat pane. Clicking it asks the pane to show that item again.
  The chip stays even if the item is gone; the pane shows its error state.
-->
<template>
  <div class="pane-chip-row chat-fade-in">
    <button
      type="button"
      class="pane-chip"
      :aria-pressed="active ? 'true' : 'false'"
      :title="msg.label"
      @click="onClick"
    >
      <svg
        class="pane-chip-icon"
        aria-hidden="true"
        viewBox="0 0 24 24"
      >
        <path :d="iconPath" />
      </svg>
      <span class="pane-chip-text">
        <small class="pane-chip-caption">Showing in pane</small>
        <span class="pane-chip-name">{{ msg.label }}</span>
      </span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, inject } from 'vue';

import { useChatController } from '../../controller/useChatController';
import { CHAT_PANE_OPENER_KEY, ChatPaneChipActivation } from '../../services/ChatPaneOpener';

import type { PaneReferenceMessage } from '../../models/Message';

const props = defineProps<{ msg: PaneReferenceMessage }>();

const controller = useChatController();
const activation = new ChatPaneChipActivation(inject(CHAT_PANE_OPENER_KEY, null));

const active = computed(() => activation.isActive(props.msg.item));

// Same outlined icons as the approved mockup: document, browser window, PDF sheet.
const iconPath = computed(() => {
  const item = props.msg.item;
  if (item.kind === 'url') return 'M3 4h18v16H3z M3 9h18';
  if (item.kind === 'file' && /\.pdf$/i.test(item.name || item.path)) return 'M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h5';
  return 'M5 2h9l5 5v15H5z M14 2v6h5 M8 12h8 M8 16h6';
});

function onClick(): void {
  activation.activate({ item: props.msg.item, threadId: props.msg.threadId }, controller.thread.value.backendThreadId);
}
</script>

<style scoped>
.pane-chip-row { display: flex; margin: 4px 0; }
.pane-chip {
  display: inline-flex; align-items: center; justify-content: flex-start; gap: 7px;
  max-width: 100%; padding: 7px; border-radius: 8px; cursor: pointer;
  text-align: left; line-height: 1.35;
  background: var(--bg-surface); border: 1px solid var(--border-strong);
  color: var(--text-primary); font: inherit; font-size: 13px;
}
.pane-chip:hover { background: var(--bg-surface-hover); }
.pane-chip:focus-visible { outline: 2px solid var(--accent-primary, var(--accent)); outline-offset: 0; }
.pane-chip[aria-pressed='true'] { border-color: var(--text-secondary); }
.pane-chip-icon {
  flex: none; width: 18px; height: 18px;
  fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round;
}
.pane-chip-text { display: block; min-width: 0; }
.pane-chip-caption { display: block; font-size: 12px; color: var(--text-secondary); }
.pane-chip-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
