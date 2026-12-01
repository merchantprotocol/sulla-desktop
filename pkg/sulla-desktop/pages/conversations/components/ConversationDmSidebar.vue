<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import type { ConversationDmSidebarProps, ConversationDmSection } from './ConversationDmSidebar.types';

defineProps<ConversationDmSidebarProps>();

const emit = defineEmits<{
  (event: 'select-section', section: ConversationDmSection): void;
  (event: 'select-conversation', conversationId: string): void;
  (event: 'select-agent-dm', dmId: string): void;
  (event: 'new-message'): void;
  (event: 'open-settings'): void;
}>();
</script>

<template>
  <nav class="nav" aria-label="Direct messages">
    <div class="shead">
      <div class="nm2"><b>Direct messages</b><small>People and agents, across every server</small></div>
      <button class="btn ghost" title="New message" aria-label="New message" @click="emit('new-message')">
        <svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
      </button>
    </div>
    <button class="homelink" :class="{ on: selectedSection === 'dms' }" :aria-current="selectedSection === 'dms' ? 'page' : undefined" @click="emit('select-section', 'dms')">
      <svg class="i" viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg><span>All conversations</span>
      <span v-if="counts?.dms !== undefined && counts?.dms !== null" class="cnt hot">{{ counts?.dms }}</span>
    </button>
    <button class="homelink" :class="{ on: selectedSection === 'people' }" :aria-current="selectedSection === 'people' ? 'page' : undefined" @click="emit('select-section', 'people')">
      <svg class="i" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.2" /><path d="M3 19c.8-3.4 3.2-5 6-5s5.2 1.6 6 5" /><circle cx="17" cy="9" r="2.4" /><path d="M16 14.2c2.4.2 4.2 1.7 5 4.8" /></svg><span>People</span>
      <span v-if="counts?.people !== undefined && counts?.people !== null" class="cnt">{{ counts?.people }}</span>
    </button>
    <button class="homelink" :class="{ on: selectedSection === 'agent-threads' }" :aria-current="selectedSection === 'agent-threads' ? 'page' : undefined" @click="emit('select-section', 'agent-threads')">
      <svg class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg><span>Agent threads</span>
      <span v-if="counts?.['agent-threads'] !== undefined && counts?.['agent-threads'] !== null" class="cnt">{{ counts?.['agent-threads'] }}</span>
    </button>
    <div class="cat">Direct messages <button title="New message" aria-label="New message" @click="emit('new-message')">+</button></div>
    <button
      v-for="conversation in conversations"
      :key="conversation.id"
      class="dmrow"
      :class="{ on: selectedSection === 'dms' && selectedConversationId === conversation.id }"
      :aria-label="`Open direct message with ${conversation.name}`"
      :aria-current="selectedSection === 'dms' && selectedConversationId === conversation.id ? 'page' : undefined"
      @click="emit('select-conversation', conversation.id)"
    >
      <span class="avatar" :class="conversation.avatarTone">{{ conversation.initials }}</span>
      <span class="tx"><b>{{ conversation.name }}</b><small>
        <span v-if="conversation.contextInitials && conversation.contextName" class="ochip" :title="conversation.contextName">{{ conversation.contextInitials }}</span>
        {{ conversation.preview }}
      </small></span>
      <span v-if="(conversation.unreadCount ?? 0) > 0" class="badge">{{ conversation.unreadCount }}</span>
    </button>
    <template v-if="selectedSection === 'agent-threads'">
      <div v-for="group in agentDmGroups ?? []" :key="group.key" class="agent-dm-group">
        <div class="cat" :title="group.scopeType === 'server' ? `Server · ${group.name}` : `Organization · ${group.name}`">
          <svg v-if="group.scopeType === 'org'" class="i" viewBox="0 0 24 24" aria-label="Organization"><path d="M4 21V5l8-2v18M12 8h8v13M8 8h.01M8 12h.01M8 16h.01M16 12h.01M16 16h.01M2 21h20" /></svg>
          <svg v-else class="i" viewBox="0 0 24 24" aria-label="Server"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 3 12 3z" /></svg>
          <span class="cat-name">{{ group.name }}</span>
        </div>
        <button
          v-for="row in group.rows"
          :key="row.id"
          class="dmrow"
          :class="{ on: selectedAgentDmId === row.id }"
          :aria-label="`Open agent conversation ${row.name} in ${group.name}`"
          :aria-current="selectedAgentDmId === row.id ? 'page' : undefined"
          @click="emit('select-agent-dm', row.id)"
        >
          <span class="avatar" :class="row.avatarTone">{{ row.initials }}</span>
          <span class="tx"><b>{{ row.name }}</b><small>
            <span v-if="row.contextInitials && row.contextName" class="ochip" :title="row.contextName">{{ row.contextInitials }}</span>
            {{ row.preview }}
          </small></span>
        </button>
      </div>
    </template>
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
.nav{position:relative;min-height:0;overflow-y:auto;padding:0 10px 12px;border-right:1px solid var(--line);background:var(--nav-bg);backdrop-filter:blur(14px);display:flex;flex-direction:column;gap:2px}
.nav button{font-family:inherit;color:inherit;cursor:pointer}
.shead{margin:0 -10px 8px;padding:14px 14px 12px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:9px;position:sticky;top:0;background:color-mix(in srgb,var(--card-solid) 88%,transparent);backdrop-filter:blur(10px);z-index:2}
.nm2{min-width:0;flex:1}.shead b{display:flex;align-items:center;gap:6px;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.shead small{display:block;font-size:11px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.shead .btn{padding:4px 6px}
.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.homelink{width:100%;display:flex;align-items:center;gap:10px;padding:7px 8px;border:0;border-radius:9px;background:transparent;text-align:left;color:var(--muted);font-weight:500;font:inherit;cursor:pointer}
.homelink:hover{background:var(--ink-05);color:var(--text)}.homelink.on{background:var(--accent-soft);color:var(--accent-2);font-weight:600}
.homelink .cnt{margin-left:auto;font-size:11px;font-weight:600;background:var(--paper-2);color:var(--muted);padding:1px 7px;border-radius:999px}.homelink .cnt.hot{background:var(--accent);color:var(--card-solid)}
.cat .i{width:12px;height:12px}.cat-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cat{font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);padding:12px 8px 4px;display:flex;align-items:center;gap:4px}.cat button{margin-left:auto;border:0;background:transparent;color:var(--dim);padding:0 2px;font-size:15px;line-height:1}
.dmrow{width:100%;display:flex;align-items:center;gap:9px;padding:6px 8px;border:0;border-radius:9px;background:transparent;text-align:left;color:var(--text);font:inherit;cursor:pointer}.dmrow:hover{background:var(--ink-05)}.dmrow.on{background:var(--accent-soft)}.dmrow .tx{min-width:0;flex:1}
.dmrow b{display:block;font-size:12.5px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dmrow small{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dmrow .badge{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--accent);color:var(--card-solid);font-size:10.5px;font-weight:700;display:grid;place-items:center}
.ochip{width:16px;height:16px;border-radius:5px;display:inline-grid;place-items:center;background:var(--accent);color:var(--card-solid);font-size:7px;font-weight:700;flex:none}
.avatar{width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,var(--glow-1),var(--accent));color:var(--card-solid);font-size:11px;font-weight:700;display:grid;place-items:center;flex:none}.avatar.m{background:linear-gradient(135deg,var(--warn-soft),var(--warn))}.avatar.d{background:linear-gradient(135deg,var(--agent-soft),var(--agent))}.avatar.p{background:linear-gradient(135deg,var(--ok-soft),var(--ok))}.avatar.a{background:linear-gradient(135deg,var(--ink-08),var(--accent-2))}
.foot{margin-top:auto;padding:10px 6px 0;border-top:1px solid var(--line);display:flex;align-items:center;gap:10px}.foot b{display:block;font-size:12px}.foot small{display:block;color:var(--dim);font-size:11px}.foot .btn{margin-left:auto}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid var(--line-2);background:var(--card-solid);font-size:12.5px;font-weight:500;color:var(--text);white-space:nowrap}.btn:hover{border-color:var(--accent-line);color:var(--accent-2)}.btn.sm{padding:3px 8px;font-size:11.5px;border-radius:6px}.btn.ghost{background:transparent;border-color:transparent;color:var(--muted)}.btn.ghost:hover{background:var(--ink-05);color:var(--text)}.btn .i{width:13px;height:13px}
</style>
