<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import type { ConversationChannelCapabilities, ConversationChannelMessage, ConversationChannelPinRequest } from '../../../shared/conversationChannelContract';
import type { ConversationChannelCreated, ConversationChannelCreateInput, ConversationChannelKind } from '../../../shared/conversationChannelAdminContract';
import type { ConversationChannel, ConversationServer, ConversationServerMember, NotificationLevel } from '../ConversationServersData';
import { ConversationChannelComposer, type ConversationChannelSubmission } from '../ConversationChannelComposer';
import { ConversationChannelAdminGateway } from '../ConversationChannelAdminGateway';
import { ConversationChannelInteractionsGateway } from '../ConversationChannelInteractionsGateway';
import { ConversationChannelMessageNormalizer } from '../ConversationChannelMessageNormalizer';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import { ConversationServerA2aCardAdapter, type ConversationServerA2aCardViewModel } from '../ConversationServerA2aCardAdapter';
import {
  ConversationServerChannelViewController,
  type ConversationServerChannelViewState,
} from '../ConversationServerChannelViewController';
import { DesktopConversationServerChannelViewGateway, DesktopConversationServerIpcClient } from '../ConversationServerChannelViewGateway';
import { ConversationServersData } from '../ConversationServersData';
import { ConversationServersLiveUpdateHandler } from '../ConversationServersLiveUpdateHandler';
import ConversationChannelComposerBox from './ConversationChannelComposerBox.vue';
import ConversationChannelMessageList from './ConversationChannelMessageList.vue';
import ConversationChannelThreadPane from './ConversationChannelThreadPane.vue';
import ConversationServerA2aCard from './ConversationServerA2aCard.vue';

type Person = { userId: string; displayName: string; role?: string };
type UnreadCounts = Record<string, { unreadCount?: number; mentionCount?: number; unread?: number; mentions?: number }>;
type ChannelGroupId = 'team' | 'private' | 'announcements' | 'agents' | 'support' | 'channels' | 'other';

const props = defineProps<{
  server: ConversationServer;
  orgId: string;
  currentUserId: string;
  channels: ConversationChannel[];
  members: ConversationServerMember[];
  memberNames: { userId: string; displayName: string }[];
  orgMembers: Person[];
  unreadByChannel: UnreadCounts;
  selectedChannelId: string;
  composer: ConversationChannelComposer;
  canManageServer: boolean;
  serverLoading: boolean;
  serverError: string;
}>();

const emit = defineEmits<{
  'select-channel': [channelId: string];
  'set-default': [level: NotificationLevel];
  'set-channel-notification': [change: { channelId: string; level: NotificationLevel | null }];
  'set-channel-override': [change: { channelId: string; level: NotificationLevel | null }];
  'refresh-unread': [serverId: string];
  'open-secretary': [];
  'channel-created': [channel: ConversationChannelCreated];
}>();

const channelIpc = new DesktopConversationServerIpcClient(ipcRenderer);
const normalizer = new ConversationChannelMessageNormalizer();
const interactionGateway = new ConversationChannelInteractionsGateway(channelIpc, normalizer);
const channelAdminGateway = new ConversationChannelAdminGateway(channelIpc);
const gateway = new DesktopConversationServerChannelViewGateway(channelIpc, interactionGateway, normalizer, (serverId) => emit('refresh-unread', serverId));
const controller = new ConversationServerChannelViewController(gateway);
const state = shallowRef<ConversationServerChannelViewState>(controller.state);
const presentation = new ConversationChannelMessagePresentation();
const cardAdapter = new ConversationServerA2aCardAdapter();
const serverData = new ConversationServersData();
const openMenu = ref('');
const createGroup = ref<ChannelGroupId | null>(null);
const createName = ref('');
const createMemberUserIds = ref<string[]>([]);
const createError = ref('');
const creatingChannel = ref(false);
let createSelectionGeneration = 0;
const messageScrollHost = ref<HTMLElement | null>(null);
const online = ref(typeof navigator === 'undefined' ? true : navigator.onLine);
let unsubscribe = controller.subscribe((nextState) => { state.value = nextState; });
let removeScrollHandler: (() => void) | undefined;
let automaticPaging = false;

const levels: { id: NotificationLevel; label: string }[] = [
  { id: 'all', label: 'All messages' },
  { id: 'mentions', label: 'Only @mentions' },
  { id: 'nothing', label: 'Nothing' },
];

const channel = computed(() => props.channels.find((item) => item.id === props.selectedChannelId));
const groups = computed<Array<{ id: ChannelGroupId; label: string; rows: ConversationChannel[] }>>(() => {
  const kindOf = (item: ConversationChannel): string => (item as ConversationChannel & { kind: string }).kind;
  const knownKinds = new Set(['text', 'announcement', 'a2a', 'support']);
  const organization = props.server.visibility === 'organization';
  const definitions: { id: ChannelGroupId; label: string; kind: string }[] = organization
    ? [
      { id: 'team', label: 'TEAM', kind: 'text' },
      { id: 'private', label: 'PRIVATE', kind: 'private-text' },
      { id: 'announcements', label: 'ANNOUNCEMENTS', kind: 'announcement' },
      { id: 'agents', label: 'AGENTS', kind: 'a2a' },
      { id: 'support', label: 'SUPPORT', kind: 'support' },
    ]
    : [
      { id: 'announcements', label: 'ANNOUNCEMENTS', kind: 'announcement' },
      { id: 'channels', label: 'CHANNELS', kind: 'text' },
      { id: 'support', label: 'SUPPORT', kind: 'support' },
      { id: 'agents', label: 'AGENTS', kind: 'a2a' },
    ];
  const populated = definitions.map((group) => ({
    ...group,
    rows: props.channels.filter((item) => group.kind === 'private-text'
      ? item.private && kindOf(item) === 'text'
      : !(organization && item.private && kindOf(item) === 'text') && kindOf(item) === group.kind),
  })).filter((group) => group.rows.length > 0);
  const unknown = props.channels.filter((item) => !(organization && item.private && kindOf(item) === 'text') && !knownKinds.has(kindOf(item)));
  if (unknown.length) populated.push({ id: 'other', label: 'OTHER', kind: 'other', rows: unknown });
  if (populated.length) return populated;
  return [{ id: organization ? 'team' : 'channels', label: organization ? 'TEAM' : 'CHANNELS', kind: 'text', rows: [] }];
});
const names = computed(() => {
  const entries = new Map<string, string>();
  for (const person of props.memberNames) entries.set(person.userId, person.displayName);
  for (const person of props.orgMembers) if (person.displayName) entries.set(person.userId, person.displayName);
  return entries;
});
const creatingChannelKind = computed<ConversationChannelKind>(() => createGroup.value === 'announcements'
  ? 'announcement'
  : createGroup.value === 'agents' ? 'a2a' : createGroup.value === 'support' ? 'support' : 'text');
const creatingPrivateChannel = computed(() => createGroup.value === 'private');
const privateChannelMembers = computed(() => {
  const source = props.server.visibility === 'organization'
    ? props.orgMembers.map((member) => ({ userId: member.userId, role: member.role }))
    : props.members;
  const unique = new Map<string, { userId: string; displayName: string; role: string }>();
  for (const member of source) {
    if (member.userId === props.currentUserId || unique.has(member.userId)) continue;
    unique.set(member.userId, {
      userId: member.userId,
      displayName: names.value.get(member.userId) ?? member.userId,
      role: member.role ?? '',
    });
  }
  return Array.from(unique.values()).sort((left, right) => left.displayName.localeCompare(right.displayName));
});
const visibleMembers = computed(() => {
  const roleById = new Map<string, string>();
  for (const member of props.members) roleById.set(member.userId, member.role);
  for (const member of props.orgMembers) if (member.role) roleById.set(member.userId, member.role);
  const selected = channel.value?.private
    ? (channel.value.memberUserIds ?? []).map((userId) => ({ userId, role: roleById.get(userId) ?? '' }))
    : props.server.visibility === 'organization' ? props.orgMembers : props.members;
  const unique = new Map<string, { userId: string; displayName: string; role: string }>();
  for (const member of selected) {
    if (!unique.has(member.userId)) unique.set(member.userId, {
      userId: member.userId,
      displayName: ('displayName' in member && member.displayName) || names.value.get(member.userId) || member.userId,
      role: member.userId === props.server.ownerUserId ? 'owner' : member.role ?? '',
    });
  }
  return Array.from(unique.values());
});
const mentions = computed(() => visibleMembers.value.map((member) => ({ id: member.userId, name: member.displayName })));
const currentUser = computed(() => {
  const owner = props.server.ownerUserId === props.currentUserId;
  const orgRole = props.orgMembers.find((member) => member.userId === props.currentUserId)?.role;
  const serverRole = props.members.find((member) => member.userId === props.currentUserId)?.role;
  const role = owner ? 'Owner' : thisCaseTitle(orgRole ?? serverRole ?? 'Member');
  return { name: (names.value.get(props.currentUserId) ?? props.currentUserId) || 'You', role };
});
const currentUnreadLabel = computed(() => channel.value ? unreadLabel(channel.value) : '');
const serverSubtitle = computed(() => props.server.visibility === 'organization' ? 'Organization server' : 'Public server');
const channelSubtitle = computed(() => {
  if (!channel.value) return '';
  if (channel.value.private) return 'Private channel';
  if (channel.value.kind === 'a2a') return 'Agent-to-agent channel';
  if (channel.value.kind === 'announcement') return 'Announcements';
  if ((channel.value as ConversationChannel & { kind: string }).kind === 'support') return 'Support forum';
  return 'Team channel';
});
const capabilities = computed<ConversationChannelCapabilities>(() => state.value.capabilities);
const canManagePins = computed(() => props.canManageServer);
const serverDefaultLabel = computed(() => levels.find((level) => level.id === props.server.notificationDefault)?.label ?? 'All messages');
function channelNotificationLabel(item: ConversationChannel): string {
  return item.notificationPreference
    ? 'Your channel override'
    : item.notificationOverride
      ? `Using channel default · ${levelLabel(item.notificationOverride)}`
      : `Using server default · ${levelLabel(props.server.notificationDefault)}`;
}

function thisCaseTitle(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : 'Member';
}

function levelLabel(level: NotificationLevel | undefined): string {
  return levels.find((item) => item.id === level)?.label ?? 'All messages';
}

function unreadLabel(item: ConversationChannel): string {
  const unread = props.unreadByChannel[item.id];
  if (!unread || item.notificationLevel === 'nothing') return '';
  return serverData.badge(item.notificationLevel, unread.unreadCount ?? unread.unread ?? 0, unread.mentionCount ?? unread.mentions ?? 0);
}

function selectChannel(channelId: string): void {
  openMenu.value = '';
  emit('select-channel', channelId);
}

function openChannelCreate(group: ChannelGroupId): void {
  createGroup.value = group;
  createName.value = '';
  createMemberUserIds.value = [];
  createError.value = '';
}

function closeChannelCreate(): void {
  if (creatingChannel.value) return;
  createSelectionGeneration += 1;
  createGroup.value = null;
  createError.value = '';
}

async function createChannel(): Promise<void> {
  const group = createGroup.value;
  const name = createName.value.trim();
  if (!group || !props.canManageServer || !name || name.length > 64 || creatingChannel.value) return;
  const serverId = props.server.id;
  const generation = createSelectionGeneration;
  const input: ConversationChannelCreateInput = {
    serverId,
    name,
    kind: creatingChannelKind.value,
    private: creatingPrivateChannel.value,
    ...(creatingPrivateChannel.value && createMemberUserIds.value.length
      ? { memberUserIds: [...createMemberUserIds.value] }
      : {}),
  };
  creatingChannel.value = true;
  createError.value = '';
  try {
    const created = await channelAdminGateway.createChannel(input);
    if (generation !== createSelectionGeneration || props.server.id !== serverId) return;
    createGroup.value = null;
    creatingChannel.value = false;
    emit('channel-created', created);
  } catch (cause) {
    if (generation === createSelectionGeneration) {
      createError.value = cause instanceof Error ? cause.message : 'Could not create the channel.';
    }
  } finally {
    if (generation === createSelectionGeneration) creatingChannel.value = false;
  }
}

function sendMessage(submission: ConversationChannelSubmission): Promise<void> {
  return controller.sendMessage(submission);
}

function onOpenThread(input: { serverId: string; channelId: string; rootId: string }): void {
  controller.openThread(input);
}

function onReaction(input: { serverId: string; channelId: string; messageId: string; emoji: string; add: boolean }): void {
  void controller.toggleReaction(input);
}

function onPin(input: { input: ConversationChannelPinRequest; pinned: boolean }): void {
  void controller.togglePin({ ...input.input, pinned: input.pinned });
}

function cardFor(message: ConversationChannelMessage): ConversationServerA2aCardViewModel | null {
  return cardAdapter.adapt(props.server.visibility, message, names.value.get(message.authorUserId) ?? 'Member');
}

function retryHistory(): void { void controller.refresh(); }
function loadOlder(): void { void controller.loadOlder(); }
function closeThread(): void { controller.closeThread(); }
function openServerDefaultMenu(): void { openMenu.value = openMenu.value === 'server-default' ? '' : 'server-default'; }
function openChannelMenu(channelId: string): void {
  const wasOpen = openMenu.value === channelId;
  openMenu.value = wasOpen ? '' : channelId;
}

function choosePersonalNotification(channelId: string, level: NotificationLevel | null): void {
  openMenu.value = '';
  emit('set-channel-notification', { channelId, level });
}

function chooseChannelDefault(channelId: string, level: NotificationLevel | null): void {
  openMenu.value = '';
  emit('set-channel-override', { channelId, level });
}

function displayRole(role: string): string {
  if (role === 'owner') return 'Owner';
  if (role === 'admin') return 'Admin';
  return role ? thisCaseTitle(role) : '';
}

function updateOnline(): void { online.value = typeof navigator === 'undefined' ? true : navigator.onLine; }

const liveUpdateHandler = new ConversationServersLiveUpdateHandler({
  selectedChannelId: () => props.selectedChannelId,
  hasChannel: (channelId) => props.channels.some((item) => item.id === channelId),
  refreshMessages: () => controller.refresh(),
  refreshUnread: async () => { emit('refresh-unread', props.server.id); },
});

function onChannelChanged(_event: Electron.IpcRendererEvent, update: { channelId?: string }): void {
  void liveUpdateHandler.refresh(update?.channelId).catch(() => undefined);
}

function attachMessageScroll(): void {
  removeScrollHandler?.();
  const scrollContainer = messageScrollHost.value?.querySelector<HTMLElement>('.cc-messages');
  if (!scrollContainer) return;
  const onScroll = async (): Promise<void> => {
    if (automaticPaging || scrollContainer.scrollTop > 24 || !state.value.hasMore || state.value.loadingOlder) return;
    automaticPaging = true;
    const oldHeight = scrollContainer.scrollHeight;
    const oldTop = scrollContainer.scrollTop;
    await controller.loadOlder();
    await nextTick();
    if (scrollContainer.isConnected) scrollContainer.scrollTop = oldTop + (scrollContainer.scrollHeight - oldHeight);
    automaticPaging = false;
  };
  scrollContainer.addEventListener('scroll', onScroll, { passive: true });
  removeScrollHandler = () => scrollContainer.removeEventListener('scroll', onScroll);
}

watch([
  () => props.orgId,
  () => props.server.id,
  () => props.server.visibility,
  () => props.selectedChannelId,
], () => {
  createSelectionGeneration += 1;
  createGroup.value = null;
  createMemberUserIds.value = [];
  createError.value = '';
  creatingChannel.value = false;
  const selected = channel.value;
  const orgId = props.server.visibility === 'organization' ? props.server.orgId ?? props.orgId : null;
  void controller.select({
    orgId,
    serverId: props.server.id,
    serverVisibility: props.server.visibility,
    channelId: selected?.id ?? null,
    channelName: selected?.name ?? '',
    serverName: props.server.name,
  });
}, { immediate: true, flush: 'sync' });

watch(() => [channel.value?.name ?? '', props.server.name] as const, ([channelName, serverName]) => {
  controller.updateSelectionNames({ channelName, serverName });
}, { immediate: true, flush: 'sync' });

watch(() => props.serverLoading, (loading, wasLoading) => {
  if (wasLoading && !loading) void controller.refreshCapabilities();
}, { flush: 'sync' });

watch(() => [state.value.loading, state.value.messages.length, state.value.threadRootId] as const, () => { void nextTick(attachMessageScroll); });
watch(() => props.selectedChannelId, () => { openMenu.value = ''; }, { flush: 'sync' });

onMounted(() => {
  ipcRenderer.on('conversation-servers:changed', onChannelChanged);
  window.addEventListener('online', updateOnline);
  window.addEventListener('offline', updateOnline);
  void nextTick(attachMessageScroll);
});

onBeforeUnmount(() => {
  createSelectionGeneration += 1;
  ipcRenderer.removeListener('conversation-servers:changed', onChannelChanged);
  window.removeEventListener('online', updateOnline);
  window.removeEventListener('offline', updateOnline);
  removeScrollHandler?.();
  unsubscribe();
  controller.dispose();
});
</script>

<template>
  <section class="cs-channel-view" aria-label="Server channels">
    <aside class="cs-channel-sidebar" aria-label="Channels">
      <header class="cs-channel-server-head">
        <span class="cs-server-initial" aria-hidden="true">{{ props.server.name.slice(0, 2).toUpperCase() }}</span>
        <span class="cs-server-title"><strong>{{ props.server.name }}</strong><small>{{ serverSubtitle }}</small></span>
        <button v-if="props.canManageServer" class="cs-server-menu-trigger" type="button" :aria-expanded="openMenu === 'server-default'" aria-label="Server notification default" @click="openServerDefaultMenu">⋯</button>
      </header>
      <div v-if="props.canManageServer && openMenu === 'server-default'" class="cs-notification-menu cs-server-default-menu" role="group" aria-label="Server default notifications">
        <strong>Server default · {{ serverDefaultLabel }}</strong>
        <button v-for="level in levels" :key="level.id" type="button" @click="openMenu = ''; emit('set-default', level.id)">{{ level.label }}</button>
      </div>

      <nav class="cs-channel-groups" aria-label="Channel groups">
        <section v-for="group in groups" :key="group.id" class="cs-channel-group" :aria-label="group.label">
          <h3><span>{{ group.label }}</span><button v-if="props.canManageServer" type="button" :title="`Create ${group.label.toLowerCase()} channel`" :aria-label="`Create ${group.label.toLowerCase()} channel`" @click="openChannelCreate(group.id)">+</button></h3>
          <template v-for="item in group.rows" :key="item.id">
            <div class="cs-channel-row" :class="{ active: props.selectedChannelId === item.id }">
              <button class="cs-channel-select" type="button" :aria-label="`${item.name}, notifications ${levelLabel(item.notificationLevel)}`" :aria-current="props.selectedChannelId === item.id ? 'page' : undefined" @click="selectChannel(item.id)">
                <span v-if="item.private" class="cs-channel-lock" aria-label="Private channel"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg></span>
                <span v-else class="cs-channel-kind">#</span>
                <span class="cs-channel-name">{{ item.name }}</span>
                <small v-if="item.kind === 'a2a'" class="cs-a2a-tag">a2a</small>
                <small v-if="unreadLabel(item)" class="cs-unread" :class="{ mention: (props.unreadByChannel[item.id]?.mentionCount ?? props.unreadByChannel[item.id]?.mentions ?? 0) > 0 }">{{ unreadLabel(item) }}</small>
              </button>
              <div class="cs-bell-wrap">
                <button type="button" class="cs-bell" :disabled="item.notificationAvailable === false" :aria-label="`Notification settings for ${item.name}`" aria-haspopup="menu" :aria-expanded="openMenu === item.id" @click.stop="openChannelMenu(item.id)">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" /></svg>
                </button>
                <div v-if="openMenu === item.id" class="cs-notification-menu" role="group" :aria-label="`Notification settings for ${item.name}`">
                  <strong>{{ channelNotificationLabel(item) }}</strong>
                  <button v-for="level in levels" :key="level.id" type="button" role="menuitemradio" :aria-checked="item.notificationLevel === level.id" @click="choosePersonalNotification(item.id, level.id)">{{ level.label }}</button>
                  <button type="button" @click="choosePersonalNotification(item.id, null)">Reset your preference</button>
                  <template v-if="props.canManageServer">
                    <strong class="cs-menu-divider">Channel default</strong>
                    <button v-for="level in levels" :key="`override-${level.id}`" type="button" role="menuitemradio" :aria-checked="item.notificationOverride === level.id" @click="chooseChannelDefault(item.id, level.id)">{{ level.label }}</button>
                    <button type="button" @click="chooseChannelDefault(item.id, null)">Clear channel default</button>
                  </template>
                </div>
              </div>
            </div>
          </template>
        </section>
        <p v-if="!props.serverLoading && props.channels.length === 0" class="cs-empty-channels">No channels yet.</p>
      </nav>

      <footer class="cs-user-footer">
        <span class="cs-avatar" aria-hidden="true">{{ currentUser.name.slice(0, 1).toUpperCase() }}</span>
        <span class="cs-user-details"><strong>{{ currentUser.name }}</strong><small>{{ currentUser.role }}</small></span>
      </footer>
    </aside>

    <main class="cs-chat" :class="{ 'has-thread': !!state.threadRootId }">
      <header class="cs-chat-header">
        <span class="cs-chat-channel-icon" aria-hidden="true">
          <svg v-if="channel?.private" class="cs-chat-lock" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>
          <template v-else>{{ channel?.kind === 'a2a' ? '↔' : channel?.kind === 'announcement' ? '▤' : channel ? '#' : '·' }}</template>
        </span>
        <span class="cs-chat-heading"><strong>{{ channel?.name ?? 'Select a channel' }}</strong><small>{{ channelSubtitle }}</small></span>
        <small v-if="currentUnreadLabel" class="cs-chat-unread">{{ currentUnreadLabel }}</small>
        <button class="cs-secretary-action" type="button" @click="emit('open-secretary')">Secretary Mode</button>
      </header>
      <p v-if="props.serverError" class="cs-server-error" role="alert">{{ props.serverError }}</p>
      <p v-if="state.interactionError" class="cs-server-error" role="status">{{ state.interactionError }}</p>
      <section class="cs-chat-content">
        <div ref="messageScrollHost" class="cs-chat-main">
          <button v-if="state.hasMore && channel" class="cs-load-older" type="button" :disabled="state.loadingOlder" @click="loadOlder">{{ state.loadingOlder ? 'Loading…' : 'Load older messages' }}</button>
          <p v-if="state.pageError" class="cs-page-error" role="status">{{ state.pageError }}</p>
          <ConversationChannelMessageList
            :messages="state.messages"
            :server-id="props.server.id"
            :channel-id="props.selectedChannelId"
            :server-visibility="props.server.visibility"
            :server-name="props.server.name"
            :channel-name="channel?.name ?? ''"
            :capabilities="capabilities"
            :names="names"
            :viewer-user-id="props.currentUserId"
            :can-manage-pins="canManagePins"
            :busy-message-ids="state.busyMessageIds"
            :presentation="presentation"
            :loading="(state.loading && !state.messages.length) || (props.serverLoading && !props.channels.length)"
            :history-error="state.historyError"
            @open-thread="onOpenThread"
            @reaction="onReaction"
            @pin="onPin"
            @retry-history="retryHistory"
          >
            <template #agent-card="{ message, entry }">
              <ConversationServerA2aCard
                v-if="cardFor(message)"
                :card="cardFor(message)!"
                :entry="entry"
                :server-id="props.server.id"
                :channel-id="props.selectedChannelId"
                :capabilities="capabilities"
                :can-manage-pins="canManagePins"
                :busy="state.busyMessageIds.has(message.id)"
                @open-thread="onOpenThread"
                @reaction="onReaction"
                @pin="onPin"
              />
            </template>
          </ConversationChannelMessageList>
          <ConversationChannelComposerBox
            v-if="channel"
            :composer="props.composer"
            :server-id="props.server.id"
            :channel-id="channel.id"
            :channel-name="channel.name"
            :send-message="sendMessage"
            :online="online"
            :mentions="mentions"
          />
        </div>
        <ConversationChannelThreadPane
          v-if="state.threadRootId && channel"
          :model="controller.threadPaneModel"
          :org-id="state.selection.orgId ?? ''"
          :server-id="props.server.id"
          :channel-id="channel.id"
          :root-id="state.threadRootId"
          :server-visibility="props.server.visibility"
          :capabilities="capabilities"
          :can-reply="channel.kind !== 'announcement' || props.canManageServer"
          :can-manage-pins="canManagePins"
          :online="online"
          :names="names"
          :viewer-user-id="props.currentUserId"
          :presentation="presentation"
          :busy-message-ids="state.busyMessageIds"
          @close="closeThread"
          @reaction="onReaction"
          @pin="onPin"
          @reply-sent="retryHistory"
        >
          <template #agent-card="{ message, entry }">
            <ConversationServerA2aCard
              v-if="cardFor(message)"
              :card="cardFor(message)!"
              :entry="entry"
              :server-id="props.server.id"
              :channel-id="channel.id"
              :capabilities="capabilities"
              :can-manage-pins="canManagePins"
              :show-thread-button="false"
              :busy="state.busyMessageIds.has(message.id)"
              @open-thread="onOpenThread"
              @reaction="onReaction"
              @pin="onPin"
            />
          </template>
        </ConversationChannelThreadPane>
      </section>
    </main>

    <aside class="cs-member-pane" aria-label="Server members">
      <header><strong>Members</strong><small>{{ visibleMembers.length }}</small></header>
      <ul>
        <li v-for="member in visibleMembers" :key="member.userId">
          <span class="cs-avatar" aria-hidden="true">{{ member.displayName.slice(0, 1).toUpperCase() }}</span>
          <span class="cs-member-name">{{ member.displayName }}</span>
          <small v-if="displayRole(member.role)" class="cs-role" :class="{ owner: member.role === 'owner', admin: member.role === 'admin' }">{{ displayRole(member.role) }}</small>
        </li>
      </ul>
    </aside>

    <div v-if="createGroup" class="cs-channel-create-backdrop" @click.self="closeChannelCreate">
      <form class="cs-channel-create-dialog" role="dialog" aria-modal="true" :aria-label="`Create ${createGroup} channel`" @submit.prevent="void createChannel()">
        <header>
          <div><h2>Create {{ createGroup }} channel</h2><p>In {{ props.server.name }}</p></div>
          <button type="button" aria-label="Close channel creation" :disabled="creatingChannel" @click="closeChannelCreate">×</button>
        </header>
        <label class="cs-create-channel-name">Channel name<input v-model="createName" maxlength="64" required autofocus /></label>
        <p class="cs-create-channel-type">Type: {{ creatingChannelKind === 'text' ? 'Team' : creatingChannelKind === 'a2a' ? 'Agents' : 'Announcements' }}{{ creatingPrivateChannel ? ' · Private' : '' }}</p>
        <fieldset v-if="creatingPrivateChannel" class="cs-create-private-members">
          <legend>Members</legend>
          <p>You’ll be included automatically. Choose any additional members.</p>
          <label v-for="member in privateChannelMembers" :key="member.userId">
            <input v-model="createMemberUserIds" type="checkbox" :value="member.userId" />
            <span>{{ member.displayName }}</span>
            <small v-if="displayRole(member.role)">{{ displayRole(member.role) }}</small>
          </label>
          <span v-if="!privateChannelMembers.length" class="cs-muted">No other server members are available.</span>
        </fieldset>
        <p v-if="createError" class="cs-channel-create-error" role="alert">{{ createError }}</p>
        <footer>
          <button type="button" :disabled="creatingChannel" @click="closeChannelCreate">Cancel</button>
          <button type="submit" :disabled="creatingChannel || !createName.trim() || createName.trim().length > 64">{{ creatingChannel ? 'Creating…' : 'Create channel' }}</button>
        </footer>
      </form>
    </div>
  </section>
</template>

<style scoped>
/* Provenance: www-sulladesktop/cloud/conversation-servers.html, js/cloud/conversations/servers-render.js, css/cloud/servers.css and css/cloud/conversations-rail.css at 07533f4. */
.cs-channel-view{position:relative;display:grid;grid-template-columns:244px minmax(0,1fr) 264px;min-width:808px;width:100%;height:100%;min-height:0;overflow:hidden;background:var(--bg-page);color:var(--text-primary);font:13px/1.45 var(--font-body,system-ui)}
.cs-channel-sidebar,.cs-member-pane{position:relative;display:flex;min-width:0;min-height:0;flex-direction:column;overflow:auto;background:var(--bg-surface);border-right:1px solid var(--border-muted,var(--border-subtle))}
.cs-channel-server-head{position:sticky;top:0;z-index:4;display:flex;align-items:center;gap:9px;min-height:60px;padding:12px 14px;border-bottom:1px solid var(--border-muted,var(--border-subtle));background:var(--surface-1,var(--bg-surface))}
.cs-server-initial{display:grid;place-items:center;width:34px;height:34px;flex:none;border-radius:10px;background:var(--bg-surface-alt);color:var(--accent-primary);font-size:11px;font-weight:700}
.cs-server-title{display:flex;min-width:0;flex:1;flex-direction:column}
.cs-server-title strong,.cs-server-title small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-server-title strong{font-size:13.5px;font-weight:600}
.cs-server-title small{color:var(--text-muted);font-size:11px}
.cs-server-menu-trigger{width:27px;height:27px;border:0;border-radius:6px;background:transparent;color:var(--text-muted);font-size:19px;line-height:1}
.cs-server-menu-trigger:hover,.cs-channel-select:hover,.cs-bell:hover{background:var(--bg-surface-hover);color:var(--text-primary)}
.cs-channel-groups{display:flex;min-height:0;flex:1;flex-direction:column;gap:2px;overflow-y:auto;padding:0 10px 12px}
.cs-channel-group{flex:none}
.cs-channel-group h3{display:flex;align-items:center;gap:6px;margin:0;padding:12px 8px 4px;color:var(--text-muted);font-size:10.5px;font-weight:600;letter-spacing:.08em}
.cs-channel-group h3 button{display:grid;place-items:center;width:22px;height:22px;margin-left:auto;border:0;border-radius:5px;background:transparent;color:var(--text-muted);font-size:17px;line-height:1}
.cs-channel-group h3 button:hover{background:var(--bg-surface-hover);color:var(--text-primary)}
.cs-channel-row{position:relative;display:flex;align-items:center;border-radius:8px;color:var(--text-secondary)}
.cs-channel-row.active{background:var(--accent-dim);color:var(--accent-primary-hover)}
.cs-channel-select{display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left}
.cs-channel-select[aria-current="page"]{font-weight:600}
.cs-channel-kind,.cs-channel-lock{display:grid;width:16px;flex:none;place-items:center;color:var(--text-muted);font-size:15px}
.cs-channel-lock{font-size:12px}
.cs-channel-lock svg,.cs-chat-lock{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.cs-channel-name{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-a2a-tag,.cs-unread{flex:none;border-radius:999px;padding:1px 6px;background:var(--bg-surface-alt);color:var(--text-muted);font-size:9.5px;font-weight:700;letter-spacing:.02em}
.cs-unread{font-size:10.5px}
.cs-unread.mention{background:var(--status-error);color:var(--text-on-accent)}
.cs-bell-wrap{position:relative;flex:none}
.cs-bell{display:grid;place-items:center;width:24px;height:24px;border:0;border-radius:5px;background:transparent;color:var(--text-muted)}
.cs-bell:disabled{cursor:not-allowed;opacity:.45}
.cs-bell svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.cs-notification-menu{position:absolute;top:calc(100% + 5px);right:0;z-index:30;width:225px;padding:8px;border:1px solid var(--border-default);border-radius:10px;background:var(--surface-1,var(--bg-surface));color:var(--text-primary);box-shadow:var(--shadow-lg,none)}
.cs-server-default-menu{top:53px;right:10px}
.cs-notification-menu strong{display:block;padding:4px 7px 5px;font-size:11px}
.cs-notification-menu button{display:block;width:100%;padding:6px 7px;border:0;border-radius:6px;background:transparent;color:var(--text-primary);text-align:left;font-size:11.5px}
.cs-notification-menu button:hover,.cs-notification-menu button[aria-checked="true"]{background:var(--accent-dim);color:var(--accent-primary-hover)}
.cs-menu-divider{margin-top:4px;border-top:1px solid var(--border-muted,var(--border-subtle))}
.cs-empty-channels{padding:8px;color:var(--text-muted);font-size:12px}
.cs-user-footer{display:flex;align-items:center;gap:9px;flex:none;margin-top:auto;padding:10px 12px;border-top:1px solid var(--border-muted,var(--border-subtle))}
.cs-user-details{display:flex;min-width:0;flex-direction:column}
.cs-user-details strong,.cs-user-details small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cs-user-details strong{font-size:12px}
.cs-user-details small{color:var(--text-muted);font-size:10.5px}
.cs-chat{display:flex;min-width:0;min-height:0;flex-direction:column;overflow:hidden;background:var(--bg-page)}
.cs-chat-header{display:flex;align-items:center;gap:10px;min-height:57px;flex:none;padding:10px 20px;border-bottom:1px solid var(--border-muted,var(--border-subtle));background:var(--surface-1,var(--bg-surface))}
.cs-chat-channel-icon{display:grid;place-items:center;width:20px;flex:none;color:var(--text-muted);font-size:18px}
.cs-chat-heading{display:flex;min-width:0;flex:1;flex-direction:column}
.cs-chat-heading strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px;font-weight:650}
.cs-chat-heading small{color:var(--text-muted);font-size:11.5px}
.cs-chat-unread{color:var(--text-muted);font-size:10.5px}
.cs-secretary-action{flex:none;padding:6px 9px;border:1px solid var(--border-default);border-radius:7px;background:var(--surface-1,var(--bg-surface));color:var(--text-secondary);font-size:11.5px}
.cs-secretary-action:hover{border-color:var(--accent-primary);color:var(--accent-primary-hover)}
.cs-server-error{flex:none;margin:0;padding:7px 18px;border-bottom:1px solid var(--border-muted,var(--border-subtle));color:var(--status-error);font-size:12px}
.cs-chat-content{display:flex;min-width:0;min-height:0;flex:1}
.cs-chat-main{position:relative;display:flex;min-width:0;min-height:0;flex:1;flex-direction:column;overflow:hidden}
.cs-load-older{align-self:center;flex:none;margin:8px 0 0;padding:5px 9px;border:1px solid var(--border-default);border-radius:6px;background:var(--surface-1,var(--bg-surface));color:var(--text-secondary);font-size:11px}
.cs-load-older:disabled{cursor:not-allowed;opacity:.6}
.cs-page-error{flex:none;margin:5px 12px;color:var(--status-error);font-size:11px;text-align:center}
.cs-member-pane{gap:4px;overflow-y:auto;padding:14px 12px;border-right:0;border-left:1px solid var(--border-muted,var(--border-subtle))}
.cs-member-pane>header{display:flex;align-items:center;gap:6px;margin:0 4px 4px;font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--text-muted)}
.cs-member-pane>header small{margin-left:auto;font-size:10.5px;font-weight:500;letter-spacing:0}
.cs-member-pane ul{list-style:none;margin:0;padding:0}
.cs-member-pane li{display:flex;align-items:center;gap:9px;padding:5px 6px;border-radius:8px;font-size:12.5px}
.cs-member-pane li:hover{background:var(--bg-surface-hover)}
.cs-avatar{display:grid;width:26px;height:26px;flex:none;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--accent-primary) 44%,var(--bg-surface));color:var(--text-on-accent);font-size:11px;font-weight:700}
.cs-member-name{min-width:0;flex:1;overflow-wrap:anywhere;font-size:12.5px;font-weight:550}
.cs-role{flex:none;border-radius:999px;padding:1px 6px;background:var(--bg-surface-alt);color:var(--text-secondary);font-size:9.5px;font-weight:700}
.cs-role.owner{background:var(--status-warning-soft);color:var(--status-warning)}
.cs-role.admin{background:var(--accent-dim);color:var(--accent-primary-hover)}
.cs-channel-create-backdrop{position:absolute;inset:0;z-index:40;display:grid;place-items:center;padding:16px;background:color-mix(in srgb,var(--text-primary) 32%,transparent)}
.cs-channel-create-dialog{display:grid;gap:12px;width:min(420px,100%);max-height:82%;overflow:auto;padding:20px;border:1px solid var(--border-default);border-radius:14px;background:var(--bg-surface);color:var(--text-primary);box-shadow:var(--shadow-lg,none)}
.cs-channel-create-dialog>header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.cs-channel-create-dialog h2,.cs-channel-create-dialog p{margin:0}
.cs-channel-create-dialog h2{font-size:17px;font-weight:650}
.cs-channel-create-dialog>header p,.cs-create-channel-type,.cs-create-private-members>p{margin-top:4px;color:var(--text-muted);font-size:11.5px}
.cs-channel-create-dialog>header button{width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--text-secondary);font-size:20px}
.cs-channel-create-dialog>header button:hover{background:var(--bg-surface-hover)}
.cs-channel-create-dialog>header button:disabled{opacity:.55}
.cs-create-channel-name{display:grid;gap:6px;color:var(--text-secondary);font-size:12px}
.cs-create-channel-name input{width:100%;padding:9px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-page);color:var(--text-primary);font:inherit}
.cs-create-private-members{display:grid;gap:4px;max-height:220px;overflow:auto;margin:0;padding:10px;border:1px solid var(--border-muted,var(--border-subtle));border-radius:8px}
.cs-create-private-members legend{padding:0 4px;color:var(--text-secondary);font-size:12px;font-weight:600}
.cs-create-private-members label{display:flex;align-items:center;gap:8px;padding:4px 2px;color:var(--text-primary);font-size:12px}
.cs-create-private-members input{accent-color:var(--accent-primary)}
.cs-create-private-members small{margin-left:auto;color:var(--text-muted);font-size:10px}
.cs-channel-create-error{color:var(--status-error);font-size:12px}
.cs-channel-create-dialog>footer{display:flex;justify-content:flex-end;gap:8px}
.cs-channel-create-dialog>footer button{padding:7px 11px;border:1px solid var(--border-default);border-radius:7px;background:var(--bg-surface-alt);color:var(--text-primary);font:inherit}
.cs-channel-create-dialog>footer button[type=submit]{border-color:var(--accent-primary);background:var(--accent-primary);color:var(--text-on-accent)}
.cs-channel-create-dialog>footer button:disabled{cursor:not-allowed;opacity:.6}
.cs-channel-view :deep(.cc-thread-pane){flex:0 1 42%;min-width:170px}
.cs-channel-view :deep(.cc-compose){margin-right:20px;margin-left:20px}
.cs-channel-view :deep(.cc-compose-foot button[aria-label="Insert a mention"]::after){content:" Member"}
.cs-channel-view :deep(.cc-message-list){background:var(--bg-page)}
.cs-channel-view :deep(.cc-message:has(.conversation-server-a2a-card-wrap) .cc-message-actions){display:none}
.cs-channel-view :focus-visible{outline:2px solid var(--accent-primary);outline-offset:2px}
@media(max-width:1100px){.cs-channel-view{grid-template-columns:220px minmax(300px,1fr) 220px;min-width:740px}.cs-chat-header{padding-right:12px;padding-left:12px}.cs-channel-view :deep(.cc-messages){padding-right:12px;padding-left:12px}.cs-channel-view :deep(.cc-compose){margin-right:12px;margin-left:12px}}
@media(max-width:1050px){.cs-chat-content{flex-direction:column}.cs-channel-view :deep(.cc-thread-pane){flex:0 1 42%;min-width:0;border-top:1px solid var(--border-subtle);border-left:0}}
@media(max-width:850px){.cs-channel-view{grid-template-columns:190px minmax(280px,1fr) 210px;min-width:680px}}
</style>
