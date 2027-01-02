<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="root" class="spreadsheet-formula-bar" aria-label="Selected typed cell" @keydown.esc.stop.prevent="closeFunctions">
    <span class="spreadsheet-database-name-box">{{ selection?.address || '—' }}</span>
    <span class="spreadsheet-database-fx" aria-hidden="true">fx</span>
    <input
      ref="valueInput"
      v-model="draft"
      aria-label="Cell value or formula"
      :placeholder="selection ? 'Enter a value or formula' : 'Select a typed cell'"
      :disabled="!selection || Boolean(selection.readOnly)"
      @keydown.enter.prevent="commit"
    />
    <span v-if="selection" class="spreadsheet-database-formula-hint">{{ selection.columnName }} · {{ selection.typeHint }}</span>
    <span v-if="selection?.readOnly" class="spreadsheet-formula-readonly" role="status">Read only</span>
    <div class="spreadsheet-formula-functions">
      <button type="button" :disabled="!selection || Boolean(selection.readOnly)" aria-label="Insert function" :aria-expanded="functionsOpen" @click="functionsOpen = !functionsOpen">ƒx</button>
      <div v-if="functionsOpen" role="menu" aria-label="Quick insert function">
        <button v-for="name in functions" :key="name" type="button" role="menuitem" @click="insertFunction(name)">{{ name }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { SpreadsheetDatabaseSelection } from '../SpreadsheetEditorController';

const props = defineProps<{ selection:SpreadsheetDatabaseSelection | null }>();
const emit = defineEmits<{ commit:[rawValue:string]; 'focus-grid':[] }>();
const functions:readonly string[] = ['SUM', 'AVERAGE', 'COUNT', 'IF', 'MIN', 'MAX', 'CONCAT'];
const root = ref<HTMLElement | null>(null);
const valueInput = ref<HTMLInputElement | null>(null);
const draft = ref('');
const functionsOpen = ref(false);

watch(() => [props.selection?.address, props.selection?.rawFormula, props.selection?.value] as const, () => {
  draft.value = props.selection?.rawFormula ? `=${props.selection.rawFormula}` : props.selection?.value ?? '';
}, { immediate:true });

function commit():void {
  if (!props.selection || props.selection.readOnly) return;
  emit('commit', draft.value);
  functionsOpen.value = false;
  emit('focus-grid');
}

async function insertFunction(name:string):Promise<void> {
  if (!props.selection || props.selection.readOnly) return;
  draft.value = `=${name}(`;
  functionsOpen.value = false;
  await nextTick();
  const input = valueInput.value;
  if (!input) return;
  input.focus();
  input.setSelectionRange(draft.value.length, draft.value.length);
}

function closeFunctions():void {
  if (functionsOpen.value) {
    functionsOpen.value = false;
    return;
  }
  emit('focus-grid');
}

function onOutsidePointerDown(event:PointerEvent):void {
  if (!(event.target instanceof Node) || root.value?.contains(event.target)) return;
  functionsOpen.value = false;
}

onMounted(() => document.addEventListener('pointerdown', onOutsidePointerDown));
onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutsidePointerDown));
</script>
