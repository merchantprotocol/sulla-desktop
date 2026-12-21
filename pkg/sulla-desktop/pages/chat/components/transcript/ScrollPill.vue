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
  padding: 8px 14px; border-radius: 999px;
  font-family: var(--font-mono); font-size: 10px; letter-spacing: 0.22em;
  text-transform: uppercase; color: var(--text-on-accent);
  background: var(--accent);
  border: 1px solid color-mix(in srgb, var(--accent-primary-hover, var(--accent)) 65%, transparent);
  cursor: pointer; backdrop-filter: none;
  z-index: 16;
  box-shadow: 0 8px 24px color-mix(in srgb, var(--bg-page) 55%, transparent);
  display: inline-flex; align-items: center; gap: 8px;
  transition: background-color 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
}
.scroll-pill:hover {
  background: var(--accent-primary-hover, var(--accent));
  color: var(--text-on-accent);
}
.scroll-pill:focus-visible {
  outline: 2px solid var(--text-primary); outline-offset: 3px;
  background: var(--accent); color: var(--text-on-accent);
}
.scroll-pill.scroll-pill-standard {
  height: 36px; min-height: 36px; padding-inline: 16px; border-radius: 999px;
  color: var(--text-on-accent); background: var(--accent);
  font: 600 12px/1 var(--font-body); letter-spacing: .02em; text-transform: none;
  border: 1px solid color-mix(in srgb, var(--accent-primary-hover, var(--accent)) 65%, transparent);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--bg-page) 55%, transparent);
  backdrop-filter: none;
}
.scroll-pill.scroll-pill-standard:hover {
  color: var(--text-on-accent);
  background: var(--accent-primary-hover, var(--accent));
}
.scroll-pill.scroll-pill-standard:focus-visible {
  outline: 2px solid var(--text-primary); outline-offset: 3px;
  background: var(--accent); color: var(--text-on-accent);
}
.scroll-pill::before { content: "↓"; font-size: 13px; }
</style>
