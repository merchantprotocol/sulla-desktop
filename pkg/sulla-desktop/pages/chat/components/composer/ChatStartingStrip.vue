<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.

  Slim line above the message box while the backend is still booting (or the
  vault is locked). It sits in the composer's own column, so the transcript
  above stays fully visible, and it goes away by itself once the backend is ready.
-->
<template>
  <div
    v-if="message"
    class="chat-starting-strip"
    :class="{ 'is-vault': reason === 'vault' }"
    role="status"
    aria-live="polite"
    data-testid="chat-starting-strip"
  >
    <span class="chat-starting-dot" aria-hidden="true" />
    <span class="chat-starting-text">{{ message }}</span>
  </div>
</template>

<script setup lang="ts">
import type { ChatBackendWaitReason } from '../../services/ChatBackendReadiness';

defineProps<{ message: string; reason: ChatBackendWaitReason }>();
</script>

<style scoped>
.chat-starting-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  margin: 0 10px 8px;
  padding: 6px 14px;
  border: 1px solid var(--border-default);
  border-radius: 99px;
  background: var(--bg-surface);
  box-shadow: var(--elev-rest, var(--shadow-sm));
  color: var(--text-secondary);
  font-family: var(--font-body);
  font-size: 12.5px;
  line-height: 1.4;
}
.chat-starting-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-starting-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  animation: chat-starting-pulse 1.4s ease-in-out infinite;
}
.chat-starting-strip.is-vault .chat-starting-dot { background: var(--status-warning); }

@keyframes chat-starting-pulse {
  50% { opacity: .35; }
}

@media (prefers-reduced-motion: reduce) {
  .chat-starting-dot { animation: none; }
}
</style>
