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
  <div v-if="chip" class="pane-ref-row chat-fade-in">
    <button
      type="button"
      class="pane-ref-button"
      :aria-pressed="pressed ? 'true' : 'false'"
      :title="chip.label"
      @click="onClick"
    >
      <ChatPaneIcon :name="activation.icon(chip.item)" />
      <span class="pane-ref-text">
        <small class="pane-ref-caption">Showing in pane</small>
        <span class="pane-ref-name">{{ chip.label }}</span>
      </span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';

import ChatPaneIcon from '../artifact/pane/ChatPaneIcon.vue';
import { useChatController } from '../../controller/useChatController';
import { ChatPaneChipActivation } from '../../services/ChatPaneChipActivation';
import { CHAT_PANE_CONTROLLER_KEY } from '../../services/pane/ChatPaneInjection';
import { ChatPaneReferenceHydrator } from '@pkg/shared/chatPaneReference';

import type { PaneReferenceMessage } from '../../models/Message';

const props = defineProps<{ msg: PaneReferenceMessage }>();

const controller = useChatController();
const pane = inject(CHAT_PANE_CONTROLLER_KEY, null);
const activation = new ChatPaneChipActivation(pane);
// Never trust the stored message: render and click only what re-validates (an unparseable chip renders nothing).
const hydrator = new ChatPaneReferenceHydrator();
const chip = computed(() => hydrator.chip(props.msg));

const pressed = ref(false);
watch(() => [pane?.controller.value ?? null, chip.value] as const, ([paneController, current], _previous, onCleanup) => {
  if (!paneController || !current) {
    pressed.value = false;
    return;
  }
  onCleanup(activation.track(paneController, current.item, value => { pressed.value = value }));
}, { immediate: true });

function onClick(): void {
  const current = chip.value;
  if (!current) return;
  activation.activate({ item: current.item, threadId: current.threadId }, controller.thread.value.backendThreadId);
}
</script>

<style scoped>
/* Class names avoid "chip"/"tag": light themes force a highlight on [class*="chip"] and [class*="tag"]. */
.pane-ref-row { display: flex; margin: 4px 0; }
.pane-ref-button {
  display: inline-flex; align-items: center; justify-content: flex-start; gap: 7px;
  max-width: 100%; padding: 7px; border-radius: 8px; cursor: pointer;
  text-align: left; line-height: 1.35;
  background: var(--bg-surface); border: 1px solid var(--border-strong);
  color: var(--text-primary); font: inherit; font-size: 13px;
}
.pane-ref-button:hover { background: var(--bg-surface-hover); }
.pane-ref-button:focus-visible { outline: 2px solid var(--accent-primary, var(--accent)); outline-offset: 0; }
.pane-ref-button[aria-pressed='true'] { border-color: var(--text-secondary); }
.pane-ref-text { display: block; min-width: 0; }
.pane-ref-caption { display: block; font-size: 12px; color: var(--text-secondary); }
.pane-ref-name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
