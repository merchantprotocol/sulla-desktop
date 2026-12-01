<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's People view (peopleMain): a directory of real organization members with a Message action. -->
<script setup lang="ts">
import type { ConversationPeoplePaneProps } from './ConversationPeoplePane.types';

defineProps<ConversationPeoplePaneProps>();

const emit = defineEmits<{
  (event: 'update:query', query: string): void;
  (event: 'message', personId: string): void;
}>();

function onSearch(event: Event): void {
  emit('update:query', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <main class="main">
    <div class="top">
      <span class="hh" aria-hidden="true"><svg class="i" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2" /><path d="M3 19c.8-3.4 3.2-5 6-5s5.2 1.6 6 5" /><circle cx="17" cy="9" r="2.4" /><path d="M16 14.2c2.4.2 4.2 1.7 5 4.8" /></svg></span>
      <div class="ttl"><b>People</b><small>{{ subtitle }}</small></div>
      <div class="acts">
        <div class="search">
          <svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6" /><path d="M20 20l-4.5-4.5" /></svg>
          <input :value="query" type="search" placeholder="Find a person" aria-label="Find a person" @input="onSearch">
        </div>
      </div>
    </div>
    <div class="ptable">
      <div v-for="person in people" :key="person.id" class="prow">
        <span class="avatar lg" :class="person.tone">{{ person.initials }}<span class="pres" :class="person.presenceClass === 'online' ? '' : person.presenceClass" /></span>
        <div class="tx"><b>{{ person.name }}</b><small>{{ person.status }}<template v-if="person.role"> · {{ person.role }}</template></small></div>
        <span v-if="person.contextInitials && person.contextName" class="srvs">In <span class="ochip" :title="person.contextName">{{ person.contextInitials }}</span></span>
        <button class="btn sm" type="button" :aria-label="`Message ${person.name}`" @click="emit('message', person.id)">
          <svg class="i" viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>Message
        </button>
      </div>
      <div v-if="!people.length" class="sys"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg><span>{{ query.trim() ? 'No one matches that search.' : 'No one else is in this organization yet.' }}</span></div>
    </div>
  </main>
</template>

<style scoped>
/* From the approved mockup: .main, .top, .search, .ptable/.prow, .avatar/.pres, .ochip, .btn, .sys. */
.main{min-width:0;min-height:0;display:flex;flex-direction:column;height:100%}
.top{display:flex;align-items:center;gap:10px;padding:10px 20px;border-bottom:1px solid var(--line);background:var(--top-bg);backdrop-filter:blur(10px);min-height:57px;flex-wrap:wrap;row-gap:8px}
.top .hh{font-size:20px;color:var(--dim);font-weight:400;line-height:1;display:grid}
.top .hh svg.i{width:19px;height:19px}
.top .ttl{min-width:0;flex:1 1 220px}
.top .ttl b{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:650;white-space:nowrap}
.top .ttl small{display:block;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top .acts{margin-left:auto;display:flex;gap:6px;align-items:center}
svg.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.search{display:flex;align-items:center;gap:8px;width:200px;padding:4px 8px;border:1px solid var(--line-2);border-radius:9px;background:var(--card-solid);color:var(--dim);font-size:12.5px}
.search svg.i{width:14px;height:14px}
.search input{border:0;outline:0;background:transparent;flex:1;min-width:0;padding:0;font:inherit;color:var(--text)}
.ptable{padding:16px 20px;overflow-y:auto;flex:1}
.prow{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--card);margin-bottom:8px}
.prow .tx{flex:1;min-width:0}
.prow b{display:block;font-size:13px}.prow small{display:block;font-size:11.5px;color:var(--muted)}
.prow .srvs{display:flex;gap:4px;align-items:center;font-size:11px;color:var(--dim)}
.avatar{position:relative;width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,#9ec1d3,#3a7fa0);color:#fff;font-size:11px;font-weight:700;display:grid;place-items:center;flex:none}
.avatar.m{background:linear-gradient(135deg,#f0c38e,#d98a0a)}
.avatar.d{background:linear-gradient(135deg,#b7a7e0,#6b4fbf)}
.avatar.p{background:linear-gradient(135deg,#9ad7b4,#1f9d55)}
.avatar.a{background:linear-gradient(135deg,#1a2332,#3a7fa0)}
.avatar.lg{width:34px;height:34px;font-size:13px}
.avatar .pres{position:absolute;right:-2px;bottom:-2px;width:9px;height:9px;border-radius:50%;border:2px solid var(--card-solid);background:var(--ok)}
.pres.busy{background:var(--bad)}.pres.away{background:var(--warn)}.pres.offline{background:var(--idle)}
.ochip{width:16px;height:16px;border-radius:5px;display:inline-grid;place-items:center;background:var(--paper-2);color:#3d4b59;font-size:7px;font-weight:700;flex:none}
.btn{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:6px;border:1px solid var(--line-2);background:var(--card-solid);font:inherit;font-size:11.5px;font-weight:500;color:var(--text);white-space:nowrap;cursor:pointer}
.btn:hover{border-color:var(--accent-line);color:var(--accent-2)}
.btn svg.i{width:13px;height:13px}
.sys{margin:12px auto;display:flex;align-items:center;justify-content:center;gap:8px;width:max-content;max-width:92%;font-size:11.5px;color:var(--muted);padding:5px 12px;border-radius:999px;background:var(--ink-05);text-align:center}
.sys svg.i{width:13px;height:13px}
</style>
