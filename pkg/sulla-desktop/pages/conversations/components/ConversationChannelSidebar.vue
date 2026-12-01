<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed } from 'vue';
import type { NotificationLevel } from '../ConversationServersData';
import { ConversationChannelSidebarModel } from './ConversationChannelSidebarModel';
import type { ConversationChannelSidebarProps } from './ConversationChannelSidebar.types';

const props = defineProps<ConversationChannelSidebarProps>();

const emit = defineEmits<{
  (event: 'select-channel', channelId: string): void;
  (event: 'create-channel'): void;
  (event: 'toggle-server-settings'): void;
  (event: 'set-server-notification', level: NotificationLevel): void;
  (event: 'toggle-channel-notifications', channelId: string): void;
  (event: 'set-channel-notification', payload: { channelId: string; level: NotificationLevel | null }): void;
  (event: 'set-channel-default', payload: { channelId: string; level: NotificationLevel | null }): void;
  (event: 'open-settings'): void;
  (event: 'edit-server-profile'): void;
  (event: 'select-agent-dm', dmId: string): void;
}>();

const groups = computed(() => new ConversationChannelSidebarModel(props.channels).groups());
const notificationLevels: { id: NotificationLevel; label: string }[] = [
  { id: 'all', label: 'All messages' },
  { id: 'mentions', label: 'Only @mentions' },
  { id: 'nothing', label: 'Nothing' },
];
</script>

<template>
  <nav class="nav" aria-label="Channels">
    <div class="shead">
      <div class="nm2">
        <b>
          {{ server.name }}
          <span v-if="server.verified" class="verified" title="Verified by Sulla"><svg viewBox="0 0 24 24" fill="currentColor" aria-label="Verified"><path d="M12 2l2.4 1.8 3-.2.9 2.9 2.5 1.7-1 2.8 1 2.8-2.5 1.7-.9 2.9-3-.2L12 22l-2.4-1.8-3 .2-.9-2.9-2.5-1.7 1-2.8-1-2.8 2.5-1.7.9-2.9 3 .2z" /><path d="M8.5 12.2l2.4 2.3 4.6-4.8" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round" /></svg></span>
        </b>
        <small class="server-kind">
          <svg v-if="server.visibility === 'organization'" class="i" viewBox="0 0 24 24"><path d="M4 21V5l8-2v18M12 8h8v13M8 8h.01M8 12h.01M8 16h.01M16 12h.01M16 16h.01M2 21h20" /></svg>
          <svg v-else class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 3 12 3z" /></svg>
          {{ server.visibility === 'organization' ? 'Organization' : 'Public' }}<template v-if="server.memberCountLabel"> · {{ server.memberCountLabel }}</template>
        </small>
      </div>
      <button v-if="server.defaultNotificationLevel !== undefined" class="btn ghost" title="Server settings" aria-label="Server settings" :aria-expanded="serverSettingsOpen ?? false" @click="emit('toggle-server-settings')">
        <svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" /></svg>
      </button>
    </div>

    <div v-if="serverSettingsOpen && server.defaultNotificationLevel !== undefined" class="srv-notify">
      <b>Default channel notifications</b>
      <small>Channels inherit this unless you choose an override.</small>
      <div role="group" aria-label="Server default notifications">
        <button v-for="level in notificationLevels" :key="level.id" role="radio" :aria-checked="server.defaultNotificationLevel === level.id" @click="emit('set-server-notification', level.id)">
          {{ level.label }}<template v-if="server.defaultNotificationLevel === level.id"> · selected</template>
        </button>
      </div>
      <template v-if="serverProfile">
        <b class="srv-section">Server profile</b>
        <small v-for="line in serverProfile.lines" :key="line">{{ line }}</small>
        <button class="srv-edit" @click="emit('edit-server-profile')">Edit server profile</button>
      </template>
    </div>

    <div v-if="server.visibility === 'organization' && server.currentUserRole" class="org-note">
      <svg class="i" viewBox="0 0 24 24"><path d="M12 3l7 3v5c0 5-3 8.5-7 10-4-1.5-7-5-7-10V6z" /></svg>
      <span>Only members of this org can see these channels. You are <b>{{ server.currentUserRole }}</b>.</span>
    </div>

    <div v-for="group in groups" :key="group.kind" class="channel-group">
      <div class="cat">
        <svg class="i" viewBox="0 0 24 24"><path d="M8 10l4 4 4-4" /></svg>
        {{ group.label }}
        <button v-if="canCreateChannels" title="Create channel" aria-label="Create channel" @click="emit('create-channel')">+</button>
      </div>
      <div
        v-for="channel in group.channels"
        :key="channel.id"
        class="ch"
        :class="{ on: selectedChannelId === channel.id, unread: ((channel.mentionCount ?? 0) > 0 || (channel.unreadCount ?? 0) > 0) && selectedChannelId !== channel.id }"
      >
        <button class="ch-select" :aria-current="selectedChannelId === channel.id ? 'page' : undefined" @click="emit('select-channel', channel.id)">
          <span class="h">
            <svg v-if="channel.kind === 'a2a'" class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg>
            <svg v-else-if="channel.kind === 'announcement'" class="i" viewBox="0 0 24 24"><path d="M4 10v4h3l7 4V6L7 10z" /><path d="M17.5 9a4 4 0 0 1 0 6" /></svg>
            <span v-else>#</span>
          </span>
          <span class="nm">{{ channel.name }}</span>
          <span v-if="channel.isPrivate" class="lk" title="Private" aria-label="Private">
            <svg class="i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
          </span>
          <span v-if="channel.kind === 'a2a'" class="tag">a2a</span>
          <span v-if="(((channel.mentionCount ?? 0) > 0 ? channel.mentionCount : channel.unreadCount) ?? 0) > 0 && selectedChannelId !== channel.id" class="cnt">{{ (channel.mentionCount ?? 0) > 0 ? channel.mentionCount : channel.unreadCount }}</span>
        </button>
        <span v-if="channel.notificationAvailable" class="bell-control">
          <button class="bell" :aria-label="`Notifications for #${channel.name}: ${notificationLevels.find(level => level.id === (channel.notificationLevel ?? 'mentions'))?.label}`" aria-haspopup="menu" :aria-expanded="channel.notificationMenuOpen ?? false" :title="channel.notificationPreference ? `Channel override: ${notificationLevels.find(level => level.id === channel.notificationPreference)?.label}` : `Server default: ${notificationLevels.find(level => level.id === (channel.serverDefaultLevel ?? channel.notificationLevel ?? 'mentions'))?.label}`" @click.stop="emit('toggle-channel-notifications', channel.id)">
            <svg class="i" viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z" /><path d="M10 20a2 2 0 0 0 4 0" /></svg>
          </button>
          <div v-if="channel.notificationMenuOpen" class="notify-menu" role="menu" aria-label="Channel notification level" @click.stop>
            <strong>Channel notifications</strong>
            <small>{{ channel.notificationPreference ? 'Channel override' : `Using server default · ${notificationLevels.find(level => level.id === (channel.serverDefaultLevel ?? channel.notificationLevel ?? 'mentions'))?.label}` }}</small>
            <button v-for="level in notificationLevels" :key="level.id" role="menuitemradio" :aria-checked="channel.notificationLevel === level.id" @click="emit('set-channel-notification', { channelId: channel.id, level: level.id })">
              {{ level.label }}<template v-if="channel.notificationLevel === level.id"> · selected</template>
            </button>
            <button v-if="channel.notificationPreference && channel.serverDefaultLevel" class="reset" role="menuitem" @click="emit('set-channel-notification', { channelId: channel.id, level: null })">Use server default · {{ notificationLevels.find(level => level.id === channel.serverDefaultLevel)?.label }}</button>
            <template v-if="canCreateChannels">
              <strong class="menu-group">Default for everyone</strong>
              <small>{{ channel.channelDefaultLevel ? 'Set for this channel' : 'Inherits the server default' }}</small>
              <button v-for="level in notificationLevels" :key="`default-${level.id}`" role="menuitemradio" :aria-checked="channel.channelDefaultLevel === level.id" @click="emit('set-channel-default', { channelId: channel.id, level: level.id })">
                {{ level.label }}<template v-if="channel.channelDefaultLevel === level.id"> · selected</template>
              </button>
              <button v-if="channel.channelDefaultLevel" class="reset" role="menuitem" @click="emit('set-channel-default', { channelId: channel.id, level: null })">Use server default for everyone</button>
            </template>
          </div>
        </span>
      </div>
    </div>

    <div v-if="agentDms?.length" class="channel-group">
      <div class="cat">
        <svg class="i" viewBox="0 0 24 24"><path d="M8 10l4 4 4-4" /></svg>
        Agent messages
      </div>
      <div v-for="dm in agentDms" :key="dm.id" class="ch" :class="{ on: selectedAgentDmId === dm.id }">
        <button class="ch-select" :title="dm.preview" :aria-label="`Open agent conversation ${dm.name} in ${server.name}`" :aria-current="selectedAgentDmId === dm.id ? 'page' : undefined" @click="emit('select-agent-dm', dm.id)">
          <span class="h"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg></span>
          <span class="nm">{{ dm.name }}</span>
          <span class="lk" title="Read only" aria-label="Read only"><svg class="i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg></span>
          <span class="tag">a2a</span>
        </button>
      </div>
    </div>

    <div v-if="server.connectionStatus" class="syncline">
      <span class="dot" :class="{ warn: server.connectionStatus === 'connecting', off: server.connectionStatus === 'offline' }" />
      {{ server.connectionStatus === 'connected' ? (server.visibility === 'organization' ? 'Connected · org relay' : 'Hosted on Sulla Cloud') : `${server.connectionStatus === 'connecting' ? 'Connecting' : 'Offline'} · ${server.visibility === 'organization' ? 'org relay' : 'Sulla Cloud'}` }}
    </div>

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
.nm2{min-width:0;flex:1}
.shead b{display:flex;align-items:center;gap:6px;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.shead small{display:block;font-size:11px;color:var(--dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.shead small.server-kind{display:flex;align-items:center;gap:4px}
.server-kind .i{width:11px;height:11px}
.shead .btn{padding:4px 6px}
.i{width:16px;height:16px;flex:none;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
/* The mockup's verified badge (I.badge), the same glyph as on Discover cards. */
.verified{color:var(--accent);display:inline-grid}
.verified svg{width:14px;height:14px}
.cat{font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);padding:12px 8px 4px;display:flex;align-items:center;gap:4px}
.cat .i{width:11px;height:11px}
.cat button{margin-left:auto;border:0;background:transparent;color:var(--dim);padding:0 2px;font-size:15px;line-height:1}
.org-note{padding:8px 10px;font-size:11.5px;color:var(--muted);margin-bottom:4px;display:flex;gap:8px;align-items:center;border:1px solid var(--line);border-radius:var(--r);background:var(--card)}
.org-note b{color:var(--text)}
.ch{display:flex;align-items:center;gap:8px;padding:0;border-radius:8px;color:var(--muted);font-weight:500;cursor:pointer;font-size:13px}
.ch:hover{background:var(--ink-05);color:var(--text)}
.ch.on{background:var(--accent-soft);color:var(--accent-2);font-weight:600}
.ch.unread{color:var(--text);font-weight:650}
.ch-select{flex:1;width:auto;min-width:0;display:flex;align-items:center;gap:8px;padding:6px 8px;border:0;border-radius:8px;background:transparent;text-align:left;color:inherit;font:inherit}
.ch .h{width:16px;text-align:center;font-size:15px;font-weight:500;color:var(--dim);flex:none;display:grid;place-items:center}
.ch.on .h{color:var(--accent-2)}
.ch .h .i{width:15px;height:15px}
.ch .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.ch .cnt{font-size:10.5px;font-weight:700;background:var(--bad);color:var(--card-solid);padding:1px 6px;border-radius:999px}
.ch .lk{color:var(--dim);display:grid}.ch .lk .i{width:12px;height:12px}
.ch .tag{font-size:9.5px;font-weight:700;padding:1px 6px;border-radius:999px;background:var(--agent-soft);color:var(--agent);letter-spacing:.02em}
.bell-control{position:relative;display:grid;place-items:center;flex:none;margin-left:auto}
.bell{border:0;background:transparent;color:var(--dim);padding:3px;border-radius:5px;display:grid;place-items:center}
.bell:hover,.bell[aria-expanded="true"]{background:var(--paper-2);color:var(--accent-2)}
.bell .i{width:14px;height:14px}
.notify-menu{position:absolute;top:calc(100% + 5px);right:0;z-index:30;width:225px;padding:8px;background:var(--card-solid);border:1px solid var(--line-2);border-radius:10px;box-shadow:var(--shadow-lg);color:var(--text)}
.notify-menu strong{display:block;padding:4px 7px 2px;font-size:11px}
.notify-menu .menu-group{margin-top:6px;padding-top:8px;border-top:1px solid var(--line)}
.notify-menu small{display:block;padding:0 7px 6px;color:var(--dim);font-size:10.5px}
.notify-menu button{width:100%;border:0;background:transparent;text-align:left;padding:6px 7px;border-radius:6px;font-size:11.5px}
.notify-menu button:hover,.notify-menu button[aria-checked="true"]{background:var(--accent-soft);color:var(--accent-2)}
.notify-menu .reset{border-top:1px solid var(--line);margin-top:4px;padding-top:7px;color:var(--muted)}
.srv-notify{margin:8px 0;padding:9px;border:1px solid var(--line);border-radius:9px;background:var(--card);font-size:11.5px}
.srv-notify b{display:block;margin-bottom:5px}.srv-notify small{display:block;color:var(--dim)}
.srv-notify button{border:0;background:transparent;color:var(--accent-2);padding:4px 6px;border-radius:5px;font-size:11px}
.srv-notify button:hover,.srv-notify button[aria-checked="true"]{background:var(--accent-soft)}
.srv-notify .srv-section{margin-top:9px;padding-top:8px;border-top:1px solid var(--line)}
.srv-notify .srv-edit{margin-top:5px;font-weight:600}
.syncline{display:flex;align-items:center;gap:7px;padding:8px 10px;font-size:11.5px;color:var(--muted);border-radius:9px;background:var(--card);border:1px solid var(--line);margin-top:10px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px var(--ok-soft);flex:none}.dot.warn{background:var(--warn);box-shadow:0 0 0 3px var(--warn-soft)}.dot.off{background:var(--idle);box-shadow:0 0 0 3px var(--idle-soft)}
.foot{margin-top:auto;padding:10px 6px 0;border-top:1px solid var(--line);display:flex;align-items:center;gap:10px}
.foot b{display:block;font-size:12px}.foot small{display:block;color:var(--dim);font-size:11px}
.foot .btn{margin-left:auto}
.avatar{width:26px;height:26px;border-radius:50%;background:linear-gradient(135deg,var(--glow-1),var(--accent));color:var(--card-solid);font-size:11px;font-weight:700;display:grid;place-items:center;flex:none}
.avatar.m{background:linear-gradient(135deg,var(--warn-soft),var(--warn))}.avatar.d{background:linear-gradient(135deg,var(--agent-soft),var(--agent))}.avatar.p{background:linear-gradient(135deg,var(--ok-soft),var(--ok))}.avatar.a{background:linear-gradient(135deg,var(--ink-08),var(--accent-2))}
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 11px;border-radius:8px;border:1px solid var(--line-2);background:var(--card-solid);font-size:12.5px;font-weight:500;color:var(--text);white-space:nowrap}
.btn:hover{border-color:var(--accent-line);color:var(--accent-2)}.btn.sm{padding:3px 8px;font-size:11.5px;border-radius:6px}.btn.ghost{background:transparent;border-color:transparent;color:var(--muted)}.btn.ghost:hover{background:var(--ink-05);color:var(--text)}.btn .i{width:13px;height:13px}
</style>
