<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <details v-if="grants.length" class="connected-pages-view">
    <summary>Connected pages · {{ grants.length }}</summary>
    <div class="connected-pages-body">
      <label v-if="grants.length > 1" class="connected-page-picker">
        <span>Page</span>
        <select v-model="selectedId">
          <option v-for="grant in grants" :key="grant.id" :value="grant.id">{{ titleFor(grant) }}</option>
        </select>
      </label>
      <div v-if="selectedGrant && committedRevision > 0">
        <SheetDbPageSharePanel
          :data-source="dataSource"
          :database="database"
          :grant="selectedGrant"
          :collection-id="collectionId"
          :page-title="titleFor(selectedGrant)"
          :committed-revision="committedRevision"
          @grant-updated="emit('grant-updated', $event)"
        />
      </div>
      <p v-else class="connected-page-unsaved" role="status">Save the workbook before changing public-page sharing.</p>
    </div>
  </details>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import SheetDbPageSharePanel from './share/SheetDbPageSharePanel.vue';

import type { SheetDatabase, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource } from '../types';

const props = defineProps<{
  dataSource:FilesDataSource;
  database:SheetDatabase;
  sheetId:string;
  revision:number;
  collectionId:string;
  committedRevision:number;
}>();
const emit = defineEmits<{ 'grant-updated':[grant:SheetDbPageGrant] }>();
const selectedId = ref('');
const grants = computed(() => {
  void props.revision;
  return props.database.schema().pages.filter(grant => grant.sheetId === props.sheetId && Boolean(grant.pageFileId));
});
const selectedGrant = computed(() => grants.value.find(grant => grant.id === selectedId.value) ?? grants.value[0]);

function titleFor(grant:SheetDbPageGrant):string {
  return grant.pagePath.split(/[\\/]/).filter(Boolean).at(-1) || 'Connected page';
}

watch(grants, current => {
  if (!current.some(grant => grant.id === selectedId.value)) selectedId.value = current[0]?.id ?? '';
}, { immediate:true });
</script>

<style scoped>
.connected-pages-view{margin:0 0 10px;border:1px solid var(--border-default);border-radius:10px;background:var(--bg-surface)}.connected-pages-view>summary{padding:10px 14px;color:var(--text-secondary);font-size:12px;font-weight:600;cursor:pointer}.connected-pages-body{padding:0 12px 12px}.connected-page-picker{display:flex;align-items:center;gap:8px;margin:0 0 10px;color:var(--text-secondary);font-size:12px}.connected-page-picker select{min-width:0;max-width:320px;padding:6px 8px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-page);color:var(--text-primary)}.connected-page-unsaved{margin:0;padding:12px;border-radius:8px;background:var(--bg-surface);color:var(--text-muted);font-size:12px}
</style>
