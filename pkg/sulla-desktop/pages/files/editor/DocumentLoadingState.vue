<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="document-loading-shell"
    :class="{ 'is-error': variant === 'error' }"
    :role="variant === 'loading' ? 'status' : undefined"
    :aria-live="variant === 'loading' ? 'polite' : undefined"
  >
    <div
      class="document-loading-card"
      :role="variant === 'error' ? 'alert' : undefined"
    >
      <div
        v-if="variant === 'loading'"
        class="document-loading-track"
        aria-hidden="true"
      >
        <div class="document-loading-bar" />
      </div>
      <p
        class="document-loading-message"
        :class="{ 'is-error': variant === 'error' }"
      >
        {{ message }}
      </p>
      <button
        v-if="showRefresh"
        type="button"
        class="document-loading-refresh"
        @click="emit('refresh')"
      >
        Refresh
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
// Isolated presentational Vue leaf component; no stateful controller or wrapper class needed.
withDefaults(
  defineProps<{
    message?: string;
    variant?: 'loading' | 'error';
    showRefresh?: boolean;
  }>(),
  {
    message: 'Loading document…',
    variant: 'loading',
    showRefresh: false,
  },
);

const emit = defineEmits<{ refresh: [] }>();
</script>

<style scoped>
.document-loading-shell {
  display: grid;
  place-items: center;
  height: 100%;
  padding: 24px;
  box-sizing: border-box;
  background: var(--bg-page, var(--surface-1));
  color: var(--text-primary, var(--text));
  font: 14px/1.5 var(--font-body);
}

.document-loading-card {
  display: grid;
  justify-items: center;
  gap: 14px;
  width: min(360px, 100%);
  padding: 24px 28px;
  border: 1px solid var(--border-default, var(--border));
  border-radius: 12px;
  background: var(--bg-surface, var(--surface-2));
  text-align: center;
  box-sizing: border-box;
}

.document-loading-track {
  position: relative;
  width: 100%;
  height: 4px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--border-default, var(--border)) 55%, transparent);
}

.document-loading-bar {
  position: absolute;
  inset: 0 auto 0 0;
  width: 42%;
  border-radius: 999px;
  background: var(--accent, var(--accent-primary));
  animation: document-loading-slide 1.4s ease-in-out infinite;
}

@keyframes document-loading-slide {
  0% {
    transform: translateX(-110%);
  }
  100% {
    transform: translateX(250%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .document-loading-bar {
    width: 100%;
    opacity: 0.45;
    animation: none;
  }
}

.document-loading-message {
  margin: 0;
  color: var(--text-muted, var(--text-secondary));
  font-size: 14px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.document-loading-message.is-error {
  color: var(--status-error);
}

.document-loading-refresh {
  padding: 6px 14px;
  border: 1px solid var(--border-default, var(--border));
  border-radius: 8px;
  background: transparent;
  color: var(--text-primary, var(--text));
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}

.document-loading-refresh:hover {
  border-color: var(--accent, var(--accent-primary));
  background: var(--bg-hover, var(--bg-surface-hover, transparent));
}
</style>
