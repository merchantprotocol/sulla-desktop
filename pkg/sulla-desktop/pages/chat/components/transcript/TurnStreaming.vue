<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Sulla reply in-flight. Identical styling to TurnSulla with a trailing
  cursor until streaming ends (controller flips kind to 'sulla').
-->
<template>
  <div class="chat-turn sulla chat-fade-in">
    <div class="chat-body">
      <div v-if="paragraphBreak" class="streaming-paragraph-break" aria-hidden="true" />
      <InlineReplyBody :text="msg.text" agent-messages-as-trace />
      <span
        class="chat-cursor"
        aria-hidden="true"
      />
    </div>
    <slot name="sources" />
    <!-- Holds the space the reply's action row (TurnActions) takes once streaming ends,
         so finishing a reply doesn't grow the turn or push the transcript. -->
    <div class="streaming-actions-space" aria-hidden="true" />
    <div class="writing-status">
      <span aria-hidden="true" />Writing…
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import InlineReplyBody from './InlineReplyBody.vue';
import type { StreamingMessage } from '../../models/Message';

const props = defineProps<{ msg: StreamingMessage; paragraphBreak?: boolean }>();

const timeLabel = computed(() => {
  const d = new Date(props.msg.createdAt);
  return `${ d.getHours() % 12 || 12 }:${ String(d.getMinutes()).padStart(2, '0') }`;
});

</script>

<style scoped>
.writing-status,
.noir-avatar {
  display: none;
}
.streaming-paragraph-break { height: 1em; }
/* Same footprint and offset as a single-line older .tact-sulla row (see TurnActions). */
.streaming-actions-space { flex: none; height: 28px; margin-top: -9px; }
</style>
