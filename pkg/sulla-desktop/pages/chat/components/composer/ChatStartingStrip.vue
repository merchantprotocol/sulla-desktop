<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.

  Slim line above the message box while the backend is still booting (or the
  vault is locked). If startup fails it shows the error and the restart hint
  instead, because the chat covers the shell's StartupProgressPanel. It sits in the composer's own column, so the transcript
  above stays fully visible, and it goes away by itself once the backend is ready.
-->
<template>
  <div
    v-if="message"
    class="chat-starting-strip"
    :class="{ 'is-vault': reason === 'vault', 'is-failed': reason === 'failed' }"
    :role="reason === 'failed' ? 'alert' : 'status'"
    aria-live="polite"
    data-testid="chat-starting-strip"
  >
    <span class="chat-starting-dot" aria-hidden="true" />
    <span class="chat-starting-body">
      <span class="chat-starting-text">{{ message }}</span>
      <span v-if="hint" class="chat-starting-hint" data-testid="chat-starting-hint">{{ hint }}</span>
    </span>
  </div>
</template>

<script setup lang="ts">
import type { ChatBackendWaitReason } from '../../services/ChatBackendReadiness';

withDefaults(defineProps<{ message: string; reason: ChatBackendWaitReason; hint?: string }>(), { hint: '' });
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
.chat-starting-body { display: flex; flex-direction: column; min-width: 0; }
.chat-starting-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-starting-hint { color: var(--text-muted); }
.chat-starting-dot {
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
  animation: chat-starting-pulse 1.4s ease-in-out infinite;
}
.chat-starting-strip.is-vault .chat-starting-dot { background: var(--status-warning); }
/* A failed startup: the full error wraps, the dot stops pulsing. */
.chat-starting-strip.is-failed {
  align-items: flex-start;
  border-color: color-mix(in srgb, var(--status-error) 45%, var(--border-default));
  border-radius: 12px;
  background: color-mix(in srgb, var(--status-error) 8%, var(--bg-surface));
  color: var(--text-primary);
}
.chat-starting-strip.is-failed .chat-starting-text { white-space: normal; }
.chat-starting-strip.is-failed .chat-starting-dot { margin-top: 5px; background: var(--status-error); animation: none; }

@keyframes chat-starting-pulse {
  50% { opacity: .35; }
}

@media (prefers-reduced-motion: reduce) {
  .chat-starting-dot { animation: none; }
}
</style>
