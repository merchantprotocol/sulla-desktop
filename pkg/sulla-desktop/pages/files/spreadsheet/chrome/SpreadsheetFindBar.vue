<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="spreadsheet-find-bar" role="search" aria-label="Find in spreadsheet">
    <input ref="queryInput" v-model="draft" aria-label="Find text" placeholder="Find in sheet…" @input="emit('query', draft)" @keydown.enter.prevent="step" />
    <span class="spreadsheet-find-count" role="status">{{ countLabel }}</span>
    <button type="button" aria-label="Previous match" title="Previous match" :disabled="!query || total === 0" @click="emit('step', -1)">↑</button>
    <button type="button" aria-label="Next match" title="Next match" :disabled="!query || total === 0" @click="emit('step', 1)">↓</button>
    <button type="button" aria-label="Close find" title="Close find" @click="emit('close')">×</button>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';

const props = defineProps<{ query:string; total:number; activeIndex:number }>();
const emit = defineEmits<{ query:[query:string]; step:[delta:1 | -1]; close:[] }>();
const draft = ref(props.query);
const queryInput = ref<HTMLInputElement | null>(null);
const countLabel = computed(() => !props.query ? '—' : props.total ? `${props.activeIndex + 1} of ${props.total}` : '0 results');

watch(() => props.query, query => { draft.value = query; });
onMounted(async () => { await nextTick(); queryInput.value?.focus(); queryInput.value?.select(); });

function step(event:KeyboardEvent):void {
  emit('step', event.shiftKey ? -1 : 1);
}
</script>
