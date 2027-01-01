<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-page-public" aria-label="Public page sharing">
    <div class="public-heading">
      <div><b>Make page public</b><span>Anyone with the link can view this page copy</span></div>
      <span v-if="publicEnabled" class="state-on">On</span>
      <span v-else class="state-off">Off</span>
    </div>
    <p class="explain">The published copy contains only the granted columns and filtered rows. It never contains the workbook or hidden columns; public forms are read-only.</p>
    <div v-if="publicEnabled && url" class="url-row">
      <input :value="url" readonly aria-label="Public page URL" @focus="($event.target as HTMLInputElement).select()">
      <button type="button" :disabled="busy" @click="copyUrl">{{ copied ? 'Copied' : 'Copy link' }}</button>
    </div>
    <p v-if="status" class="status" role="status">{{ status }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <button v-if="!publicEnabled" class="action primary" type="button" :disabled="busy || !canPublish" @click="publish">
      {{ busy ? 'Publishing…' : 'Make page public' }}
    </button>
    <button v-else class="action danger" type="button" :disabled="busy || !canUnpublish" @click="unpublish">
      {{ busy ? 'Turning off…' : 'Turn off' }}
    </button>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource } from '../../types';
import { SheetDbPageRefreshScheduler, SheetDbPageShareController } from './SheetDbPageShareController';

const props = defineProps<{
  dataSource:FilesDataSource;
  grant:SheetDbPageGrant;
  collectionId:string;
  /** Bump only after the workbook version containing a sheet change is saved. */
  committedRevision:number;
}>();
defineEmits<{ 'grant-updated':[grant:SheetDbPageGrant] }>();

const busy = ref(false);
const copied = ref(false);
const url = ref('');
const error = ref('');
const status = ref('');
const localGrant = ref<SheetDbPageGrant>(props.grant);
const publicEnabled = computed(() => localGrant.value.publicLink?.enabled === true);
const canPublish = computed(() => Boolean(props.dataSource.publishSheetDbPage));
const canUnpublish = computed(() => Boolean(props.dataSource.unpublishSheetDbPage));
const publication = new SheetDbPageShareController(props.dataSource, props.collectionId);
const refreshes = new SheetDbPageRefreshScheduler(async() => {
  if (publicEnabled.value) await publish(true);
});
let publishTask:Promise<void> | undefined;

async function loadLink():Promise<void> {
  const linkId = localGrant.value.publicLink?.linkId;
  if (!linkId || !props.dataSource.listPublicLinks) return;
  try { url.value = (await props.dataSource.listPublicLinks()).find(link => link.id === linkId)?.url ?? ''; }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
}

async function publish(isRefresh = false):Promise<void> {
  if (publishTask) {
    if (!isRefresh) return;
    await publishTask;
  }
  const task = async():Promise<void> => {
    busy.value = true; error.value = ''; status.value = '';
    try {
      const receipt = await publication.publish(localGrant.value);
      url.value = receipt.url;
      localGrant.value = { ...localGrant.value, publicLink:{ enabled:true, linkId:receipt.linkId, publishedFileId:receipt.publishedFileId, publishedPath:receipt.publishedPath } };
      status.value = isRefresh ? 'Public page refreshed.' : 'Public page is live.';
    }
    catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
    finally { busy.value = false; }
  };
  publishTask = task();
  try { await publishTask; } finally { publishTask = undefined; }
}

async function unpublish():Promise<void> {
  if (busy.value) return;
  busy.value = true; error.value = ''; status.value = '';
  try {
    await publication.revoke(localGrant.value);
    url.value = '';
    localGrant.value = { ...localGrant.value, publicLink:{ enabled:false } };
    status.value = 'The link was revoked and the generated copy was deleted.';
  }
  catch (cause) { error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { busy.value = false; }
}

async function copyUrl():Promise<void> {
  if (!url.value) return;
  try { await navigator.clipboard.writeText(url.value); copied.value = true; window.setTimeout(() => { copied.value = false; }, 1200); }
  catch { error.value = 'Could not copy the link. Select the URL and copy it manually.'; }
}

watch(() => props.committedRevision, (revision, previous) => {
  if (revision !== previous && publicEnabled.value) refreshes.schedule();
});
watch(() => [props.grant.id, props.grant.publicLink?.linkId, props.grant.publicLink?.enabled] as const, () => {
  localGrant.value = props.grant;
  void loadLink();
}, { immediate:true });
onBeforeUnmount(() => refreshes.dispose());
</script>

<style scoped>
.sheet-page-public{padding:14px 16px;border:1px solid var(--border-default);border-radius:10px;background:var(--bg-surface);font-size:11px}.public-heading{display:flex;justify-content:space-between;align-items:center;gap:12px}.public-heading b,.public-heading span{display:block}.public-heading b{font-size:13px}.public-heading span,.explain,.status,.error{font-size:11px}.public-heading span{color:var(--text-muted)}.public-heading .state-on{color:var(--status-success)}.explain{margin:8px 0;color:var(--text-secondary);line-height:1.45}.url-row{display:flex;gap:8px;margin:10px 0}.url-row input{min-width:0;flex:1;padding:7px 9px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-page);color:var(--accent-primary-hover);font-size:11px}.url-row button,.action{padding:7px 11px;border:1px solid var(--border-default);border-radius:8px;background:var(--bg-surface);color:var(--text-primary);font:inherit;font-weight:500}.action.primary{border-color:var(--accent-primary);background:var(--accent-primary);color:var(--text-on-accent)}.action.danger{color:var(--status-error)}button:disabled{opacity:.55}.status{color:var(--text-secondary)}.error{color:var(--status-error)}
</style>
