<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="controller.message.value" class="chat-action-toast" role="status" aria-live="polite">
    {{ controller.message.value }}
  </div>
</template>

<script setup lang="ts">
import type { ChatActionToastController } from '../services/browser/ChatActionToastController';

defineProps<{ controller: ChatActionToastController }>();
</script>

<style scoped>
.chat-action-toast {
  position: fixed;
  z-index: 30;
  left: 50%;
  bottom: 40px;
  max-width: calc(100vw - 24px);
  padding: 7px 14px;
  overflow: hidden;
  border-radius: 999px;
  background: #1c2630;
  color: #fff;
  box-shadow: 0 20px 48px rgba(20, 26, 44, .14), 0 3px 10px rgba(20, 26, 44, .06);
  font-size: 12.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
  transform: translate(-50%, 0);
  animation: chat-action-toast-in .24s cubic-bezier(.16, 1, .3, 1);
}

@keyframes chat-action-toast-in {
  from { opacity: 0; transform: translate(-50%, 8px); }
}

@media (prefers-reduced-motion: reduce) {
  .chat-action-toast { animation: none; }
}
</style>
