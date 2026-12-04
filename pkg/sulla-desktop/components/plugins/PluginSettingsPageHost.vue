<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Hosts one plugin's settings_page. Settings › Plugins embeds this for the
  selected plugin. Settings pages are not tied to a chat, so the view binds
  with no thread and gets no chat data.
-->
<template>
  <section class="plugin-settings-page" :aria-label="`${ pluginName || pluginId } settings`">
    <PluginSlotOutlet view-slot="settings_page" :plugin-id="pluginId">
      <template #empty>
        <p class="plugin-settings-page-empty">
          This plugin has no settings, or it is turned off.
        </p>
      </template>
    </PluginSlotOutlet>
  </section>
</template>

<script setup lang="ts">
import PluginSlotOutlet from './PluginSlotOutlet.vue';

defineProps<{ pluginId: string; pluginName?: string }>();
</script>

<style scoped>
.plugin-settings-page { display: flex; flex-direction: column; width: 100%; height: 100%; min-height: 360px; }
.plugin-settings-page-empty { margin: 0; padding: 16px 0; color: var(--text-secondary); font: 13px/1.5 var(--font-body); }
</style>
