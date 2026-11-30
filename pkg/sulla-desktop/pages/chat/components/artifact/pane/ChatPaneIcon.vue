<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <svg class="cpane-icon" aria-hidden="true" viewBox="0 0 24 24"><path :d="path" /></svg>
</template>

<script setup lang="ts">
import { computed } from 'vue';

/** The mockup's 18px outlined glyphs (revision 2). */
const props = defineProps<{ name: 'document' | 'browser' | 'pdf' | 'image' | 'media' | 'open' | 'expand' | 'close' }>();

const paths: Record<typeof props.name, string> = {
  document: 'M5 2h9l5 5v15H5z M14 2v6h5 M8 12h8 M8 16h6',
  browser:  'M3 4h18v16H3z M3 9h18',
  pdf:      'M4 3h16v18H4z M8 8h8 M8 12h8 M8 16h5',
  image:    'M3 4h18v16H3z M3 16l5-5 4 4 3-3 6 6 M15.5 8.5h.01',
  media:    'M3 4h18v16H3z M10 9v6l5-3z',
  open:     'M13 4h7v7 M20 4l-9 9 M10 6H4v14h14v-6',
  expand:   'M9 4H4v5 M15 4h5v5 M4 15v5h5 M20 15v5h-5',
  close:    'M6 6l12 12 M18 6L6 18',
};

const path = computed(() => paths[props.name]);
</script>

<style scoped>
.cpane-icon { flex: none; width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
</style>
