<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Window-level pane beside the rail (same place as Bookmarks) that hosts one
  plugin's sidebar_entry page. It is not tied to a chat, so the view gets no chat data.
-->
<template>
  <aside class="plugin-sidebar-pane" :aria-label="title">
    <header class="psb-header">
      <span class="psb-title">{{ title }}</span>
      <button
        type="button"
        class="psb-close"
        :title="`Close ${ title }`"
        :aria-label="`Close ${ title }`"
        @click="emit('close')"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </header>
    <div class="psb-body">
      <PluginSlotOutlet view-slot="sidebar_entry" :plugin-id="pluginId" />
    </div>
  </aside>
</template>

<script setup lang="ts">
import PluginSlotOutlet from './PluginSlotOutlet.vue';

defineProps<{ pluginId: string; title: string }>();
const emit = defineEmits<{ close: [] }>();
</script>

<style scoped>
.plugin-sidebar-pane {
  display: flex; flex-direction: column; flex-shrink: 0; width: 340px; height: 100%; overflow: hidden;
  background: var(--bg-page); border-right: 1px solid var(--border-default); color: var(--text-primary); font-family: var(--font-body);
}
.psb-header { display: flex; flex-shrink: 0; align-items: center; height: 35px; padding: 0 8px 0 16px; border-bottom: 1px solid var(--border-default); }
.psb-title {
  flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: var(--font-mono); font-size: 9.5px; letter-spacing: .28em; text-transform: uppercase;
}
.psb-close { display: flex; align-items: center; justify-content: center; width: 22px; height: 22px; border: none; border-radius: 4px; background: none; color: var(--text-secondary); cursor: pointer; }
.psb-close:hover { background: var(--accent-dim); color: var(--text-primary); }
.psb-close:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.psb-close svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linejoin: round; }
.psb-body { flex: 1 1 auto; min-height: 0; }
</style>
