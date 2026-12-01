<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import type { ConversationShellProps } from './ConversationShell.types';

withDefaults(defineProps<ConversationShellProps>(), { layout: 'default' });
</script>

<template>
  <div class="app conv-app" :class="{ noside: layout === 'noside', forum: layout === 'forum', wide: layout === 'wide' }">
    <div class="rail-slot"><slot name="rail" /></div>
    <div class="nav-slot"><slot name="nav" /></div>
    <div class="main-slot"><slot name="main" /></div>
    <div class="side-slot"><slot name="side" /></div>
    <div class="overlay-slot"><slot name="overlay" /></div>
  </div>
</template>

<style scoped>
.app{position:relative;flex:1;min-height:0;min-width:1100px;display:grid;grid-template-columns:72px 244px minmax(440px,1fr) 264px;background:var(--paper);background-image:radial-gradient(900px 500px at 15% -10%,var(--glow-1),transparent 60%),radial-gradient(700px 400px at 100% 0%,var(--glow-2),transparent 55%);font-family:var(--sans);font-size:13px;line-height:1.45;color:var(--text)}
.app.noside{grid-template-columns:72px 244px minmax(440px,1fr)}
.app.noside .side-slot{display:none}
.app.forum{grid-template-columns:72px 244px 300px minmax(440px,1fr)}
.app.wide{grid-template-columns:72px 220px minmax(600px,1fr)}
.rail-slot,.nav-slot,.main-slot,.side-slot{min-width:0;min-height:0}
.app.forum .side-slot{grid-column:3;grid-row:1}
.app.forum .main-slot{grid-column:4;grid-row:1}
.app.wide .side-slot{display:none}
.overlay-slot{position:absolute;inset:0;z-index:50;pointer-events:none}
:deep(*),:deep(*::before),:deep(*::after){box-sizing:border-box}
:slotted(*){min-width:0;min-height:0;height:100%}
.overlay-slot :slotted(*){pointer-events:auto}
</style>
