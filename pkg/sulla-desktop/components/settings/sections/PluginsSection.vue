<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="plugins-settings">
    <header class="plugins-page-header">
      <div>
        <h1>Plugins</h1>
        <p>Plugins add panels and tools to Sulla. Each runs in its own sandbox and only gets permissions you approve.</p>
      </div>
      <div class="plugins-page-actions">
        <span v-if="controller.plugins.value.length" class="plugins-count">{{ controller.plugins.value.length }} installed</span>
        <button type="button" class="plugins-button" @click="browseMarketplace">Browse Marketplace</button>
      </div>
    </header>

    <p v-if="controller.error.value" class="plugins-error" role="alert">{{ controller.error.value }}</p>
    <div v-if="controller.loading.value && !controller.plugins.value.length" class="plugins-empty" role="status">Loading installed plugins…</div>
    <div v-else-if="!controller.plugins.value.length" class="plugins-empty">
      <span class="plugins-empty-mark" aria-hidden="true">◈</span>
      <h2>No plugins installed</h2>
      <p>Install a plugin from the marketplace. It will ask for permission before anything is added.</p>
      <button type="button" class="plugins-button primary" @click="browseMarketplace">Browse marketplace</button>
    </div>

    <div v-else class="plugins-layout">
      <section v-if="!selected" class="plugins-list-card" aria-label="Installed plugins">
        <header class="plugins-card-header">
          <div><h2>Installed</h2><p>{{ controller.plugins.value.length }} plugin{{ controller.plugins.value.length === 1 ? '' : 's' }}</p></div>
        </header>
        <ul class="plugins-list">
          <li v-for="plugin in controller.plugins.value" :key="plugin.id" :class="['plugins-row', { selected: controller.selectedPluginId.value === plugin.id, disabled: !plugin.enabled }]">
            <button type="button" class="plugins-row-main" :aria-label="`Open ${ plugin.name }`" @click="selectPlugin(plugin.id)">
              <span class="plugins-icon">
                <img v-if="plugin.iconDataUrl" :src="plugin.iconDataUrl" alt="" draggable="false">
                <span v-else aria-hidden="true">◈</span>
              </span>
              <span class="plugins-row-copy">
                <span class="plugins-row-title"><b>{{ plugin.name }}</b><span v-if="controller.statusFor(plugin.id)" class="plugins-status-chip failed">{{ statusLabel(controller.statusFor(plugin.id)) }}</span></span>
                <small>{{ plugin.manifest.author.name }} · v{{ plugin.version }} · {{ plugin.manifest.permissions.length }} permission{{ plugin.manifest.permissions.length === 1 ? '' : 's' }}</small>
              </span>
            </button>
            <button
              type="button"
              class="plugins-toggle"
              role="switch"
              :aria-checked="plugin.enabled"
              :aria-label="`${ plugin.name } ${ plugin.enabled ? 'enabled' : 'disabled' }`"
              :disabled="controller.isBusy(plugin.id)"
              @click.stop="toggle(plugin)"
            ><span /></button>
            <div v-if="controller.statusFor(plugin.id)" class="plugins-failure" role="alert">
              <b>{{ statusLabel(controller.statusFor(plugin.id)) }}</b>
              <small>{{ statusDescription(controller.statusFor(plugin.id)) }}</small>
              <small class="plugins-limits">Sandbox limits: 50 requests/second (burst 100); more than 500 in 5 seconds or 5 seconds without a response closes the view.</small>
            </div>
          </li>
        </ul>
      </section>

      <div v-else class="plugins-detail">
        <button type="button" class="plugins-back" @click="controller.select(null)">‹ <span>Plugins</span></button>
        <section class="plugins-detail-card">
          <header class="plugins-detail-header">
            <span class="plugins-icon large">
              <img v-if="selected.iconDataUrl" :src="selected.iconDataUrl" alt="" draggable="false">
              <span v-else aria-hidden="true">◈</span>
            </span>
            <div class="plugins-detail-title">
              <h2>{{ selected.name }}</h2>
              <p>{{ selected.manifest.author.name }} · <span class="plugins-version">{{ selected.version }}</span></p>
            </div>
            <label class="plugins-toggle-label">{{ selected.enabled ? 'On' : 'Off' }}
              <button type="button" class="plugins-toggle" role="switch" :aria-checked="selected.enabled" :aria-label="`${ selected.name } ${ selected.enabled ? 'enabled' : 'disabled' }`" :disabled="controller.isBusy(selected.id)" @click="toggle(selected)"><span /></button>
            </label>
          </header>

          <div v-if="selectedStatus" class="plugins-detail-failure" role="alert">
            <b>{{ statusLabel(selectedStatus) }}</b>
            <p>{{ statusDescription(selectedStatus) }}</p>
            <small>Sandbox limits: 50 requests/second (burst 100); more than 500 in 5 seconds or 5 seconds without a response closes the view.</small>
          </div>

          <div class="plugins-detail-grid">
            <section class="plugins-detail-section">
              <h3>What it can do</h3>
              <p>Only in the chat you open. Revoke any permission below; it takes effect immediately.</p>
              <div class="plugins-permission-card">
                <ul class="plugins-permissions">
                  <li v-for="row in permissionRows" :key="row.permission">
                    <span class="plugins-permission-glyph" aria-hidden="true">{{ row.granted ? '✓' : '−' }}</span>
                    <span class="plugins-permission-copy"><b>{{ row.label }}</b><small>{{ row.description }}</small></span>
                    <span :class="['plugins-permission-state', { revoked: !row.granted }]">{{ row.granted ? 'Allowed' : 'Revoked' }}</span>
                    <button v-if="row.granted" type="button" class="plugins-button small" :disabled="controller.isBusy(selected.id)" @click="revoke(row.permission)">Revoke</button>
                    <button v-else-if="controller.canRestore(selected, row.permission)" type="button" class="plugins-button small quiet" :disabled="controller.isBusy(selected.id)" @click="restore(row.permission)">Undo</button>
                  </li>
                  <li v-if="!permissionRows.length" class="plugins-no-permissions">This plugin did not request additional permissions.</li>
                </ul>
                <div class="plugins-never">
                  <h4>It can never, whatever it asks for</h4>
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

            <aside class="plugins-detail-side">
              <section class="plugins-detail-section">
                <h3>About</h3>
                <dl class="plugins-about">
                  <dt>Version</dt><dd>{{ selected.version }}</dd>
                  <dt>Installed</dt><dd>{{ installedDate }}</dd>
                  <dt>Network</dt>
                  <dd v-if="selected.manifest.network.origins.length"><code v-for="origin in selected.manifest.network.origins" :key="origin">{{ origin }}</code></dd>
                  <dd v-else>None</dd>
                  <dt>Status</dt><dd :class="{ 'plugins-bad-text': selectedStatus }">{{ selectedStatus ? statusLabel(selectedStatus) : selected.enabled ? 'Enabled' : 'Disabled' }}</dd>
                  <template v-if="selected.previousVersion"><dt>Previous version</dt><dd>{{ selected.previousVersion }}</dd></template>
                </dl>
              </section>
              <section class="plugins-detail-section">
                <h3>Where it shows up</h3>
                <ul class="plugins-slots">
                  <li v-for="slot in slotRows" :key="slot.id"><span aria-hidden="true">↗</span><span><b>{{ slot.label }}</b><small>{{ slot.description }}</small></span></li>
                  <li v-if="!slotRows.length">No additional views.</li>
                </ul>
              </section>
            </aside>
          </div>

          <section v-if="selected.manifest.contributions.settings_page" class="plugins-custom-settings">
            <h3>Plugin settings</h3>
            <p v-if="!selected.enabled" class="plugins-muted">Enable this plugin to open its settings page.</p>
            <PluginSettingsPageHost v-else :plugin-id="selected.id" :plugin-name="selected.name" />
          </section>

          <section class="plugins-remove-section">
            <h3>Remove</h3>
            <div class="plugins-remove-row">
              <div><b>{{ selected.enabled ? 'Disable' : 'Enable' }}</b><small>{{ selected.enabled ? 'Hides it everywhere and keeps its settings.' : 'Shows the plugin in its available slots again.' }}</small></div>
              <button type="button" class="plugins-button small" :disabled="controller.isBusy(selected.id)" @click="toggle(selected)">{{ selected.enabled ? 'Disable' : 'Enable' }}</button>
            </div>
            <div class="plugins-remove-row">
              <div><b>Uninstall</b><small>Removes the plugin files and its settings.</small></div>
              <button type="button" class="plugins-button small danger" :disabled="controller.isBusy(selected.id)" @click="confirmUninstall = true">Uninstall</button>
            </div>
            <div v-if="confirmUninstall" class="plugins-uninstall-confirm" role="alertdialog" aria-label="Confirm uninstall">
              <p><b>Uninstall {{ selected.name }}?</b> Its views disappear from Sulla. Your chats, results, files and decisions stay where they are.</p>
              <div><button type="button" class="plugins-button small" @click="confirmUninstall = false">Keep it</button><button type="button" class="plugins-button small danger" :disabled="controller.isBusy(selected.id)" @click="uninstall">Uninstall</button></div>
            </div>
          </section>
        </section>
      </div>
    </div>

    <p v-if="controller.plugins.value.length" class="plugins-safety-note">Plugins can never answer decisions, send, post, pay, delete, or see your vault. Their permissions are enforced in the sandbox and can be revoked here.</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { PluginPermissionPresenter } from '@pkg/components/plugins/PluginPermissionPresenter';
import PluginSettingsPageHost from '@pkg/components/plugins/PluginSettingsPageHost.vue';
import { PluginListingPresenter } from '@pkg/components/plugins/install/PluginListingPresenter';
import { PluginSettingsController, type PluginSettingsIpc } from '@pkg/components/plugins/settings/PluginSettingsController';
import type { PluginListItemWithIcon } from '@pkg/components/plugins/settings/PluginSettingsController';
import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';
import type { PluginViewStatusEvent } from '@pkg/shared/plugins/PluginHostIpc';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const controller = new PluginSettingsController(ipcRenderer as unknown as PluginSettingsIpc);
const presenter = new PluginPermissionPresenter();
const selected = computed(() => controller.plugins.value.find(plugin => plugin.id === controller.selectedPluginId.value) ?? null);
const selectedStatus = computed(() => selected.value ? controller.statusFor(selected.value.id) : null);
const confirmUninstall = ref(false);
const permissionRows = computed(() => selected.value ? selected.value.manifest.permissions.map(permission => {
  const copy = PluginPermissionCatalog.isPermission(permission)
    ? presenter.describe(permission as PluginPermission)
    : { label: String(permission), description: 'Unsupported permission.' };
  return { permission: permission as PluginPermission, ...copy, granted: controller.isGranted(selected.value as PluginListItemWithIcon, permission as PluginPermission) };
}) : []);
const slotRows = computed(() => {
  const contributions = selected.value?.manifest.contributions;
  return Object.keys(contributions ?? {}).map(value => {
    const id = value as Parameters<typeof PluginListingPresenter.slotDescription>[0];
    return { id, ...PluginListingPresenter.slotDescription(id) };
  });
});
const installedDate = computed(() => {
  if (!selected.value) return '—';
  const date = new Date(selected.value.installedAt);
  return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleDateString();
});

onMounted(() => controller.start());
onBeforeUnmount(() => controller.stop());

function selectPlugin(pluginId: string): void {
  controller.select(pluginId);
  confirmUninstall.value = false;
  void controller.loadGrants(pluginId).catch(error => { controller.error.value = error instanceof Error ? error.message : 'Could not load plugin permissions.' });
}
function toggle(plugin: PluginListItemWithIcon): void { void controller.setEnabled(plugin.id, !plugin.enabled) }
function revoke(permission: PluginPermission): void { if (selected.value) void controller.revoke(selected.value.id, permission) }
function restore(permission: PluginPermission): void { if (selected.value) void controller.restore(selected.value.id, permission) }
async function uninstall(): Promise<void> {
  if (!selected.value) return;
  const id = selected.value.id;
  if (await controller.uninstall(id)) confirmUninstall.value = false;
}
function browseMarketplace(): void {
  window.dispatchEvent(new CustomEvent('sulla:mode-rail-select', { detail: { mode: 'marketplace', subTab: 'browse' } }));
}
function statusLabel(status: PluginViewStatusEvent['status'] | null): string {
  switch (status) {
  case 'unresponsive': return 'Stopped responding';
  case 'crashed': return 'Crashed';
  case 'flooded': return 'Stopped after too many requests';
  default: return '';
  }
}
function statusDescription(status: PluginViewStatusEvent['status'] | null): string {
  switch (status) {
  case 'unresponsive': return 'The sandbox closed this plugin view after 5 seconds without a response.';
  case 'crashed': return 'The plugin process crashed. Sulla stayed available.';
  case 'flooded': return 'The sandbox closed this view after a request flood.';
  default: return '';
  }
}
</script>

<style scoped>
.plugins-settings { max-width: 860px; padding: 26px 36px 48px; color: var(--text-primary); font-family: var(--font-body); }
.plugins-page-header { display: flex; align-items: flex-end; gap: 16px; margin-bottom: 18px; }
.plugins-page-actions { display: flex; align-items: center; gap: 10px; margin-left: auto; }
.plugins-page-header h1 { margin: 0; font-size: 22px; font-weight: 700; line-height: 1.15; letter-spacing: -.02em; }
.plugins-page-header p { max-width: 58ch; margin: 4px 0 0; color: var(--text-secondary); font-size: 13px; line-height: 1.5; }
.plugins-count { margin-left: auto; color: var(--text-secondary); font-size: 12px; white-space: nowrap; }
.plugins-error { margin: 0 0 14px; padding: 10px 12px; border-radius: 8px; background: color-mix(in srgb, var(--status-error) 9%, transparent); color: var(--status-error); font-size: 12px; }
.plugins-layout { display: block; }
.plugins-list-card, .plugins-detail-card { overflow: hidden; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-page); box-shadow: 0 4px 16px color-mix(in srgb, var(--text-primary) 7%, transparent); }
.plugins-card-header { padding: 14px 18px 12px; border-bottom: 1px solid var(--border-default); }
.plugins-card-header h2 { margin: 0; font-size: 13.5px; font-weight: 650; }
.plugins-card-header p { margin: 2px 0 0; color: var(--text-secondary); font-size: 12px; }
.plugins-list { margin: 0; padding: 0; list-style: none; }
.plugins-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 12px 14px; border-top: 1px solid var(--border-default); }
.plugins-row:first-child { border-top: 0; }
.plugins-row.selected { background: color-mix(in srgb, var(--accent) 5%, var(--bg-page)); }
.plugins-row.disabled .plugins-icon { opacity: .55; }
.plugins-row-main { display: flex; min-width: 0; align-items: center; gap: 11px; padding: 0; border: 0; background: transparent; color: inherit; text-align: left; cursor: pointer; }
.plugins-row-main:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 8px; }
.plugins-icon { display: grid; place-items: center; flex: none; width: 40px; height: 40px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-surface-alt); color: var(--accent); font-size: 22px; }
.plugins-icon img { width: 25px; height: 25px; object-fit: contain; }
.plugins-icon.large { width: 54px; height: 54px; border-radius: 13px; font-size: 29px; }
.plugins-icon.large img { width: 34px; height: 34px; }
.plugins-row-copy { min-width: 0; }
.plugins-row-title { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }
.plugins-row-title b { font-size: 13px; font-weight: 600; }
.plugins-row-copy small { display: block; margin-top: 3px; overflow: hidden; color: var(--text-secondary); font-size: 11.5px; text-overflow: ellipsis; white-space: nowrap; }
.plugins-status-chip { padding: 2px 7px; border-radius: 999px; background: color-mix(in srgb, var(--status-error) 9%, transparent); color: var(--status-error); font-size: 10px; }
.plugins-toggle { position: relative; flex: none; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--border-default); cursor: pointer; }
.plugins-toggle[aria-checked="true"] { background: var(--accent); }
.plugins-toggle span { position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.25); transition: transform 160ms ease; }
.plugins-toggle[aria-checked="true"] span { transform: translateX(14px); }
.plugins-toggle:disabled { opacity: .5; cursor: wait; }
.plugins-failure { grid-column: 1 / -1; margin: 2px 0 0 50px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--status-error) 22%, transparent); border-radius: 9px; background: color-mix(in srgb, var(--status-error) 7%, transparent); }
.plugins-failure b { font-size: 12px; }
.plugins-failure small { display: block; margin-top: 3px; color: var(--text-secondary); font-size: 11px; line-height: 1.45; }
.plugins-failure .plugins-limits { margin-top: 7px; }
.plugins-detail { min-width: 0; }
.plugins-back { margin: 0 0 10px -8px; padding: 5px 9px; border: 0; border-radius: 7px; background: transparent; color: var(--text-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.plugins-back:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.plugins-detail-header { display: flex; align-items: center; gap: 12px; padding: 14px 18px 12px; border-bottom: 1px solid var(--border-default); }
.plugins-detail-title { min-width: 0; }
.plugins-detail-title h2 { margin: 0; overflow-wrap: anywhere; font-size: 16px; font-weight: 650; }
.plugins-detail-title p { margin: 3px 0 0; color: var(--text-secondary); font-size: 12px; }
.plugins-version { color: var(--text-primary); font-variant-numeric: tabular-nums; }
.plugins-toggle-label { display: flex; align-items: center; gap: 8px; margin-left: auto; color: var(--text-secondary); font-size: 12px; }
.plugins-detail-failure { padding: 12px 16px; border-bottom: 1px solid color-mix(in srgb, var(--status-error) 25%, transparent); background: color-mix(in srgb, var(--status-error) 7%, transparent); }
.plugins-detail-failure b { color: var(--status-error); font-size: 12px; }
.plugins-detail-failure p { margin: 3px 0 0; color: var(--text-secondary); font-size: 11.5px; }
.plugins-detail-failure small { display: block; margin-top: 6px; color: var(--text-secondary); font-size: 10.5px; line-height: 1.5; }
.plugins-detail-grid { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(160px, .8fr); gap: 16px; padding: 16px 18px; }
.plugins-detail-section h3 { margin: 0 0 4px; font-size: 13px; font-weight: 650; }
.plugins-detail-section > p { margin: 0 0 10px; color: var(--text-secondary); font-size: 11.5px; line-height: 1.45; }
.plugins-permission-card { overflow: hidden; border: 1px solid var(--border-default); border-radius: 10px; }
.plugins-permissions { margin: 0; padding: 0 12px; list-style: none; }
.plugins-permissions li { display: flex; gap: 7px; align-items: flex-start; padding: 9px 0; border-top: 1px solid var(--border-default); }
.plugins-permissions li:first-child { border-top: 0; }
.plugins-permission-glyph { display: grid; place-items: center; flex: none; width: 21px; height: 21px; border-radius: 6px; background: var(--bg-surface-alt); color: var(--text-secondary); font-size: 11px; }
.plugins-permission-copy { flex: 1; min-width: 0; }
.plugins-permission-copy b { display: block; font-size: 11.5px; font-weight: 600; }
.plugins-permission-copy small { display: block; margin-top: 2px; color: var(--text-secondary); font-size: 10.5px; line-height: 1.4; }
.plugins-permission-state { padding-top: 3px; color: var(--status-success); font-size: 10px; white-space: nowrap; }
.plugins-permission-state.revoked { color: var(--text-secondary); }
.plugins-button { min-height: 30px; padding: 0 10px; border: 1px solid var(--border-default); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: inherit; font-size: 11.5px; cursor: pointer; }
.plugins-button.small { min-height: 26px; padding: 0 8px; font-size: 10.5px; }
.plugins-button.quiet { border-color: transparent; background: transparent; color: var(--text-secondary); }
.plugins-button.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.plugins-button.danger { border-color: color-mix(in srgb, var(--status-error) 30%, transparent); color: var(--status-error); }
.plugins-button:disabled { opacity: .5; cursor: wait; }
.plugins-no-permissions { color: var(--text-secondary); font-size: 11.5px; }
.plugins-never { padding: 11px 12px; border-top: 1px solid var(--border-default); background: var(--bg-surface-alt); }
.plugins-never h4 { margin: 0 0 7px; color: var(--text-secondary); font-size: 10.5px; font-weight: 650; }
.plugins-never ul { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; margin: 0; padding: 0; list-style: none; color: var(--text-secondary); font-size: 10px; }
.plugins-detail-side { display: grid; gap: 18px; align-content: start; }
.plugins-about { display: grid; grid-template-columns: 1fr; gap: 4px; margin: 10px 0 0; font-size: 11px; }
.plugins-about dt { margin-top: 5px; color: var(--text-secondary); }
.plugins-about dd { display: flex; flex-direction: column; gap: 3px; margin: 0; overflow-wrap: anywhere; }
.plugins-about code { font-size: 10.5px; }
.plugins-bad-text { color: var(--status-error); }
.plugins-slots { display: grid; gap: 8px; margin: 10px 0 0; padding: 0; list-style: none; }
.plugins-slots li { display: flex; gap: 7px; color: var(--text-secondary); font-size: 11px; }
.plugins-slots b { display: block; color: var(--text-primary); font-size: 11.5px; }
.plugins-slots small { display: block; margin-top: 2px; color: var(--text-secondary); font-size: 10.5px; line-height: 1.4; }
.plugins-custom-settings { padding: 0 18px 16px; }
.plugins-custom-settings h3 { margin: 0 0 8px; font-size: 13px; }
.plugins-muted { color: var(--text-secondary); font-size: 12px; }
.plugins-remove-section { padding: 14px 18px 16px; border-top: 1px solid var(--border-default); background: var(--bg-surface); }
.plugins-remove-section h3 { margin: 0 0 8px; color: var(--text-secondary); font-size: 12px; font-weight: 650; }
.plugins-remove-row { display: flex; gap: 12px; align-items: center; padding: 10px 0; border-top: 1px solid var(--border-default); }
.plugins-remove-row:first-of-type { border-top: 0; }
.plugins-remove-row > div { flex: 1; min-width: 0; }
.plugins-remove-row b { display: block; font-size: 11.5px; }
.plugins-remove-row small { display: block; margin-top: 2px; color: var(--text-secondary); font-size: 10.5px; }
.plugins-uninstall-confirm { margin-top: 8px; padding: 11px 12px; border: 1px solid color-mix(in srgb, var(--status-error) 22%, transparent); border-radius: 8px; background: color-mix(in srgb, var(--status-error) 5%, var(--bg-page)); }
.plugins-uninstall-confirm p { margin: 0; color: var(--text-secondary); font-size: 11px; line-height: 1.45; }
.plugins-uninstall-confirm p b { display: inline; color: var(--text-primary); }
.plugins-uninstall-confirm > div { display: flex; justify-content: flex-end; gap: 6px; margin-top: 9px; }
.plugins-safety-note { margin: 14px 2px 0; color: var(--text-secondary); font-size: 11px; line-height: 1.5; }
.plugins-empty { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; padding: 24px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); }
.plugins-empty-mark { color: var(--accent); font-size: 27px; }
.plugins-empty h2 { margin: 0; font-size: 15px; }
.plugins-empty p { max-width: 58ch; margin: 0; color: var(--text-secondary); font-size: 12px; line-height: 1.5; }
@media (max-width: 840px) { .plugins-settings { padding: 22px 20px 36px; } .plugins-page-header { align-items: flex-start; flex-direction: column; } .plugins-page-actions { margin-left: 0; } .plugins-detail-grid { grid-template-columns: 1fr; } .plugins-detail-side { grid-template-columns: 1fr 1fr; } }
@media (max-width: 560px) { .plugins-detail-side { grid-template-columns: 1fr; } .plugins-permissions li { flex-wrap: wrap; } .plugins-permission-copy { flex-basis: calc(100% - 32px); } }
</style>
