<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <IsolatedHtml v-if="reply.isolated" :html="reply.html" />
  <div v-else ref="markdownRoot" v-html="rendered" @click="onMarkdownClick" />
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, onUpdated, ref } from 'vue';
import IsolatedHtml from './IsolatedHtml.vue';
import { CopyableCodeBlockEnhancer } from './CopyableCodeBlockEnhancer';
import { ShortCellMarker } from './ShortCellMarker';
import { StructuredTableEnhancer } from './StructuredTableEnhancer';
import { A2aCardMarkup } from '../../messages/a2aCardMarkup';
import { InlineReplyMarkup } from '../../messages/InlineReplyMarkup';
import { sanitizeMarkdownHtml } from '../../messages/markdown';

const props = defineProps<{ text: string; legacyHtml?: boolean; agentMessagesAsTrace?: boolean }>();
const formatter = new InlineReplyMarkup();
const cards = new A2aCardMarkup();
const markdownRoot = ref<HTMLDivElement | null>(null);
const shortCellMarker = new ShortCellMarker();
const tableEnhancer = new StructuredTableEnhancer();
const codeBlockEnhancer = new CopyableCodeBlockEnhancer();
const reply = computed(() => formatter.render(props.agentMessagesAsTrace ? cards.strip(props.text) : props.text, props.legacyHtml));
const rendered = computed(() => sanitizeMarkdownHtml(reply.value.html));

function markMarkdownCells(): void {
  if (!markdownRoot.value) return;
  shortCellMarker.mark(markdownRoot.value);
  tableEnhancer.enhance(markdownRoot.value);
  codeBlockEnhancer.enhance(markdownRoot.value);
}

function onMarkdownClick(event: MouseEvent): void {
  if (tableEnhancer.handleClick(event)) return;
  codeBlockEnhancer.handleClick(event);
}

onMounted(markMarkdownCells);
onUpdated(markMarkdownCells);
onBeforeUnmount(() => codeBlockEnhancer.dispose());
</script>
