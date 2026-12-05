<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Renders the page each active plugin contributes to one view slot, or only the
  named plugin's page when `pluginId` is set. A plugin that is disabled, removed or
  fails integrity drops out at once (PluginContributionStore follows plugins:changed).
-->
<template>
  <div v-if="items.length" class="plugin-slot-outlet">
    <PluginHost
      v-for="item in items"
      :key="item.pluginId"
      class="plugin-slot-outlet-view"
      :plugin-id="item.pluginId"
      :view-slot="viewSlot"
      :entry="item.contribution.entry"
      :title="item.contribution.title"
      :thread-id="threadId ?? ''"
      @disabled="contributions.refresh()"
    />
  </div>
  <slot v-else name="empty" />
</template>

<script setup lang="ts">
import { computed } from 'vue';

import PluginHost from './PluginHost.vue';

import { PluginContributionStore, type PluginContributionIpc } from '@pkg/composables/plugins/PluginContributionStore';
import type { PluginViewSlot } from '@pkg/shared/plugins/PluginManifest';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{
  viewSlot:  PluginViewSlot;
  pluginId?: string;
  threadId?: string;
}>();

const contributions = PluginContributionStore.use(ipcRenderer as unknown as PluginContributionIpc);
const items = computed(() => contributions.forSlot(props.viewSlot)
  .filter(item => !props.pluginId || item.pluginId === props.pluginId));
</script>

<style scoped>
.plugin-slot-outlet { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 0; }
.plugin-slot-outlet-view { flex: 1 1 auto; min-height: 0; }
</style>
