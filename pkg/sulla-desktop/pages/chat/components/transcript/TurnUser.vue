<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  User-authored message. Staged attachments render above the body.

  Hover actions:
    • Edit → opens an inline EditOverlay; Save commits + regenerates
             (trims subsequent messages and re-sends through the backend).
    • Copy → copies message text to clipboard.

  Right-click → opens the shared ChatContextMenu anchored at the cursor.
-->
<template>
  <div
    class="chat-turn you chat-fade-in"
    @contextmenu.prevent="onContextMenu"
  >
    <span class="chat-role">You · {{ timeLabel }}</span>
    <div class="user-bubble">
      <div
        v-if="msg.attachments?.length"
        class="attachments"
      >
        <ChatAttachmentChip
          v-for="att in msg.attachments"
          :key="att.id"
          :attachment="att"
        />
      </div>

      <div class="body-wrap">
        <div
          class="chat-body"
          :class="{ 'is-editing': editing }"
        >
          <span
            v-if="reply"
            class="reply-quote"
          >{{ reply.quote }}</span>{{ reply ? reply.body : msg.text }}
        </div>
        <small class="noir-time">{{ timeLabel }}</small>
        <EditOverlay
          v-if="editing"
          :message-id="msg.id"
          :initial-text="msg.text"
          @save="onSaveEdit"
          @cancel="editing = false"
        />
      </div>
    </div>

    <!-- A remote message the device hasn't received (see RemoteUnsentMessages): it stays here until sent. -->
    <div
      v-if="msg.delivery"
      class="delivery"
      role="status"
    >
      {{ msg.delivery === 'failed' ? 'Couldn’t send' : 'Not sent yet' }}
      <button
        v-if="controller.remoteResend"
        type="button"
        @click="controller.remoteResend?.(msg.id)"
      >
        Send
      </button>
    </div>

    <TurnActions
      role="you"
      :pinned="msg.pinned"
      @edit="editing = true"
      @copy="copy"
    />

    <ChatContextMenu
      ref="ctxMenu"
      @new-chat="onNewChat"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

import EditOverlay from './EditOverlay.vue';
import TurnActions from './TurnActions.vue';
import ChatContextMenu from '../../ChatContextMenu.vue';
import { useChatController } from '../../controller/useChatController';
import { parseReply } from '../../messages/replyQuote';
import ChatAttachmentChip from '../files/ChatAttachmentChip.vue';

import type { UserMessage } from '../../models/Message';

const props = defineProps<{ msg: UserMessage }>();
// A reply to part of a Sulla message arrives as a leading quote; show it as a quote block.
const reply = computed(() => parseReply(props.msg.text));
// Retained so existing parents that listen to @edit continue to compile.
defineEmits<(e: 'edit') => void>();

const controller = useChatController();

const editing = ref(false);

const ctxMenu = ref<InstanceType<typeof ChatContextMenu> | null>(null);

const timeLabel = computed(() => {
  const d = new Date(props.msg.createdAt);
  return `${ d.getHours() % 12 || 12 }:${ String(d.getMinutes()).padStart(2, '0') }`;
});

function copy(): void {
  navigator.clipboard?.writeText(props.msg.text).catch(() => undefined);
}

function onSaveEdit(payload: { id: string; text: string }): void {
  controller.editMessage(payload.id, payload.text);
  controller.regenerate(payload.id);
  editing.value = false;
}

function onContextMenu(ev: MouseEvent): void {
  ctxMenu.value?.show(ev, props.msg.text);
}

function onNewChat(): void {
  window.dispatchEvent(new CustomEvent('chat:new-chat'));
}
</script>

<style scoped>
.chat-turn.you {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
}
.user-bubble {
  box-sizing: border-box;
  width: fit-content;
  max-width: 100%;
}
.body-wrap {
  position: relative;
}
.chat-body {
  white-space: pre-wrap;
}
.chat-body.is-editing {
  opacity: 0.35;
  filter: blur(1px);
  pointer-events: none;
  user-select: none;
}
.noir-time { display: none; }
.delivery { margin-top: 4px; font-size: 0.85em; opacity: 0.8; text-align: right; }
.delivery button { margin-left: 6px; border: 0; padding: 0; background: none; color: var(--accent); font: inherit; text-decoration: underline; cursor: pointer; }
.attachments {
  display: flex; gap: 8px; flex-wrap: wrap;
  justify-content: flex-end; margin-bottom: 12px;
}
.reply-quote {
  margin-bottom: 8px; padding: 6px 10px; border-radius: 8px;
  background: color-mix(in srgb, var(--text-on-accent) 14%, transparent);
  font-size: 0.9em; line-height: 1.45; opacity: 0.9;
  white-space: pre-line;
  display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden;
}
</style>
