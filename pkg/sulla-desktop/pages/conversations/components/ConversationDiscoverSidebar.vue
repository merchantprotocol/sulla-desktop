<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's Discover sidebar (discoverSidebar). Cloud supplies no categories yet, so only the header, explainer and footer render, the footer right under the explainer. -->
<script setup lang="ts">
import type { ConversationSidebarIdentity } from './ConversationChannelSidebar.types';

defineProps<{ footer?: ConversationSidebarIdentity | null }>();
const emit = defineEmits<{ (event: 'open-settings'): void }>();
</script>

<template>
  <nav class="nav" aria-label="Discover">
    <div class="shead"><div class="nm2"><b>Discover</b><small>Public servers on Sulla</small></div></div>
    <div class="card">Only servers whose owners chose <b>Listed in Discover</b> show here. Organization servers never do.</div>
    <div v-if="footer" class="foot">
      <span class="avatar" :class="footer.tone">{{ footer.initials }}</span>
      <div><b>{{ footer.displayName }}</b><small>{{ footer.status }}</small></div>
      <button class="btn sm ghost" title="Settings" aria-label="Settings" @click="emit('open-settings')">
        <svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></svg>
      </button>
    </div>
  </nav>
</template>

<style scoped>
/* From the approved mockup: .nav, .shead, .card, .foot, .avatar, .btn.ghost. footHtml() sets margin-top:12px inline, overriding .nav .foot's auto. */
.nav{position:relative;min-height:0;height:100%;overflow-y:auto;padding:0 10px 12px;border-right:1px solid var(--line);background:var(--nav-bg);backdrop-filter:blur(14px);display:flex;flex-direction:column;gap:2px}
.shead{margin:0 -10px 8px;padding:14px 14px 12px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:9px;position:sticky;top:0;background:rgba(255,255,255,.88);backdrop-filter:blur(10px);z-index:2}
.shead .nm2{min-width:0;flex:1}
.shead b{display:flex;align-items:center;gap:6px;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.shead small{display:block;font-size:11px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.card{margin-top:12px;background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow-sm);padding:11px 12px;font-size:11.5px;color:var(--muted)}
.card b{color:var(--text)}
.foot{margin-top:12px;padding:10px 6px 0;border-top:1px solid var(--line);display:flex;align-items:center;gap:10px}
.foot b{display:block;font-size:12px}
.foot small{display:block;color:var(--dim);font-size:11px}
.foot .btn{margin-left:auto}
.avatar{position:relative;width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,#9ec1d3,#3a7fa0);color:#fff;font-size:11px;font-weight:700;display:grid;place-items:center;flex:none}
.avatar.a{background:linear-gradient(135deg,#1a2332,#3a7fa0)}
svg.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.btn{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--muted);font:inherit;font-size:11.5px;cursor:pointer}
.btn:hover{background:var(--ink-05);color:var(--text)}
.btn svg.i{width:13px;height:13px}
</style>
