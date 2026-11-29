<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed } from 'vue';
import { ConversationServerRailModel } from './ConversationServerRailModel';
import type { ConversationServerRailProps } from './ConversationServerRail.types';

const props = defineProps<ConversationServerRailProps>();
const publicTiles = computed(() => new ConversationServerRailModel(props.publicServers).tiles(props.activeDestinationId));
const organizationTiles = computed(() => new ConversationServerRailModel(props.organizationServers).tiles(props.activeDestinationId));

const emit = defineEmits<{
  (event: 'select-home'): void;
  (event: 'select-server', serverId: string): void;
  (event: 'discover'): void;
  (event: 'create-or-join'): void;
  (event: 'exit'): void;
}>();
</script>

<template>
  <nav class="rail" aria-label="Servers">
    <button class="srv home" :class="{ on: activeDestinationId === 'home' }" data-tip="Direct messages" aria-label="Direct messages" :aria-pressed="activeDestinationId === 'home'" @click="emit('select-home')">
      <span class="ind" />
      <svg class="i" viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>
      <span v-if="homeBadgeCount !== undefined && homeBadgeCount !== null && homeBadgeCount > 0" class="bdg">{{ homeBadgeCount }}</span>
    </button>
    <div class="rsep" />
    <span class="lbl">Public</span>
    <button
      v-for="server in publicTiles"
      :key="server.id"
      class="srv"
      :class="{ on: server.selected, unread: server.unread }"
      :data-tip="`${server.name} · Public`"
      :aria-label="`Open ${server.name} · Public`"
      :aria-pressed="server.selected"
      @click="emit('select-server', server.id)"
    >
      <span class="ind" />
      <span>{{ server.initials }}</span>
      <span v-if="server.badgeCount !== null" class="bdg">{{ server.badgeCount }}</span>
    </button>
    <button class="srv ghost" :class="{ on: activeDestinationId === 'discover' }" data-tip="Discover public servers" aria-label="Discover public servers" :aria-pressed="activeDestinationId === 'discover'" @click="emit('discover')">
      <span class="ind" />
      <svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M15.5 8.5l-2 5-5 2 2-5z" /></svg>
    </button>
    <div class="rsep" />
    <span class="lbl">Orgs</span>
    <button
      v-for="server in organizationTiles"
      :key="server.id"
      class="srv"
      :class="{ on: server.selected, unread: server.unread }"
      :data-tip="`${server.name} · Organization`"
      :aria-label="`Open ${server.name} · Organization`"
      :aria-pressed="server.selected"
      @click="emit('select-server', server.id)"
    >
      <span class="ind" />
      <span>{{ server.initials }}</span>
      <span v-if="server.badgeCount !== null" class="bdg">{{ server.badgeCount }}</span>
    </button>
    <div class="rsep" />
    <button class="srv ghost" data-tip="Create or join a server" aria-label="Create or join a server" @click="emit('create-or-join')">
      <span class="ind" />
      <svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
    </button>
    <button v-if="showExit" class="srv ghost exit" data-tip="Leave Conversations" aria-label="Leave Conversations" @click="emit('exit')">
      <span class="ind" />
      <svg class="i" viewBox="0 0 24 24"><path d="M20 12H5M10 7l-5 5 5 5" /></svg>
    </button>
  </nav>
</template>

<style scoped>
.rail{position:relative;z-index:6;min-height:0;overflow:visible;padding:12px 0;display:flex;flex-direction:column;align-items:center;gap:8px;background:color-mix(in srgb,var(--paper-2) 85%,transparent);border-right:1px solid var(--line)}
.rail button{font-family:inherit;color:inherit;cursor:pointer}
.rail .srv.exit{margin-top:auto}
.lbl{font-size:9px;font-weight:700;letter-spacing:.08em;color:var(--dim);text-transform:uppercase;margin-top:4px}
.rsep{width:32px;height:2px;border-radius:2px;background:var(--line-2);margin:2px 0}
.srv{position:relative;width:44px;height:44px;border-radius:14px;border:0;padding:0;display:grid;place-items:center;color:var(--muted);font:inherit;font-size:13px;font-weight:700;letter-spacing:.02em;background:var(--card-solid);box-shadow:var(--shadow-sm);transition:border-radius .15s}
.srv:hover{border-radius:11px}
.srv.on{border-radius:11px;box-shadow:0 0 0 2px var(--paper),0 0 0 4px var(--accent)}
.srv svg{width:22px;height:22px}
.srv .i{width:16px;height:16px}
.srv .i{stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.srv .ind{position:absolute;left:-14px;top:50%;width:4px;height:8px;margin-top:-4px;border-radius:0 4px 4px 0;background:var(--text);transition:height .15s,margin .15s}
.srv.on .ind{height:32px;margin-top:-16px;background:var(--accent)}
.srv.unread .ind{display:block}
.srv:not(.on):not(.unread) .ind{display:none}
.srv .bdg{position:absolute;right:-5px;bottom:-4px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--bad);color:var(--card-solid);font-size:10.5px;font-weight:700;display:grid;place-items:center;border:2.5px solid var(--paper-2)}
.srv.home{background:color-mix(in srgb,var(--paper-2) 75%,var(--dim))}
.srv.ghost{background:var(--card-solid);color:var(--accent);border:1px dashed var(--accent-line);box-shadow:none}
.srv.ghost:hover,.srv.ghost.on{background:var(--accent);color:var(--card-solid);border-style:solid}
.srv[data-tip]:hover::after{content:attr(data-tip);position:absolute;left:56px;top:50%;transform:translateY(-50%);white-space:nowrap;background:var(--text);color:var(--card-solid);font-size:12px;font-weight:600;padding:5px 9px;border-radius:7px;z-index:90;letter-spacing:0;box-shadow:var(--shadow-lg);pointer-events:none}
</style>
