<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- Floating "jump to newest" pill that appears when scrolled up. -->
<template>
  <button v-if="visible" :class="['scroll-pill', { 'scroll-pill-standard': standard }]" type="button" @click="$emit('jump')">
    New messages
  </button>
</template>

<script setup lang="ts">
defineProps<{ visible: boolean; standard?: boolean }>();
defineEmits<{ (e: 'jump'): void }>();
</script>

<style scoped>
.scroll-pill {
  /* Sit just above the composer, like mobile. --composer-h is the live
     composer height published by useResizeSync on .main. */
  position: absolute; bottom: calc(var(--composer-h, 140px) + 24px); left: 50%;
  transform: translateX(-50%);
  padding: 8px 14px;
  font-family: var(--font-mono); font-size: 10px; letter-spacing: 0.22em;
  text-transform: uppercase; color: var(--text-primary);
  background: transparent; border: 0;
  cursor: pointer; backdrop-filter: none;
  z-index: 16;
  box-shadow: none;
  display: inline-flex; align-items: center; gap: 8px;
  transition: color 0.2s ease;
}
.scroll-pill:hover { background: transparent; color: var(--text-primary); }
.scroll-pill.scroll-pill-standard {
  height: 44px; min-height: 44px; padding-inline: 16px;
  color: var(--text-primary); background: transparent;
  font: 600 12px/1 var(--font-body); letter-spacing: .02em; text-transform: none;
  border: 0; box-shadow: none; backdrop-filter: none;
}
.scroll-pill.scroll-pill-standard:hover {
  color: var(--text-primary); background: transparent;
}
.scroll-pill.scroll-pill-standard:focus-visible {
  outline: 2px solid var(--text-primary); outline-offset: 3px;
  background: transparent; box-shadow: none;
}
.scroll-pill::before { content: "↓"; font-size: 13px; }
</style>
