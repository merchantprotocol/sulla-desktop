<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  ChatPage — the top-level container that owns layout and wiring.
  Absolutely nothing here mutates state directly; everything flows
  through the injected ChatController.

  Behavior:
    • Each tab gets its own fresh thread on mount.
    • A PersonaAdapter bridges the existing ChatInterface (persona +
      queue + localStorage) to the controller so user sends flow out
      to the real backend and responses flow back in.
    • The empty-state getting-started view (goals + business onboarding
      cards and quick-action cards) appears when the thread has zero
      messages. The transcript replaces it once a conversation begins.
-->
<template>
  <div
    class="chat-root"
    :class="{ 'history-open': historyOpen, 'chat-drawer-open': drawerState.visible.value && drawerState.mode.value === 'docked' }"
  >
    <Canvas />
    <ChatActionToast :controller="actionToasts" />

    <div
      ref="shellRef"
      class="shell"
      :style="{ '--chat-drawer-width': `${drawerState.width.value}px` }"
    >
      <HistoryRail
        :open="historyOpen"
        :threads="allThreads"
        :active-id="activeThreadId"
        :pinned="pinnedEntries"
        :rehydratable-ids="rehydratableThreadIds"
        @activate="onActivate"
        @jump-to="onJumpTo"
        @archived-click="onArchivedClick"
        @close="controller.toggleHistory()"
      />

      <main ref="mainRef" class="main">
        <!--
          The chat column sits beside one large artifact pane (mockup revision 2).
          The pane follows this chat's backend thread; a brand-new chat has none
          yet, so it stays full width until its first reply creates the thread.
          ChatArtifactPane provides the pane handle to the transcript inside its slot.
        -->
        <ChatArtifactPane
          ref="paneRef"
          :thread-id="paneThreadId"
          :drawer-open="drawerState.visible.value"
        >
          <template #chat>
            <div ref="chatColumnRef" class="chat-column" :class="{ 'chart-gutter': chartInGutter }">
              <!--
                Composer backdrop: bottom fade so transcript
                content scrolling up doesn't fight the composer. Masked on the
                right (left over from the removed Canvas glow; kept so the
                bottom edge looks the same).
              -->
              <div class="composer-backdrop" aria-hidden="true" />
              <ChatHeader
                v-model:reporting-level="reportingLevel"
                :drawer-open="drawerState.visible.value"
                @toggle-drawer="toggleDrawer"
              />
              <SearchBar />

              <EmptyState
                v-if="!hasTranscript"
                :pills="startPagePills"
                @pick="onStartPagePillPick"
              />
              <Transcript v-else :reporting-level="reportingLevel">
                <!-- The worker chart lives inside the transcript's scroll area, sticky on the right. -->
                <template v-if="chartRoot" #aside>
                  <WorkerChart
                    :root="chartRoot"
                    :chat-column-width="chatColumnWidth"
                    :snippet-tick="snippetTick"
                    :action-blips="actionBlips"
                    :now="activityNow"
                    @open-agent="openChartAgent"
                    @open-browser="openChartBrowser"
                  />
                </template>
              </Transcript>
              <Composer v-if="!props.supportSendBlocked" />
            </div>
          </template>
        </ChatArtifactPane>
      </main>

      <SideDock
        v-if="drawerState.visible.value"
        :selected-tab="drawerState.tab.value"
        :mode="drawerState.mode.value"
        :width="drawerState.width.value"
        :artifacts="controller.artifacts.value.list"
        @update:tab="selectDrawerTab"
        @resize="resizeDrawer"
        @close="closeDrawer"
        @open-artifact="openArtifactInPane"
      >
        <template #files>
          <ChatFilesDrawer
            :open="true"
            embedded
            @close="closeDrawer"
            @open-files="openFiles"
          />
        </template>
      </SideDock>
    </div>
    <QuickSwitcher
      v-if="switcherOpen"
      :threads="allThreads"
      :pinned="pinnedEntries"
      @activate="id => { switcherOpen = false; onActivate(id) }"
      @jump-to="target => { switcherOpen = false; onJumpTo(target) }"
      @close="switcherOpen = false"
    />

    <SubAgentDrawer :target="subAgentTarget" @close="subAgentTarget = null" />

    <ModelSwitcherModal />
    <ShortcutsModal />
    <TokenUsageModal />
    <DropOverlay :active="dragActive" />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, toRef, watch } from 'vue';

import ChatArtifactPane   from './components/artifact/pane/ChatArtifactPane.vue';
import ChatFilesDrawer    from './components/files/ChatFilesDrawer.vue';
import Canvas             from './components/chrome/Canvas.vue';
import ChatHeader         from './components/chrome/ChatHeader.vue';
import DropOverlay        from './components/chrome/DropOverlay.vue';
import ModelSwitcherModal from './components/chrome/ModelSwitcherModal.vue';
import SearchBar          from './components/chrome/SearchBar.vue';
import ShortcutsModal     from './components/chrome/ShortcutsModal.vue';
import TokenUsageModal    from './components/chrome/TokenUsageModal.vue';

import Transcript        from './components/transcript/Transcript.vue';
import Composer          from './components/composer/Composer.vue';
import WorkerChart       from './components/workerChart/WorkerChart.vue';
import HistoryRail       from './components/history/HistoryRail.vue';
import EmptyState        from './components/empty/EmptyState.vue';
import { StartPagePillActionRouter } from './components/empty/StartPagePillActionRouter';
import { StartPagePillResolver, type StartPagePill } from './components/empty/StartPagePillResolver';
import { InitialPromptHandoff } from './services/InitialPromptHandoff';
import SubAgentDrawer    from './components/subagent/SubAgentDrawer.vue';
import SideDock          from './components/sidedock/SideDock.vue';
import QuickSwitcher     from './components/sidedock/QuickSwitcher.vue';
import { TAB_OPEN_TELEMETRY_KEY } from '@pkg/entry/TabOpenTelemetryClient';
import { ChatDecisions } from './composables/useChatDecisions';
import { ChatDecisionScope } from './decisions/ChatDecisionScope';
import { THREAD_AGENT_ACTIVITY_KEY, useThreadAgentActivity } from './composables/useThreadAgentActivity';
import type { ThreadAgentCard } from '@pkg/main/agentsIpc';
import type { SubAgentConversationTarget } from './components/subagent/subAgentConversation';

import { restoreChatFromHistory } from './services/historyRestore';
import { HostedTabRenameBridge } from './services/HostedTabRenameBridge';
import { RemoteChatDisplayState, RemoteChatDisplayStateKey } from './services/RemoteChatDisplayState';
import { CHAT_PANE_LOCAL_ARTIFACTS_KEY, ChatPaneLocalArtifactBridge } from './services/pane/ChatPaneLocalArtifactBridge';
import { createInlineBrowserSessionStore, INLINE_BROWSER_SESSION_STORE_KEY } from './services/browser/InlineBrowserSessionStore';
import { CHAT_ACTION_TOAST_KEY, ChatActionToastController } from './services/browser/ChatActionToastController';
import { INLINE_BROWSER_PANE_ACTION_KEY, InlineBrowserPaneAction } from './services/InlineBrowserPaneAction';
import ChatActionToast from './components/ChatActionToast.vue';

import { AgentModelSelectorController } from '@pkg/pages/agent/AgentModelSelectorController';
import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';

import { ChatController }        from './controller/ChatController';
import { ThreadRegistry }        from './controller/ThreadRegistry';
import {
  ChatControllerKey, ThreadRegistryKey, ModelSelectorKey,
} from './controller/useChatController';
import { findModel }             from './services/ModelRegistry';

import { RestoringThreadPersister } from './services/RestoringThreadPersister';
import { PENDING_THREAD_RESTORE, ThreadDbRestore } from './services/ThreadDbRestore';
import { LocalStoragePersister } from './services/LocalStoragePersister';
import { PersonaAdapter }        from './services/PersonaAdapter';
import { CHAT_RUN_STATE_RECONCILER_KEY, ChatRunStateReconciler } from './services/ChatRunStateReconciler';

import { useDragDrop }           from './composables/useDragDrop';
import { useKeyboardShortcuts }  from './composables/useKeyboardShortcuts';
import { usePushToTalk }         from './composables/usePushToTalk';
import { useResizeSync }         from './composables/useResizeSync';

import { ipcRenderer }           from '@pkg/utils/ipcRenderer';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ShelfNotes } from './messages/shelfNote';
import { useBookmarks, type BookmarkRecord } from '@pkg/composables/useBookmarks';
import { openWorkspaceTab, useBrowserTabs }  from '@pkg/composables/useBrowserTabs';
import { supportsDocumentEditor }            from '@pkg/pages/files/editor/editorTypes';
import type { WorkspaceChatPromptMode }      from '@pkg/shared/workspaceTabRequest';

import type { ReportingLevel } from './models/ReportingLevel';
import { TraceDisclosureController } from './components/transcript/traceDisclosure';
import { TRANSCRIPT_SCROLL_MEMORY_KEY, TranscriptScrollMemory } from './components/transcript/TranscriptScrollMemory';
import { ChatFilesDrawerState, TOGGLE_CHAT_FILES_EVENT } from './services/ChatFilesDrawerState';
import { ChatDrawerState, type ChatDrawerTab } from './services/ChatDrawerState';
import type { Artifact } from './models/Artifact';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';
import type { Thread, ThreadState } from './models/Thread';
import { asThreadId, type ThreadId } from './types/chat';

/**
 * Shape returned by `conversation-history:get-recent`. Defined locally
 * because the renderer can't import the main-process model class.
 */
interface HistoryRecord {
  id:             string;
  type:           string;
  title:          string;
  thread_id?:     string;
  tab_id?:        string;
  status:         string;
  created_at:     string;
  last_active_at: string;
  pinned:         boolean;
  archived:       boolean;
  message_count:  number;
}

// ─── Props ────────────────────────────────────────────────────────
const props = defineProps<{
  /** Per-tab scoping key. Threads opened with this tabId are persisted distinctly. */
  tabId?: string;
  /** Optional override model id on first boot. */
  initialModelId?: string;
  /** Agent persona preselected by launch_agent_tab. */
  initialAgentId?: string;
  /**
   * One-time agent selection for a normal chat (the agent editor's Try). Applied only to a
   * brand-new thread, then reported consumed; a later human choice in the chat always wins.
   */
  handoffAgentId?:     string;
  /** One-time prompt handed off when opening a chat tab from a dashboard or prompt bookmark. */
  initialPrompt?:      string;
  /** Delivery mode for `initialPrompt` (`new-chat` sends immediately; `prefill` drafts in composer). */
  initialPromptMode?:  WorkspaceChatPromptMode;
  /** Contract metadata used to acknowledge and hydrate an agent-owned tab. */
  agentTabContractId?: string;
  agentTabThreadId?:   string;
  /** Whether this tab is the currently visible tab. Suppresses keyboard
   *  shortcut handlers on background (visibility:hidden) tabs. */
  isActive?: boolean;
  supportSessionId?: string;
  supportToolNames?: string[];
  supportSendBlocked?: boolean;
  supportLocalChat?: boolean;
}>();

const drawerState = new ChatDrawerState();
const shellRef = ref<HTMLElement | null>(null);
let drawerWidthObserver: ResizeObserver | null = null;
let artifactOpenSequence = 0;

// ─── Emits (to BrowserTab for URL opening) ─────────────────────────
const emit = defineEmits<{
  (e: 'navigate-url', url: string): void;
  (e: 'handoff-agent-consumed'): void;
  (e: 'initial-prompt-consumed'): void;
}>();

// ─── Registry + controller (single-source-of-truth root) ─────────
const persister = new LocalStoragePersister();
// Holds back saves of a tab's thread while it is restored from the database.
const restoringPersister = new RestoringThreadPersister(persister);
const registry  = new ThreadRegistry(restoringPersister);
let cachedHistoryId: ThreadId | null = null;

// Each tab remembers its last active thread. On mount, if a tabId is
// provided and we can rehydrate a stored thread for it, reopen that
// thread. Otherwise (fresh tab, missing state) start a new thread.
function initController(): ChatController {
  if (props.tabId) {
    const storedId = persister.getTabThread(props.tabId);
    if (storedId) {
      const state = persister.load(storedId);
      if (state) {
        // An oversized thread's cache holds only its recent tail. Mark it partial BEFORE any save,
        // so the store never treats this view as the complete thread. Always merge the DB copy too:
        // the main-process recorder can have appended rows while this chat was not mounted.
        const tailOnly = persister.isTailOnlyCache(state);
        const opened = registry.open(tailOnly ? { ...state, partialHistory: true } : state, props.tabId);
        cachedHistoryId = storedId;
        return opened;
      }
      // localStorage miss — but the thread may still live in the durable
      // conversations DB backup. This is the normal case when reopening
      // from the History sidebar: threads scribed by the relay/mobile
      // persistence path (or blobs the cache GC evicted for budget) never
      // land in THIS renderer's localStorage. Mount the tab empty UNDER ITS
      // OWN THREAD ID (never a fresh one: backend sync appends and saves
      // before the DB read returns, and a fresh id re-saved the whole recent
      // history under a second row prefix). ThreadDbRestore holds its saves
      // so placeholder state can't overwrite the stored thread, then merges
      // the DB copy in.
      restoreId = storedId;
    }
  }
  // Only a tab with no saved thread to restore starts brand new.
  startedNewThread = !restoreId;
  return registry.create({ tabId: props.tabId, ...(restoreId ? { threadId: restoreId } : {}) });
}
/** True when initController made a new thread rather than restoring this tab's saved one. */
let startedNewThread = false;

// Set by initController when this tab's thread must be restored from the
// database under its own id (see ThreadDbRestore).
let restoreId: ThreadId | null = null;
/**
 * Merge the restored DB copy into the open chat. The controller keeps the
 * settings a person changed during the read (it records them at the human
 * action), so the selector only follows the merged thread's pin.
 */
function adoptRestoredThread(state: ThreadState, page: { hasMore: boolean; cursor: string | null }): void {
  controller.adoptRestoredState(state, page);
  restoreSelectorFromThread();
}

function restorePendingOutbox(id: ThreadId): void {
  if (controller.thread.value.id !== id) return;
  const outbox = persister.readOutbox(id);
  const unresolvedIds = controller.restoreOutbox(outbox.messageIds, outbox.removedMessageIds, outbox.messages);
  persister.dropUnresolvedOutboxMessages(id, unresolvedIds, outbox.messageVersions ?? {});
}

// Same bounded retry as ThreadDbRestore. A failure keeps the cached tail and the
// tab pointer; each read is limited to the newest page.
async function mergeCanonicalHistoryFromDatabase(id: ThreadId): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const page = await persister.loadPageAsync(id, { preferDatabase: true });
      if (page?.state && controller.thread.value.id === id) {
        controller.mergeCanonicalHistory(page.state.thread.messages, page.page);
      }
      return;
    } catch (e) {
      console.error(`[ChatPage] history page read failed (attempt ${ attempt + 1 }):`, e);
      await new Promise(resolve => setTimeout(resolve, 2_000 * (attempt + 1)));
    }
  }
}

const controller = initController();
const runStateReconciler = new ChatRunStateReconciler(controller, ipcRenderer, props.tabId);
const restore = restoreId
  ? new ThreadDbRestore({
    id:      restoreId,
    chat:    controller,
    holder:  restoringPersister,
    store:   persister,
    adopt:   adoptRestoredThread,
    onMissing: () => void reportMissingRestoredTranscript(restoreId!),
    linkTab: id => { if (props.tabId) persister.setTabThread(props.tabId, id) },
  })
  : null;
const restorePromise: Promise<void> = restore
  ? restore.run().finally(() => restorePendingOutbox(restore.id))
  : Promise.resolve();
let resolveCanonicalMerge: (() => void) | undefined;
const canonicalMergePromise: Promise<void> = cachedHistoryId
  ? new Promise<void>(resolve => { resolveCanonicalMerge = resolve; })
  : Promise.resolve();
const awaitCanonicalRestoreReady = async(): Promise<void> => {
  await Promise.all([restorePromise, canonicalMergePromise]);
};
let unmounted = false;
onBeforeUnmount(() => {
  unmounted = true;
  resolveCanonicalMerge?.();
});
// Closing the tab or quitting mid-restore saves the live state instead of losing it.
const flushRestore = (): void => restore?.flush();
onMounted(() => window.addEventListener('beforeunload', flushRestore));
onMounted(() => {
  if (cachedHistoryId) {
    const id = cachedHistoryId;
    void mergeCanonicalHistoryFromDatabase(id)
      .finally(() => restorePendingOutbox(id))
      .finally(() => resolveCanonicalMerge?.());
  }
});
function reconcileOnForeground(): void {
  if (controller.isRunning.value && controller.runState.value.phase !== 'awaiting_approval' && !controller.remoteRunning.value) {
    void runStateReconciler.checkNow();
  }
}
function reconcileOnVisible(): void {
  if (document.visibilityState === 'visible') reconcileOnForeground();
}
onMounted(() => {
  window.addEventListener('focus', reconcileOnForeground);
  document.addEventListener('visibilitychange', reconcileOnVisible);
  void (async() => {
    // Wait for canonical DB restore/merge before checking backend run state so cached
    // `running` tools aren't prematurely marked interrupted before DB `'ok'` arrives,
    // and cache-miss restores run once `backendThreadId` is populated from the DB.
    await awaitCanonicalRestoreReady();
    if (unmounted) return;
    await runStateReconciler.checkNow();
  })();
});
onBeforeUnmount(() => {
  window.removeEventListener('focus', reconcileOnForeground);
  document.removeEventListener('visibilitychange', reconcileOnVisible);
  runStateReconciler.dispose();
});
if (props.initialAgentId && !controller.thread.value.agentId) {
  controller.selectForChat(controller.model.value, controller.thread.value.providerId ?? null, props.initialAgentId);
}
// Try's handoff selects the agent once, on the brand-new thread only, which then keeps
// agentId itself. A restored thread (remount, reopen, restart) keeps whatever the human
// picked since, including Default or a plain model. The tab drops the handoff either way.
if (props.handoffAgentId) {
  if (startedNewThread && !controller.thread.value.agentId) {
    controller.selectForChat(controller.model.value, controller.thread.value.providerId ?? null, props.handoffAgentId);
  }
  emit('handoff-agent-consumed');
}

// ─── Shared model selector (source of truth for selected model) ───
// AgentModelSelectorController talks to the main-process ModelProviderService
// via IPC — that service owns the DB and broadcasts state
// changes across every open chat (old BrowserTabChat, SidePanelChat,
// and this new ChatPage). Without this, the new chat page had its own hardcoded
// model list and picking one never reached the backend.
const _modelSysReady  = ref(true);
const _modelLoading   = ref(false);
const _modelIsRunning = ref(false);
const _modelName      = ref<string>('');
const _modelMode      = ref<'remote'>('remote');
const modelSelector   = new AgentModelSelectorController({
  systemReady: _modelSysReady,
  loading:     _modelLoading,
  isRunning:   _modelIsRunning,
  modelName:   _modelName,
  modelMode:   _modelMode,
  onSelectForChat: ({ providerId, modelId, effort, agentId, label }) => {
    const known = findModel(modelId);
    const selected = modelId
      ? known ?? { id: modelId, name: label || modelId, tier: 'hosted' as const, ctx: '' }
      : { id: '', name: 'Default', tier: 'hosted' as const, ctx: '' };
    controller.selectForChatByHuman(selected, providerId || null, agentId, effort || null);
  },
});
controller.agentModelOf = agentId => modelSelector.agentOptions.value.find(agent => agent.slug === agentId)?.model;
/** Point the selector at this chat's own saved pin (provider, exact model, agent). */
function restoreSelectorFromThread(): void {
  const { providerId, agentId, effort } = controller.thread.value;
  if (providerId || agentId) modelSelector.restoreForChat(providerId, controller.model.value.id, agentId, effort);
}
// Restore before the mirror below first runs, so it reads the chat's pin instead of
// clearing controller.model; the selector keeps that pin when its settings load later.
restoreSelectorFromThread();
modelSelector.start().catch(error => console.warn('[ChatPage] Failed to initialize model selector:', error));

// Mirror the selector's active model into ChatController.model so the
// status badge, PersonaAdapter payload, and anything else reading
// `controller.model.value.name` stays in lockstep with what the backend
// is actually using. findModel() returns a descriptor when the id is in
// the registry; otherwise we synthesize a minimal descriptor so the UI
// still reflects whatever label the backend says is active.
watch(
  [modelSelector.activePrimaryProvider, modelSelector.activeModelId, modelSelector.activeModelLabel],
  ([providerId, id, label]) => {
    if (!providerId) {
      controller.switchModel({ id: '', name: 'Default', tier: 'hosted', ctx: '' });
      return;
    }
    if (!id) {
      controller.switchModel({ id: '', name: 'Auto', tier: 'hosted', ctx: '' });
      return;
    }
    const known = findModel(id);
    controller.switchModel(known ?? {
      id, name: label || id, tier: 'hosted', ctx: '',
    });
  },
  { immediate: true },
);

// Provide so every descendant can call `useChatController()`.
const reportingLevel = ref<ReportingLevel>('info');
const browserSessions = createInlineBrowserSessionStore();
const actionToasts = new ChatActionToastController();
provide(INLINE_BROWSER_SESSION_STORE_KEY, browserSessions);
provide(CHAT_ACTION_TOAST_KEY, actionToasts);
provide(CHAT_RUN_STATE_RECONCILER_KEY, runStateReconciler);
provide(ChatControllerKey, controller);
provide(TRANSCRIPT_SCROLL_MEMORY_KEY, new TranscriptScrollMemory(window.localStorage));
// The composer's remote session waits for this restore before it binds or sends.
provide(PENDING_THREAD_RESTORE, restore);
provide(ThreadRegistryKey, registry);
provide(ModelSelectorKey,  modelSelector);
const traceDisclosure = new TraceDisclosureController();
provide('chat:trace-disclosure', traceDisclosure);
provide(RemoteChatDisplayStateKey, new RemoteChatDisplayState());
// Composer's voice reads this: only the tab on screen speaks.
provide('chat:is-active', toRef(props, 'isActive'));

// Provide a navigate-url callback so Composer can open the browser when the
// user types a bare URL. Injected by Composer; no-op if ChatPage is standalone.
provide('chat:navigate-url', (url: string) => emit('navigate-url', url));

// ─── Real backend bridge via the existing persona/ChatInterface ───
// Each tab gets its own adapter+persona. The adapter registers itself
// as the controller's sendHandler, so user sends flow through the
// persona and responses flow back into the controller.
const adapter = new PersonaAdapter(controller, {
  tabId:              props.tabId,
  agentTabContractId: props.agentTabContractId,
  agentTabThreadId:   props.agentTabThreadId,
  supportSessionId:    props.supportSessionId,
  supportToolNames:    props.supportToolNames,
  supportSendBlocked:  props.supportSendBlocked,
  awaitRestoreReady:   awaitCanonicalRestoreReady,
});
watch(() => [props.supportSessionId, props.supportToolNames, props.supportSendBlocked] as const, ([sessionId, names, blocked]) => {
  adapter.setSupportSessionContext(sessionId, names || [], blocked);
}, { immediate: true, flush: 'sync' });
const onSupportPrompt = (event:Event) => {
  const detail = (event as CustomEvent<{tabId?:string;text?:string}>).detail;
  if ((!props.supportSessionId && !props.supportLocalChat) || detail?.tabId !== props.tabId || !detail.text || props.supportSendBlocked) return;
  void adapter.send(detail.text, []);
};
window.addEventListener('sulla:support-chat-prompt', onSupportPrompt);
onBeforeUnmount(() => window.removeEventListener('sulla:support-chat-prompt', onSupportPrompt));

const subAgentTarget = ref<SubAgentConversationTarget | null>(null);
const subAgentParentThreadId = computed(() => adapter.backendThreadId);
// The composer's activity line reads this thread's agents and reports its state to the tab strip.
provide('chat:activity-context', { tabId: props.tabId, backendThreadId: subAgentParentThreadId });
// Every chat the human sees answers the decision cards placed in it: the root chat,
// a chat opened with a chosen agent, and a visible agent tab (DecisionCardTargetResolver).
const decisionScope = new ChatDecisionScope();
const mainDecisionTranscript = computed(() => decisionScope.answersInline({
  agentTabThreadId: props.agentTabThreadId, initialAgentId: props.initialAgentId, supportSessionId: props.supportSessionId,
}));
const transcriptDecisionIds = computed(() => decisionScope.transcriptDecisionIds(controller.messages.value, mainDecisionTranscript.value));
provide('chat:main-decision-transcript', mainDecisionTranscript);
const chatDecisionStore = ChatDecisions.provide(subAgentParentThreadId, transcriptDecisionIds, mainDecisionTranscript);
const agentStateClient = inject(AGENT_STATE_CLIENT_KEY);
if (!agentStateClient) throw new Error('AgentStateClient is not provided');
const threadAgentActivity = useThreadAgentActivity({
  snapshot: agentStateClient.snapshot,
  baseline: agentStateClient.baseline,
  threadId: subAgentParentThreadId,
  decisions: chatDecisionStore.decisions,
  // The primary agent's own tool calls and steps come from this chat's transcript.
  transcript: controller.messages,
  primaryAgentName: computed(() => {
    const agentId = controller.thread.value.agentId;
    const named = agentId ? modelSelector.agentOptions.value.find(agent => agent.slug === agentId)?.name : '';
    return named || modelSelector.chatDefaultAgentName.value || 'Sulla';
  }),
  traceHistory: (parentThreadId, jobId, taskIndex) => ipcRenderer.invoke('agents:trace-history', parentThreadId, jobId, taskIndex) as Promise<AgentTraceHistoryData | null>,
});
const chartRoot = threadAgentActivity.chartRoot;
const snippetTick = threadAgentActivity.snippetTick;
const actionBlips = threadAgentActivity.actionBlips;
const activityNow = () => threadAgentActivity.clock.value;
provide(THREAD_AGENT_ACTIVITY_KEY, threadAgentActivity);

function openSubAgentConversation(target: SubAgentConversationTarget): void {
  subAgentTarget.value = target;
}

provide('chat:open-subagent-conversation', openSubAgentConversation);
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', flushRestore);
  flushRestore();
  adapter.dispose();
  controller.dispose();
  modelSelector.dispose();
  drawerWidthObserver?.disconnect();
});

// ─── Artifact pane ────────────────────────────────────────────────
// The pane is keyed by the chat's backend thread. A brand-new chat has no backend
// thread until its first send, so the pane stays hidden (chat full width) until then.
const paneThreadId = computed(() => subAgentParentThreadId.value ?? '');
const paneRef = ref<InstanceType<typeof ChatArtifactPane> | null>(null);
const browserPaneAction = new InlineBrowserPaneAction(browserSessions, () => paneThreadId.value, event => {
  void paneRef.value?.show(event);
});
provide(INLINE_BROWSER_PANE_ACTION_KEY, browserPaneAction);
// Workflow-run and patch views are local (unsaved) artifacts; they show in the pane too.
const localArtifacts = new ChatPaneLocalArtifactBridge(
  controller,
  () => paneThreadId.value,
  event => paneRef.value?.show(event),
);
provide(CHAT_PANE_LOCAL_ARTIFACTS_KEY, localArtifacts);
localArtifacts.start();
onBeforeUnmount(() => localArtifacts.stop());
onBeforeUnmount(() => {
  browserSessions.dispose();
  actionToasts.dispose();
});

// ─── Derived state ────────────────────────────────────────────────
// The persona's hasSentMessage lives in a per-tab localStorage scope that is
// LRU-evicted after 20 tabs, so a conversation reopened from History (its
// transcript hydrated from the thread store / DB) would otherwise be hidden
// behind the empty "new chat" landing.
const hasTranscript = computed(() => adapter.hasSentMessage.value || controller.thread.value.messages.length > 0 ||
  chatDecisionStore.decisions.value.some(record => record.kind === 'approval' && record.payload?.filesPublishRequestId &&
    ['pending', 'deferred'].includes(record.status) &&
    (record.conversationId === subAgentParentThreadId.value || record.relatedConversationIds?.includes(subAgentParentThreadId.value ?? '') === true)));
const tabOpenTelemetry = inject(TAB_OPEN_TELEMETRY_KEY, null);
onMounted(() => {
  if (tabOpenTelemetry && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(() => tabOpenTelemetry.mark('firstChatPaint')));
  }
});
const historyOpen    = computed(() => controller.sidebar.value.historyOpen);
const activeThreadId = computed(() => controller.thread.value.id);
function availableDrawerWidth(): number {
  const shellWidth = shellRef.value?.clientWidth ?? 0;
  return shellWidth > 0 ? Math.max(0, shellWidth - (historyOpen.value ? 260 : 0)) : 0;
}
function fitDrawerWidth(): void {
  drawerState.fitAvailableWidth(availableDrawerWidth());
}
watch(() => [drawerState.visible.value, historyOpen.value] as const, ([visible]) => {
  drawerWidthObserver?.disconnect();
  drawerWidthObserver = null;
  if (!visible) return;
  fitDrawerWidth();
  if (typeof ResizeObserver === 'undefined' || !shellRef.value) return;
  drawerWidthObserver = new ResizeObserver(fitDrawerWidth);
  drawerWidthObserver.observe(shellRef.value);
}, { flush: 'post' });
// App-wide conversation history (Postgres-backed, shared across every
// open chat). Fetched on mount via the main-process IPC. Merged into the
// thread list below so the HistoryRail surfaces every past chat, not
// just threads this renderer's LocalStoragePersister happens to hold.
const recentHistory = ref<HistoryRecord[]>([]);

async function loadRecentHistory(): Promise<void> {
  try {
    const rows = await ipcRenderer.invoke(
      'conversation-history:get-recent' as any,
      200,
      'chat',
    ) as HistoryRecord[] | undefined;
    recentHistory.value = Array.isArray(rows) ? rows : [];
  } catch {
    recentHistory.value = [];
  }
}

function historyToThread(h: HistoryRecord): Thread {
  const id = asThreadId(h.thread_id || h.id);
  const createdAt  = Date.parse(h.created_at)     || Date.now();
  const updatedAt  = Date.parse(h.last_active_at) || createdAt;
  return {
    id,
    title: h.title || 'Untitled',
    createdAt,
    updatedAt,
    messages: [],
  };
}

/**
 * Ids that can be fully rehydrated into a working ChatController — live
 * controllers in the registry or persisted ThreadStates on disk. Entries
 * outside this set (Postgres-only history rows) render as archived in the
 * HistoryRail with a no-op click.
 */
const rehydratableThreadIds = computed<Set<ThreadId>>(() => {
  const s = new Set<ThreadId>();
  for (const ctrl of registry.all()) s.add(ctrl.thread.value.id);
  for (const state of persister.list()) s.add(state.thread.id);
  // History rows reopen through their tab (see onActivate).
  for (const h of recentHistory.value) if (h.tab_id) s.add(historyToThread(h).id);
  return s;
});

/**
 * A restored tab whose thread is in neither the cache nor the DB is usually a
 * blank new-chat tab that only left a pointer (relaunch or S3 remount). Only
 * say the transcript is missing when something proves it once existed: this
 * renderer cached it, or a History row still points at it.
 */
async function reportMissingRestoredTranscript(id: ThreadId): Promise<void> {
  if (persister.isKnownThread(id)) return onArchivedClick(id);
  if (!recentHistory.value.length) await loadRecentHistory();
  const listed = recentHistory.value.some(h => h.thread_id === id || h.id === id);
  if (listed) onArchivedClick(id);
}

function onArchivedClick(_id: ThreadId): void {
  // Neither this renderer nor the conversations DB backup holds the
  // transcript (e.g. cleared data) — say so instead of silently no-oping.
  window.dispatchEvent(new CustomEvent('chat:status', {
    detail: 'That chat\'s transcript couldn\'t be found.',
  }));
}

const allThreads = computed<Thread[]>(() => {
  // Priority order: live controllers (freshest) → LocalStoragePersister
  // (per-tab snapshots) → app-wide conversation history (shared, may be
  // from other tabs/sessions). Deduped by id.
  const seen   = new Set<ThreadId>();
  const out: Thread[] = [];

  for (const ctrl of registry.all()) {
    const t = ctrl.thread.value;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }

  for (const s of persister.list()) {
    if (seen.has(s.thread.id)) continue;
    seen.add(s.thread.id);
    out.push(s.thread);
  }

  for (const h of recentHistory.value) {
    const t = historyToThread(h);
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }

  // The app-wide history query already excludes archived/deleted rows. Keep
  // its conversation pins at the top even after merging live and persisted
  // controller threads, then retain the normal newest-first inbox order.
  const pinnedIds = new Set(recentHistory.value.filter(h => h.pinned).map(h => historyToThread(h).id));

  return out.sort((a, b) => Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id)) || b.updatedAt - a.updatedAt);
});

const startPagePillResolver = new StartPagePillResolver();
const startPagePillActionRouter = new StartPagePillActionRouter({
  sendPrompt:           prompt => controller.send(prompt),
  openWorkspaceTab:     request => openWorkspaceTab(request),
  canOpenInEditor:      path => supportsDocumentEditor(path),
  openWithFilesHandler: fileId => ipcRenderer.invoke('files-ui:open-file', { fileId }),
});
const bookmarks = useBookmarks();
const startPagePills = computed<StartPagePill[]>(() => {
  let pinned: readonly BookmarkRecord[] = [];
  if (!bookmarks.records || Array.isArray(bookmarks.records.value)) {
    try {
      const value = bookmarks.pinnedBookmarks.value;
      if (Array.isArray(value)) pinned = value;
    } catch {
      pinned = [];
    }
  }

  return startPagePillResolver.resolve(pinned);
});

function onStartPagePillPick(pill: StartPagePill): void {
  void startPagePillActionRouter.handle(pill).catch((error: unknown) => {
    console.warn('[ChatPage] Could not activate start-page pill:', error);
    actionToasts.show(`Could not open "${ pill.title }".`);
  });
}

const initialPromptHandoff = new InitialPromptHandoff({
  startedNewThread,
  getMessageCount:   () => controller.thread.value.messages.length,
  getThreadId:       () => controller.thread.value.id,
  isUnmounted:       () => unmounted,
  awaitRestoreReady: awaitCanonicalRestoreReady,
  nextTick,
  onConsumed:        () => emit('initial-prompt-consumed'),
  sendPrompt:        prompt => controller.send(prompt),
  dispatchDraft:     (threadId, text) => {
    window.dispatchEvent(new CustomEvent('chat:draft', { detail: { threadId, text } }));
  },
});
watch(
  () => [props.initialPrompt, props.initialPromptMode] as const,
  ([prompt, mode]) => {
    void initialPromptHandoff.tryConsume(prompt, mode);
  },
);
onMounted(() => {
  void initialPromptHandoff.tryConsume(props.initialPrompt, props.initialPromptMode);
});

// Every conversation lives in its own tab: the page renders ONE controller
// and the persona is bound to this tab's backend thread. Opening another
// thread via registry.open() built a controller nothing rendered, so the
// click did nothing. Reopen the thread's own tab instead (restoring it when
// closed), or — for a thread with no known tab — a new tab pointed at it.
async function onActivate(id: ThreadId): Promise<void> {
  if (id === controller.thread.value.id) return;

  const row = recentHistory.value.find(h => historyToThread(h).id === id);
  let tabId = row?.tab_id || persister.findTabForThread(id);
  const title = row?.title || allThreads.value.find(t => t.id === id)?.title || '';

  if (tabId === props.tabId) return;
  if (tabId) {
    restoreChatFromHistory({ id: tabId, type: 'chat', tab_id: tabId, thread_id: row ? row.thread_id : id, title });
  } else {
    // The new tab's ThreadDbRestore owns the single paged DB read. A
    // preflight load here duplicated that read when the tab then mounted.
    const tab = createTab('about:blank', { mode: 'chat' });
    persister.setTabThread(tab.id, id);
    if (title) updateTab(tab.id, { title });
    tabId = tab.id;
  }
  window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId } }));
}

// ─── Pinboard entries (top of history rail) ───────────────────────
// Walks both live controllers and persisted threads so pins surface
// even when the origin thread isn't currently active. The rail renders
// these above the "Recent" group.
const pinnedEntries = computed(() => {
  const out: { threadId: ThreadId; threadTitle: string; messageId: any; preview: string }[] = [];

  // Live controllers first (fresher state)
  for (const ctrl of registry.all()) {
    const t = ctrl.thread.value;
    for (const m of t.messages) {
      if (!m.pinned) continue;
      const text = (m as any).text || (m as any).body || (m as any).content || '';
      out.push({
        threadId:    t.id,
        threadTitle: t.title,
        messageId:   m.id,
        preview:     String(text).slice(0, 140).replace(/\s+/g, ' ').trim() || '(pinned message)',
      });
    }
  }

  // Persisted threads not currently in memory
  const memIds = new Set(registry.all().map(c => c.thread.value.id));
  for (const state of persister.list()) {
    if (memIds.has(state.thread.id)) continue;
    for (const m of state.thread.messages) {
      if (!m.pinned) continue;
      const text = (m as any).text || (m as any).body || (m as any).content || '';
      out.push({
        threadId:    state.thread.id,
        threadTitle: state.thread.title,
        messageId:   m.id,
        preview:     String(text).slice(0, 140).replace(/\s+/g, ' ').trim() || '(pinned message)',
      });
    }
  }
  return out;
});

/**
 * Activate the pin's thread, then fire a window event so the Transcript
 * scrolls the target message into view (see TranscriptJump).
 */
async function onJumpTo(target: { threadId: ThreadId; messageId: any }): Promise<void> {
  await onActivate(target.threadId);
  // Give the transcript a tick to mount, then nudge it.
  setTimeout(() => {
    window.dispatchEvent(new CustomEvent('chat:jump-to-message', {
      detail: { messageId: target.messageId },
    }));
  }, 50);
}

// ─── Composables ───────────────────────────────────────────────────
// Pass the controller in explicitly because Vue doesn't let a component
// inject its own provide(). Descendants can still just call useChatController().
const { active: dragActive } = useDragDrop(controller, toRef(props, 'isActive'));
useKeyboardShortcuts({
  controller,
  isActive: toRef(props, 'isActive'),
  onVoiceToggle: () => {
    // The Composer's VoiceSessionAdapter owns the voice lifecycle; the command
    // rides this tab's controller bus so only this tab reacts.
    controller.voiceCommand('toggle');
  },
});

// Hold Space to talk, release to send — Desktop's Sulla Mobile PTT.
usePushToTalk({
  isActive:  toRef(props, 'isActive'),
  isBlocked: () => {
    const v = controller.voice.value;
    // Modals/popovers own the keyboard; hands-free listening already has the mic.
    return !!controller.modals.value.which || controller.popover.value.open ||
      (v.phase === 'recording' && !v.ptt);
  },
  command: c => controller.voiceCommand(c),
});

// Composer resize sync — keep Transcript padding in lockstep with composer height.
const mainRef     = ref<HTMLElement | null>(null);
const chatColumnRef = ref<HTMLElement | null>(null);
const composerRef = ref<HTMLElement | null>(null);
const chatColumnWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth);
let mainWidthObserver: ResizeObserver | null = null;

// The chat column, not the whole main area: beside the pane it is only ~30% wide.
function updateChatColumnWidth(): void {
  chatColumnWidth.value = chatColumnRef.value?.clientWidth || mainRef.value?.clientWidth || window.innerWidth;
}
// The chart sits in the transcript's right gutter from 900px up; below that it is
// WorkerChart's 24px overlay rail and the messages keep the full width.
const chartInGutter = computed(() => hasTranscript.value && Boolean(chartRoot.value) && chatColumnWidth.value >= 900);
onMounted(() => {
  updateChatColumnWidth();
  window.addEventListener('resize', updateChatColumnWidth);
  const measured = chatColumnRef.value ?? mainRef.value;
  if (typeof ResizeObserver !== 'undefined' && measured) {
    mainWidthObserver = new ResizeObserver(updateChatColumnWidth);
    mainWidthObserver.observe(measured);
  }
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', updateChatColumnWidth);
  mainWidthObserver?.disconnect();
  mainWidthObserver = null;
});

async function openChartAgent({ agentId }: { agentId: string }): Promise<void> {
  const projection = threadAgentActivity.projection.value;
  const selected = projection.agents.find(agent => agent.row.key === agentId);
  if (!selected) {
    // The chart's virtual chat root is already open; focus its existing message/stop controls.
    if (chartRoot.value?.id === agentId) mainRef.value?.querySelector<HTMLTextAreaElement>('.composer-wrap textarea')?.focus();
    return;
  }

  const row = selected.row;
  if (!row.canOpen) return;
  const parent = row.parentJobId !== null && row.parentTaskIndex !== null
    ? projection.agents.find(agent => agent.row.jobId === row.parentJobId && agent.row.taskIndex === row.parentTaskIndex)?.row
    : undefined;
  const parentThreadId = parent?.threadId || row.rootThreadId || subAgentParentThreadId.value;
  if (!parentThreadId) return;
  const opened = await ipcRenderer.invoke('agents:open-job-in-tab' as any, row.jobId, parentThreadId, row.taskIndex).catch(() => false);
  if (!opened) console.warn('[ChatPage] WorkerChart could not open agent tab', row.key);
}

async function openChartBrowser(identity: { jobId: string; taskIndex: number }): Promise<void> {
  try {
    await browserPaneAction.openWorker(identity.jobId, identity.taskIndex);
  } catch {
    actionToasts.show('Could not open the worker browser in the side pane.');
  }
}

onMounted(() => {
  // Tabs remain mounted. Measure this chat's composer, never another tab's.
  composerRef.value = mainRef.value?.querySelector('.composer-wrap') ?? null;
  void loadRecentHistory();
});

// Refresh when the user clears history elsewhere, or when their own
// sends land (last_active_at changes). We also refresh every time the
// history rail opens so stale lists don't stick around between sessions.
function onHistoryCleared(): void { void loadRecentHistory(); }
onMounted(() => {
  ipcRenderer.on('conversation-history:cleared' as any, onHistoryCleared);
});
onBeforeUnmount(() => {
  ipcRenderer.removeListener('conversation-history:cleared' as any, onHistoryCleared);
});
watch(historyOpen, (open) => { if (open) void loadRecentHistory(); });
watch(() => adapter.hasSentMessage.value, (sent) => { if (sent) void loadRecentHistory(); });

useResizeSync(mainRef, composerRef);

// When the active thread changes, force a re-render hook for derivations
// that aren't deeply reactive on their own.
watch(() => registry.activeId.value, () => { /* noop — registry is reactive */ });

// Persist tab→thread mapping so reopening this tab restores the last
// thread that was active in it. We follow the controller's thread id
// rather than registry.activeId so a thread swap inside the controller
// (hydrate, rename, etc.) is recorded. A restoring tab already runs under
// its own stored id, and a /new during the read must move the pointer.
watch(() => controller.thread.value.id, (newId) => {
  if (props.tabId && newId) persister.setTabThread(props.tabId, newId);
}, { immediate: true });

// ─── Global "new chat" listener ───────────────────────────────────
// Fired by:
//   • Composer slash commands /clear and /new
//   • Right-click context menu → New Chat (TurnUser / TurnSulla)
// Resets the controller to a fresh thread + tells the adapter to
// clear its ChatInterface (thread id, queue, persona messages).
function onNewChatEvent(): void {
  // The thread being restored is still saved under its own id once its read settles.
  restore?.detach();
  controller.newChat();
  adapter.newChat();
}

// ─── Fork listener — /fork ─────────────────────────────────────────
// Snapshots the current thread up through the named message, then
// persists it so it appears in the history rail. The active controller
// stays on the original thread — user can click the fork in history to
// open it. Saves the mess of swapping the adapter mid-tab.
function onForkEvent(ev: Event): void {
  const detail = (ev as CustomEvent<{ fromId?: string }>).detail ?? {};
  const snapshot = controller.forkSnapshot(detail.fromId as any);
  persister.saveForkSnapshot(snapshot);
}

const { createTab, tabs, updateTab } = useBrowserTabs();

// Find chat (⌘P): past chats, pins, and this chat's decisions and results.
// The Electron menu item is display-only for its shortcut; ChatPage owns ⌘P
// in chat tabs, while the menu click remains an explicit `sulla:find-chat` event.
const switcherOpen = ref(false);
function toggleFindChat(): void {
  if (props.isActive === false) return;
  switcherOpen.value = !switcherOpen.value;
}
function onFindChatKey(event: KeyboardEvent): void {
  if (props.isActive === false || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.key.toLowerCase() !== 'p') return;
  event.preventDefault();
  toggleFindChat();
}
// The header ⋯ menu's "Chat history" item fires this on the window; only the visible chat answers.
function onToggleChatHistory(): void {
  if (props.isActive === false) return;
  controller.toggleHistory();
}
onMounted(() => {
  window.addEventListener('keydown', onFindChatKey);
  window.addEventListener('sulla:find-chat', toggleFindChat);
  window.addEventListener('sulla:toggle-chat-history', onToggleChatHistory);
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onFindChatKey);
  window.removeEventListener('sulla:find-chat', toggleFindChat);
  window.removeEventListener('sulla:toggle-chat-history', onToggleChatHistory);
});

// The left rail's File Explorer button toggles this chat's Files drawer. Only the
// visible chat answers, and it tells the rail its state so the button shows pressed.
const chatFiles = new ChatFilesDrawerState(window);

function toggleDrawer(): void {
  if (props.isActive === false) return;
  drawerState.toggle();
  chatFiles.set(drawerState.visible.value && drawerState.tab.value === 'files');
}

function closeDrawer(): void {
  drawerState.close();
  chatFiles.close();
}

function selectDrawerTab(tab: ChatDrawerTab): void {
  drawerState.selectTab(tab);
  chatFiles.set(drawerState.visible.value && tab === 'files');
}

function resizeDrawer(width: number): void {
  drawerState.resize(width, availableDrawerWidth());
}

function openArtifactInPane(artifact: Artifact): void {
  const threadId = paneThreadId.value;
  if (!threadId) return;
  const event: ChatPaneShowEvent = {
    requestId: `drawer-artifact:${artifact.id}:${++artifactOpenSequence}`,
    threadId,
    item: { kind: 'artifact', artifactId: artifact.id, title: artifact.name },
    origin: 'user',
    shownAt: new Date().toISOString(),
  };
  void paneRef.value?.show(event);
}

function onToggleChatFiles():void {
  if (props.isActive === false) return;
  chatFiles.set(drawerState.toggleFiles());
}

function openFiles():void {
  const existing = tabs.find(tab => tab.mode === 'files');
  const tab = existing ?? createTab('about:blank', { mode: 'files', title: 'File Manager' });
  window.dispatchEvent(new CustomEvent('sulla:navigate-tab', { detail: { tabId: tab.id } }));
}

// Keep this chat tab's label in sync with the active conversation's title.
// The controller derives a title from the first user message
// (autoTitleFromFirstUserMessage) and honors explicit renames, so the tab
// chrome follows whatever title the user sees for the conversation instead of
// a generic "New Chat". Immediate so a hydrated thread's title shows at once.
watch(
  () => controller.thread.value.title,
  (title) => {
    const clean = (title || '').trim();
    if (props.tabId && clean && clean !== 'New chat' && clean !== 'New Chat') {
      updateTab(props.tabId, { title: clean });
    }
  },
  { immediate: true },
);
// A chat tab and its chat share one name. Renaming the tab (right-click →
// Rename Tab) renames the chat; the title watcher above then carries it back
// to the tab, so the custom name is cleared rather than kept separately.
watch(
  () => tabs.find(t => t.id === props.tabId)?.customTitle,
  (name) => {
    if (!props.tabId || !name) return;
    if (name !== controller.thread.value.title) controller.renameByHuman(name);
    updateTab(props.tabId, { customTitle: undefined });
  },
  { immediate: true },
);
watch(() => props.isActive, (active) => {
  if (active) chatFiles.announce();
});

// A tab opened by /resume carries a one-time handoff: start on the shelved
// note with the same persona, then mark the note resumed.
function startShelfResume(): void {
  if (!props.tabId) return;
  let pending: { prompt?: string; agentId?: string | null; fileId?: string } | null = null;
  try {
    const raw = localStorage.getItem(ShelfNotes.RESUME_KEY(props.tabId));
    if (raw) { localStorage.removeItem(ShelfNotes.RESUME_KEY(props.tabId)); pending = JSON.parse(raw) }
  } catch { pending = null }
  if (!pending?.prompt) return;
  if (pending.agentId) controller.selectForChat(controller.model.value, controller.thread.value.providerId ?? null, pending.agentId);
  const { prompt, fileId } = pending;
  setTimeout(() => {
    controller.send(prompt);
    if (fileId) {
      ipcRenderer.invoke('thread-shelf:mark-resumed' as any, fileId, controller.thread.value.id)
        .catch((error: unknown) => console.warn('[ChatPage] Could not mark the shelf note resumed:', error));
    }
  }, 600);
}

const hostedTabRenameBridge = new HostedTabRenameBridge(props.tabId, ipcRenderer, {
  getCurrentTitle: () => controller.thread.value.title,
  renameByHuman:   title => controller.renameByHuman(title),
  syncTabTitle:    title => {
    if (props.tabId) updateTab(props.tabId, { title, customTitle: undefined });
  },
});

onMounted(() => {
  startShelfResume();
  window.addEventListener('chat:new-chat',          onNewChatEvent);
  window.addEventListener('chat:fork',              onForkEvent);
  window.addEventListener(TOGGLE_CHAT_FILES_EVENT, onToggleChatFiles);
  hostedTabRenameBridge.connect();
});
onBeforeUnmount(() => {
  window.removeEventListener('chat:new-chat',          onNewChatEvent);
  window.removeEventListener('chat:fork',              onForkEvent);
  window.removeEventListener(TOGGLE_CHAT_FILES_EVENT, onToggleChatFiles);
  hostedTabRenameBridge.dispose();
});
</script>

<style src="./styles/tokens.css"></style>
<style src="./styles/reading.css"></style>
<style src="./styles/canvas.css"></style>
<style scoped>

.chat-root {
  position: relative;
  width: 100%; height: 100%;
  min-height: 0;
  overflow: hidden;
  /* Match the active titlebar tab's content surface (also used by the chat title strip). */
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: var(--font-body);
}
.shell {
  position: absolute; inset: 0; z-index: 5;
  --scroller-pad-b: 240px;
}

/* Main fills the shell, then shrinks when a rail opens. */
.main {
  position: absolute;
  top: 0; bottom: 0;
  left: 0; right: 0;
  display: flex;
  overflow: hidden;
  transition: left 0.35s ease, right 0.35s ease;
}
.chat-column {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}
/*
 * While the worker chart sits in the transcript's right gutter (100px chart +
 * 16px inset), the composer and its backdrop stay to the left of it, where
 * they were when the chart was a column beside the chat.
 */
.chat-column.chart-gutter { --chart-gutter-w: clamp(300px, 24vw, 360px); }
.main .chat-column.chart-gutter :deep(.composer-wrap) { right: var(--chart-gutter-w); }

/*
 * Composer backdrop — fades the transcript at the bottom of .main.
 * Sits below the Composer (z-15) and above the Transcript so messages
 * scrolling up fade out under the input row. Masked horizontally on
 * the right: left over from the removed Canvas glow, kept so the bottom
 * edge looks the same.
 */
.composer-backdrop {
  position: absolute;
  bottom: 0; left: 0; right: var(--chart-gutter-w, 0px);
  height: 180px;
  z-index: 10;
  pointer-events: none;
  background: linear-gradient(
    to top,
    var(--bg-surface) 0%,
    color-mix(in srgb, var(--bg-surface) 78%, transparent) 45%,
    transparent 100%
  );
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  /* Two-axis mask:
     - fade out toward the top so the transcript emerges smoothly into
       the fade instead of ending at a hard line;
     - fade out toward the RIGHT (originally so the Canvas glow showed
       through; the glow is gone, the fade is kept as it was). */
  mask-image:
    linear-gradient(to top,   var(--text-primary) 0%, var(--text-primary) 55%, transparent 100%),
    linear-gradient(to right, var(--text-primary) 0%, var(--text-primary) 55%, transparent 92%);
  mask-composite: intersect;
  -webkit-mask-image:
    linear-gradient(to top,   var(--text-primary) 0%, var(--text-primary) 55%, transparent 100%),
    linear-gradient(to right, var(--text-primary) 0%, var(--text-primary) 55%, transparent 92%);
  -webkit-mask-composite: source-in;
}

.chat-root.history-open   .main { left: 260px; }
/* The drawer reserves its own width so it never covers the chat/artifact split. */
.chat-root.chat-drawer-open .main { right: var(--chat-drawer-width, 420px); }

/* The history rail floats over the left edge at a fixed width. */
.shell :deep(.history) {
  position: absolute;
  top: 0; bottom: 0; left: 0;
  width: 260px;
  z-index: 6;
}
</style>
