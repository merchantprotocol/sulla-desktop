<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="open" class="plugin-install-scrim" role="presentation" @click.self="emit('deny')">
    <section class="plugin-install-sheet" role="dialog" aria-modal="true" :aria-label="dialogTitle">
      <header class="plugin-install-head">
        <span class="plugin-install-icon" aria-hidden="true">◈</span>
        <div>
          <h2>{{ dialogTitle }}</h2>
          <p v-if="preview">{{ preview.manifest.author.name }} · v{{ preview.version }}</p>
          <p v-else>Checking the signed marketplace package</p>
        </div>
      </header>

      <div v-if="error" class="plugin-install-alert" role="alert">{{ error }}</div>
      <div v-if="phase === 'previewing'" class="plugin-install-progress" role="status">
        <span class="plugin-install-spinner" aria-hidden="true" />
        Verifying the signature and reading the plugin permissions…
      </div>
      <div v-else-if="phase === 'installing'" class="plugin-install-progress" role="status">
        <span class="plugin-install-spinner" aria-hidden="true" />
        Checking the signature and installing…
      </div>
      <div v-else-if="phase === 'installed'" class="plugin-install-success" role="status">
        <b>{{ preview?.manifest.name ?? pluginName }} installed</b>
        <span>You can manage it in Settings › Plugins.</span>
      </div>
      <template v-else-if="preview">
        <div class="plugin-install-body">
          <p class="plugin-install-lead">Review what <b>{{ preview.manifest.name }}</b> can access before it is installed. These permissions apply only to the chat you open.</p>
          <h3>It can do</h3>
          <ul class="plugin-install-permissions">
            <li v-for="item in permissions" :key="item.permission">
              <span class="plugin-permission-check" aria-hidden="true">✓</span>
              <span><b>{{ item.label }}</b><small>{{ item.description }}</small></span>
            </li>
          </ul>
          <div v-if="origins.length" class="plugin-install-origins">
            <h3>Network origins</h3>
            <ul><li v-for="origin in origins" :key="origin"><code>{{ origin }}</code></li></ul>
          </div>
          <div v-if="slots.length" class="plugin-install-origins">
            <h3>Where it appears</h3>
            <ul><li v-for="slot in slots" :key="slot">{{ slot }}</li></ul>
          </div>
          <div class="plugin-install-never">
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
        <div class="plugin-install-signature">
          <span aria-hidden="true">✓</span>
          Signature verified · {{ preview.signedBy }}
        </div>
      </template>

      <footer class="plugin-install-footer">
        <small v-if="phase === 'consent'">Nothing is installed until you allow it.</small>
        <small v-else-if="phase === 'installed'">The plugin is ready to use.</small>
        <small v-else />
        <button v-if="phase === 'consent'" type="button" class="plugin-install-button" @click="emit('deny')">Don’t allow</button>
        <button v-if="phase === 'consent'" type="button" class="plugin-install-button primary" @click="emit('approve')">{{ isUpdate ? 'Approve and update' : 'Allow and install' }}</button>
        <button v-else-if="phase === 'installed'" type="button" class="plugin-install-button primary" @click="emit('close')">Done</button>
        <button v-else-if="phase !== 'installing'" type="button" class="plugin-install-button" @click="emit('deny')">Close</button>
      </footer>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';
import type { PluginInstallPreview } from '@pkg/shared/plugins/PluginHostIpc';
import { PluginPermissionPresenter } from '@pkg/components/plugins/PluginPermissionPresenter';
import type { PluginInstallPhase } from './PluginMarketplaceInstallFlow';

const props = defineProps<{
  open: boolean;
  phase: PluginInstallPhase;
  preview: PluginInstallPreview | null;
  pluginName: string;
  isUpdate: boolean;
  error: string;
}>();
const emit = defineEmits<{ deny: []; approve: []; close: [] }>();
const presenter = new PluginPermissionPresenter();
const permissions = computed(() => (props.preview?.permissions ?? []).map(permission => {
  const copy = PluginPermissionCatalog.isPermission(permission)
    ? presenter.describe(permission as PluginPermission)
    : { label: String(permission), description: 'Unsupported permission. This plugin cannot be installed.' };
  return { permission, ...copy };
}));
const origins = computed(() => props.preview?.manifest.network?.origins ?? []);
const slots = computed(() => Object.values(props.preview?.manifest.contributions ?? {}).map(contribution => contribution?.title).filter((title): title is string => typeof title === 'string'));
const dialogTitle = computed(() => {
  if (props.phase === 'previewing') return `Review ${ props.pluginName }`;
  if (props.phase === 'installed') return `${ props.preview?.manifest.name ?? props.pluginName } installed`;
  return `${ props.isUpdate ? 'Update' : 'Install' } ${ props.preview?.manifest.name ?? props.pluginName }?`;
});
</script>

<style scoped>
.plugin-install-scrim { position: fixed; inset: 0; z-index: 1200; display: grid; place-items: center; padding: 16px; background: color-mix(in srgb, var(--text-primary) 18%, transparent); }
.plugin-install-sheet { width: 540px; max-width: 100%; max-height: min(88vh, 800px); overflow: auto; border: 1px solid var(--border-default); border-radius: 16px; background: var(--bg-page); color: var(--text-primary); box-shadow: 0 24px 64px color-mix(in srgb, var(--text-primary) 22%, transparent); }
.plugin-install-head { display: flex; gap: 14px; align-items: center; padding: 20px 22px 14px; border-bottom: 1px solid var(--border-default); }
.plugin-install-icon { display: grid; place-items: center; flex: none; width: 40px; height: 40px; border: 1px solid var(--border-default); border-radius: 11px; background: var(--bg-surface-alt); color: var(--accent); font-size: 23px; }
.plugin-install-head h2 { margin: 0; font-size: 17px; font-weight: 650; line-height: 1.25; }
.plugin-install-head p { margin: 3px 0 0; color: var(--text-secondary); font-size: 12px; }
.plugin-install-body { padding: 16px 22px 4px; }
.plugin-install-lead { margin: 0 0 14px; color: var(--text-secondary); font-size: 12.5px; line-height: 1.55; }
.plugin-install-body h3 { margin: 14px 0 8px; color: var(--text-secondary); font-size: 12px; font-weight: 650; }
.plugin-install-permissions, .plugin-install-origins ul, .plugin-install-never ul { margin: 0; padding: 0; list-style: none; }
.plugin-install-permissions li { display: flex; gap: 10px; padding: 10px 0; border-top: 1px solid var(--border-default); }
.plugin-permission-check { display: grid; place-items: center; flex: none; width: 22px; height: 22px; border-radius: 7px; background: var(--bg-surface-alt); color: var(--accent); font-size: 12px; }
.plugin-install-permissions b { display: block; font-size: 12.5px; font-weight: 600; }
.plugin-install-permissions small { display: block; margin-top: 2px; color: var(--text-secondary); font-size: 11.5px; line-height: 1.45; }
.plugin-install-origins { padding-top: 2px; }
.plugin-install-origins li { padding: 6px 0; border-top: 1px solid var(--border-default); color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
.plugin-install-never { margin-top: 14px; padding: 12px 14px; border-radius: 10px; background: var(--bg-surface-alt); }
.plugin-install-never h3 { margin-top: 0; }
.plugin-install-never ul { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
.plugin-install-never li { color: var(--text-secondary); font-size: 11.5px; }
.plugin-install-signature { display: flex; gap: 8px; align-items: center; padding: 4px 22px 14px; color: var(--text-secondary); font-size: 12px; overflow-wrap: anywhere; }
.plugin-install-signature span { color: var(--status-success); font-weight: 700; }
.plugin-install-alert { margin: 14px 22px 0; padding: 10px 12px; border-radius: 8px; background: color-mix(in srgb, var(--status-error) 9%, transparent); color: var(--status-error); font-size: 12px; }
.plugin-install-progress, .plugin-install-success { display: flex; gap: 10px; align-items: center; padding: 22px; color: var(--text-secondary); font-size: 12.5px; }
.plugin-install-success { flex-direction: column; align-items: flex-start; color: var(--text-primary); }
.plugin-install-success span { color: var(--text-secondary); }
.plugin-install-spinner { width: 16px; height: 16px; flex: none; border: 2px solid var(--border-default); border-top-color: var(--accent); border-radius: 50%; animation: plugin-spin .8s linear infinite; }
.plugin-install-footer { display: flex; align-items: center; gap: 8px; padding: 14px 22px; border-top: 1px solid var(--border-default); }
.plugin-install-footer small { flex: 1; color: var(--text-secondary); font-size: 11.5px; }
.plugin-install-button { min-height: 30px; padding: 0 12px; border: 1px solid var(--border-default); border-radius: 8px; background: var(--bg-page); color: var(--text-primary); font: inherit; font-size: 12px; cursor: pointer; }
.plugin-install-button.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
.plugin-install-button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@keyframes plugin-spin { to { transform: rotate(360deg); } }
@media (max-width: 540px) { .plugin-install-never ul { grid-template-columns: 1fr; } .plugin-install-footer { flex-wrap: wrap; } .plugin-install-footer small { flex-basis: 100%; } }
</style>
