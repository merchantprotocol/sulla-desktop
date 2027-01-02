<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="connected-page-preview">
    <iframe
      ref="frame"
      v-show="previewUrl"
      class="page-frame"
      :src="previewUrl || undefined"
      :title="`${pageTitle} live preview`"
      sandbox="allow-scripts allow-forms allow-popups allow-modals"
      :aria-hidden="!previewUrl"
    />
    <div v-if="!previewUrl" class="data-fallback" role="status">
      <div class="fallback-brand"><span class="brand-mark">↗</span><strong>Live from {{ sheetName }}</strong><span>{{ pageTitle }}</span></div>
      <div class="fallback-content">
        <span class="fallback-label">{{ loading ? 'Opening saved page preview…' : 'Live granted data' }}</span>
        <p v-if="previewError" class="fallback-error">The page preview could not be opened. Showing only the columns granted to this page.</p>
        <div class="fallback-table-wrap">
          <table>
            <thead><tr><th v-for="column in grantedColumns" :key="column.id">{{ column.name }}</th></tr></thead>
            <tbody>
              <tr v-for="row in rows" :key="row.rowId">
                <td v-for="column in grantedColumns" :key="column.id">{{ presenter.cellText(row.values[column.id], column) }}</td>
              </tr>
              <tr v-if="!rows.length"><td :colspan="Math.max(1, grantedColumns.length)">No records in this page’s granted rows yet.</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SheetDatabase, SheetDbColumn, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource } from '../../types';
import { SheetDbConnectedPagePreviewController } from './SheetDbConnectedPagePreviewController';
import { SheetDbConnectedPagePresenter } from './SheetDbConnectedPagePresenter';

const props = defineProps<{
  dataSource:FilesDataSource;
  database:SheetDatabase;
  grant:SheetDbPageGrant;
  collectionId:string;
  columns:SheetDbColumn[];
  sheetName:string;
  revision:number;
  committedRevision:number;
}>();

const presenter = new SheetDbConnectedPagePresenter();
const controller = new SheetDbConnectedPagePreviewController(props.dataSource, props.collectionId);
const frame = ref<HTMLIFrameElement>();
const previewUrl = ref('');
const loading = ref(false);
const previewError = ref(false);
let loadGeneration = 0;
let mounted = false;

const pageTitle = computed(() => presenter.pageTitle(props.grant.pagePath));
const grantedColumns = computed(() => presenter.grantedColumns(props.grant, props.columns));
const rows = computed(() => {
  void props.revision;
  return props.database.listRows(props.grant.sheetId, {
    columnIds:props.grant.columnIds,
    ...(props.grant.filters ? { filters:props.grant.filters } : {}),
    limit:3,
  });
});

async function loadPreview():Promise<void> {
  const generation = ++loadGeneration;
  previewUrl.value = '';
  previewError.value = false;
  loading.value = true;
  await nextTick();
  try {
    const url = await controller.open(props.grant.pageFileId);
    if (!mounted || generation !== loadGeneration) return;
    previewUrl.value = url;
    previewError.value = !url;
    await nextTick();
    if (url) controller.renderSavedPage();
  }
  catch {
    if (generation === loadGeneration) previewError.value = true;
  }
  finally {
    if (generation === loadGeneration) loading.value = false;
  }
}

onMounted(() => {
  mounted = true;
  if (frame.value) controller.attach(frame.value);
  void loadPreview();
});
watch(() => props.grant.pageFileId, () => {
  if (mounted) void loadPreview();
});
watch(() => props.committedRevision, (revision, previousRevision) => {
  if (mounted && revision !== previousRevision && previewError.value) void loadPreview();
});
onBeforeUnmount(() => {
  mounted = false;
  loadGeneration += 1;
  controller.dispose();
});
</script>

<style scoped>
.connected-page-preview{min-height:250px;background:#fff;color:#1c2321}.page-frame{display:block;width:100%;height:365px;border:0;background:#fff;color-scheme:light}
.data-fallback{min-height:250px;background:#fff;color:#1c2321;font:12px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}.fallback-brand{display:flex;align-items:center;gap:8px;min-height:42px;padding:8px 11px;border-bottom:1px solid #e3e8e6}.brand-mark{display:grid;place-items:center;width:22px;height:22px;border-radius:6px;background:#1f5f46;color:#fff;font-weight:700}.fallback-brand strong{font-size:11.5px}.fallback-brand>span:last-child{margin-left:auto;color:#5b6663;font-size:10px}.fallback-content{padding:14px 12px}.fallback-label{display:block;margin-bottom:8px;color:#5b6663;font-size:10.5px;font-weight:600}.fallback-error{margin:0 0 9px;color:#8b3d37;font-size:11px}.fallback-table-wrap{overflow:auto;border:1px solid #e3e8e6;border-radius:8px}table{width:max-content;min-width:100%;border-collapse:collapse;background:#fff;font-size:11px}th,td{max-width:none;padding:7px 8px;border-bottom:1px solid #e3e8e6;text-align:left;vertical-align:top;white-space:nowrap;word-break:normal;overflow-wrap:normal}th{background:#f4f7f6;color:#5b6663;font-size:10px;font-weight:600}tr:last-child td{border-bottom:0}
</style>
