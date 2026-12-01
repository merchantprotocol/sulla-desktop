<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's line icon set (servers-and-channels.html `I`), copied path for path. -->
<script setup lang="ts">
import type { ConversationPaneIconName } from './ConversationChannelPane.types';

defineProps<{ name: ConversationPaneIconName }>();
</script>

<template>
  <svg v-if="name === 'robot'" class="robot" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.2v2.3" /><path d="M8 4.5h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-2.2L12 20.6l-1.8-3.1H8a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3z" /><path d="M5 13h14" /><path d="M2 8v3.5M22 8v3.5" /><circle cx="9.4" cy="9" r=".9" fill="currentColor" /><circle cx="14.6" cy="9" r=".9" fill="currentColor" /></svg>
  <svg v-else class="i" viewBox="0 0 24 24" aria-hidden="true">
    <template v-if="name === 'link'"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></template>
    <template v-else-if="name === 'lock'"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></template>
    <template v-else-if="name === 'megaphone'"><path d="M4 10v4h3l7 4V6L7 10z" /><path d="M17.5 9a4 4 0 0 1 0 6" /></template>
    <template v-else-if="name === 'thread'"><path d="M4 5h12v8H9l-3 3v-3H4z" /><path d="M16 9h4v8h-2v3l-3-3h-4v-2" /></template>
    <path v-else-if="name === 'pin'" d="M9 3h6l-1 6 4 4H6l4-4zM12 13v8" />
    <template v-else-if="name === 'bell'"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 20a2 2 0 0 0 4 0" /></template>
    <template v-else-if="name === 'search'"><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></template>
    <template v-else-if="name === 'people'"><circle cx="9" cy="8" r="3.2" /><path d="M3 19c.8-3.4 3.2-5 6-5s5.2 1.6 6 5" /><circle cx="17" cy="9" r="2.4" /><path d="M16 14.2c2.4.2 4.2 1.7 5 4.8" /></template>
    <path v-else-if="name === 'clip'" d="M20 11l-8 8a5 5 0 0 1-7-7l8-8a3.3 3.3 0 0 1 4.7 4.7l-8 8a1.7 1.7 0 0 1-2.4-2.4l7.3-7.3" />
    <path v-else-if="name === 'send'" d="M4 12l16-8-6 16-2-7z" />
    <path v-else-if="name === 'arrow'" d="M4 12h15M14 7l5 5-5 5" />
    <path v-else-if="name === 'check'" d="M5 12.5l4.5 4.5L19 7.5" />
    <template v-else-if="name === 'eye'"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></template>
    <path v-else-if="name === 'x'" d="M6 6l12 12M18 6L6 18" />
    <template v-else-if="name === 'warn'"><path d="M12 3l10 18H2z" /><path d="M12 10v5M12 18v.5" /></template>
    <template v-else-if="name === 'info'"><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></template>
  </svg>
</template>

<style scoped>
svg.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
svg.robot{width:66%;height:66%}
</style>
