<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  One header button per active plugin with a chat_header_action, placed after the
  built-in drawer toggle. Each toggles that plugin's side panel in this chat.
  The plugin's icon comes from main as an image data URL and is shown only through
  <img src> (never inline SVG); without one, a generic plugin glyph is shown.
-->
<template>
  <button
    v-for="action in actions"
    :key="action.pluginId"
    class="ch-plugin-action"
    type="button"
    :data-plugin-id="action.pluginId"
    :aria-label="panel?.isOpen(action.pluginId) ? `Close ${ action.contribution.title }` : `Open ${ action.contribution.title }`"
    :aria-pressed="panel?.isOpen(action.pluginId) ?? false"
    :title="`${ action.contribution.title } · ${ action.pluginName }`"
    @click="toggle(action.pluginId)"
  >
    <img
      v-if="action.iconDataUrl"
      class="ch-plugin-icon"
      :src="action.iconDataUrl"
      alt=""
      aria-hidden="true"
      draggable="false"
    >
    <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4.5h3.5a1.5 1.5 0 0 1 3 0H19v4.5a1.5 1.5 0 0 1 0 3V16.5h-3.5a1.5 1.5 0 0 0-3 0H9V13a1.5 1.5 0 0 0 0-3V4.5Z" /><path d="M5 9.5h4M5 14h4" /></svg>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { PluginPanelState } from './PluginPanelState';

import { PluginContributionStore } from '@pkg/composables/plugins/PluginContributionStore';

// ChatPage provides the store and the panel state; without them the header shows no plugin actions.
const contributions = PluginContributionStore.inject();
const panel = PluginPanelState.use();
// A header action only shows when the panel it opens exists too.
const actions = computed(() => {
  if (!contributions || !panel) return [];
  const panels = new Set(contributions.forSlot('chat_side_panel').map(item => item.pluginId));
  return contributions.forSlot('chat_header_action').filter(item => item.contribution.opens === 'chat_side_panel' && panels.has(item.pluginId));
});

function toggle(pluginId: string): void {
  const sidePanel = contributions?.find(pluginId, 'chat_side_panel');
  if (sidePanel) panel?.toggle(pluginId, sidePanel.contribution.defaultWidth);
}
</script>

<style scoped>
.ch-plugin-action {
  display: grid; flex: none; place-items: center; width: 32px; height: 32px; margin-left: 6px;
  border: 1px solid var(--border-default); border-radius: 9px; background: var(--bg-surface); color: var(--text-secondary); cursor: pointer;
}
.ch-plugin-action:hover, .ch-plugin-action[aria-pressed="true"] { color: var(--text-primary); border-color: var(--accent); background: var(--accent-dim); }
.ch-plugin-action:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ch-plugin-icon { width: 17px; height: 17px; object-fit: contain; pointer-events: none; }
.ch-plugin-action svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
</style>
