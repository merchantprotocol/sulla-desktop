<!-- Sulla Desktop · https://sulladesktop.com -->
<!-- Copyright (c) 2026 Merchant Protocol LLC. -->
<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Right-hand member rail (.side) from the approved mockup's sideHtml(). Pure: build the view with MemberRailGrouper. -->
<script setup lang="ts">
import ConversationMemberRailGroup from './ConversationMemberRailGroup.vue';
import type { ConversationMemberRailProps } from './ConversationMemberRail.types';

defineProps<ConversationMemberRailProps>();
</script>

<template>
  <aside class="side" aria-label="Members">
    <div v-if="view.serverCard" class="card srvcard">
      <span class="srv">{{ view.serverCard.initials }}</span>
      <div>
        <b>{{ view.serverCard.name }}</b>
        <small>{{ view.serverCard.summary }}</small>
      </div>
    </div>
    <div v-if="view.guestServerName" class="card meta guest">
      You're a <b>Guest</b> in {{ view.guestServerName }}. You see only channels shared with guests.<template v-if="view.guestAgentsBlocked"> Your agent can't post here.</template>
    </div>
    <!-- Org A2A channels put "Delivery today" here, between the server card and the groups. -->
    <slot name="lead" />
    <ConversationMemberRailGroup v-for="group in view.groups" :key="group.id" :group="group" />
  </aside>
</template>

<style scoped>
.side{min-height:0;overflow-y:auto;border-left:1px solid var(--line);background:var(--nav-bg);padding:14px 12px;display:flex;flex-direction:column;gap:4px;font-family:var(--sans);font-size:13px;line-height:1.45;color:var(--text)}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow-sm);padding:11px 12px}
.meta{font-size:11.5px;color:var(--muted);line-height:1.55}
.meta b{color:var(--text)}
.guest{margin-bottom:6px}
.srvcard{display:flex;gap:10px;align-items:center;margin-bottom:6px}
.srvcard b{display:block;font-size:13px}
.srvcard small{color:var(--muted);font-size:11px}
.srv{position:relative;width:34px;height:34px;border-radius:10px;border:1px solid rgba(26,35,50,.08);padding:0;display:grid;place-items:center;color:#3d4b59;font-size:11px;font-weight:700;letter-spacing:.02em;background:var(--card-solid);box-shadow:var(--shadow-sm);flex:none}
</style>
