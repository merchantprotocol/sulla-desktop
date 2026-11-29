<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { ConversationServersData, type ConversationChannel, type ConversationServer, type ConversationServerMember, type NotificationLevel } from '../ConversationServersData';
import { DirectoryPersonNormalizer } from '../DirectoryPersonNormalizer';
import { ConversationChannelComposer } from '../ConversationChannelComposer';
import type { ConversationChannelCreated } from '../../../shared/conversationChannelAdminContract';
import ConversationServerChannelView from './ConversationServerChannelView.vue';

const props = defineProps<{ orgId: string; currentUserId: string; people: { userId: string; displayName: string; role?: string }[] }>();
defineEmits<{ (event: 'exit'): void; (event: 'open-secretary'): void }>();

const domain = new ConversationServersData();
const composer = new ConversationChannelComposer();
const servers = ref<ConversationServer[]>([]), channels = ref<ConversationChannel[]>([]), members = ref<ConversationServerMember[]>([]);
const memberNames = ref<{ userId: string; displayName: string }[]>([]);
const unreadByChannel = ref<Record<string, { unreadCount?: number; mentionCount?: number; unread?: number; mentions?: number }>>({});
const orgMembers = ref<{ userId: string; role?: string; displayName?: string }[]>([]);
const organizations = ref<{ orgId: string; name: string }[]>([]);
const createOpen = ref(false), createName = ref(''), createVisibility = ref<'public' | 'organization'>('public'), createOrgId = ref(''), creating = ref(false);
const discoverOpen = ref(false), discoverQuery = ref('');
const selectedServer = ref(''), selectedChannel = ref(''), error = ref(''), loading = ref(false);
const server = computed(() => servers.value.find(item => item.id === selectedServer.value));
const publicServers = computed(() => servers.value.filter(item => item.visibility === 'public'));
const discoveredServers = computed(() => {
  const query = discoverQuery.value.trim().toLocaleLowerCase();
  return publicServers.value.filter(item => !query || item.name.toLocaleLowerCase().includes(query));
});
const organizationServers = computed(() => servers.value.filter(item => item.visibility === 'organization'));
const canManageServer = computed(() => !!props.currentUserId && !!server.value && (server.value.ownerUserId === props.currentUserId
  || members.value.some(member => member.userId === props.currentUserId && ['owner', 'admin'].includes(member.role))));
const levels: { id: NotificationLevel; label: string }[] = [{ id: 'all', label: 'All messages' }, { id: 'mentions', label: 'Only @mentions' }, { id: 'nothing', label: 'Nothing' }];
let latestLoad = 0;

async function load(): Promise<void> {
  const loadId = ++latestLoad;
  const selectedServerId = selectedServer.value;
  loading.value = true;
  error.value = '';
  try {
    const orgs = await ipcRenderer.invoke('org-conversations:organizations') as { orgId: string; name: string }[];
    organizations.value = orgs;
    const orgIds = orgs.map(org => org.orgId);
    const [publicServers, ...orgServers] = await Promise.all([
      ipcRenderer.invoke('conversation-servers:list') as Promise<ConversationServer[]>,
      ...orgIds.map(orgId => ipcRenderer.invoke('conversation-servers:list', orgId) as Promise<ConversationServer[]>),
    ]);
    const all = [...publicServers, ...orgServers.flat()];
    // Keep the server rail independent from the channel/member detail selection. Opening DMs
    // while this request is in flight must not discard the only response that populates it.
    if (loadId !== latestLoad) return;
    servers.value = all.filter((item, index) => all.findIndex(other => other.id === item.id) === index);
    const selected = servers.value.find(item => item.id === selectedServerId);
    if (!selected) {
      selectedServer.value = '';
      channels.value = []; members.value = []; memberNames.value = []; orgMembers.value = []; selectedChannel.value = '';
      return;
    }
    const [nextChannels, nextMembers] = await Promise.all([
      ipcRenderer.invoke('conversation-servers:channels', selectedServerId) as Promise<ConversationChannel[]>,
      ipcRenderer.invoke('conversation-servers:members', selectedServerId) as Promise<ConversationServerMember[]>,
    ]);
    let names: { userId: string; displayName: string }[] = [];
    let teamMembers: { userId: string; role?: string; displayName?: string }[] = [];
    if (selected.orgId && selected.orgId === props.orgId) names = props.people;
    else if (selected.orgId) {
      try {
        const [directory, membershipResult] = await Promise.all([
          ipcRenderer.invoke('org-conversations:directory', selected.orgId) as Promise<{ directory?: { people?: unknown[] } }>,
          ipcRenderer.invoke('org-conversations:memberships', selected.orgId) as Promise<{ memberships?: { userId?: unknown; role?: unknown }[] }>,
        ]);
        const normalizer = new DirectoryPersonNormalizer();
        const rawPeople = (directory.directory?.people ?? []).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object');
        const people = normalizer.withRoles(rawPeople, membershipResult.memberships ?? []);
        names = people.map(person => ({ userId: person.userId, displayName: person.displayName }));
        teamMembers = people.map(person => ({ userId: person.userId, displayName: person.displayName, role: person.role }));
      } catch { names = []; }
    }
    if (selected.orgId && selected.orgId === props.orgId) {
      teamMembers = props.people.map(person => ({ userId: person.userId, displayName: person.displayName, role: person.role }));
    }
    if (loadId !== latestLoad || selectedServer.value !== selectedServerId) return;
    const withPreferences = await Promise.all(nextChannels.map(async (item: ConversationChannel) => {
      try {
        const preference = await ipcRenderer.invoke('conversation-servers:channel-preference', { serverId: selectedServerId, channelId: item.id }) as { level: NotificationLevel; preference: NotificationLevel | null; channelOverride: NotificationLevel | null };
        return {
          ...item,
          notificationLevel: domain.effectiveLevel(selected, { ...item, notificationOverride: preference.channelOverride ?? undefined }, preference.preference ?? undefined),
          notificationOverride: preference.channelOverride ?? undefined,
          notificationPreference: preference.preference ?? undefined,
          notificationAvailable: true,
        };
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('(404)') && selected.visibility === 'public') {
          return { ...item, notificationLevel: domain.effectiveLevel(selected, item), notificationAvailable: false };
        }
        throw cause;
      }
    }));
    if (loadId !== latestLoad || selectedServer.value !== selectedServerId) return;
    memberNames.value = names;
    orgMembers.value = teamMembers;
    channels.value = withPreferences;
    members.value = nextMembers;
    if (!channels.value.some(item => item.id === selectedChannel.value)) selectedChannel.value = channels.value[0]?.id ?? '';
    await loadUnread(selectedServerId);
  } catch (cause) {
    if (loadId === latestLoad) {
      const publicServer = servers.value.find(item => item.id === selectedServer.value && item.visibility === 'public');
      const message = cause instanceof Error ? cause.message : '';
      error.value = publicServer && /\((403|404)\)/.test(message) ? 'Membership is required to open this public server.' : message || 'Could not load servers';
    }
  } finally {
    if (loadId === latestLoad) loading.value = false;
  }
}

async function loadUnread(serverId = selectedServer.value): Promise<void> {
  if (!serverId) return;
  try {
    const result = await ipcRenderer.invoke('conversation-servers:unread', serverId) as { channels?: { channelId?: string; unreadCount?: number; mentionCount?: number; unread?: number; mentions?: number }[] };
    if (selectedServer.value === serverId) unreadByChannel.value = Object.fromEntries((result.channels ?? []).filter(item => item.channelId).map(item => [item.channelId!, item]));
  } catch { /* The channel list remains usable while unread counts are unavailable. */ }
}

function selectServer(serverId: string): void {
  if (selectedServer.value === serverId) return;
  selectedServer.value = serverId;
  channels.value = []; members.value = []; memberNames.value = []; orgMembers.value = []; unreadByChannel.value = {}; selectedChannel.value = '';
  void load();
}

function showDirectMessages(): void {
  selectedServer.value = '';
  channels.value = []; members.value = []; memberNames.value = []; orgMembers.value = []; unreadByChannel.value = {}; selectedChannel.value = '';
}

function openDiscover(): void { discoverQuery.value = ''; discoverOpen.value = true; }
function openDiscoveredServer(serverId: string): void { discoverOpen.value = false; selectServer(serverId); }
function openCreate(): void { createName.value = ''; createVisibility.value = 'public'; createOrgId.value = organizations.value[0]?.orgId ?? ''; createOpen.value = true; }

async function createServer(): Promise<void> {
  const name = createName.value.trim();
  if (!name || creating.value || (createVisibility.value === 'organization' && !createOrgId.value)) return;
  creating.value = true; error.value = '';
  try {
    const input = createVisibility.value === 'organization'
      ? { name, visibility: 'organization' as const, orgId: createOrgId.value }
      : { name, visibility: 'public' as const };
    const result = await ipcRenderer.invoke('conversation-servers:create', input) as ConversationServer | { server?: ConversationServer };
    const created = 'server' in result ? result.server : result;
    createOpen.value = false;
    await load();
    if (created?.id) selectServer(created.id);
  } catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not create server'; }
  finally { creating.value = false; }
}

async function setDefault(level: NotificationLevel): Promise<void> {
  if (!server.value) return;
  try { await ipcRenderer.invoke('conversation-servers:set-default', { serverId: server.value.id, level }); await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not update server notifications'; }
}

async function setChannelOverride(change: { channelId: string; level: NotificationLevel | null }): Promise<void> {
  if (!server.value || !channels.value.some(item => item.id === change.channelId) || !canManageServer.value) return;
  try { await ipcRenderer.invoke('conversation-servers:set-channel-override', { serverId: server.value.id, channelId: change.channelId, level: change.level }); await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not update channel notification default'; }
}

async function setChannel(change: { channelId: string; level: NotificationLevel | null }): Promise<void> {
  const target = channels.value.find(item => item.id === change.channelId);
  if (!server.value || !target || target.notificationAvailable === false) return;
  try { await ipcRenderer.invoke('conversation-servers:set-channel-notification', { serverId: server.value.id, channelId: target.id, level: change.level }); await load(); }
  catch (cause) { error.value = cause instanceof Error ? cause.message : 'Could not update notifications'; }
}

async function handleChannelCreated(created: ConversationChannelCreated): Promise<void> {
  if (created.serverId !== selectedServer.value) return;
  selectedChannel.value = created.id;
  await load();
}

watch(() => props.orgId, () => {
  // The inbox org switch invalidates server/channel/member data before the next tick can render it.
  selectedServer.value = '';
  servers.value = []; channels.value = []; members.value = []; memberNames.value = []; orgMembers.value = []; unreadByChannel.value = {};
  selectedChannel.value = '';
  void load();
}, { flush: 'sync' });

onMounted(() => { void load(); });
onBeforeUnmount(() => { latestLoad += 1; });
</script>

<template>
  <section class="cs-shell" :class="{ 'has-server': !!server }" aria-label="Conversations">
    <nav class="cs-rail" aria-label="Servers">
      <button class="cs-server-icon cs-dm" :class="{ selected: !selectedServer }" title="Direct messages and People" aria-label="Direct messages and People" @click="showDirectMessages">DM</button>
      <span class="cs-divider" />
      <span class="cs-group">Public</span>
      <button v-for="item in publicServers" :key="item.id" class="cs-server-icon cs-public" :class="{ selected: selectedServer === item.id }" :title="item.name" :aria-label="`${item.name} server`" @click="selectServer(item.id)">{{ item.name.slice(0, 2).toUpperCase() }}</button>
      <button class="cs-discover" title="Discover public servers" aria-label="Discover public servers" @click="openDiscover"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m15.8 8.2-2.6 5-5 2.6 2.6-5z" /></svg></button>
      <span v-if="organizationServers.length" class="cs-divider" />
      <span v-if="organizationServers.length" class="cs-group">Orgs</span>
      <button v-for="item in organizationServers" :key="item.id" class="cs-server-icon cs-org" :class="{ selected: selectedServer === item.id }" :title="item.name" :aria-label="`${item.name} server`" @click="selectServer(item.id)">{{ item.name.slice(0, 2).toUpperCase() }}</button>
      <button class="cs-server-add" aria-label="Create server" title="Create server" @click="openCreate">+</button>
      <span v-if="loading" class="cs-loading" aria-live="polite">…</span>
      <button class="cs-exit" title="Back" aria-label="Back" @click="$emit('exit')"><span aria-hidden="true">↩</span><small>Exit</small></button>
    </nav>

    <div v-if="discoverOpen" class="cs-dialog-backdrop" @click.self="discoverOpen = false">
      <section class="cs-discover-dialog" role="dialog" aria-modal="true" aria-label="Discover public servers" @keydown.esc.stop="discoverOpen = false">
        <header><div><h2>Discover public servers</h2><p>Search public servers. Organization servers are not listed.</p></div><button type="button" aria-label="Close discovery" @click="discoverOpen = false">×</button></header>
        <label class="cs-discover-search">Search public servers<input v-model="discoverQuery" type="search" placeholder="Search servers" autofocus /></label>
        <ul v-if="discoveredServers.length" class="cs-discover-results">
          <li v-for="item in discoveredServers" :key="item.id"><button type="button" @click="openDiscoveredServer(item.id)"><span class="cs-discover-icon" aria-hidden="true">{{ item.name.slice(0, 2).toUpperCase() }}</span><span>{{ item.name }}</span><span class="cs-discover-open">Open</span></button></li>
        </ul>
        <p v-else class="cs-muted" role="status">No public servers match your search.</p>
        <p class="cs-muted">If a server isn’t accessible to you, membership is required to open it.</p>
      </section>
    </div>

    <div v-if="createOpen" class="cs-dialog-backdrop" @click.self="createOpen = false">
      <form class="cs-create-dialog" aria-label="Create server" @submit.prevent="void createServer()">
        <h2>Create a server</h2>
        <label>Server name<input v-model="createName" maxlength="100" required autofocus /></label>
        <label>Visibility<select v-model="createVisibility"><option value="public">Public</option><option value="organization" :disabled="!organizations.length">Organization</option></select></label>
        <label v-if="createVisibility === 'organization'">Organization<select v-model="createOrgId" required><option v-for="item in organizations" :key="item.orgId" :value="item.orgId">{{ item.name }}</option></select></label>
        <div><button type="button" @click="createOpen = false">Cancel</button><button :disabled="creating || !createName.trim() || (createVisibility === 'organization' && !createOrgId)">{{ creating ? 'Creating…' : 'Create server' }}</button></div>
      </form>
    </div>

    <ConversationServerChannelView
      v-if="server"
      :server="server"
      :org-id="server.orgId ?? props.orgId"
      :current-user-id="currentUserId"
      :channels="channels"
      :members="members"
      :member-names="memberNames"
      :org-members="orgMembers"
      :unread-by-channel="unreadByChannel"
      :selected-channel-id="selectedChannel"
      :composer="composer"
      :can-manage-server="canManageServer"
      :server-loading="loading"
      :server-error="error"
      @select-channel="selectedChannel = $event"
      @set-default="setDefault"
      @set-channel-notification="setChannel"
      @set-channel-override="setChannelOverride"
      @refresh-unread="loadUnread"
      @open-secretary="$emit('open-secretary')"
      @channel-created="handleChannelCreated"
    />
    <slot v-else />
  </section>
</template>

<style scoped>
.cs-shell{--cs-rail-width:72px;--cs-accent:var(--accent-primary);position:relative;z-index:2;display:grid;grid-template-columns:var(--cs-rail-width) minmax(0,1fr);width:100%;height:100%;min-height:0;overflow:auto;background:var(--bg-page);color:var(--text-primary);font:13px/1.45 var(--font-body,system-ui)}
.cs-shell.has-server{grid-template-columns:var(--cs-rail-width) minmax(0,1fr)}
.cs-shell *,.cs-shell *::before,.cs-shell *::after{box-sizing:border-box}
.cs-shell button{font:inherit;color:inherit;cursor:pointer}
.cs-rail{display:flex;flex-direction:column;align-items:center;gap:8px;min-height:0;overflow-y:auto;overflow-x:visible;padding:12px 0 max(12px,env(safe-area-inset-bottom));background:var(--bg-surface-alt);border-right:1px solid var(--border-default)}
.cs-server-icon,.cs-server-add,.cs-discover{position:relative;display:grid;place-items:center;flex:none;width:44px;height:44px;border:0;border-radius:14px;background:var(--bg-surface);color:var(--text-secondary);font-size:13px;font-weight:700;box-shadow:var(--shadow-sm,none);transition:border-radius .15s}
.cs-server-icon:hover,.cs-server-add:hover,.cs-discover:hover{border-radius:11px}
.cs-server-icon.selected{border-radius:11px;box-shadow:0 0 0 2px var(--bg-page),0 0 0 4px var(--cs-accent)}
.cs-server-icon.selected::before{content:"";position:absolute;left:-14px;top:50%;width:4px;height:32px;margin-top:-16px;border-radius:0 4px 4px 0;background:var(--cs-accent)}
.cs-dm{border-radius:50%;background:var(--bg-surface-hover)}
.cs-public{background:color-mix(in srgb,var(--cs-accent) 12%,var(--bg-surface));color:var(--cs-accent)}
.cs-org{background:var(--bg-surface);color:var(--text-secondary)}
.cs-divider{width:32px;height:2px;flex:none;border-radius:2px;background:var(--border-muted);margin:2px 0}
.cs-group{margin-top:4px;color:var(--text-muted);font-size:9px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.cs-discover{background:transparent;color:var(--text-muted);box-shadow:none}
.cs-discover svg{width:21px;height:21px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.cs-server-add{border:1px dashed var(--border-strong);background:transparent;color:var(--text-muted);font-size:23px;box-shadow:none}
.cs-loading{color:var(--text-muted)}
.cs-exit{display:grid;place-items:center;gap:2px;width:50px;flex:none;margin-top:auto;padding:6px 0;border:0;border-radius:9px;background:transparent;color:var(--text-secondary);font-size:18px}
.cs-exit:hover{background:var(--bg-surface-hover);color:var(--text-primary)}
.cs-exit small{font-size:10px}
.cs-dialog-backdrop{position:absolute;inset:0;z-index:8;display:grid;place-items:center;background:color-mix(in srgb,var(--text-primary) 32%,transparent)}
.cs-create-dialog,.cs-discover-dialog{width:min(480px,calc(100% - 32px));max-height:min(82vh,680px);overflow:auto;padding:22px;border:1px solid var(--border-default);border-radius:14px;background:var(--bg-surface);color:var(--text-primary);box-shadow:var(--shadow-lg,none)}
.cs-create-dialog{display:grid;gap:14px;width:min(360px,calc(100% - 32px))}
.cs-create-dialog h2,.cs-discover-dialog h2{margin:0;font-size:18px}
.cs-create-dialog label,.cs-discover-search{display:grid;gap:6px;color:var(--text-secondary)}
.cs-create-dialog input,.cs-create-dialog select,.cs-discover-search input{width:100%;padding:9px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-page);color:var(--text-primary);font:inherit}
.cs-create-dialog>div{display:flex;justify-content:flex-end;gap:8px}
.cs-create-dialog button,.cs-discover-dialog button{padding:8px 12px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-surface-alt);color:var(--text-primary)}
.cs-create-dialog button:disabled{opacity:.55;cursor:not-allowed}
.cs-discover-dialog>header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding-bottom:12px;border-bottom:1px solid var(--border-muted)}
.cs-discover-dialog p{color:var(--text-muted)}
.cs-discover-search{margin:14px 0}
.cs-discover-results{display:grid;gap:4px;margin:0;padding:0;list-style:none}
.cs-discover-results button{display:flex;align-items:center;gap:10px;width:100%;border:0;background:transparent;text-align:left}
.cs-discover-icon{display:grid;place-items:center;width:36px;height:36px;border-radius:11px;background:var(--bg-surface-alt);color:var(--accent-primary);font-weight:700}
.cs-discover-open{margin-left:auto;color:var(--accent-primary)}
.cs-muted{color:var(--text-muted)}
.cs-shell :focus-visible{outline:2px solid var(--accent-primary);outline-offset:2px}
.cs-shell>:slotted(.app){grid-column:2;min-width:0;min-height:0;width:100%;height:100%}
@media(max-width:1100px){.cs-shell{overflow:auto}}
@media(max-width:850px){.cs-shell{--cs-rail-width:64px}}
@media(max-width:560px){.cs-shell{--cs-rail-width:64px}.cs-rail{padding-top:8px}.cs-server-icon,.cs-server-add,.cs-discover{width:40px;height:40px}.cs-discover-dialog,.cs-create-dialog{padding:16px}}
</style>
