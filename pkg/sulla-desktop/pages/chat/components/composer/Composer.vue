<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Composer — the only container in the bottom region. Orchestrates:
    • Thread status line and its details, docked above the card
    • Queue strip (visible only when queued messages exist)
    • Attachment tray (visible when staged attachments exist)
    • Command popover (slash / mention autocomplete)
    • Stop / limit-continue through the Send button (no separate run row)
    • Either the textarea OR the voice panel, mutually exclusive
    • Mic + paperclip buttons

  Reads everything from the controller. The only "logic" here is:
    1. send() / queue()   on Enter
    2. stage file          on paperclip click (demo picks a random file)
    3. start/stop voice    on mic click — delegates to VoiceSessionAdapter
-->
<template>
  <div
    ref="wrapEl"
    class="composer-wrap"
  >
    <div class="composer-inner">
      <CommandPopover @choose="choosePopoverItem" />
      <ShelfPanel
        v-if="shelfRequest"
        :key="`${shelfRequest.mode}:${shelfRequest.name ?? ''}`"
        :request="shelfRequest"
        @close="shelfRequest = null"
      />
      <!-- The status line above the message box: the agents' live actions. It also drives the tab dots. -->
      <div class="composer-up-row">
        <div class="dock-status">
          <slot name="status-line">
            <StatusRollup
              v-if="statusThreadId && threadActivity"
              class="dock-rollup"
              :thread-id="statusThreadId"
              :active="isRunActive"
              :run-epoch="threadActivity?.runEpoch.value ?? 0"
              :check-ins="statusCheckIns"
              @consumer-attached="threadActivity?.attachConsumer()"
              @consumer-detached="threadActivity?.detachConsumer()"
              @consumed="threadActivity.consumeCheckIns()"
              @shown="threadActivity?.statusItemShown($event)"
            />
          </slot>
        </div>
        <div class="composer-agent-picker">
          <button
            v-if="!remoteChat.remote.value"
            class="model-btn"
            type="button"
            :aria-label="`Choose model: ${selectionLabel}`"
            :title="selectionTitle"
            @click="controller.openModal('model')"
          >
            <span class="model-avatar">{{ modelInitial }}</span>
            <span class="model-name">{{ selectionLabel }}</span>
            <span class="model-caret" aria-hidden="true">▾</span>
          </button>
          <select
            v-else
            class="model-btn remote-model"
            aria-label="Model"
            :value="remoteModelKey"
            @change="onRemoteModel"
          >
            <option value="">Choose model</option>
            <option v-for="model in remoteChat.models.value" :key="modelKey(model)" :value="modelKey(model)">
              {{ model.modelId }} · {{ model.providerId }}
            </option>
          </select>
          <EnvironmentPicker
            v-if="showEnvironmentPicker"
            :selected="remoteSelected"
            :devices="remoteDevices"
            :bound="Boolean(remoteChat.bound.value || controller.messages.value.length)"
            @choose="chooseEnvironment"
          />
        </div>
      </div>
      <div class="composer-pinned-status">
        <ThreadStatusLine />
      </div>
      <div class="composer-card">
        <div class="composer-top">
          <MacLinkStatusBanner
            v-if="macLinkBannerState && activeMacLinkDevice"
            :state="macLinkBannerState"
            :device-name="activeMacLinkDevice.name"
            :last-seen="lastSeenLabel(activeMacLinkDevice.lastSeenAt)"
            :messages="activeMacLinkDevice.catchUpMessages"
            :tool-cards="activeMacLinkDevice.catchUpToolCards"
            @retry="remoteChat.refresh(true)"
          />
          <div v-if="remoteChat.bound.value" class="remote-chat-status" role="status">
            <strong>{{ remoteChat.bound.value.name }}</strong> ·
            <span class="remote-chat-dot" :class="{ live: remoteChat.status.value.startsWith('Connected') }" aria-hidden="true" />
            {{ remoteChat.status.value }}
          </div>
          <div v-if="remoteChat.note.value || remoteWarning" class="remote-chat-status" role="status">{{ remoteChat.note.value || remoteWarning }}</div>
          <div
            v-if="replyTo"
            class="reply-chip"
            role="status"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
            ><path d="M10 9V5l-7 7 7 7v-4.1c5 0 8.5 1.6 11 5.1-1-5-4-10-11-11z" /></svg>
            <span class="reply-chip-text"><b>Replying to</b> {{ replyTo }}</span>
            <button
              type="button"
              class="reply-chip-x"
              aria-label="Cancel reply"
              title="Cancel reply (Esc)"
              @mousedown.prevent
              @click="replyTo = ''"
            >
              ×
            </button>
          </div>
          <QueueStrip />
          <AttachmentTray />
          <div v-if="useCases.intent.value" class="usecase-intent">
            <span class="usecase-chip" role="status">
              <span :class="['usecase-type', useCases.intent.value.item.type]" aria-hidden="true" />
              <span class="usecase-verb">{{ intentLabel.verb }}</span><b>{{ intentLabel.title }}</b>
              <button type="button" class="usecase-chip-x" :aria-label="`Remove ${ intentLabel.title }`" title="Remove (⌫ on empty draft)" @mousedown.prevent @click="useCases.removeIntent()">×</button>
            </span>
            <div v-if="useCases.intent.value.fields.length" class="usecase-inputs">
              <label
                v-for="field in useCases.intent.value.fields"
                :key="field.name"
                :class="['usecase-field', { missing: field.required && !field.value.trim() }]"
              >
                <span>{{ field.label || field.name }}</span>
                <input v-model="field.value" type="text" :placeholder="field.required ? 'required' : ''">
              </label>
            </div>
          </div>
          <div v-if="useCases.open.value" class="usecase-strip">
            <div class="usecase-strip-hd">
              <span class="usecase-lbl">Abilities</span>
              <span>{{ useCases.strip.items.length }} {{ useCases.strip.items.length === 1 ? 'match' : 'matches' }}</span>
              <span class="usecase-sp" />
              <span v-if="useCases.strip.latencyMs" class="usecase-lat">{{ useCases.strip.latencyMs }} ms</span>
              <button
                type="button"
                class="usecase-strip-x" tabindex="-1" aria-label="Hide suggestions" title="Hide until the topic changes (Esc)" @mousedown.prevent @click="useCases.dismiss()"
              >
                ×
              </button>
            </div>
            <ul
              id="usecase-list"
              class="usecase-list" role="listbox" aria-label="Suggested abilities" @mousedown.prevent
            >
              <li
                v-for="(item, index) in useCases.strip.items"
                :id="`usecase-option-${ index }`"
                :key="`${ item.type }:${ item.slug }`"
                role="option"
                :aria-selected="useCases.strip.active === index"
                class="usecase-row"
                @click="pickUseCase(item)"
              >
                <span :class="['usecase-type', item.type]">{{ USE_CASE_TYPE_LABEL[item.type] }}</span>
                <span class="usecase-row-main"><span class="usecase-row-t">{{ item.title }}</span><span class="usecase-row-d">{{ item.description }}</span></span>
                <span class="usecase-row-why"><em v-if="item.reason">{{ item.reason }}</em><kbd>{{ modKey }}{{ index + 1 }}</kbd></span>
              </li>
            </ul>
          </div>
        </div>

        <div
          class="composer-capsule"
          :class="glowClasses" :style="{ '--glow-c': glowColor, '--glow-breath-duration': breathDuration }"
          :data-glow-level="glow.state.level"
        >
          <div :class="['composer-halo', 'composer-halo--breathing', { 'is-breathing': glow.breathing }]" aria-hidden="true" />
          <div class="composer-halo" aria-hidden="true" />
          <div class="composer-halo composer-halo--stalled" aria-hidden="true" />
          <div
          :class="['composer', 'composer-pill', { recording: isRecording }]"
          :data-sulla-active-mic="isRecording || screenRecording ? 'true' : 'false'"
          :data-sulla-draft-dirty="draftDirty ? 'true' : 'false'"
          @mousedown="focusFromBar"
        >
          <span class="glyph">—</span>
          <ComposerAttach :open="filesMenuOpen" @pick="toggleFilesMenu" />
          <FilesAttachMenu :open="filesMenuOpen" :recent="recentFiles" :recording="screenRecording" :uploading="filesImporting" :upload-error="filesImportError" @browse="browseFiles" @upload="uploadFromMac" @choose="stageFilesReference" @screenshot="takeScreenshot" @record="toggleScreenRecording" />

          <!-- Text mode -->
          <ComposerInput
            v-if="!isRecording"
            ref="inputRef"
            :model-value="draft"
            :placeholder="placeholder"
            :active-descendant="useCases.open.value && useCases.strip.active >= 0 ? `usecase-option-${ useCases.strip.active }` : undefined"
            @update:modelValue="draft = $event"
            @send="onSend"
            @keydown="onKeydown"
          />

          <!-- Voice mode -->
          <ComposerVoicePanel
            v-else
            :started-at="recStartedAt"
            :level="recLevel"
            :speaking="recSpeaking"
            :ptt="recPtt"
            :finishing="recFinishing"
            @stop="stopVoice(true)"
          />

          <div class="composer-tools" :class="{ 'remote-enabled': showEnvironmentPicker }">
            <HeartbeatControl />
            <ComposerMic :live="isRecording" @toggle="toggleVoice" />
            <ComposerSend
              :running="remoteChat.remote.value ? remoteChat.running.value : controller.isRunning.value"
              :can-send="canSendDraft"
              :continuable="canContinueFromSend"
              @send="onSend(draft)"
            />
          </div>

        </div>
        </div>
      </div>

    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue';

import AttachmentTray     from './AttachmentTray.vue';
import CommandPopover     from './CommandPopover.vue';
import ComposerAttach     from './ComposerAttach.vue';
import ComposerInput      from './ComposerInput.vue';
import ComposerMic        from './ComposerMic.vue';
import ComposerSend       from './ComposerSend.vue';
import ComposerVoicePanel from './ComposerVoicePanel.vue';
import { ComposerGlow }    from './ComposerGlow';
import EnvironmentPicker from './EnvironmentPicker.vue';
import MacLinkStatusBanner from './MacLinkStatusBanner.vue';
import FilesAttachMenu, { type FilesReference } from './FilesAttachMenu.vue';
import HeartbeatControl   from './HeartbeatControl.vue';
import QueueStrip         from './QueueStrip.vue';
import ShelfPanel         from './ShelfPanel.vue';
import StatusRollup       from './StatusRollup.vue';
import ThreadStatusLine   from './ThreadStatusLine.vue';
import type { StatusRollupItem } from './StatusRollupQueue';

import { FIRST_RUN_STARTER_PROMPT_KEY } from '../../../firstRunStarter';
import { useArtifactMentions } from '../../composables/useArtifactMentions';
import { useCommandPopover } from '../../composables/useCommandPopover';
import { useSelectionLabel } from '../../composables/useSelectionLabel';
import { THREAD_AGENT_ACTIVITY_KEY } from '../../composables/useThreadAgentActivity';
import { useUseCaseSuggestions } from '../../composables/useUseCaseSuggestions';
import { ChatController } from '../../controller/ChatController';
import { LocalStoragePersister } from '../../services/LocalStoragePersister';
import { asThreadId } from '../../types/chat';
import { useChatController } from '../../controller/useChatController';
import { composeReply, replyExcerpt } from '../../messages/replyQuote';
import { ShelfNotes, type ShelfRequest } from '../../messages/shelfNote';
import { defaultSlashCommands, type SlashCommand, type MentionTarget } from '../../models/Command';
import { canContinue } from '../../models/RunState';
import { AttachmentService } from '../../services/AttachmentService';
import { VoiceSessionAdapter } from '../../services/VoiceSessionAdapter';
import { ChatStallTraceClient } from '../../services/ChatStallTraceClient';
import { RemoteChatSession, type RemoteChatTransport, type RemoteDevice, type RemoteModel } from '../../services/RemoteChatSession';
import type { MacLinkRoute } from '../../services/MacLinkPeersClient';
import { RemoteChatDisplayStateKey } from '../../services/RemoteChatDisplayState';
import { PENDING_THREAD_RESTORE } from '../../services/ThreadDbRestore';
import { useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import type { SuggestedUseCase, SuggestedUseCaseType, UseCaseSuggestionResponse } from '@pkg/shared/useCaseSuggestions';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { usePrimaryColor } from '@pkg/composables/usePrimaryColor';
const controller = useChatController();
const remoteDisplayState = inject(RemoteChatDisplayStateKey, null);
// Injected by ChatPage when nested inside a browser tab — lets us open the
// browser directly when the user types a bare URL instead of a chat message.
const navigateUrl = inject<((url: string) => void) | undefined>('chat:navigate-url', undefined);
// Is this chat tab on screen? Undefined (no tab host) counts as active.
const tabActive = inject<Ref<boolean | undefined> | undefined>('chat:is-active', undefined);

function looksLikeUrl(input: string): boolean {
  if (/^https?:\/\//i.test(input)) return true;
  if (/^file:\/\//i.test(input)) return true;
  if (/^localhost(:\d+)?(\/|$)/i.test(input)) return true;
  if (/^127\.0\.0\.1(:\d+)?(\/|$)/.test(input)) return true;
  // Match domain.tld and sub.domain.tld (including www.google.com)
  if (/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)*\.[a-zA-Z]{2,}(\/|$)/.test(input)) return true;
  return false;
}

const draft        = ref('');
const { createTab } = useBrowserTabs();
const activityContext = inject<{ tabId?: string; backendThreadId?: Ref<string | undefined> }>('chat:activity-context', {});
const threadActivity = inject(THREAD_AGENT_ACTIVITY_KEY, null);
const statusThreadId = computed(() => activityContext.backendThreadId?.value);
const statusCheckIns = computed(() => threadActivity?.checkIns.value ?? []);
const remoteTransport: RemoteChatTransport = {
  connect: () => ipcRenderer.invoke('remote-chat:connect'),
  send: frame => ipcRenderer.invoke('remote-chat:send', frame),
  pairedDevices: () => ipcRenderer.invoke('mac-link:peers').catch(() => []),
  listen: receive => {
    const listener = (_event: unknown, frame: Record<string, unknown>) => receive(frame);
    ipcRenderer.on('remote-chat:frame', listener);
    return () => ipcRenderer.removeListener('remote-chat:frame', listener);
  },
  history: (...args) => ipcRenderer.invoke('remote-chat:history', ...args) as ReturnType<RemoteChatTransport['history']>,
};
const remoteChat = new RemoteChatSession(controller, remoteTransport, text => {
  if (draft.value.trim() === text) draft.value = '';
}, () => tabActive?.value !== false, inject(PENDING_THREAD_RESTORE, null));
const statusRunActive = computed(() => remoteChat.remote.value ? remoteChat.running.value : controller.isRunning.value);
// The status line, glow and typing bubble share one rule: this chat's own turn or any working sub-agent.
const isRunActive = computed(() => ComposerGlow.isRunning(statusRunActive.value, threadActivity?.projection.value.agents ?? []));
watch([isRunActive, statusRunActive], ([active, rootTurn]) => threadActivity?.setRunActive(active, rootTurn), { immediate: true, flush: 'sync' });
const isDocumentHidden = ref(false);
// Only a truly hidden window pauses the glow; Sulla visible beside another
// focused app is still being watched, so the halo keeps breathing.
function updateDocumentVisibility(): void {
  isDocumentHidden.value = document.visibilityState === 'hidden';
}

// ─── Breathing glow (approved Capsule mockup) ───────────────────────
// Driven only by events the app already emits: ChatController's run state and
// transcript events, plus the thread's sub-agent check-ins from ChatPage.
const { primaryColor } = usePrimaryColor();
const traceClient = new ChatStallTraceClient(ipcRenderer);
const glow = new ComposerGlow(undefined, transition => {
  const lastUser = [...controller.messages.value].reverse().find(message => message.kind === 'user');
  traceClient.record({
    threadId: controller.thread.value.backendThreadId ?? controller.thread.value.id,
    ...(lastUser ? { clientRunId: String(lastUser.id) } : {}),
    phase: transition.transition === 'entered' ? 'stall_enter' : 'stall_clear',
    indicator: transition.indicator,
    transition: transition.transition,
    source: transition.source,
    activitySource: transition.activitySource,
    quietMs: transition.quietMs,
    lastActivityAt: transition.lastActivityAt,
    at: transition.at,
  });
});
const glowColor = computed(() => ComposerGlow.resolveColor(primaryColor.value, 'var(--accent)'));
// Approved mockup: one breath every 4.4s while Sulla works; 7.6s while only its agents work.
// The animation itself lives in the scoped CSS below: scoped @keyframes are renamed per
// component, so an inline `animation:` name would never match them.
const breathDuration = computed(() => ComposerGlow.breathDuration(statusRunActive.value));
const glowClasses = computed(() => ({
  'is-running':      isRunActive.value,
  'document-hidden': isDocumentHidden.value,
  'glow-on':         glow.state.active,
  'glow-stream':     glow.state.streaming,
  'glow-deep':       glow.state.deep,
  'glow-stalled':    glow.state.stalled,
  'glow-hit':        glow.state.pulses.hit,
  'glow-soft':       glow.state.pulses.soft,
  'glow-tick':       glow.state.pulses.tick,
}));
watch(isRunActive, active => glow.setActive(active), { immediate: true });
watch(() => isDocumentHidden.value || tabActive?.value === false, paused => glow.setPaused(paused), { immediate: true });
function onStatusItemObserved(item: StatusRollupItem): void {
  if (item.threadId !== statusThreadId.value) return;
  if (item.role !== 'root') { glow.checkIn(); return; }
  if (item.phase === 'start' && item.correlationId) { glow.toolStarted(item.correlationId); return; }
  if (item.phase === 'result' && item.correlationId) { glow.toolFinished(item.correlationId); return; }
  glow.action();
}

watch(() => [statusThreadId.value, statusCheckIns.value] as const, ([threadId, items], previous) => {
  if (!previous) return;
  const [previousThreadId, previousItems] = previous;
  if (threadId !== previousThreadId) return;
  for (const item of items) {
    if (!item.updateOnly && !previousItems.some(previousItem => previousItem.key === item.key)) onStatusItemObserved(item);
  }
}, { immediate: true, flush: 'sync' });
const streamedTextLengths = new Map<string, number>();
const glowSubscriptions = [
  controller.on('runStateChanged', ({ from, to }) => {
    if (to.phase === 'streaming') glow.setStreaming(true);
    else if (from.phase === 'streaming') glow.setStreaming(false);
  }),
  controller.on('messageAppended', ({ message }) => {
    if (message.kind !== 'streaming') return;
    const id = String(message.id);
    streamedTextLengths.clear();
    streamedTextLengths.set(id, message.text.length);
    glow.streamed();
  }),
  controller.on('messageUpdated', ({ messageId, patch }) => {
    const hasTextPatch = 'text' in patch && typeof patch.text === 'string';
    if (patch.kind !== 'streaming' && !hasTextPatch) return;
    const messages = controller.messages.value;
    let message: (typeof messages)[number] | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].id === messageId) {
        message = messages[i];
        break;
      }
    }
    const id = String(messageId);
    if (patch.kind === 'streaming') {
      const text = message && 'text' in message && typeof message.text === 'string' ? message.text : undefined;
      if (text !== undefined) streamedTextLengths.set(id, text.length);
      glow.streamed();
      return;
    }
    if ((message?.kind !== 'streaming' && message?.kind !== 'sulla') || !hasTextPatch || typeof patch.text !== 'string') return;
    const previousLength = streamedTextLengths.get(id);
    if (previousLength !== undefined && patch.text.length > previousLength) glow.streamed();
    streamedTextLengths.set(id, patch.text.length);
  }),
];
const modelKey = (model: RemoteModel) => JSON.stringify([model.providerId, model.modelId]);
const remoteModelKey = computed(() => remoteChat.model.value ? modelKey(remoteChat.model.value) : '');
const remoteDevices = remoteChat.pickerDevices;
type MacLinkUiDevice = RemoteDevice & {
  online: boolean;
  route?: MacLinkRoute;
  lastSeenAt?: string | number;
  rttMs?: number;
  source?: 'mac-link' | 'cloud';
  linkState?: 'reconnecting' | 'catching-up' | 'caught-up' | 'asleep';
  catchUpMessages?: number;
  catchUpToolCards?: number;
};
const activeMacLinkDevice = computed(() => {
  const deviceId = remoteChat.bound.value?.deviceId ?? remoteChat.selected.value?.id;
  return remoteDevices.value.find(device => device.id === deviceId) as MacLinkUiDevice | undefined;
});
const selectedMacOffline = computed(() => {
  const device = activeMacLinkDevice.value;
  return Boolean(device && (!device.online || device.route === 'offline'));
});
const remoteDisplayDevice = computed(() => {
  const device = activeMacLinkDevice.value;
  if (!remoteChat.bound.value || !device || (device.source !== 'mac-link' && device.route === undefined)) return null;
  const route: MacLinkRoute | 'reconnecting' = device.linkState === 'reconnecting'
    ? 'reconnecting'
    : device.route ?? (device.online ? 'cloud' : 'offline');
  return { name: device.name, route, rttMs: device.rttMs };
});
watch(remoteDisplayDevice, device => {
  remoteDisplayState?.update(device);
}, { immediate: true, flush: 'sync' });
const macLinkBannerState = computed<MacLinkUiDevice['linkState'] | 'fallback' | 'offline' | undefined>(() => {
  const device = activeMacLinkDevice.value;
  if (!device || (device.source === undefined && device.route === undefined)) return undefined;
  if (device.linkState) return device.linkState;
  if (device.route === 'cloud' || (!device.route && device.source === 'cloud')) return 'fallback';
  if (!device.online || device.route === 'offline') return 'offline';
  return undefined;
});
function lastSeenLabel(value?: string | number): string | undefined {
  if (value === undefined) return undefined;
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const units: [number, Intl.RelativeTimeFormatUnit][] = [[86_400, 'day'], [3_600, 'hour'], [60, 'minute']];
  const [divisor, unit] = units.find(([size]) => seconds >= size) ?? [60, 'minute'];
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(-Math.floor(seconds / divisor), unit);
}
const showEnvironmentPicker = computed(() => remoteDevices.value.length > 0 || remoteChat.remote.value);
const remoteSelected = computed<RemoteDevice | undefined>(() => {
  const id = remoteChat.bound.value?.deviceId ?? remoteChat.selected.value?.id;
  if (!id) return undefined;
  return remoteDevices.value.find(device => device.id === id) ?? { id, name: 'Device', models: [] };
});
const remoteWarning = computed(() => {
  if (!remoteChat.remote.value) return '';
  if (!remoteChat.chosen.value) return `${ remoteSelected.value?.name ?? 'Device' } is unavailable. Your draft stays here.`;
  if (!remoteChat.model.value || !remoteChat.models.value.some(model => modelKey(model) === remoteModelKey.value)) {
    return 'Choose a model available on this device.';
  }
  return '';
});
function onRemoteModel(event: Event): void {
  const key = (event.target as HTMLSelectElement).value;
  remoteChat.model.value = remoteChat.models.value.find(model => modelKey(model) === key);
  remoteChat.note.value = '';
}
async function openDiscoveredThread(canonicalId: string): Promise<void> {
  const discovery = controller.remoteDiscoveries.value.find(item => item.binding.threadId === canonicalId);
  if (!discovery) return;
  const persister = new LocalStoragePersister();
  const existing = persister.list().find(state => state.thread.remote?.threadId === canonicalId
    && state.thread.remote.accountId === discovery.binding.accountId
    && state.thread.remote.workspaceId === discovery.binding.workspaceId);
  const id = existing?.thread.id ?? asThreadId(`t_view_${canonicalId}`);
  let state = existing ?? await persister.loadAsync(id).catch(() => undefined);
  if (state === undefined) return; // A DB error is not a cache miss.
  if (!controller.remoteDiscoveries.value.some(item => item.binding.threadId === canonicalId
      && item.binding.accountId === discovery.binding.accountId && item.binding.workspaceId === discovery.binding.workspaceId)) return;
  if (!state) {
    const blank = new ChatController();
    try {
      state = blank.serialize();
      state.thread = { ...state.thread, id, title: `Remote chat · ${ discovery.binding.name }`,
        updatedAt: discovery.updatedAt, remote: discovery.binding };
      persister.save(state);
    } finally { blank.dispose() }
  } else if (!state.thread.remote || state.thread.remote.accountId !== discovery.binding.accountId
      || state.thread.remote.workspaceId !== discovery.binding.workspaceId
      || state.thread.remote.threadId !== canonicalId || state.thread.remote.deviceId !== discovery.binding.deviceId) {
    return;
  }
  const tab = createTab('about:blank', { mode: 'chat', title: state.thread.title });
  persister.setTabThread(tab.id, id);
  window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: tab.id } }));
}

function chooseEnvironment(device?: RemoteDevice): void {
  const bound = remoteChat.bound.value;
  if ((bound?.deviceId ?? remoteChat.selected.value?.id) === device?.id) return;
  if (bound || controller.messages.value.length || controller.isRunning.value) {
    const tab = createTab('about:blank', { mode: 'chat' });
    // Only hand off the environment identity. Never put a draft or a model choice on an auto-send path.
    if (device) sessionStorage.setItem(`remote-chat-environment:${ tab.id }`, JSON.stringify({ id: device.id, name: device.name }));
    window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: tab.id } }));
    return;
  }
  remoteChat.select(device);
  if (device) {
    remoteChat.model.value = device.models.find(model =>
      model.providerId === controller.thread.value.providerId && model.modelId === controller.model.value.id);
  }
  nextTick(() => inputRef.value?.focus());
}
// Excerpt the next message replies to; empty when not replying.
const replyTo = ref('');
const inputRef     = ref<InstanceType<typeof ComposerInput> | null>(null);
const wrapEl       = ref<HTMLElement | null>(null);
const filesMenuOpen = ref(false);
const recentFiles = ref<FilesReference[]>([]);
const screenRecording = ref(false);
function onScreenRecordingState(_event:unknown, state:{ recording?:boolean }):void {
  screenRecording.value = state?.recording === true;
}
const filesImporting = ref(false);
const filesImportError = ref('');

// ─── Placeholder ────────────────────────────────────────────────────
const placeholder = computed(() => {
  if (remoteChat.remote.value) return `Message Sulla on ${ remoteSelected.value?.name ?? 'this device' }…`;
  return statusRunActive.value
    ? 'send while Sulla is working — queued'
    : 'Ask Sulla anything…';
});

const canSendDraft = computed(() => !filesImporting.value && (remoteChat.remote.value
  ? !selectedMacOffline.value && !!draft.value.trim() && !controller.staged.value.length && !useCases.intent.value && !replyTo.value && remoteChat.canSend()
  : (draft.value.trim().length > 0 || controller.staged.value.length > 0 || !!useCases.intent.value)));
// Unsent composer state lives only in this renderer. Hidden-tab release reads this
// bit (via the data-sulla-draft-dirty attribute) so it never closes a tab with typed
// text, staged files, a reply target or a partly filled use-case intent.
const draftDirty = computed(() => draft.value.trim().length > 0
  || controller.staged.value.length > 0
  || !!replyTo.value
  || !!useCases.intent.value);
// The Send button turns into Continue only for a local run paused at its step
// limit with nothing typed; it resumes on click only, never on Enter.
const canContinueFromSend = computed(() => !remoteChat.remote.value && canContinue(controller.runState.value));
const { label: selectionLabel, title: selectionTitle } = useSelectionLabel();
const modelInitial = computed(() => selectionLabel.value.trim().charAt(0).toUpperCase() || 'S');

// ─── Voice state bridge ────────────────────────────────────────────
const isRecording  = computed(() => controller.voice.value.phase === 'recording');

// ─── Use-case suggestions (type-ahead strip + one intent chip) ─────
const USE_CASE_TYPE_LABEL: Record<SuggestedUseCaseType, string> = { skill: 'Skill', agent: 'Agent', workflow: 'Workflow', recipe: 'Recipe' };
const modKey = /mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';
const useCases = useUseCaseSuggestions({
  draft,
  blocked:  computed(() => isRecording.value || controller.popover.value.open),
  query:    (text, limit) => ipcRenderer.invoke('use-case-suggest:query', text, { limit }) as Promise<UseCaseSuggestionResponse>,
  isNarrow: () => window.matchMedia?.('(max-width: 640px)').matches ?? false,
});
const intentLabel = computed(() => useCases.intent.value ? useCases.directive.label(useCases.intent.value) : { verb: '', title: '' });
function pickUseCase(item: SuggestedUseCase): void {
  useCases.pick(item);
  inputRef.value?.focus();
}
const recStartedAt = computed(() => controller.voice.value.phase === 'recording' ? controller.voice.value.startedAt : 0);
const recLevel     = computed(() => controller.voice.value.phase === 'recording' ? controller.voice.value.level    : 0);
const recSpeaking  = computed(() => controller.voice.value.phase === 'recording' ? controller.voice.value.speaking : false);
const recPtt       = computed(() => controller.voice.value.phase === 'recording' && !!controller.voice.value.ptt);
const recFinishing = computed(() => controller.voice.value.phase === 'recording' && !!controller.voice.value.finishing);

/** A click anywhere on the message bar that isn't a control puts the cursor in the box. */
function focusFromBar(event: MouseEvent): void {
  if (isRecording.value || (event.target as Element).closest('button, a, input, textarea, select, label, [role="button"], [role="option"], [role="listbox"]')) return;
  event.preventDefault();
  inputRef.value?.focus();
}

// The textarea unmounts while recording; hand focus back when a spoken turn ends
// so the next Space press or typed message works without a click.
watch(isRecording, (recording, was) => {
  if (was && !recording) void nextTick(() => inputRef.value?.focus());
});

// ─── Mention source: artifacts in Library + My Work ───────────────
// The popover used to include hardcoded source files, memory ids, and
// agent names — which leaks engine internals to customers. The only
// thing @-referenceable now is a real artifact the user has installed
// or created locally (routines, skills, functions, recipes, integrations,
// workflows). The composable lazy-loads on first use; `prefetch()` is
// called in onMounted below so the first `@` keystroke already hits a
// warm cache.
const artifactMentions = useArtifactMentions();
const mentionSource = { list: (q: string) => artifactMentions.list(q) };
const taRef = computed(() => inputRef.value?.el ?? null);
useCommandPopover(taRef, mentionSource);

// ─── Slash command actions ─────────────────────────────────────────
// When the user picks a bare slash command from the popover — or types
// one and hits Enter — intercept the send() and run the matching action
// instead of shipping the text downstream.

/** Returns true if the command was handled (and the caller should skip the normal send). */
// /shelve and /resume open a panel above the message box instead of sending text.
const shelfRequest = ref<ShelfRequest | null>(null);

function tryRunSlashAction(cmd: SlashCommand): boolean {
  switch (cmd.action) {
    case 'shelve':
      shelfRequest.value = { mode: 'shelve' };
      return true;
    case 'resume':
      shelfRequest.value = { mode: 'resume' };
      return true;
    case 'clear':
      // ChatController has no reset hook today — emit a window event for
      // ChatPage / ThreadRegistry to pick up. Follow-up agent will wire.
      window.dispatchEvent(new CustomEvent('chat:new-chat', { detail: { reason: 'clear' } }));
      return true;
    case 'new':
      window.dispatchEvent(new CustomEvent('chat:new-chat', { detail: { reason: 'new' } }));
      return true;
    case 'model':
      controller.openModal('model');
      return true;
    case 'tokens':
      controller.openModal('tokens');
      return true;
    case 'help':
      controller.openModal('shortcuts');
      return true;
    case 'voice':
      controller.voiceCommand('toggle');
      return true;
    case 'pin': {
      controller.pinLastReply();
      return true;
    }
    case 'fork': {
      // Fork off the last message; ChatPage listens and opens the snapshot.
      const msgs = controller.messages.value;
      const fromId = msgs.length > 0 ? msgs[msgs.length - 1].id : null;
      window.dispatchEvent(new CustomEvent('chat:fork', { detail: { fromId } }));
      return true;
    }
    // Deliberately unhandled — these need backend / controller methods
    // that don't exist yet. Let them flow through as literal text.
    case 'loop':
    case 'schedule':
    default:
      return false;
  }
}

function choosePopoverItem(idx: number): void {
  const p = controller.popover.value;
  const item = p.items[idx];
  if (!item) return;

  // Slash command + popover is only open when the composer value is a
  // bare slash token — if this is an actionable command, fire it now
  // and skip the text insertion entirely.
  if (p.mode === 'slash' && 'name' in item) {
    const cmd = item as SlashCommand;
    // Only intercept when the whole draft is the slash token the user
    // was completing. "write notes /help" -> still insert as text.
    const currentDraft = draft.value.trim();
    const currentMatchesBare = currentDraft === cmd.name || (p.query === '' ? currentDraft === '/' : currentDraft === `/${ p.query }`);
    if (currentMatchesBare && tryRunSlashAction(cmd)) {
      draft.value = '';
      const ta = taRef.value;
      if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input')); }
      controller.hidePopover();
      return;
    }
  }

  const ta = taRef.value; if (!ta) return;
  const tok = 'name' in item ? (item as SlashCommand).name : (item as MentionTarget).token;
  const re  = p.mode === 'slash' ? /(?:^|\s)(\/\w*)$/ : /(?:^|\s)(@[\w:-]*)$/;
  const value = ta.value;
  const caret = ta.selectionStart ?? value.length;
  const before = value.slice(0, caret);
  const after  = value.slice(caret);
  const replaced = before.replace(re, (m, grabbed) => m.slice(0, m.length - grabbed.length) + tok + ' ');
  ta.value = replaced + after;
  draft.value = ta.value;
  controller.hidePopover();
  ta.focus();
}

// ─── Send ──────────────────────────────────────────────────────────
function onSend(text: string): void {
  // An import is not an attachment until Files returns a durable identity.
  // Holding send here prevents a draft from racing ahead without the file.
  if (filesImporting.value) return;
  // Offline Mac drafts stay local; only an explicit send after reconnection may deliver them.
  if (selectedMacOffline.value) return;
  const trimmed = text.trim();
  if (remoteChat.remote.value) {
    if (controller.staged.value.length || useCases.intent.value || replyTo.value) {
      remoteChat.note.value = 'Remove attachments, replies, and use-case actions before sending to this device.';
      return;
    }
    void remoteChat.sendDraft(trimmed);
    return;
  }

  // Only navigate on the very first message (empty history) — no surrounding words.
  if (navigateUrl && looksLikeUrl(trimmed) && !trimmed.includes(' ') && !controller.staged.value.length && controller.messages.value.length === 0) {
    navigateUrl(trimmed);
    draft.value = '';
    return;
  }

  // "/shelve name", "/shelve delete name", "/resume name" carry an argument.
  const shelf = ShelfNotes.parseShelfCommand(trimmed);
  if (shelf) {
    shelfRequest.value = shelf.kind === 'delete' ? { mode: 'delete', name: shelf.name } : { mode: shelf.kind, name: shelf.name };
    draft.value = '';
    controller.hidePopover();
    return;
  }

  // Intercept bare slash commands even when there's no open popover
  // (e.g. user typed "/help" and hit Enter immediately).
  if (trimmed.startsWith('/')) {
    const rest = trimmed.slice(1);
    if (/^\w+$/.test(rest)) {
      const cmd = defaultSlashCommands.find(c => c.name.toLowerCase() === trimmed.toLowerCase());
      if (cmd && tryRunSlashAction(cmd)) {
        draft.value = '';
        controller.hidePopover();
        return;
      }
    }
  }

  const picked = useCases.intent.value;
  if (!trimmed && controller.staged.value.length === 0 && !picked) return;
  if (picked) {
    controller.send(useCases.directive.compose(picked, trimmed), [...controller.staged.value], {
      useCaseIntent: useCases.directive.metadata(picked),
      ...(useCases.directive.routeAgentId(picked) ? { agentId: useCases.directive.routeAgentId(picked) } : {}),
    });
    useCases.reset();
  } else {
    const body = trimmed || (replyTo.value ? '' : '(attached)');
    controller.send(replyTo.value ? composeReply(replyTo.value, body) : body, [...controller.staged.value]);
  }
  draft.value = '';
  replyTo.value = '';
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  const p = controller.popover.value;
  if (!p.open && e.key === 'Escape' && replyTo.value) {
    e.preventDefault();
    replyTo.value = '';
    return;
  }
  if (!p.open) {
    const el = e.target as HTMLTextAreaElement | null;
    const caretAtEnd = !el || (el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length);
    if (useCases.onKeydown(e, caretAtEnd)) return;
  }
  if (p.open) {
    if (e.key === 'ArrowDown') { e.preventDefault(); controller.movePopoverSelection(1); }
    if (e.key === 'ArrowUp')   { e.preventDefault(); controller.movePopoverSelection(-1); }
    if (e.key === 'Enter')     { e.preventDefault(); choosePopoverItem(p.selected); }
    if (e.key === 'Escape')    { e.preventDefault(); controller.hidePopover(); }
  }
}

// ─── Attachments ──────────────────────────────────────────────────
// Uploads cross the privileged main-process Files importer. The renderer never
// receives source paths or stages the transient File: a returned durable
// fileId/versionId is the only success condition.
async function toggleFilesMenu():Promise<void> {
  filesMenuOpen.value = !filesMenuOpen.value;
  if (filesMenuOpen.value) recentFiles.value = await ipcRenderer.invoke('files-ui:recent-references', 5).catch(() => []);
}

type FilesPickerResult = FilesReference[] | { references:FilesReference[]; error?:string };

function stagePickerResult(result:FilesPickerResult):void {
  const imported = Array.isArray(result) ? result : result.references;
  if (!Array.isArray(imported)) throw new Error('Files did not return file references.');
  stageFilesReferences(imported);
  if (!Array.isArray(result) && result.error) {
    filesImportError.value = result.error;
    filesMenuOpen.value = true;
  }
}

async function browseFiles():Promise<void> {
  if (filesImporting.value) return;
  filesImportError.value = '';
  filesImporting.value = true;
  try {
    stagePickerResult(await ipcRenderer.invoke('files-ui:pick-reference') as FilesPickerResult);
  } catch (error) {
    filesImportError.value = error instanceof Error ? error.message : 'Could not attach this Files item.';
    filesMenuOpen.value = true;
  } finally {
    filesImporting.value = false;
  }
}

async function uploadFromMac():Promise<void> {
  if (filesImporting.value) return;
  filesImportError.value = '';
  filesImporting.value = true;
  try {
    // The authenticated main-process importer returns [] on picker cancellation.
    // A later-file failure can include already committed references alongside a
    // recoverable error, so chat never loses track of a successful Files import.
    stagePickerResult(await ipcRenderer.invoke('files-ui:pick-upload-references') as FilesPickerResult);
  } catch (error) {
    filesImportError.value = error instanceof Error ? error.message : 'Could not import this file into Files.';
    filesMenuOpen.value = true;
  } finally {
    filesImporting.value = false;
  }
}

function stageFilesReference(file:FilesReference):void {
  try {
    stageFilesReferences([file]);
  } catch (error) {
    filesImportError.value = error instanceof Error ? error.message : 'Could not attach this Files item.';
    filesMenuOpen.value = true;
  }
}

function stageFilesReferences(files:FilesReference[]):void {
  // Validate the entire response before mutating staging. A malformed item
  // cannot leave a partial selection that looks like a successful import.
  const attachments = files.map(file => AttachmentService.fromFilesReference(file));
  attachments.forEach(attachment => controller.stageAttachment(attachment));
  if (attachments.length) filesMenuOpen.value = false;
}

async function takeScreenshot():Promise<void> {
  if (filesImporting.value) return;
  filesImportError.value = '';
  filesImporting.value = true;
  try {
    const capture = await ipcRenderer.invoke('files-ui:capture-screenshot', 'area') as { reference:FilesReference };
    stageFilesReference(capture.reference);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not attach the screenshot.';
    if (!message.includes('Screenshot cancelled')) {
      filesImportError.value = message;
      filesMenuOpen.value = true;
    }
  } finally {
    filesImporting.value = false;
  }
}

async function toggleScreenRecording():Promise<void> {
  const result = await ipcRenderer.invoke('files-ui:toggle-recording', { mic: true, camera: false }) as { recording:boolean; capture?:{ fileId?:string } };
  screenRecording.value = result.recording;
  if (result.capture?.fileId) {
    const recent = await ipcRenderer.invoke('files-ui:recent-references', 20) as FilesReference[];
    const ref = recent.find(file => file.fileId === result.capture?.fileId);
    if (ref) stageFilesReference(ref);
  }
}

// ─── Voice ─────────────────────────────────────────────────────────
// Real voice — mic + whisper + TTS via VoiceSessionAdapter. It also takes
// commands (⌘/ toggle, hold-Space PTT) from this tab's controller bus.
const voiceAdapter = new VoiceSessionAdapter(controller, {
  onError: (msg) => {
    // Surface through a transient error bubble so it doesn't get lost.
    console.warn('[Composer] voice error:', msg);
  },
  isActive: () => tabActive?.value !== false,
});

// Switching away from a tab cuts its voice — only the conversation on screen talks.
watch(() => tabActive?.value, (active) => {
  if (active === false) voiceAdapter.handleDeactivated();
});

function toggleVoice(): void {
  if (remoteChat.remote.value) return;
  void voiceAdapter.toggle();
}

function stopVoice(commit: boolean): void {
  void voiceAdapter.stop(commit);
}

// Hidden mounted tabs keep only the existing identity check; never refresh the remote chat session from a hidden tab.
const refreshRemote = () => { if (tabActive?.value !== false) void remoteChat.refresh(); else void ipcRenderer.invoke('remote-chat:check-identity').catch(() => undefined) };
const resumeRemote = () => { if (tabActive?.value !== false) void remoteChat.refresh(true) };
let remoteRefreshTimer: ReturnType<typeof setInterval>;
watch(() => tabActive?.value, resumeRemote);
onBeforeUnmount(() => {
  glowSubscriptions.forEach(unsubscribe => unsubscribe());
  glow.dispose();
  remoteDisplayState?.update(null);
  remoteChat.dispose();
  controller.openRemoteDiscovery = undefined;
  clearInterval(remoteRefreshTimer);
  document.removeEventListener('visibilitychange', updateDocumentVisibility);
  window.removeEventListener('online', resumeRemote);
  window.removeEventListener('focus', resumeRemote);
  voiceAdapter.dispose();
  window.removeEventListener('chat:reply', onReplyFromTurn as EventListener);
  window.removeEventListener('chat:draft', onDraftFromCard as EventListener);
  window.removeEventListener('chat:attach-files', onAttachShortcut as EventListener);
  ipcRenderer.removeListener('capture-studio:recording-state', onScreenRecordingState);
});

function onAttachShortcut():void { browseFiles().catch(() => undefined) }

// ─── Reply to a part of a Sulla message ──────────────────────────
// A Reply on a Sulla turn (whole message or one block) sets a cancelable
// "Replying to" chip; the excerpt is sent as a quote ahead of the user's
// words. Every open chat hears the event, so only the matching thread acts.
function onReplyFromTurn(ev: Event): void {
  const detail = (ev as CustomEvent<{ threadId?: string; excerpt?: string }>).detail;
  if (!detail?.excerpt || detail.threadId !== controller.thread.value.id) return;
  replyTo.value = replyExcerpt(detail.excerpt);
  setTimeout(() => {
    const ta = taRef.value;
    if (!ta) return;
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  }, 0);
}
// ─── Drafted next step from a result card ────────────────────────
// Puts the text in the message box (after anything already typed) for the
// user to edit and send. Nothing is sent from here.
function onDraftFromCard(ev: Event): void {
  const detail = (ev as CustomEvent<{ threadId?: string; text?: string }>).detail;
  if (!detail?.text?.trim() || detail.threadId !== controller.thread.value.id) return;
  draft.value = draft.value.trim() ? `${ draft.value.trimEnd() }\n\n${ detail.text }` : detail.text;
  setTimeout(() => {
    const ta = taRef.value;
    if (!ta) return;
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  }, 0);
}
// ─── First-run starter automation ────────────────────────────────
// The first-run wizard saves the automation the user picked. Prefill it
// once so their first press of Enter starts real work. The key is cleared
// before prefilling so it can never reappear in another composer.
async function prefillFirstRunStarter(): Promise<void> {
  try {
    const prompt = await SullaSettingsModel.get(FIRST_RUN_STARTER_PROMPT_KEY, '');
    if (typeof prompt !== 'string' || !prompt.trim() || draft.value) return;
    await SullaSettingsModel.set(FIRST_RUN_STARTER_PROMPT_KEY, '', 'string');
    draft.value = prompt;
    setTimeout(() => {
      const ta = taRef.value;
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    }, 0);
  } catch (err) {
    console.warn('[Composer] First-run starter prefill skipped:', err);
  }
}

onMounted(() => {
  updateDocumentVisibility();
  document.addEventListener('visibilitychange', updateDocumentVisibility);
  remoteChat.mount();
  controller.openRemoteDiscovery = id => { void openDiscoveredThread(id) };
  if (activityContext.tabId) {
    const key = `remote-chat-environment:${ activityContext.tabId }`;
    const handoff = sessionStorage.getItem(key);
    if (handoff) {
      sessionStorage.removeItem(key);
      try { remoteChat.select({ ...JSON.parse(handoff), models: [] }) } catch { /* Ignore a malformed local handoff. */ }
    }
  }
  refreshRemote();
  remoteRefreshTimer = setInterval(refreshRemote, 12000);
  window.addEventListener('online', resumeRemote);
  window.addEventListener('focus', resumeRemote);
  ipcRenderer.on('capture-studio:recording-state', onScreenRecordingState);
  window.addEventListener('chat:reply', onReplyFromTurn as EventListener);
  window.addEventListener('chat:draft', onDraftFromCard as EventListener);
  window.addEventListener('chat:attach-files', onAttachShortcut as EventListener);
  prefillFirstRunStarter().catch(() => { /* logged inside */ });
  // Warm the artifact mention cache so the first `@` keystroke has data.
  artifactMentions.prefetch();
});

defineExpose({ wrapEl, focus: () => inputRef.value?.focus() });
</script>

<style scoped>
.composer-wrap {
  position: absolute; bottom: 0; left: 0; right: 0; z-index: 15;
  /* Reserve the halo’s 63px bottom spread inside ChatPage’s clipping column. */
  box-sizing: border-box; padding: 0 20px 63px;
  container-name: composer-wrap; container-type: inline-size;
}
.composer-inner { position: relative; width: 100%; max-width: 760px; min-width: 0; margin: 0 auto; }
.chat-root.artifact-open .composer-wrap { left: 0; right: 0; }
.chat-root.artifact-open .composer-inner { max-width: 760px; }
.composer-up-row { display: flex; align-items: flex-end; gap: 12px; min-width: 0; margin-bottom: 10px; padding: 0 10px; }
.composer-pinned-status { min-width: 0; margin-bottom: 8px; }
.composer-pinned-status:empty { display: none; }
.dock-status { display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; max-width: 470px; }
.dock-rollup { flex: 1 1 auto; min-width: 0; overflow: hidden; }
.dock-status :deep(.status-rollup) { min-width: 0; }
.dock-status :deep(.status-rollup__line) { max-width: 100%; overflow: hidden; }
.dock-status :deep(.ta) { border-bottom: 0; }
.dock-status :deep(.ta-row), .dock-status :deep(.ta-row-working), .dock-status :deep(.ta-row-you), .dock-status :deep(.ta-row-stalled) { border-radius: 99px; background: transparent; }
.dock-status :deep(.ta-line) { min-height: 34px; height: 34px; padding: 0 14px; border-radius: 99px; background: var(--bg-surface); box-shadow: var(--elev-rest, var(--shadow-sm)); }
.dock-status :deep(.ta-line:hover:not(:disabled)) { background: var(--bg-surface-hover, var(--bg-surface)); }
.composer-agent-picker { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex: 0 1 auto; min-width: 0; max-width: 58%; margin-left: auto; }
.composer-agent-picker .model-btn {
  display: inline-flex; align-items: center; gap: 8px; flex: 0 1 auto; min-width: 0; max-width: 190px; height: 34px;
  padding: 0 14px 0 6px; border: 0; border-radius: 99px; color: var(--text-secondary); background: var(--bg-surface);
  box-shadow: var(--elev-rest, var(--shadow-sm)); font: 500 12.5px var(--font-body); cursor: pointer;
}
.composer-agent-picker .model-btn:hover { background: color-mix(in srgb, var(--accent) 10%, var(--bg-surface)); }
.composer-agent-picker .remote-model { padding: 0 10px; }
.model-avatar { display: grid; place-items: center; width: 22px; height: 22px; flex: 0 0 22px; border-radius: 50%; color: var(--primary-color-text-override, var(--accent)); background: color-mix(in srgb, var(--accent) 16%, var(--bg-surface)); font-size: 11px; font-weight: 600; }
.model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.model-caret { color: var(--text-muted); font-size: 9px; }
.composer-agent-picker :deep(.environment-pill) { height: 34px; box-shadow: var(--elev-rest, var(--shadow-sm)); }
.composer-card { position: relative; display: block; min-width: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none; backdrop-filter: none; }
.composer-top { display: flex; flex-direction: column; gap: 8px; min-width: 0; margin: 0 10px 10px; }
.remote-chat-status { min-width: 0; padding: 4px 8px; border-radius: 10px; color: var(--text-secondary); background: color-mix(in srgb, var(--bg-surface) 88%, transparent); font-size: 12px; }
.remote-chat-dot { display: inline-block; width: 6px; height: 6px; border-radius: 50%; background: var(--text-muted); }
.remote-chat-dot.live { background: var(--status-success, var(--accent)); }
.composer-capsule { position: relative; isolation: isolate; min-width: 0; }
/* Breathing glow: pre-painted layers; only opacity and transform change (ComposerGlow.ts drives the classes). */
.composer-capsule {
  --glow-level-o: .72; --glow-o: .72; --glow-c: var(--primary-color-override, var(--accent));
  --glow-ease: cubic-bezier(.22, 1, .36, 1); --glow-ease-in: cubic-bezier(.16, 1, .3, 1);
}
.composer-capsule[data-glow-level="1"] { --glow-level-o: .76; }
.composer-capsule[data-glow-level="2"] { --glow-level-o: .80; }
.composer-capsule[data-glow-level="3"] { --glow-level-o: .84; }
.composer-capsule.glow-on { --glow-o: max(.72, var(--glow-level-o)); } .composer-capsule.glow-stream { --glow-o: max(var(--glow-o), .76); }
.composer-capsule.glow-deep { --glow-o: max(var(--glow-o), .72); }
.composer-halo {
  position: absolute; z-index: -1; inset: -45px -45px -63px; --glow-scale-x: 1.03; transform-origin: center bottom; pointer-events: none;
  background: radial-gradient(closest-side, color-mix(in srgb, var(--glow-c) 76%, transparent), color-mix(in srgb, var(--glow-c) 36%, transparent) 55%, transparent);
  opacity: 0; transform: none; transition: opacity 300ms var(--glow-ease), transform 300ms var(--glow-ease); will-change: opacity, transform;
}
/* ChatPage clips its column; keep the halo inside the wrapper's 20px side padding on narrower panes.
   The container width is the wrap's content box. A 760px capsule centred in it gets
   (content + 40 - 760) / 2 px per side, and the wide halo overhangs 45px + 1.5% of 850px ≈ 58px,
   so it needs a content box of at least 836px; 880px leaves margin. Below that the halo spreads
   exactly the 20px padding with no extra x-scale. */
@container composer-wrap (max-width: 880px) {
  .composer-halo { left: -20px; right: -20px; --glow-scale-x: 1; }
}
@container composer-wrap (max-width: 680px) {
  .composer-halo { left: -10px; right: -10px; --glow-scale-x: 1; }
}
.composer-halo--stalled { --glow-c: var(--status-warning); }
.composer-capsule.glow-on .composer-halo--breathing {
  opacity: var(--glow-o);
  transition-duration: 300ms;
}
.composer-capsule.glow-on .composer-halo:not(.composer-halo--stalled):not(.composer-halo--breathing) { opacity: 0; transition-duration: 300ms; }
.composer-capsule.glow-on .composer-halo--stalled { opacity: 0; }
.composer-capsule.glow-soft .composer-halo:not(.composer-halo--stalled):not(.composer-halo--breathing) { opacity: .72; transition-duration: 280ms; }
.composer-capsule.glow-tick .composer-halo:not(.composer-halo--stalled):not(.composer-halo--breathing) { opacity: .88; transition-duration: 110ms; }
.composer-capsule.glow-hit .composer-halo:not(.composer-halo--stalled):not(.composer-halo--breathing) {
  opacity: 1; transform: scale(var(--glow-scale-x), 1.2); transition-duration: 200ms; transition-timing-function: var(--glow-ease-in);
}
.composer-capsule.glow-stalled .composer-halo:not(.composer-halo--breathing) { opacity: 0; }
.composer-capsule.glow-stalled .composer-halo--breathing { --glow-c: var(--status-warning); --glow-o: .55; }
.composer-capsule.glow-stalled .composer-halo--stalled { opacity: .55; transition-duration: 1600ms; }
.composer-capsule.document-hidden .composer-halo { visibility: hidden; transition: none; animation-play-state: paused; }
/* Must stay in the same scoped block as the @keyframes so the compiler renames both together. */
.composer-capsule .composer-halo--breathing.is-breathing {
  animation: composer-glow-breathe var(--glow-breath-duration, 2.2s) ease-in-out infinite alternate;
}
@keyframes composer-glow-breathe {
  from { opacity: var(--glow-o); transform: scale(var(--glow-scale-x), .9); }
  to { opacity: min(.95, calc(var(--glow-o) + .22)); transform: scale(var(--glow-scale-x), 1.2); }
}
.composer {
  position: relative; z-index: 1; display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; min-width: 0;
  min-height: 64px; height: auto; padding: 0 10px; border: 0; border-radius: 32px; background: var(--bg-surface);
  box-shadow: var(--elev-raised); transition: box-shadow .18s ease;
}
:global(.dark) .composer { box-shadow: var(--elev-raised), inset 0 0 0 1px var(--border-default); }
.composer.recording .glyph, .glyph { display: none; }
.composer-tools { display: flex; align-items: center; gap: 2px; flex: 0 0 auto; width: auto; min-width: 0; min-height: 0; padding: 0; border: 0; }
.hidden-file-input { display: none; }
.composer-wrap :deep(button:focus-visible), .composer-wrap :deep(select:focus-visible) { outline: 2px solid var(--accent); outline-offset: 3px; }
.composer-top .usecase-strip { margin: 0; }
.reply-chip { margin: 0; }

@media (max-width: 680px) {
  .composer-wrap { padding-right: 10px; padding-left: 10px; }
  .composer-agent-picker { gap: 6px; }
  .composer-agent-picker .model-btn { padding-right: 8px; }
  .model-name, .model-caret { display: none; }
  .composer-agent-picker :deep(.environment-pill span:first-of-type) { display: none; }
}
/* Phone (approved mockup): the round pill buttons shrink from 44px to 38px. */
@media (max-width: 759.98px) {
  .composer-pill :deep(.attach-btn), .composer-pill :deep(.heartbeat-heart),
  .composer-pill :deep(.mic-btn), .composer-pill :deep(.composer-send) {
    width: 38px; height: 38px; flex-basis: 38px;
  }
}
@media (max-width: 540px) {
  .composer-up-row { gap: 8px; }
  .composer-agent-picker { max-width: 46%; gap: 4px; }
  .composer-agent-picker button.model-btn { width: 34px; justify-content: center; padding: 0 6px; }
  .composer-agent-picker select.remote-model { width: min(120px, calc(100% - 38px)); min-width: 84px; padding: 0 4px; font-size: 11px; }
  .composer-agent-picker :deep(.environment-pill) { width: 34px; justify-content: center; padding: 0; }
  .composer-agent-picker :deep(.environment-pill span:last-child) { display: none; }
  .composer { gap: 2px; padding: 0 6px; }
  .composer-top { margin: 0 4px 8px; }
  .composer-top .usecase-strip { max-width: 100%; overflow: hidden; }
}
@media (prefers-reduced-motion: reduce) {
  /* Steady glow at the activity level: no pulses, no scale. */
  .composer-capsule .composer-halo { transform: none !important; animation: none !important; transition: opacity 300ms linear !important; }
  .composer-capsule.glow-on:not(.glow-stalled) .composer-halo--breathing { opacity: var(--glow-o) !important; }
  .composer-capsule.glow-on.glow-stalled .composer-halo--breathing { opacity: .55 !important; }
  .composer-capsule.glow-on:not(.glow-stalled) .composer-halo:not(.composer-halo--stalled):not(.composer-halo--breathing) { opacity: 0 !important; }
}
@keyframes usecase-strip-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
/* ─── Use-case suggestions (approved mockup: mockups/usecase-suggestions) ─── */
.usecase-strip {
  width: 100%;
  margin: 8px 8px 0;
  border-radius: 12px;
  background: color-mix(in srgb, var(--bg-surface) 96%, transparent);
  box-shadow: inset 0 0 0 1px var(--border-default);
  animation: usecase-strip-in 0.18s cubic-bezier(.22, 1, .36, 1) both;
}
.usecase-strip-hd {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px 4px 14px;
  font-size: 12px; color: var(--text-secondary);
}
.usecase-lbl { font: 500 10.5px/1 var(--font-mono); letter-spacing: .06em; text-transform: uppercase; color: var(--text-muted); }
.usecase-sp { flex: 1; }
.usecase-lat { font: 11px var(--font-mono); color: var(--text-muted); }
.usecase-strip-x, .usecase-chip-x {
  width: 22px; height: 22px; border: 0; border-radius: 6px;
  display: grid; place-items: center;
  background: transparent; color: var(--text-muted); cursor: pointer; font-size: 14px; line-height: 1;
}
.usecase-strip-x:hover, .usecase-chip-x:hover { background: var(--accent-dim); color: var(--text-primary); }
.usecase-list { list-style: none; margin: 0; padding: 2px 8px 8px; }
.usecase-row {
  display: grid; grid-template-columns: 96px minmax(0, 1fr) auto; align-items: center; gap: 10px;
  min-height: 38px; padding: 4px 8px; border-radius: 8px; cursor: pointer;
}
.usecase-row:hover { background: var(--accent-dim); }
.usecase-row[aria-selected="true"] { background: var(--accent-dim); box-shadow: inset 0 0 0 1px var(--accent-border); }
.usecase-type {
  display: inline-flex; align-items: center; height: 22px; padding: 0 8px; border-radius: 7px; width: max-content;
  background: color-mix(in srgb, var(--border-default) 45%, transparent); color: var(--text-secondary);
  font: 500 10.5px/1 var(--font-mono); letter-spacing: .05em; text-transform: uppercase;
}
.usecase-row-main { min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.usecase-row-t { font-weight: 500; font-size: 13.5px; white-space: nowrap; color: var(--text-primary); }
.usecase-row-d { color: var(--text-secondary); font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.usecase-row-why { display: flex; align-items: center; gap: 8px; font: 11px var(--font-mono); color: var(--text-muted); white-space: nowrap; }
.usecase-row-why em { font-style: normal; }
.usecase-row-why kbd {
  font: 500 10.5px/1 var(--font-mono); padding: 3px 5px; border-radius: 5px;
  background: color-mix(in srgb, var(--border-default) 45%, transparent); color: var(--text-secondary);
}
.usecase-intent { display: flex; flex-direction: column; gap: 8px; padding-top: 10px; }
.usecase-chip {
  display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 4px 0 9px; border-radius: 15px;
  width: max-content; max-width: 100%;
  background: var(--accent-dim); box-shadow: inset 0 0 0 1px var(--accent-border);
  color: var(--text-primary); font-size: 12.5px;
  animation: usecase-strip-in 0.24s cubic-bezier(.22, 1, .36, 1) both;
}
.usecase-chip .usecase-type { display: none; }
.usecase-verb { color: var(--primary-color-text-override, var(--accent-hover)); }
.usecase-chip b { font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.usecase-inputs { display: flex; flex-wrap: wrap; gap: 6px; padding-left: 2px; }
.usecase-field {
  display: inline-flex; align-items: center; height: 26px; border-radius: 8px; overflow: hidden;
  box-shadow: inset 0 0 0 1px var(--border-default); background: var(--bg-surface); font-size: 12px;
}
.usecase-field span {
  display: flex; align-items: center; height: 100%; padding: 0 6px 0 8px;
  font: 11px var(--font-mono); color: var(--text-secondary);
  background: color-mix(in srgb, var(--border-default) 30%, transparent);
}
.usecase-field input {
  border: 0 !important; outline: none; background: transparent !important; box-shadow: none !important;
  height: 100%; padding: 0 8px !important; width: 140px; min-width: 64px;
  font-size: 12.5px; color: var(--text-primary) !important;
}
.usecase-field:focus-within { box-shadow: inset 0 0 0 1px var(--accent-border); }
.usecase-field.missing { box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--status-warning) 45%, transparent); }
.usecase-field.missing span { color: var(--status-warning); background: var(--status-warning-soft); }
@media (max-width: 640px) {
  .usecase-row { grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; padding: 6px 8px; }
  .usecase-row .usecase-type { grid-column: 1; grid-row: 1; }
  .usecase-row-main { grid-column: 1 / 3; grid-row: 2; flex-direction: column; align-items: stretch; gap: 0; }
  .usecase-row-why { grid-column: 2; grid-row: 1; justify-self: end; }
  .usecase-row-why em { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .usecase-strip, .usecase-chip { animation: none; }
}
/* "Replying to" chip: which part of Sulla's message the next message answers. */
.reply-chip {
  display: flex; align-items: flex-start; gap: 8px;
  margin: 10px 12px 0; padding: 8px 8px 8px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border-default));
  border-radius: 10px;
  background: color-mix(in srgb, var(--accent) 10%, var(--bg-surface));
  color: var(--text-secondary); font: 13px/1.45 var(--font-body);
}
.reply-chip svg { flex: none; width: 15px; height: 15px; margin-top: 2px; fill: var(--accent); }
.reply-chip-text {
  flex: 1; min-width: 0; overflow: hidden;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; white-space: pre-line;
}
.reply-chip-text b { color: var(--text-primary); font-weight: 600; margin-right: 4px; }
.reply-chip-x {
  flex: none; width: 24px; height: 24px; border: 0; border-radius: 6px; cursor: pointer;
  background: transparent; color: var(--text-muted); font-size: 17px; line-height: 1;
}
.reply-chip-x:hover { color: var(--text-primary); background: color-mix(in srgb, var(--text-primary) 8%, transparent); }
</style>
<style scoped src="../../styles/composer-field.css"></style>

<style scoped>
</style>
