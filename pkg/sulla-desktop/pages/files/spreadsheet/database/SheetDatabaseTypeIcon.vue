<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <svg
    class="database-type-icon"
    :width="size"
    :height="size"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path v-for="(path, index) in iconPaths" :key="index" :d="path.d" :fill="path.filled ? 'currentColor' : 'none'" />
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { SheetDatabaseTypeIconRegistry } from './SheetDatabaseTypeIconRegistry';

/** Public API: `type` accepts any database type string; `size` is the SVG box in pixels (default 14). */
const props = withDefaults(defineProps<{ type:string; size?:number }>(), { size:14 });
const registry = new SheetDatabaseTypeIconRegistry();
const iconPaths = computed(() => registry.paths(props.type));
</script>

<style scoped>
.database-type-icon{display:block;flex:0 0 auto}
</style>
