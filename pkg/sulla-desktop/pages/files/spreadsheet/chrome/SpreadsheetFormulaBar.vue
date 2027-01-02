<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="spreadsheet-formula-bar" aria-label="Selected typed cell" @keydown.esc.stop.prevent="emit('focus-grid')">
    <span class="spreadsheet-database-name-box">{{ selection?.address || '—' }}</span>
    <span class="spreadsheet-database-fx" aria-hidden="true">fx</span>
    <input
      v-model="draft"
      aria-label="Cell value"
      :placeholder="selection ? 'Enter a value' : 'Select a typed cell'"
      :disabled="!selection || Boolean(selection.readOnly)"
      @keydown.enter.prevent="commit"
    />
    <span v-if="selection" class="spreadsheet-database-formula-hint">{{ selection.columnName }} · {{ selection.typeHint }}</span>
    <span v-if="selection?.readOnly" class="spreadsheet-formula-readonly" role="status">Read only</span>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';

import type { SpreadsheetDatabaseSelection } from '../SpreadsheetEditorController';

const props = defineProps<{ selection:SpreadsheetDatabaseSelection | null }>();
const emit = defineEmits<{ commit:[rawValue:string]; 'focus-grid':[] }>();
const draft = ref('');

watch(() => [props.selection?.address, props.selection?.rawFormula, props.selection?.value] as const, () => {
  draft.value = props.selection?.rawFormula ? `=${props.selection.rawFormula}` : props.selection?.value ?? '';
}, { immediate:true });

function commit():void {
  if (!props.selection || props.selection.readOnly) return;
  emit('commit', draft.value);
  emit('focus-grid');
}
</script>
