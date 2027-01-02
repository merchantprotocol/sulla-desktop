<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="spreadsheet-formatting-toolbar sm-ftbar" role="toolbar" aria-label="Cell formatting and sheet tools">
    <button type="button" aria-label="Bold" title="Bold" :disabled="formatDisabled" :aria-pressed="selectedStyle.bold" @click="emit('format', { bold:!selectedStyle.bold })">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h6a4 4 0 0 1 0 8H5zM5 11h7a4 4 0 0 1 0 8H5z" /></svg>
    </button>
    <button type="button" aria-label="Italic" title="Italic" :disabled="formatDisabled" :aria-pressed="selectedStyle.italic" @click="emit('format', { italic:!selectedStyle.italic })">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15 3H8M12 17H5M13 3 7 17" /></svg>
    </button>
    <span class="spreadsheet-tool-separator" aria-hidden="true" />
    <button type="button" aria-label="Align left" title="Align left" :disabled="formatDisabled" :aria-pressed="selectedStyle.horizontalAlign === 'left'" @click="emit('format', { horizontalAlign:'left' })">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M3 8h9M3 12h14M3 16h9" /></svg>
    </button>
    <button type="button" aria-label="Align centre" title="Align centre" :disabled="formatDisabled" :aria-pressed="selectedStyle.horizontalAlign === 'center'" @click="emit('format', { horizontalAlign:'center' })">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M5 8h10M3 12h14M5 16h10M10 2v16" /></svg>
    </button>
    <button type="button" aria-label="Align right" title="Align right" :disabled="formatDisabled" :aria-pressed="selectedStyle.horizontalAlign === 'right'" @click="emit('format', { horizontalAlign:'right' })">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M8 8h9M3 12h14M8 16h9" /></svg>
    </button>
    <span class="spreadsheet-tool-separator" aria-hidden="true" />
    <button type="button" class="spreadsheet-db-text-button" aria-label="Currency format" title="Currency" :disabled="formatDisabled" :aria-pressed="selectedStyle.numberFormat === 'currency'" @click="emit('format', { numberFormat:'$#,##0.00' })">$</button>
    <button type="button" class="spreadsheet-db-text-button" aria-label="Percent format" title="Percent" :disabled="formatDisabled" :aria-pressed="selectedStyle.numberFormat === 'percent'" @click="emit('format', { numberFormat:'0%' })">%</button>
    <span class="spreadsheet-tool-separator" aria-hidden="true" />
    <button type="button" aria-label="Sort" title="Sort selected column" :disabled="sortFilterDisabled" @click="emit('sort')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 4v12M2.5 13 5 16l2.5-3M15 16V4m-2.5 3L15 4l2.5 3" /></svg><span>Sort</span>
    </button>
    <button type="button" aria-label="Filter" title="Filter" :disabled="sortFilterDisabled" @click="emit('filter')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14l-5.5 6v5l-3 1v-6z" /></svg><span>Filter</span>
    </button>
    <span class="spreadsheet-tool-separator" aria-hidden="true" />
    <button type="button" aria-label="Freeze header row" title="Freeze header row" :disabled="formatDisabled" :aria-pressed="freezeHeader" @click="emit('toggle-freeze')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M6 3v14M4 4l12 12" /></svg><span>Freeze</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import type { SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetSelectedCellStyleState } from './SpreadsheetDocumentMenuContracts';

defineProps<{
  formatDisabled:boolean;
  sortFilterDisabled:boolean;
  freezeHeader:boolean;
  selectedStyle:SpreadsheetSelectedCellStyleState;
}>();
const emit = defineEmits<{
  format:[style:SpreadsheetStylePatch];
  sort:[];
  filter:[];
  'toggle-freeze':[];
}>();
</script>
