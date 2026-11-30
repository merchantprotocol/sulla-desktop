<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="cpane-notice" :class="'cpane-notice--' + tone" :role="tone === 'error' ? 'alert' : 'status'">
    <p class="cpane-notice-text">{{ message }}</p>
    <div v-if="$slots.default" class="cpane-notice-actions"><slot /></div>
  </div>
</template>

<script setup lang="ts">
/** A visible message for loading/error/unsupported states so the pane is never blank. */
withDefaults(defineProps<{ message: string; tone?: 'info' | 'error' | 'loading' }>(), { tone: 'info' });
</script>

<style scoped>
.cpane-notice { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; min-height: 240px; padding: 48px 24px; text-align: center; color: var(--text-secondary); font-size: 14px; }
.cpane-notice--error .cpane-notice-text { color: var(--text-error, var(--status-error)); }
.cpane-notice-text { max-width: 460px; margin: 0; }
.cpane-notice-actions { display: flex; gap: 8px; }
.cpane-notice-actions :deep(button) { padding: 6px 12px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-surface); color: var(--text-primary); font: inherit; font-size: 13px; cursor: pointer; }
.cpane-notice-actions :deep(button:hover) { background: var(--bg-surface-hover); }
.cpane-notice-actions :deep(button:focus-visible) { outline: 2px solid var(--accent-primary); }
</style>
