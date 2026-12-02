<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <main class="plugin-marketplace-detail">
    <button type="button" class="plugin-back" @click="emit('close')">‹ <span>Plugins</span></button>
    <section class="plugin-hero">
      <div class="plugin-identity">
        <div class="plugin-identity-row">
          <div class="plugin-mark" aria-hidden="true">
            <img v-if="installed?.iconDataUrl" :src="installed.iconDataUrl" alt="" draggable="false">
            <span v-else>◈</span>
          </div>
          <div>
            <div class="plugin-chips"><span class="plugin-chip plugin-kind">Plugin</span><span class="plugin-chip">v{{ listing.version }}</span></div>
            <h1>{{ listing.name }}</h1>
            <p class="plugin-author">{{ listing.author }}</p>
          </div>
        </div>
        <p class="plugin-tagline">{{ listing.description || 'A sandboxed plugin for Sulla Desktop.' }}</p>
        <p class="plugin-summary">Plugins run in an isolated view. They only receive the permissions you approve, and only for the chat you open.</p>
        <div class="plugin-actions">
          <button type="button" class="plugin-primary" :disabled="!canInstall" @click="openConsent">
            {{ actionLabel }}
          </button>
          <span v-if="installed && !updateAvailable" class="plugin-installed-label">Installed</span>
          <span v-else class="plugin-cta-note">Review the verified permissions before installing.</span>
        </div>
        <p v-if="!listingInstallable" class="plugin-error" role="alert">This plugin is not approved for installation.</p>
        <p v-else-if="hasUnknownPermission" class="plugin-error" role="alert">This plugin requests an unsupported permission and cannot be installed.</p>
        <p v-else-if="flow.error.value" class="plugin-error" role="alert">{{ flow.error.value }}</p>
      </div>
      <div class="plugin-preview" aria-label="Plugin preview">
        <img v-if="heroUrl" :src="heroUrl" :alt="`${ listing.name } preview`" loading="lazy">
        <div v-else class="plugin-preview-empty">
          <span class="plugin-preview-chat">{{ listing.name }}</span>
          <div><i /><i /><i /></div>
          <small>Preview unavailable</small>
        </div>
        <div class="plugin-preview-caption"><span>Marketplace preview</span><span>Runs inside Sulla</span></div>
      </div>
    </section>

    <dl class="plugin-facts">
      <div><dt>Version</dt><dd>{{ listing.version }}</dd></div>
      <div><dt>Updated</dt><dd>{{ updatedDate }}</dd></div>
      <div><dt>Package size</dt><dd>{{ bundleSize }}</dd></div>
      <div><dt>Category</dt><dd>{{ props.row.category || '—' }}</dd></div>
      <div><dt>Network</dt><dd>{{ listing.origins.length ? `${ listing.origins.length } approved origin${ listing.origins.length === 1 ? '' : 's' }` : 'None' }}</dd></div>
    </dl>

    <div class="plugin-detail-grid">
      <section class="plugin-detail-section">
        <h2>What it can do</h2>
        <p>Only the permissions below are requested. You can revoke any of them later in Settings › Plugins.</p>
        <div class="plugin-card">
          <ul class="plugin-permission-list">
            <li v-for="permission in permissions" :key="permission.value">
              <span class="plugin-permission-glyph" aria-hidden="true">✓</span>
              <span><b>{{ permission.label }}</b><small>{{ permission.description }}</small></span>
            </li>
            <li v-if="!permissions.length"><span class="plugin-permission-glyph" aria-hidden="true">✓</span><span><b>{{ listing.permissionDetailsKnown ? 'No additional permissions' : 'Permission details' }}</b><small>{{ listing.permissionDetailsKnown ? 'The plugin still runs in its own sandbox.' : 'The verified install review shows the exact permissions before anything is installed.' }}</small></span></li>
          </ul>
          <div class="plugin-never">
            <h3>It can never</h3>
            <ul>
              <li>Answer, approve or deny a decision</li>
              <li>Send messages or post anything</li>
              <li>Pay, buy or charge anything</li>
              <li>Delete anything</li>
              <li>See your vault, passwords or tokens</li>
              <li>See your other chats</li>
            </ul>
          </div>
        </div>
      </section>
      <aside class="plugin-detail-side">
        <section class="plugin-detail-section">
          <h2>About</h2>
          <dl class="plugin-about">
            <dt>Publisher</dt><dd>{{ listing.author }}</dd>
            <dt>Version</dt><dd>{{ listing.version }}</dd>
            <dt>Network origins</dt>
            <dd v-if="listing.origins.length"><code v-for="origin in listing.origins" :key="origin">{{ origin }}</code></dd>
            <dd v-else>None</dd>
          </dl>
        </section>
        <section class="plugin-detail-section">
          <h2>Where it shows up</h2>
          <ul class="plugin-slots">
            <li v-for="slot in slots" :key="slot.id"><span aria-hidden="true">↗</span><span><b>{{ slot.label }}</b><small>{{ slot.description }}</small></span></li>
            <li v-if="!slots.length"><span aria-hidden="true">↗</span><span><b>Plugin view</b><small>Available inside Sulla after installation.</small></span></li>
          </ul>
        </section>
      </aside>
    </div>
    <PluginInstallConsentDialog
      :open="dialogOpen"
      :phase="flow.phase.value"
      :preview="flow.preview.value"
      :plugin-name="listing.name"
      :is-update="updateAvailable"
      :error="flow.error.value"
      @deny="flow.dismiss()"
      @close="flow.dismiss()"
      @approve="install"
    />
  </main>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import PluginInstallConsentDialog from './PluginInstallConsentDialog.vue';
import { PluginMarketplaceAvailability, type PluginListingApproval } from './PluginMarketplaceAvailability';
import { PluginListingPresenter } from './PluginListingPresenter';
import { PluginMarketplaceInstallFlow, type PluginMarketplaceInstallIpc } from './PluginMarketplaceInstallFlow';
import { PluginPermissionPresenter } from '@pkg/components/plugins/PluginPermissionPresenter';
import type { PluginListItem } from '@pkg/shared/plugins/PluginHostIpc';
import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';
import type { MarketplaceBrowseRow } from '@pkg/typings/electron-ipc';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{
  row: MarketplaceBrowseRow;
  manifest: Record<string, unknown>;
  source: 'marketplace' | 'local';
}>();
const emit = defineEmits<{ close: [] }>();

const flow = new PluginMarketplaceInstallFlow(ipcRenderer as unknown as PluginMarketplaceInstallIpc);
const listingPresenter = new PluginListingPresenter();
const permissionPresenter = new PluginPermissionPresenter();
const availability = new PluginMarketplaceAvailability();
const plugins = ref<PluginListItem[]>([]);
const listing = computed(() => listingPresenter.present(props.row, props.manifest));
const approval = computed(() => ({
  ...(props.manifest as PluginListingApproval),
  ...(props.row as unknown as PluginListingApproval),
  kind: String(props.row.kind),
}));
const listingInstallable = computed(() => props.source === 'marketplace' && availability.isInstallable(approval.value));
const permissions = computed(() => listing.value.permissions.map(value => {
  const copy = PluginPermissionCatalog.isPermission(value)
    ? permissionPresenter.describe(value as PluginPermission)
    : { label: value, description: 'Unsupported permission. This plugin cannot be installed.' };
  return { value, ...copy };
}));
const hasUnknownPermission = computed(() => listing.value.permissions.some(permission => !PluginPermissionCatalog.isPermission(permission)));
const targetPluginId = computed(() => flow.preview.value?.manifest.id ?? listing.value.id);
const installed = computed(() => plugins.value.find(plugin => plugin.id === targetPluginId.value) ?? null);
const updateAvailable = computed(() => Boolean(installed.value && installed.value.version !== listing.value.version));
const canInstall = computed(() => listingInstallable.value && !hasUnknownPermission.value && flow.phase.value !== 'previewing' && flow.phase.value !== 'installing' && !(installed.value && !updateAvailable.value));
const actionLabel = computed(() => {
  if (!listingInstallable.value) return 'Not available';
  if (flow.phase.value === 'previewing') return 'Checking permissions…';
  if (flow.phase.value === 'installing') return 'Installing…';
  if (installed.value && !updateAvailable.value) return 'Installed';
  return updateAvailable.value ? `Review update to v${ listing.value.version }` : 'Review permissions';
});
const dialogOpen = computed(() => ['previewing', 'consent', 'installing', 'installed'].includes(flow.phase.value));
const heroUrl = computed(() => props.row.hero_media?.url ?? null);
const bundleSize = computed(() => props.row.bundle_size > 0 ? `${ Math.ceil(props.row.bundle_size / 1024) } KB` : '—');
const updatedDate = computed(() => {
  const date = new Date(props.row.updated_at);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleDateString();
});
const slots = computed(() => listing.value.slots.map(id => ({ id, ...PluginListingPresenter.slotDescription(id) })));

async function refreshPlugins(): Promise<void> {
  try { plugins.value = await ipcRenderer.invoke('plugins:list') } catch { plugins.value = [] }
}
const onPluginsChanged = (): void => { void refreshPlugins() };
onMounted(() => {
  ipcRenderer.on('plugins:changed', onPluginsChanged);
  void refreshPlugins();
});
onBeforeUnmount(() => ipcRenderer.removeListener('plugins:changed', onPluginsChanged));

async function openConsent(): Promise<void> {
  if (!listingInstallable.value || hasUnknownPermission.value) return;
  await flow.open(props.row.id);
}

async function install(): Promise<void> {
  const result = await flow.approve(props.row.id);
  if (result) await refreshPlugins();
}
</script>

<style scoped>
.plugin-marketplace-detail { max-width: 1120px; margin: 0 auto; padding: 22px 32px 40px; color: var(--text-primary); background: var(--bg-page); font-family: var(--font-body); }
.plugin-back { display: inline-flex; gap: 6px; align-items: center; margin: 0 0 18px -8px; padding: 5px 9px; border: 0; border-radius: 7px; background: transparent; color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.plugin-back:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.plugin-hero { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,1.15fr); gap: 40px; align-items: start; padding-bottom: 28px; border-bottom: 1px solid var(--border-default); }
.plugin-identity-row { display: flex; align-items: center; gap: 16px; margin-bottom: 16px; }
.plugin-mark { display: grid; place-items: center; flex: none; width: 64px; height: 64px; border: 1px solid var(--border-default); border-radius: 16px; background: var(--bg-surface-alt); color: var(--accent); font-size: 34px; }
.plugin-mark img { width: 38px; height: 38px; object-fit: contain; }
.plugin-chips { display: flex; gap: 6px; margin-bottom: 6px; }
.plugin-identity h1 { margin: 0; font-size: 28px; font-weight: 700; line-height: 1.1; letter-spacing: -.02em; }
.plugin-author { display: flex; gap: 8px; align-items: center; margin: 5px 0 0; color: var(--text-secondary); font-size: 13px; }
.plugin-chip { display: inline-flex; padding: 3px 8px; border-radius: 999px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 11px; font-variant-numeric: tabular-nums; }
.plugin-chip.plugin-kind { background: color-mix(in srgb, var(--accent) 11%, transparent); color: var(--accent); }
.plugin-tagline { margin: 0 0 10px; color: var(--text-primary); font-size: 16px; line-height: 1.5; }
.plugin-summary { max-width: 54ch; margin: 0; color: var(--text-secondary); font-size: 13px; line-height: 1.6; }
.plugin-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin-top: 22px; }
.plugin-primary { min-height: 36px; padding: 0 16px; border: 1px solid var(--accent); border-radius: 8px; background: var(--accent); color: #fff; font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; }
.plugin-primary:disabled { opacity: .55; cursor: not-allowed; }
.plugin-primary:focus-visible, .plugin-back:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.plugin-installed-label { color: var(--status-success); font-size: 12px; font-weight: 600; }
.plugin-cta-note { color: var(--text-secondary); font-size: 12px; }
.plugin-error { margin: 12px 0 0; color: var(--status-error); font-size: 12px; }
.plugin-preview { min-height: 240px; padding: 14px; border: 1px solid var(--border-default); border-radius: 14px; background: var(--bg-surface); }
.plugin-preview > img { display: block; width: 100%; max-height: 300px; border-radius: 10px; object-fit: cover; }
.plugin-preview-empty { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; min-height: 200px; overflow: hidden; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-page); }
.plugin-preview-chat { padding: 18px 14px; color: var(--text-secondary); font-size: 11px; }
.plugin-preview-empty > div { display: flex; flex-direction: column; gap: 7px; padding: 18px 14px; border-left: 1px solid var(--border-default); background: var(--bg-surface); }
.plugin-preview-empty i { display: block; height: 22px; border-radius: 6px; background: var(--bg-surface-alt); }
.plugin-preview-empty small { grid-column: 1 / -1; align-self: end; padding: 0 14px 12px; color: var(--text-secondary); }
.plugin-preview-caption { display: flex; justify-content: space-between; margin-top: 10px; color: var(--text-secondary); font-size: 11.5px; }
.plugin-facts { display: flex; flex-wrap: wrap; gap: 36px; margin: 0; padding: 16px 0; border-bottom: 1px solid var(--border-default); }
.plugin-facts div { color: var(--text-secondary); font-size: 12px; }
.plugin-facts dt { margin: 0; }
.plugin-facts dd { margin: 2px 0 0; color: var(--text-primary); font-size: 13.5px; font-weight: 600; }
.plugin-detail-grid { display: grid; grid-template-columns: minmax(0,1.25fr) minmax(0,1fr); gap: 24px; margin-top: 24px; }
.plugin-detail-side { display: grid; gap: 24px; align-content: start; }
.plugin-detail-section h2 { margin: 0 0 4px; font-size: 15px; font-weight: 650; }
.plugin-detail-section > p { margin: 0 0 12px; color: var(--text-secondary); font-size: 12.5px; }
.plugin-card { overflow: hidden; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-page); box-shadow: 0 4px 14px color-mix(in srgb, var(--text-primary) 7%, transparent); }
.plugin-permission-list, .plugin-slots { margin: 0; padding: 4px 18px; list-style: none; }
.plugin-permission-list li, .plugin-slots li { display: flex; gap: 10px; align-items: flex-start; padding: 10px 0; border-top: 1px solid var(--border-default); }
.plugin-permission-list li:first-child, .plugin-slots li:first-child { border-top: 0; }
.plugin-permission-glyph { display: grid; place-items: center; flex: none; width: 24px; height: 24px; border-radius: 7px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 12px; }
.plugin-permission-list b, .plugin-slots b { display: block; font-size: 13px; font-weight: 600; }
.plugin-permission-list small, .plugin-slots small { display: block; margin-top: 2px; color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.plugin-never { padding: 14px 18px 16px; border-top: 1px solid var(--border-default); background: var(--bg-surface-alt); }
.plugin-never h3, .plugin-detail-side h2 { color: var(--text-primary); }
.plugin-never h3 { margin: 0 0 10px; font-size: 12px; font-weight: 600; }
.plugin-never ul { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; margin: 0; padding: 0; list-style: none; color: var(--text-secondary); font-size: 12px; }
.plugin-about { display: grid; grid-template-columns: minmax(105px, 1fr) minmax(0,1.3fr); gap: 7px 14px; margin: 12px 0 0; font-size: 12px; }
.plugin-about dt { color: var(--text-secondary); }
.plugin-about dd { display: flex; flex-direction: column; gap: 4px; min-width: 0; margin: 0; color: var(--text-primary); overflow-wrap: anywhere; }
.plugin-about code { font-size: 11px; }
.plugin-slots { padding: 0; }
.plugin-slots > li > span:first-child { color: var(--text-secondary); }
@media (max-width: 760px) { .plugin-marketplace-detail { padding: 18px 18px 32px; } .plugin-hero, .plugin-detail-grid { grid-template-columns: 1fr; gap: 20px; } .plugin-preview { min-height: 180px; } .plugin-never ul { grid-template-columns: 1fr; } }
</style>
