<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="viewport" class="spreadsheet-chart-layer" aria-label="Spreadsheet charts">
    <article
      v-for="view in visibleCharts"
      :key="view.chart.id"
      class="spreadsheet-chart-card"
      :style="positionFor(view.chart.anchor)"
    >
      <header class="spreadsheet-chart-card-header">
        <h3>{{ view.chart.title || 'Untitled chart' }}</h3>
        <span>{{ view.chart.type }}</span>
      </header>
      <div class="spreadsheet-chart-card-subtitle">{{ view.series.length }} series · updates from cells</div>
      <div class="spreadsheet-chart-svg" v-html="render(view)" />
    </article>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import type { CellAddress } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetChartViewModel } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';
import { SpreadsheetChartSvgRenderer } from './SpreadsheetChartSvgRenderer';

const props = defineProps<{
  charts:readonly SpreadsheetChartViewModel[];
  activeSheetId:string;
}>();
const viewport = ref<HTMLElement | null>(null);
const viewportSize = ref({ width:0, height:0 });
const renderer = new SpreadsheetChartSvgRenderer();
const visibleCharts = computed(() => props.charts.filter(view => view.chart.sheetId === props.activeSheetId));
let resizeObserver:ResizeObserver | undefined;

onMounted(() => {
  if (!viewport.value) return;
  resizeObserver = new ResizeObserver(entries => {
    const bounds = entries[0]?.contentRect;

    if (bounds) viewportSize.value = { width:bounds.width, height:bounds.height };
  });
  resizeObserver.observe(viewport.value);
});

onBeforeUnmount(() => resizeObserver?.disconnect());

function render(view:SpreadsheetChartViewModel):string {
  return renderer.render(view);
}

function positionFor(anchor:CellAddress):Record<string,string> {
  const left = Math.max(12, Math.min(12 + anchor.col * 72, viewportSize.value.width - 544));
  const top = Math.max(12, Math.min(12 + anchor.row * 22, viewportSize.value.height - 282));

  return { left:`${ left }px`, top:`${ top }px` };
}
</script>

<style scoped>
.spreadsheet-chart-layer {
  position: absolute;
  z-index: 5;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.spreadsheet-chart-card {
  position: absolute;
  width: 520px;
  max-width: calc(100% - 24px);
  box-sizing: border-box;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  padding: 14px 16px 10px;
  color: var(--text-primary);
  background: var(--bg-page);
  box-shadow: var(--shadow-md, 0 10px 28px rgb(15 23 42 / 14%));
  pointer-events: auto;
}

.spreadsheet-chart-card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.spreadsheet-chart-card-header h3 {
  overflow: hidden;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-chart-card-header span,
.spreadsheet-chart-card-subtitle {
  color: var(--text-secondary);
  font-size: 12px;
}

.spreadsheet-chart-card-header span {
  text-transform: capitalize;
}

.spreadsheet-chart-card-subtitle {
  margin: 3px 0 6px;
}

.spreadsheet-chart-svg :deep(svg) {
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
}

@media (max-width: 560px) {
  .spreadsheet-chart-card {
    width: calc(100% - 24px);
  }
}
</style>
