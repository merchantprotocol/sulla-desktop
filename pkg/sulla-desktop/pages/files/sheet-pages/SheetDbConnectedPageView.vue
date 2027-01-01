<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <aside class="connected-sites-panel" aria-label="Connected sites">
    <header class="connected-sites-header">
      <div class="header-copy">
        <div class="panel-kicker">CONNECTED SITES</div>
        <h2>{{ grants.length }} {{ grants.length === 1 ? 'page' : 'pages' }} use this sheet</h2>
      </div>
      <button class="icon-button close-button" type="button" aria-label="Close connected sites" @click="emit('close')">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </button>
    </header>

    <div class="connected-sites-body" :class="{ 'has-live-preview':Boolean(selectedGrant) }">
      <div class="connected-sites-details">
      <div v-if="grants.length" class="site-list" aria-label="Pages connected to this sheet">
        <article
          v-for="grant in grants"
          :key="grant.id"
          class="site-card"
          :class="{ selected: selectedGrant?.id === grant.id }"
        >
          <button
            class="site-card-select"
            type="button"
            :aria-pressed="selectedGrant?.id === grant.id"
            @click="selectPage(grant.id)"
          >
            <span class="site-icon" aria-hidden="true">
              <svg v-if="grant.access === 'read'" viewBox="0 0 24 24"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.5" /></svg>
              <svg v-else viewBox="0 0 24 24"><path d="M4 5.5h16v13H4zM8 9h8M8 12h5M8 15h3" /><path d="M18 15v5M15.5 17.5h5" /></svg>
            </span>
            <span class="site-name">
              <strong>{{ displayedPageTitle(grant.pageFileId || '', grant.pagePath) }}</strong>
              <small>{{ grant.pagePath }}</small>
            </span>
            <span class="access-badge" :class="{ writable: grant.access !== 'read' }">
              {{ presenter.accessLabel(grant) }}
            </span>
          </button>
          <div class="site-columns">
            <span class="site-columns-label">Can see</span>
            <span class="site-columns-names">
              {{ presenter.grantedColumnNames(grant, columns) || 'No columns granted' }}
            </span>
          </div>
          <button
            class="share-toggle"
            type="button"
            :aria-expanded="shareOpenId === grant.id"
            @click="toggleShare(grant.id)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M5 14v5h14v-5" /></svg>
            {{ shareOpenId === grant.id ? 'Hide public sharing' : 'Public sharing' }}
          </button>
          <SheetDbPageSharePanel
            v-if="shareOpenId === grant.id && committedRevision > 0"
            :data-source="dataSource"
            :grant="grant"
            :collection-id="collectionId"
            :committed-revision="committedRevision"
            @grant-updated="emit('grant-updated', $event)"
          />
          <p v-else-if="shareOpenId === grant.id" class="connected-page-unsaved" role="status">
            Save the workbook before changing public-page sharing.
          </p>
        </article>
      </div>

      <div v-else class="empty-state">
        <span class="empty-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><path d="M3 12s3.2-5.5 9-5.5S21 12 21 12s-3.2 5.5-9 5.5S3 12 3 12Z" /><circle cx="12" cy="12" r="2.5" /></svg>
        </span>
        <strong>No pages connected yet</strong>
        <span>Connect an HTML page to let it use selected columns from this sheet.</span>
      </div>

      <div class="connect-area">
        <button class="connect-button" type="button" :disabled="connectLoading" @click="openConnect">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
          {{ connectLoading ? 'Loading pages…' : 'Connect a page' }}
        </button>
        <span class="connect-note">Runs from Sulla Files · not on the internet yet</span>
      </div>

      <section v-if="connectOpen" class="connect-editor" aria-label="Connect an HTML page">
        <h3>Connect a page</h3>
        <p>Choose a page and only the columns it needs.</p>
        <p v-if="connectError" class="connect-error" role="alert">{{ connectError }}</p>
        <template v-if="pageChoices.length">
          <label class="connect-field">
            <span>Page</span>
            <select v-model="selectedPageFileId">
              <option v-for="page in pageChoices" :key="page.id" :value="page.id">
                {{ displayedPageTitle(page.id, page.path) }} · {{ page.path }}
              </option>
            </select>
          </label>
          <label class="connect-field">
            <span>Access</span>
            <select v-model="connectAccess">
              <option value="read">Read only</option>
              <option value="read-add">Can add rows</option>
            </select>
          </label>
          <fieldset class="connect-columns">
            <legend>Columns this page can see</legend>
            <label v-for="column in columns" :key="column.id" class="connect-column">
              <input v-model="connectColumnIds" type="checkbox" :value="column.id">
              <span>{{ column.name }}</span>
            </label>
          </fieldset>
        </template>
        <p v-else-if="!connectLoading && !connectError" class="connect-empty" role="status">No unconnected HTML pages are available in this Files collection.</p>
        <div class="connect-actions">
          <button class="secondary-button" type="button" @click="closeConnect">Cancel</button>
          <button
            v-if="pageChoices.length"
            class="primary-button"
            type="button"
            :disabled="!selectedPageFileId || !connectColumnIds.length"
            @click="submitConnection"
          >
            Connect page
          </button>
        </div>
      </section>

      <section v-if="selectedGrant" class="try-it-note">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16.5-.8 4.3 4.3-.8L19 8.5 15.5 5 4 16.5Z" /><path d="m13.5 7 3.5 3.5" /></svg>
        <span>{{ presenter.tryHint(selectedGrant, sheetName) }}</span>
      </section>
      </div>

      <section v-if="selectedGrant" class="live-preview" aria-label="Live page preview">
        <div class="preview-toolbar">
          <svg class="preview-globe" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" /></svg>
          <span class="preview-path" :title="selectedGrant.pagePath">{{ selectedGrant.pagePath }}</span>
          <span class="live-indicator"><i />Live from {{ sheetName }}</span>
        </div>
        <SheetDbConnectedPagePreview
          :key="selectedGrant.id"
          :data-source="dataSource"
          :database="database"
          :grant="selectedGrant"
          :collection-id="collectionId"
          :columns="columns"
          :sheet-name="sheetName"
          :revision="revision"
          :committed-revision="committedRevision"
        />
      </section>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { SheetDatabase, SheetDbColumn, SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource, FilesItem } from '../types';
import SheetDbPageSharePanel from './share/SheetDbPageSharePanel.vue';
import SheetDbConnectedPagePreview from './panel/SheetDbConnectedPagePreview.vue';
import { SheetDbConnectedPageController } from './panel/SheetDbConnectedPageController';
import { SheetDbConnectedPagePresenter } from './panel/SheetDbConnectedPagePresenter';
import { SheetDbConnectedPageTitleProvider } from './panel/SheetDbConnectedPageTitleProvider';

const props = defineProps<{
  dataSource:FilesDataSource;
  database:SheetDatabase;
  sheetId:string;
  revision:number;
  collectionId:string;
  committedRevision:number;
}>();
const emit = defineEmits<{ 'grant-updated':[grant:SheetDbPageGrant]; close:[] }>();
const presenter = new SheetDbConnectedPagePresenter();
const connection = new SheetDbConnectedPageController(props.dataSource);
const titleProvider = new SheetDbConnectedPageTitleProvider(props.dataSource, props.collectionId);
const selectedId = ref('');
const shareOpenId = ref('');
const connectOpen = ref(false);
const connectLoading = ref(false);
const connectError = ref('');
const pageChoices = ref<FilesItem[]>([]);
const pageTitles = ref<Record<string, string>>({});
const selectedPageFileId = ref('');
const connectAccess = ref<'read' | 'read-add'>('read');
const connectColumnIds = ref<string[]>([]);

const grants = computed(() => {
  void props.revision;
  return props.database.schema().pages.filter(grant => grant.sheetId === props.sheetId && Boolean(grant.pageFileId));
});
const selectedGrant = computed(() => grants.value.find(grant => grant.id === selectedId.value) ?? grants.value[0]);
const columns = computed<SheetDbColumn[]>(() => {
  void props.revision;
  return props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.columns ?? [];
});
const sheetName = computed(() => {
  void props.revision;
  return props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.sheetName || 'this sheet';
});

watch(grants, current => {
  if (!current.some(grant => grant.id === selectedId.value)) selectedId.value = current[0]?.id ?? '';
}, { immediate:true });
watch([grants, pageChoices], async([currentGrants, currentChoices]) => {
  const pages = new Map<string, string>();
  for (const grant of currentGrants) if (grant.pageFileId) pages.set(grant.pageFileId, grant.pagePath);
  for (const page of currentChoices) pages.set(page.id, page.path);
  const titles = await Promise.all([...pages].map(async([fileId, path]) => [fileId, await titleProvider.titleFor(fileId, path)] as const));
  pageTitles.value = { ...pageTitles.value, ...Object.fromEntries(titles) };
}, { immediate:true });

function displayedPageTitle(fileId:string, path:string):string {
  return pageTitles.value[fileId] || presenter.pageTitle(path);
}

function selectPage(grantId:string):void {
  selectedId.value = grantId;
}

function toggleShare(grantId:string):void {
  shareOpenId.value = shareOpenId.value === grantId ? '' : grantId;
}

function closeConnect():void {
  connectOpen.value = false;
  connectError.value = '';
  pageChoices.value = [];
  selectedPageFileId.value = '';
  connectColumnIds.value = [];
}

async function openConnect():Promise<void> {
  connectOpen.value = true;
  connectLoading.value = true;
  connectError.value = '';
  try {
    pageChoices.value = await connection.availablePages(props.database, props.collectionId);
    selectedPageFileId.value = pageChoices.value[0]?.id ?? '';
  }
  catch (error) {
    connectError.value = error instanceof Error ? error.message : String(error);
  }
  finally {
    connectLoading.value = false;
  }
}

function submitConnection():void {
  try {
    const grant = connection.createGrant(props.database, props.sheetId, selectedPageFileId.value, connectAccess.value, connectColumnIds.value);
    selectedId.value = grant.id;
    emit('grant-updated', grant);
    closeConnect();
  }
  catch (error) {
    connectError.value = error instanceof Error ? error.message : String(error);
  }
}
</script>

<style scoped>
.connected-sites-panel{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--bg-surface);color:var(--text-primary);border-left:1px solid var(--border-default)}
.connected-sites-header{display:flex;align-items:flex-start;gap:10px;padding:14px 10px 12px 16px;border-bottom:1px solid var(--border-default);flex:none}
.header-copy{flex:1;min-width:0}.panel-kicker{font-size:11px;font-weight:600;letter-spacing:.06em;color:var(--text-secondary)}.connected-sites-header h2{margin:3px 0 0;font-size:17px;font-weight:600;letter-spacing:-.02em;line-height:1.2}
.icon-button{display:grid;place-items:center;flex:none;width:30px;height:30px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--text-secondary);cursor:pointer}.icon-button:hover{background:var(--bg-hover);color:var(--text-primary)}.icon-button svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}
.connected-sites-body{display:flex;flex:1;flex-direction:column;gap:12px;min-height:0;overflow:auto;padding:12px 12px 16px;scrollbar-gutter:stable}.connected-sites-details{display:flex;min-width:0;flex-direction:column;gap:12px}
.site-list{display:grid;gap:8px}.site-card{min-width:0;padding:0 10px 8px;border-radius:12px;background:var(--bg-page);box-shadow:inset 0 0 0 1px var(--border-default)}.site-card.selected{box-shadow:inset 0 0 0 1.5px var(--accent-primary)}
.site-card-select{display:grid;grid-template-columns:28px minmax(0,1fr) auto;gap:2px 8px;align-items:center;width:100%;padding:10px 0 8px;border:0;background:transparent;text-align:left;color:inherit;cursor:pointer}
.site-icon{display:grid;place-items:center;width:28px;height:28px;border-radius:8px;background:var(--bg-surface);color:var(--text-secondary);box-shadow:inset 0 0 0 1px var(--border-default)}.site-icon svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.site-name{display:block;min-width:0}.site-name strong{display:block;overflow:hidden;color:var(--text-primary);font-size:13px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}.site-name small{display:block;overflow:hidden;margin-top:2px;color:var(--text-secondary);font:11px ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}
.access-badge{display:inline-flex;align-items:center;min-height:23px;padding:0 8px;border-radius:999px;background:var(--bg-surface-alt);color:var(--text-secondary);font-size:10.5px;font-weight:600;white-space:nowrap}.access-badge.writable{background:var(--bg-warning);color:var(--status-warning)}
.site-columns{display:flex;gap:7px;padding:0 0 7px;color:var(--text-secondary);font-size:11px;line-height:1.4}.site-columns-label{flex:none;color:var(--text-muted)}.site-columns-names{min-width:0;color:var(--text-primary)}
.share-toggle{display:flex;align-items:center;gap:6px;width:100%;padding:7px 0 0;border:0;border-top:1px solid var(--border-subtle);background:transparent;color:var(--accent-primary-hover);font-size:11.5px;text-align:left;cursor:pointer}.share-toggle svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.connected-page-unsaved{margin:8px 0 0;padding:10px;border-radius:8px;background:var(--bg-surface);color:var(--text-muted);font-size:11px;line-height:1.45}
.empty-state{display:grid;justify-items:start;gap:6px;padding:14px 12px;border-radius:11px;background:var(--bg-page);box-shadow:inset 0 0 0 1px var(--border-default)}.empty-icon{display:grid;place-items:center;width:30px;height:30px;border-radius:9px;background:var(--bg-surface);color:var(--text-secondary)}.empty-icon svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.6}.empty-state strong{font-size:13px;font-weight:600}.empty-state span:last-child{color:var(--text-secondary);font-size:11.5px;line-height:1.45}
.connect-area{display:grid;justify-items:start;gap:5px}.connect-button{display:inline-flex;align-items:center;gap:5px;padding:5px 2px;border:0;background:transparent;color:var(--accent-primary-hover);font-size:12.5px;font-weight:500;cursor:pointer}.connect-button:hover{text-decoration:underline}.connect-button:disabled{opacity:.65;cursor:default}.connect-button svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round}.connect-note{padding-left:6px;color:var(--text-secondary);font-size:11px;line-height:1.35}
.connect-editor{display:grid;gap:9px;padding:12px;border:1px solid var(--border-default);border-radius:10px;background:var(--bg-page)}.connect-editor h3{margin:0;font-size:13px;font-weight:600}.connect-editor>p{margin:0;color:var(--text-secondary);font-size:11px;line-height:1.4}.connect-field{display:grid;gap:4px;color:var(--text-secondary);font-size:11px}.connect-field select{min-width:0;width:100%;padding:7px 8px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-surface);color:var(--text-primary);font:inherit}.connect-columns{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin:0;padding:8px;border:1px solid var(--border-subtle);border-radius:8px}.connect-columns legend{padding:0 3px;color:var(--text-secondary);font-size:10.5px}.connect-column{display:flex;align-items:center;gap:5px;min-width:0;color:var(--text-primary);font-size:11px}.connect-column input{accent-color:var(--accent-primary)}.connect-column span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.connect-error{color:var(--status-error)!important}.connect-empty{padding:7px 0}.connect-actions{display:flex;justify-content:flex-end;gap:7px}.secondary-button,.primary-button{padding:6px 9px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-surface);color:var(--text-primary);font-size:11px;cursor:pointer}.primary-button{border-color:var(--accent-primary);background:var(--accent-primary);color:var(--text-on-accent)}.primary-button:disabled{opacity:.5;cursor:default}
.try-it-note{display:flex;gap:8px;padding:10px 11px;border-radius:9px;background:var(--bg-surface-alt);color:var(--text-secondary);font-size:11px;line-height:1.45}.try-it-note svg{flex:none;width:14px;height:14px;margin-top:1px;fill:none;stroke:var(--accent-primary-hover);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.live-preview{overflow:hidden;border-radius:12px;background:var(--bg-page);box-shadow:var(--shadow-raised,0 5px 16px rgb(0 0 0 / .08)),inset 0 0 0 1px var(--border-default)}.preview-toolbar{display:flex;align-items:center;gap:6px;min-height:36px;padding:0 8px 0 10px;border-bottom:1px solid var(--border-default);background:var(--bg-surface);color:var(--text-secondary);font-size:10.5px}.preview-globe{flex:none;width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.6}.preview-path{flex:1;min-width:0;overflow:hidden;padding:5px 7px;border-radius:6px;background:var(--bg-page);font:10px ui-monospace,SFMono-Regular,Menlo,monospace;text-overflow:ellipsis;white-space:nowrap}.live-indicator{display:flex;flex:none;align-items:center;gap:5px;color:var(--text-secondary);font-size:10px;white-space:nowrap}.live-indicator i{width:6px;height:6px;border-radius:50%;background:var(--status-success);box-shadow:0 0 0 2px var(--bg-success)}
@media (min-width: 960px){.connected-sites-body.has-live-preview{display:grid;grid-template-columns:minmax(0,.9fr) minmax(0,1.1fr);align-content:start;align-items:start}.connected-sites-body.has-live-preview .live-preview{min-width:0}}
@media (max-width:390px){.connected-sites-header{padding-left:12px}.connected-sites-body{padding-right:9px;padding-left:9px}.site-card-select{grid-template-columns:26px minmax(0,1fr);gap:2px 7px}.access-badge{grid-column:2;justify-self:start}.preview-toolbar{gap:4px;padding-right:6px;padding-left:7px}.live-indicator{font-size:9px}}
</style>
