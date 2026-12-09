<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<!-- The one Conversations page: the approved shell (servers-and-channels.html) for DMs, servers, Discover and create. -->
<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import SecretaryMode from '@pkg/pages/SecretaryMode.vue';
import type { ConversationCloudStatus } from './ConversationInboxController';
import { ConversationsDesktopDeps } from './ConversationsDesktopDeps';
import { ConversationsPageController } from './ConversationsPageController';
import ConversationA2aInfoPanel from './components/ConversationA2aInfoPanel.vue';
import ConversationChannelPane from './components/ConversationChannelPane.vue';
import ConversationChannelSidebar from './components/ConversationChannelSidebar.vue';
import ConversationDiscoverSidebar from './components/ConversationDiscoverSidebar.vue';
import ConversationDmSidebar from './components/ConversationDmSidebar.vue';
import ConversationEmptyPane from './components/ConversationEmptyPane.vue';
import ConversationMemberRail from './components/ConversationMemberRail.vue';
import ConversationPeoplePane from './components/ConversationPeoplePane.vue';
import ConversationServerDiscovery from './components/ConversationServerDiscovery.vue';
import ConversationServerRail from './components/ConversationServerRail.vue';
import ConversationShell from './components/ConversationShell.vue';
import ConversationThreadPane from './components/ConversationThreadPane.vue';
import CreateConversationChannelDialog from './components/CreateConversationChannelDialog.vue';
import CreateConversationServerDialog from './components/CreateConversationServerDialog.vue';
import ConversationServerSettingsDialog from './components/ConversationServerSettingsDialog.vue';

// isVisible: false while BrowserTab keeps this tab mounted behind another (v-show). Vue casts a missing
// boolean prop to false, so the default must say "shown" explicitly.
const props = withDefaults(defineProps<{
  tabId: string;
  isVisible?: boolean;
  revokeBeforeSubview?: () => Promise<boolean>;
  replaceBeforeDecisionSurface?: () => Promise<boolean>;
}>(), { isVisible: true });
const emit = defineEmits<{ (event: 'set-mode', mode: string): void }>();

const page = new ConversationsPageController(new ConversationsDesktopDeps(ipcRenderer, window).build());
const { store, inbox, servers, session, discovery, ui } = page;
const { layout, rail, dmSidebar, people, dmPane, agentDmPane, channelSidebar, channelPane, threadPane, side, createChannelDialog, profileDialog } = page;
const secretaryOpen = ref(false);
const settingsTransitionPending = ref(false);
const notificationTransitionPending = ref(false);
const decisionSurfaceReplacementRequested = ref(false);

function openSecretary(start = false): void {
  secretaryOpen.value = true;
  // Opening Secretary never starts the microphone; only an explicit start begins listening.
  if (start) void nextTick(() => window.setTimeout(() => window.dispatchEvent(new CustomEvent('sulla:secretary-start', { detail: { tabId: props.tabId } })), 40));
}
store.secretaryHandler = () => openSecretary();

const onOpenSecretary = (event: Event): void => {
  const detail = (event as CustomEvent<{ tabId?: string; start?: boolean }>).detail;
  if (!detail?.tabId || detail.tabId === props.tabId) openSecretary(detail?.start === true);
};
const onCloudStatus = (_event: unknown, status: ConversationCloudStatus): void => inbox.setCloudStatus(status);
const onChannelChanged = (_event: unknown, update: { channelId?: string }): void => session.channelChanged(update?.channelId);
const onNetwork = (): void => inbox.setOnline(navigator.onLine);
const exit = (): void => { window.dispatchEvent(new CustomEvent('sulla:conversations-exit')); };
const openPreferences = (): void => emit('set-mode', 'preferences');
async function revokeBeforeSubview(): Promise<boolean> {
  try { return await (props.revokeBeforeSubview?.() ?? Promise.resolve(true)); } catch { return false; }
}
async function returnToDecisionSurface(): Promise<boolean> {
  if (decisionSurfaceReplacementRequested.value) return true;
  try {
    const requested = await (props.replaceBeforeDecisionSurface?.() ?? Promise.resolve(false));
    if (requested) decisionSurfaceReplacementRequested.value = true;
    return requested;
  } catch { return true; }
}
async function toggleServerSettings(): Promise<void> {
  if (settingsTransitionPending.value) return;
  settingsTransitionPending.value = true;
  try {
    if (page.ui.serverSettingsOpen) {
      if (!await returnToDecisionSurface()) page.toggleServerSettings();
    } else {
      const serverId = page.servers.state.selectedServerId;
      if (await revokeBeforeSubview()) {
        const stillOnTarget = page.ui.destination === 'server'
          && !!serverId
          && page.servers.state.selectedServerId === serverId;
        if (stillOnTarget) page.toggleServerSettings();
        else await returnToDecisionSurface();
      }
    }
  } finally { settingsTransitionPending.value = false; }
}
async function toggleChannelNotifications(channelId: string): Promise<void> {
  if (!channelId || notificationTransitionPending.value) return;
  notificationTransitionPending.value = true;
  try {
    const openChannelId = page.ui.notifyMenuChannelId;
    if (openChannelId) {
      if (openChannelId === channelId && await returnToDecisionSurface()) return;
      page.toggleNotifyMenu(channelId);
      return;
    }

    const serverId = page.servers.state.selectedServerId;
    if (!await revokeBeforeSubview()) return;
    const stillOnTarget = page.ui.destination === 'server'
      && page.servers.state.selectedServerId === serverId
      && page.servers.state.channels.some(channel => channel.id === channelId);
    if (!stillOnTarget) {
      await returnToDecisionSurface();
      return;
    }
    page.toggleNotifyMenu(channelId);
  } finally { notificationTransitionPending.value = false; }
}
async function openProfileEditor(): Promise<void> {
  const serverId = page.servers.state.selectedServerId;
  if (!await revokeBeforeSubview()) return;
  if (page.ui.destination === 'server' && serverId && page.servers.state.selectedServerId === serverId) page.openProfileEditor();
  else await returnToDecisionSurface();
}
async function closeProfileEditor(): Promise<void> {
  if (!await returnToDecisionSurface()) page.closeProfileEditor();
}
async function saveProfile(changes: Parameters<typeof page.saveProfile>[0]): Promise<void> {
  if (await page.saveProfile(changes) && !await returnToDecisionSurface()) page.closeProfileEditor();
}
watch(() => page.ui.serverSettingsOpen || page.ui.notifyMenuChannelId !== '' || !!page.profileDialog.value, (open, wasOpen) => {
  // If navigation or a notification choice closes a subview indirectly, restore trust only by replacing the host.
  if (wasOpen && !open) void returnToDecisionSurface();
});
// Presence leases run only while this page is on screen: window focused, document visible and its tab shown.
const onWindowFocus = (): void => page.setWindowFocused(document.hasFocus() && document.visibilityState !== 'hidden' && props.isVisible);
// The page is going away (window close, reload): release the lease now rather than waiting for the TTL.
const onPageHide = (): void => page.setWindowFocused(false);
watch(() => props.isVisible, onWindowFocus);

onMounted(() => {
  inbox.setOnline(typeof navigator === 'undefined' ? true : navigator.onLine);
  void page.mount();
  window.addEventListener('sulla:open-conversations-secretary', onOpenSecretary);
  window.addEventListener('online', onNetwork);
  window.addEventListener('offline', onNetwork);
  window.addEventListener('focus', onWindowFocus);
  window.addEventListener('blur', onWindowFocus);
  document.addEventListener('visibilitychange', onWindowFocus);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onWindowFocus);
  onWindowFocus();
  ipcRenderer.on('sulla-cloud-connection:status-changed', onCloudStatus);
  ipcRenderer.on('conversation-servers:changed', onChannelChanged);
  ipcRenderer.invoke('sulla-cloud-connection:get-status').then(status => inbox.setCloudStatus(status)).catch(() => undefined);
});
onBeforeUnmount(() => {
  window.removeEventListener('sulla:open-conversations-secretary', onOpenSecretary);
  window.removeEventListener('online', onNetwork);
  window.removeEventListener('offline', onNetwork);
  window.removeEventListener('focus', onWindowFocus);
  window.removeEventListener('blur', onWindowFocus);
  document.removeEventListener('visibilitychange', onWindowFocus);
  window.removeEventListener('pagehide', onPageHide);
  window.removeEventListener('pageshow', onWindowFocus);
  ipcRenderer.removeListener('sulla-cloud-connection:status-changed', onCloudStatus);
  ipcRenderer.removeListener('conversation-servers:changed', onChannelChanged);
  page.unmount();
});
</script>

<template>
  <div class="conversations-page" @pointerdown.capture="page.notice.dismiss()">
    <ConversationShell :layout="layout">
      <template #rail>
        <ConversationServerRail v-bind="rail" @select-home="page.showHome()" @select-server="page.openServer($event)" @discover="page.openDiscover()" @create-or-join="page.openDialog('server')" @exit="exit" />
      </template>

      <template #nav>
        <ConversationDiscoverSidebar
          v-if="ui.destination === 'discover'"
          :footer="page.footer.value"
          :categories="discovery.categories()"
          @select-category="discovery.setCategory($event)"
          @open-settings="openPreferences"
        />
        <ConversationChannelSidebar
          v-else-if="ui.destination === 'server' && channelSidebar"
          v-bind="channelSidebar"
          @select-channel="page.selectChannel($event)"
          @create-channel="page.openDialog('channel')"
          @toggle-server-settings="toggleServerSettings"
          @set-server-notification="page.setServerDefault($event)"
          @toggle-channel-notifications="toggleChannelNotifications($event)"
          @set-channel-notification="page.setChannelNotification($event)"
          @set-channel-default="page.setChannelDefault($event)"
          @edit-server-profile="openProfileEditor"
          @select-agent-dm="page.openAgentDm($event)"
          @open-settings="openPreferences"
        />
        <ConversationDmSidebar v-else v-bind="dmSidebar" @select-section="page.showSection($event)" @select-conversation="page.openConversation($event)" @select-agent-dm="page.openAgentDm($event)" @new-message="page.showSection('people')" @open-settings="openPreferences" />
      </template>

      <template #main>
        <ConversationServerDiscovery
          v-if="ui.destination === 'discover'"
          v-bind="discovery.props()"
          @update:query="discovery.setQuery($event)"
          @join="page.joinFromDiscover($event)"
          @open="page.openServer($event)"
          @redeem-invite="page.redeemInvite($event)"
          @retry="discovery.load()"
        />
        <template v-else-if="ui.destination === 'server'">
          <ConversationChannelPane
            v-if="channelPane"
            v-bind="channelPane"
            @update:draft="session.updateDraft($event)"
            @send="page.sendChannel($event)"
            @load-older="session.loadOlder()"
            @retry="session.retryHistory()"
            @open-thread="session.openThread($event)"
            @reaction="session.toggleReaction($event.messageId, $event.emoji, $event.add)"
            @pin="session.togglePin($event.messageId, $event.pin)"
            @notifications="toggleChannelNotifications(page.servers.state.selectedChannelId)"
            @toggle-members="page.toggleMembers()"
            @locked-action="page.joinOpenServer()"
          />
          <ConversationEmptyPane
            v-else
            :title="servers.server?.name ?? 'Server'"
            :text="servers.state.loading ? 'Loading channels…' : 'No channels yet.'"
            :action-label="!servers.state.loading && page.canManage.value ? 'Create a channel' : null"
            :notice="servers.state.notice || servers.state.error || null"
            @action="page.openDialog('channel')"
          />
        </template>
        <ConversationPeoplePane v-else-if="ui.section === 'people'" v-bind="people" @update:query="store.setQuery($event)" @message="page.messagePerson($event)" />
        <ConversationChannelPane v-else-if="agentDmPane" :key="`agent-dm:${page.agentDms.state.selectedDmId}`" v-bind="agentDmPane" @update:draft="page.updateAgentDmDraft($event)" @send="page.sendAgentDm($event)" @load-older="page.loadOlderAgentDm()" @retry="page.retryAgentDm()" />
        <ConversationChannelPane v-else-if="dmPane" v-bind="dmPane" @update:draft="page.updateDmDraft($event)" @send="page.sendDm($event)" />
        <ConversationEmptyPane
          v-else
          title="Direct messages"
          :text="inbox.state.loading ? 'Loading your conversations…' : inbox.state.organizations.length ? 'Open a conversation, or find someone in People to message.' : 'Join or create an organization to message people here.'"
          :action-label="inbox.state.organizations.length ? 'Find people' : null"
          :notice="servers.state.notice || inbox.state.error || null"
          @action="page.showSection('people')"
        />
      </template>

      <template #side>
        <ConversationThreadPane
          v-if="threadPane"
          v-bind="threadPane"
          @close="session.closeThread()"
          @load-older="session.loadOlderReplies()"
          @retry="session.retryThread()"
          @update:draft="session.updateThreadDraft($event)"
          @reply="page.reply($event)"
          @reaction="session.toggleReaction($event.messageId, $event.emoji, $event.add)"
          @pin="session.togglePin($event.messageId, $event.pin)"
        />
        <ConversationA2aInfoPanel v-else-if="side?.kind === 'a2a'" :view="side.view" />
        <ConversationMemberRail v-else-if="side?.kind === 'members'" :view="side.view" />
      </template>

      <template #overlay>
        <CreateConversationServerDialog
          v-if="ui.dialog === 'server'"
          :model-value="true"
          :organizations="servers.state.organizations"
          :can-create-channel="ui.destination === 'server' && page.canManage.value"
          :busy="servers.state.creatingServer"
          :error="servers.state.createServerError"
          @update:model-value="ui.dialog = $event ? 'server' : null"
          @create="page.createServer($event)"
          @navigate="page.openDialog($event)"
        />
        <CreateConversationChannelDialog
          v-if="ui.dialog === 'channel' && createChannelDialog"
          :model-value="true"
          v-bind="createChannelDialog"
          @update:model-value="ui.dialog = $event ? 'channel' : null"
          @create="page.createChannel($event)"
          @navigate="page.openDialog($event)"
        />
        <ConversationServerSettingsDialog
          v-if="profileDialog"
          :key="profileDialog.server.id"
          v-bind="profileDialog"
          @close="closeProfileEditor"
          @save="saveProfile($event)"
        />
      </template>
    </ConversationShell>

    <div v-if="page.notice.state.text" class="conv-app toast" role="status">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>{{ page.notice.state.text }}
    </div>

    <div v-show="secretaryOpen" class="conv-app secretary-scrim" @click.self="secretaryOpen = false">
      <div class="secretary-modal" role="dialog" aria-modal="true" aria-label="Secretary Mode">
        <div class="mh"><h2>Secretary Mode</h2><button class="btn sm ghost" type="button" aria-label="Close Secretary Mode" @click="secretaryOpen = false">×</button></div>
        <div class="secretary-body"><SecretaryMode :tab-id="tabId" :conversation-id="store.s.thread ?? undefined" @set-mode="emit('set-mode', $event)" /></div>
      </div>
    </div>
  </div>
</template>

<style src="./components/ConversationDesignTokens.css"></style>

<style scoped>
.conversations-page{position:relative;display:flex;width:100%;height:100%;min-height:0;overflow:auto}
/* The mockup's join toast (.toast): centred 12px under the top of the app, above the shell. Any click clears it (the mockup's S.toast=''). */
.toast{position:absolute;top:12px;left:50%;transform:translateX(-50%);z-index:96;display:flex;gap:8px;align-items:center;padding:8px 14px;border-radius:10px;background:#1a2332;color:#fff;font-family:var(--sans);font-size:12.5px;box-shadow:var(--shadow-lg);white-space:nowrap}
.toast svg{width:14px;height:14px;flex:none;color:#7fd3a3;stroke:currentColor;fill:none;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
/* Secretary Mode sits over the page in the mockup's modal primitives (.scrim/.modal/.mh). */
.secretary-scrim{position:absolute;inset:0;z-index:90;display:grid;place-items:center;padding:20px;background:rgba(26,35,50,.32);backdrop-filter:blur(2px)}
.secretary-modal{display:flex;flex-direction:column;width:min(860px,100%);height:min(720px,100%);overflow:hidden;background:var(--card-solid);border-radius:16px;box-shadow:var(--shadow-lg);font-family:var(--sans);font-size:13px;color:var(--text)}
.mh{display:flex;align-items:center;gap:8px;padding:14px 18px;border-bottom:1px solid var(--line)}
.mh h2{margin:0;font-size:17px;font-weight:700}
.btn{margin-left:auto;display:inline-flex;align-items:center;padding:3px 8px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--muted);font:inherit;font-size:16px;cursor:pointer}
.btn:hover{background:var(--ink-05);color:var(--text)}
.secretary-body{flex:1;min-height:0;overflow:auto}
</style>
