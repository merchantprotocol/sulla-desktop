<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- Changed lines with two lines of context; unchanged runs fold into a row that expands. -->
<template>
  <div class="pa-lines" role="region" aria-label="Changes since the published version">
    <template v-for="(segment, index) in segments" :key="index">
      <div v-if="segment.type === 'row'" class="pa-ln" :data-t="segment.row.mark">
        <span>{{ segment.row.oldNumber ?? '' }}</span><span>{{ segment.row.newNumber ?? '' }}</span><span>{{ markLabel(segment.row.mark) }}</span><span v-html="lineHtml(segment.row.text)" />
      </div>
      <button v-else type="button" class="pa-gap" @click="$emit('expand', index)">
        <svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 8h.01M8 8h.01M11 8h.01" stroke-width="2.2" /></svg>{{ segment.rows.length }} unchanged lines
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { InlineCodeHighlighter } from '../files/inline/InlineCodeHighlighter';
import type { PublishDiffMark, PublishDiffSegment } from '../../services/publishApproval/PublishLineDiffer';

const props = defineProps<{ segments: PublishDiffSegment[]; language: string }>();
defineEmits<{ expand: [index: number] }>();

const highlighter = new InlineCodeHighlighter();

function markLabel(mark: PublishDiffMark): string {
  return mark === '+' ? '+' : mark === '-' ? '−' : '';
}

// Prose formats stay plain, like the mockup; code gets the shared inline highlighter.
const PLAIN = new Set(['md', 'markdown', 'mdx', 'txt', 'csv', 'tsv', 'html', 'htm']);
const escaper = document.createElement('span');

function lineHtml(text: string): string {
  if (!text) return ' ';
  if (PLAIN.has(props.language)) { escaper.textContent = text; return escaper.innerHTML; }
  return highlighter.highlight(text, props.language, 1).lines[0]?.html || ' ';
}
</script>

<style scoped>
.pa-lines { font: 12.5px/20px var(--font-mono); padding: 6px 0; min-width: max-content; }
.pa-ln { display: grid; grid-template-columns: 40px 40px 18px minmax(0, 1fr); white-space: pre; }
.pa-ln > span:not(:last-child) { color: var(--text-muted); text-align: right; padding-right: 10px; user-select: none; font-variant-numeric: tabular-nums; }
.pa-ln > span:nth-child(3) { text-align: center; padding: 0; }
.pa-ln > span:last-child { padding-right: 16px; color: var(--text-primary); }
.pa-ln[data-t="+"] { background: var(--bg-success); }
.pa-ln[data-t="+"] > span:nth-child(3) { color: var(--text-success); }
.pa-ln[data-t="-"] { background: var(--bg-error); }
.pa-ln[data-t="-"] > span:nth-child(3) { color: var(--text-error); }
.pa-ln[data-t="-"] > span:last-child { color: var(--text-secondary); }
.pa-ln :deep(.inline-code-keyword) { color: var(--approval-primary-hover, #235f78); font-weight: 500; }
.pa-ln :deep(.inline-code-string) { color: var(--text-secondary); }
.pa-ln :deep(.inline-code-comment) { color: var(--text-muted); }
.pa-gap { display: flex; align-items: center; gap: 8px; width: 100%; height: 28px; padding: 0 14px 0 52px; margin: 2px 0; border: 0; background: var(--bg-surface); color: var(--text-secondary); font: 12px var(--font-sans, var(--font-body)); text-align: left; cursor: pointer; transition: background 120ms cubic-bezier(.22,1,.36,1), color 120ms cubic-bezier(.22,1,.36,1); }
.pa-gap:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.pa-i { width: 14px; height: 14px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
@container (max-width: 640px) {
  .pa-ln { grid-template-columns: 0 34px 16px minmax(0, 1fr); }
  .pa-ln > span:first-child { visibility: hidden; padding: 0; }
}
</style>
