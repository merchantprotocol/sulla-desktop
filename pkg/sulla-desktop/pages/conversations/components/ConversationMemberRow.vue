<!-- Sulla Desktop · https://sulladesktop.com -->
<!-- Copyright (c) 2026 Merchant Protocol LLC. -->
<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- One .memb row from the approved mockup's mrow()/arow(). Pure: renders the row it is given. -->
<script setup lang="ts">
import type { ConversationMemberRailRow } from './ConversationMemberRail.types';

defineProps<{ row: ConversationMemberRailRow }>();
</script>

<template>
  <div class="memb" :class="{ off: row.offline }">
    <span
      v-if="row.kind === 'agent'"
      class="avatar bot"
      :class="row.agentKind"
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.2v2.3" /><path d="M8 4.5h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-2.2L12 20.6l-1.8-3.1H8a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3z" /><path d="M5 13h14" /><path d="M2 8v3.5M22 8v3.5" /><circle cx="9.4" cy="9" r=".9" fill="currentColor" /><circle cx="14.6" cy="9" r=".9" fill="currentColor" /></svg>
      <span v-if="row.presence" class="pres" :class="row.presence" />
    </span>
    <span
      v-else
      class="avatar"
      :class="row.avatarTone"
      aria-hidden="true"
    >{{ row.initials }}<span v-if="row.presence" class="pres" :class="row.presence" /></span>
    <div class="mt">
      <b>{{ row.displayName }}<span v-if="row.tag" class="rtag" :class="row.tag.variant">{{ row.tag.label }}</span></b>
      <small v-if="row.subtitle">{{ row.subtitle }}</small>
    </div>
  </div>
</template>

<style scoped>
.memb{display:flex;align-items:center;gap:9px;padding:5px 6px;border-radius:8px;font-size:12.5px;cursor:default}
.memb:hover{background:var(--ink-05)}
.memb .mt{min-width:0;flex:1}
.memb .mt b{display:flex;align-items:center;gap:5px;font-weight:550;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.memb .mt small{display:block;font-size:11px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.memb.off{opacity:.55}
.avatar{position:relative;width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,#9ec1d3,#3a7fa0);color:#fff;font-size:11px;font-weight:700;display:grid;place-items:center;flex:none}
.avatar.m{background:linear-gradient(135deg,#f0c38e,#d98a0a)}
.avatar.d{background:linear-gradient(135deg,#b7a7e0,#6b4fbf)}
.avatar.p{background:linear-gradient(135deg,#9ad7b4,#1f9d55)}
.avatar.r{background:linear-gradient(135deg,#f2a7a3,#c2413b)}
.avatar.t{background:linear-gradient(135deg,#a3d9e0,#1d8a99)}
.avatar.a{background:linear-gradient(135deg,#1a2332,#3a7fa0)}
.avatar.bot{border-radius:8px;background:linear-gradient(135deg,#3a7fa0,#1a2332)}
.avatar.bot.theirs{background:linear-gradient(135deg,#8a74d6,#3b2a78)}
.avatar.bot.sulla{background:linear-gradient(135deg,#5fb0cf,#2f6a86)}
.avatar.bot svg{width:66%;height:66%}
.avatar .pres{position:absolute;right:-2px;bottom:-2px;width:9px;height:9px;border-radius:50%;border:2px solid var(--card-solid);background:var(--ok)}
.pres.busy{background:var(--bad)!important}
.pres.away{background:var(--warn)!important}
.pres.offline{background:var(--idle)!important}
.rtag{font-size:9.5px;font-weight:700;padding:1px 6px;border-radius:999px;letter-spacing:.02em;flex:none}
.rtag.owner{background:var(--warn-soft);color:#a86a06}
.rtag.admin{background:var(--accent-soft);color:var(--accent-2)}
.rtag.member{background:var(--paper-2);color:var(--muted)}
.rtag.guest{background:var(--idle-soft);color:var(--muted);border:1px dashed var(--line-2)}
.rtag.team{background:var(--ok-soft);color:var(--ok)}
.rtag.agent{background:var(--agent-soft);color:var(--agent)}
.rtag.mod{background:var(--accent-soft);color:var(--accent-2)}
</style>
