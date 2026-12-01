<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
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
    :class="{ 'artifact-open': !dockSide && hasArtifact && !artifactCollapsed, 'history-open': historyOpen, 'artifact-expanded': !dockSide && artifactExpanded, 'chat-files-open': !dockSide && chatFilesOpen, 'dock-side': dockSide }"
    :style="{ '--side-ratio': String(sideRatio) }"
  >
    <Canvas />

    <div class="shell">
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
        <div class="chat-column" :class="{ 'chart-gutter': chartInGutter }">
          <!--
            Composer backdrop: bottom fade so transcript
            content scrolling up doesn't fight the composer. Masked on the
            right (left over from the removed Canvas glow; kept so the
            bottom edge looks the same).
          -->
          <div class="composer-backdrop" aria-hidden="true" />
          <ChatHeader v-model:reporting-level="reportingLevel" />
          <SearchBar />

          <EmptyState
            v-if="!hasTranscript"
            :suggestions="suggestions"
            @pick="onSuggestion"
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
              />
            </template>
          </Transcript>
          <Composer v-if="!props.supportSendBlocked && !adapter.agentTask.context.readOnly.value" />
          <div
            v-else-if="adapter.agentTask.context.readOnly.value"
            role="status"
            style="position: absolute; bottom: 0; left: 0; right: 0; z-index: 15; padding: 14px 16px; text-align: center; font-size: 13px; color: var(--text-muted, inherit);"
          >{{ adapter.agentTask.context.finishNote.value || 'This agent can no longer receive messages.' }}</div>
        </div>
      </main>

      <template v-if="!dockSide">
        <ArtifactSidebar
          :collapsed="artifactCollapsed"
          @toggle-collapse="artifactCollapsed = !artifactCollapsed"
        />
        <ChatFilesDrawer
          :open="chatFilesOpen"
          @close="setChatFilesOpen(false)"
          @open-files="openFiles"
        />
      </template>
      <SideDock
        v-else
        ref="sideDock"
      >
        <template #files>
          <ChatFilesDrawer
            :open="true"
            @close="sideDock?.selectTab('sulla')"
            @open-files="openFiles"
          />
        </template>
        <template #artifacts>
          <ArtifactSidebar
            :collapsed="false"
            @toggle-collapse="sideDock?.selectTab('sulla')"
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

    <ModelSwitcherModal />
    <ShortcutsModal />
    <TokenUsageModal />
    <DropOverlay :active="dragActive" />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, provide, ref, toRef, watch } from 'vue';

import ArtifactSidebar   from './components/artifact/ArtifactSidebar.vue';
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
import ChatFilesDrawer from './components/files/ChatFilesDrawer.vue';
import SideDock          from './components/sidedock/SideDock.vue';
import QuickSwitcher     from './components/sidedock/QuickSwitcher.vue';
import { ChatDecisions } from './composables/useChatDecisions';
import { DockPositions } from './composables/useDockPosition';
import { THREAD_AGENT_ACTIVITY_KEY, useThreadAgentActivity } from './composables/useThreadAgentActivity';
import type { ThreadAgentCard } from '@pkg/main/agentsIpc';
import type { SubAgentConversationTarget } from './components/subagent/subAgentConversation';
import { AgentTaskTabOpenClient, type AgentTaskTabOpenIpc } from './services/AgentTaskTabOpenClient';
import type { AgentTaskTabSettledPatch } from './services/agentTask/AgentTaskTabContext';

import { restoreChatFromHistory } from './services/historyRestore';

import { AgentModelSelectorController } from '@pkg/pages/agent/AgentModelSelectorController';
import type { AgentTraceHistoryData } from '@pkg/agent/app/Services/AgentTraceHistory';

import { ChatController }        from './controller/ChatController';
import { ThreadRegistry }        from './controller/ThreadRegistry';
import {
  ChatControllerKey, ThreadRegistryKey, ModelSelectorKey,
} from './controller/useChatController';
import { findModel }             from './services/ModelRegistry';

import { LocalStoragePersister } from './services/LocalStoragePersister';
import { PersonaAdapter }        from './services/PersonaAdapter';

import { useDragDrop }           from './composables/useDragDrop';
import { useKeyboardShortcuts }  from './composables/useKeyboardShortcuts';
import { usePushToTalk }         from './composables/usePushToTalk';
import { useResizeSync }         from './composables/useResizeSync';

import { ipcRenderer }           from '@pkg/utils/ipcRenderer';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ShelfNotes } from './messages/shelfNote';
import { useBrowserTabs }        from '@pkg/composables/useBrowserTabs';

import type { ReportingLevel } from './models/ReportingLevel';
import { TraceDisclosureController } from './components/transcript/traceDisclosure';
import type { Thread }   from './models/Thread';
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
  /** Contract metadata used to acknowledge and hydrate an agent-owned tab. */
  agentTabContractId?: string;
  agentTabThreadId?:   string;
  /** The tab's agentChat metadata; names the sub-agent task a tab shows, known before the first send. */
  agentChat?:          { jobId?: string; taskIndex?: number; threadId?: string; status?: string; finishedAt?: string | null; readOnly?: boolean; finishNote?: string | null };
  /** Whether this tab is the currently visible tab. Suppresses keyboard
   *  shortcut handlers on background (visibility:hidden) tabs. */
  isActive?: boolean;
  supportSessionId?: string;
  supportToolNames?: string[];
  supportSendBlocked?: boolean;
  supportLocalChat?: boolean;
}>();

// ─── Emits (to BrowserTab for URL opening) ─────────────────────────
const emit = defineEmits<{
  (e: 'navigate-url', url: string): void;
  (e: 'handoff-agent-consumed'): void;
  /** A sub-agent task's run ended while this tab was open; the tab's record takes these fields. */
  (e: 'agent-task-settled', patch: AgentTaskTabSettledPatch): void;
}>();

// ─── Registry + controller (single-source-of-truth root) ─────────
const persister = new LocalStoragePersister();
const registry  = new ThreadRegistry(persister);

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
        // so the store never treats this view as the complete thread; then fill in the rest from the DB.
        const tailOnly = persister.isTailOnlyCache(state);
        const opened = registry.open(tailOnly ? { ...state, partialHistory: true } : state, props.tabId);
        if (tailOnly) void completeTailOnlyHistory(storedId);
        return opened;
      }
      // localStorage miss — but the thread may still live in the durable
      // conversations DB backup. This is the normal case when reopening
      // from the History sidebar: threads scribed by the relay/mobile
      // persistence path (or blobs the startup GC evicted for budget) never
      // land in THIS renderer's localStorage. Spin up a provisional fresh
      // controller so the tab mounts, then hydrate it in place from the DB.
      // Only drop the pointer if the DB has nothing either — clearing it on
      // a mere localStorage miss was the bug that made History reopen blank.
      pendingRestoreId = storedId;
      void hydrateFromDbBackup(storedId);
    }
  }
  // Only a tab with no saved thread to restore starts brand new.
  startedNewThread = !pendingRestoreId;
  return registry.create({ tabId: props.tabId });
}
/** True when initController made a new thread rather than restoring this tab's saved one. */
let startedNewThread = false;

// Async DB-backup rehydration for a tab whose thread blob wasn't in
// localStorage. Runs after initController returns; hydrates the live
// controller in place (emits threadHydrated so the transcript renders),
// or clears the now-confirmed-stale pointer if nothing is found.
// While set, the provisional fresh thread must not overwrite the tab's
// pointer — otherwise a failed/slow DB load permanently orphans the real
// conversation behind an empty thread.
let pendingRestoreId: ThreadId | null = null;
// Set once the human picks Default, a model or an agent in this tab. A slower
// restore must not replace that newer choice with the saved one.
let humanSelectedModel = false;

async function hydrateFromDbBackup(id: ThreadId): Promise<void> {
  // Restored tabs mount at app start, often before Postgres is reachable —
  // retry a DB/IPC failure instead of treating it as "not found".
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const dbState = await persister.loadAsync(id);
      pendingRestoreId = null;
      if (dbState) {
        // Don't clobber a conversation the user already started in the
        // provisional thread while the load was in flight.
        if (controller.thread.value.messages.length === 0) {
          const pick = humanSelectedModel
            ? { model: controller.model.value, providerId: controller.thread.value.providerId ?? null, agentId: controller.thread.value.agentId ?? null }
            : null;
          controller.hydrate(dbState);
          if (pick) controller.selectForChat(pick.model, pick.providerId, pick.agentId);
          else restoreSelectorFromThread();
        }
        if (props.tabId) persister.setTabThread(props.tabId, controller.thread.value.id);
        return;
      }
      // Truly nowhere to load from — now it's safe to forget the pointer.
      if (props.tabId) persister.clearTabThread(props.tabId);
      return;
    } catch (e) {
      console.error(`[ChatPage] history DB rehydrate failed (attempt ${ attempt + 1 }):`, e);
      await new Promise(resolve => setTimeout(resolve, 2_000 * (attempt + 1)));
    }
  }
  // Leave the pointer intact so the next open can try again — unless the
  // user already started a new conversation here, which must stay linked.
  pendingRestoreId = null;
  if (props.tabId && controller.thread.value.messages.length > 0) {
    persister.setTabThread(props.tabId, controller.thread.value.id);
  }
}

// Same bounded retry as hydrateFromDbBackup. A failure keeps the cached tail and the
// tab pointer; nothing else in the open chat (run, queue, staging, model) is touched.
async function completeTailOnlyHistory(id: ThreadId): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const dbState = await persister.loadAsync(id, { preferDatabase: true });
      if (dbState && controller.thread.value.id === id) controller.mergeCanonicalHistory(dbState.thread.messages);
      return;
    } catch (e) {
      console.error(`[ChatPage] full history read failed (attempt ${ attempt + 1 }):`, e);
      await new Promise(resolve => setTimeout(resolve, 2_000 * (attempt + 1)));
    }
  }
}

const controller = initController();
onMounted(async() => {
  const threadId = controller.thread.value.backendThreadId;
  if (!threadId) return;
  try {
    const settlementCutoff = Date.now();
    const running = await ipcRenderer.invoke('chat:run-state', 'sulla-desktop', threadId);
    if (running === false) {
      // This IPC asks the backend for the authoritative state of this thread;
      // local graphRunning alone starts false on every renderer load.
      if (controller.isRunning.value) return;
      controller.settleInterruptedToolSteps(settlementCutoff);
      return;
    }
    if (running !== true) return;
    controller.restoreActiveRun();
    window.dispatchEvent(new CustomEvent('sulla:chat-running', { detail: { tabId: props.tabId, running: true } }));
  } catch (error) {
    console.warn('[ChatPage] Could not restore live run state', error);
  }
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
  onSelectForChat: ({ providerId, modelId, agentId, label }) => {
    humanSelectedModel = true;
    const known = findModel(modelId);
    const selected = modelId
      ? known ?? { id: modelId, name: label || modelId, tier: 'hosted' as const, ctx: '' }
      : { id: '', name: 'Default', tier: 'hosted' as const, ctx: '' };
    controller.selectForChat(selected, providerId || null, agentId);
  },
});
controller.agentModelOf = agentId => modelSelector.agentOptions.value.find(agent => agent.slug === agentId)?.model;
/** Point the selector at this chat's own saved pin (provider, exact model, agent). */
function restoreSelectorFromThread(): void {
  const { providerId, agentId } = controller.thread.value;
  if (providerId || agentId) modelSelector.restoreForChat(providerId, controller.model.value.id, agentId);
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
provide(ChatControllerKey, controller);
provide(ThreadRegistryKey, registry);
provide(ModelSelectorKey,  modelSelector);
const traceDisclosure = new TraceDisclosureController();
provide('chat:trace-disclosure', traceDisclosure);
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
  agentChat:          () => props.agentChat ?? null,
  supportSessionId:    props.supportSessionId,
  supportToolNames:    props.supportToolNames,
  supportSendBlocked:  props.supportSendBlocked,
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

// Side panels can be tucked away to a tab on the edge; the choice
// sticks across tabs and restarts.
const COLLAPSE_KEY = 'sulla.chat.collapsedPanels';
function readCollapsed(): { subagents?: boolean; artifact?: boolean } {
  try { return JSON.parse(localStorage.getItem(COLLAPSE_KEY) || '{}') } catch { return {} }
}
const artifactCollapsed  = ref(!!readCollapsed().artifact);
watch(artifactCollapsed, artifact => {
  try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify({ ...readCollapsed(), artifact })) } catch { /* storage full/unavailable */ }
});
const subAgentParentThreadId = computed(() => adapter.backendThreadId);
const agentTaskTabOpenClient = new AgentTaskTabOpenClient(ipcRenderer as unknown as AgentTaskTabOpenIpc);
const openSubAgentConversation = (target: SubAgentConversationTarget): Promise<boolean> => agentTaskTabOpenClient.open({
  threadId: target.conversationId,
  parentThreadId: subAgentParentThreadId.value,
});
// The composer's activity line reads this thread's agents and reports its state to the tab strip.
provide('chat:activity-context', { tabId: props.tabId, backendThreadId: subAgentParentThreadId });
const mainDecisionTranscript = computed(() => !props.agentTabContractId && !props.agentTabThreadId &&
  !props.initialAgentId && !props.supportSessionId && !controller.thread.value.agentId);
const transcriptDecisionIds = computed(() => controller.messages.value.flatMap(message => {
  const id = message.kind === 'tool_approval' ? message.approvalId :
    mainDecisionTranscript.value && message.kind === 'tool_question' ? message.questionId : undefined;
  return id ? [id] : [];
}));
provide('chat:main-decision-transcript', mainDecisionTranscript);
const chatDecisionStore = ChatDecisions.provide(subAgentParentThreadId, transcriptDecisionIds, mainDecisionTranscript);
const agentStateClient = inject(AGENT_STATE_CLIENT_KEY);
if (!agentStateClient) throw new Error('AgentStateClient is not provided');
// A sub-agent task's tab follows its run in the live agent state: a finish turns it read-only and
// writes status, finish time and note back to the tab's own record (inactive for other tabs).
adapter.agentTask.followState(agentStateClient.snapshot);
watch(() => adapter.agentTask.context.settled.value, patch => { if (patch) emit('agent-task-settled', patch) }, { immediate: true });
const threadAgentActivity = useThreadAgentActivity({
  snapshot: agentStateClient.snapshot,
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

provide('chat:open-subagent-conversation', openSubAgentConversation);
onBeforeUnmount(() => {
  adapter.dispose();
  controller.dispose();
  modelSelector.dispose();
});

// ─── Derived state ────────────────────────────────────────────────
const hasArtifact      = computed(() => controller.artifacts.value.list.length > 0);
// The persona's hasSentMessage lives in a per-tab localStorage scope that is
// LRU-evicted after 20 tabs, so a conversation reopened from History (its
// transcript hydrated from the thread store / DB) would otherwise be hidden
// behind the empty "new chat" landing.
const hasTranscript = computed(() => adapter.hasSentMessage.value || controller.thread.value.messages.length > 0 ||
  chatDecisionStore.decisions.value.some(record => record.kind === 'approval' && record.payload?.filesPublishRequestId &&
    ['pending', 'deferred'].includes(record.status) &&
    (record.conversationId === subAgentParentThreadId.value || record.relatedConversationIds?.includes(subAgentParentThreadId.value ?? '') === true)));
const artifactExpanded = ref(false);

function onArtifactExpand(ev: Event): void {
  artifactExpanded.value = (ev as CustomEvent<{ expanded: boolean }>).detail.expanded;
}
// Reset when all artifacts close.
watch(hasArtifact, v => { if (!v) artifactExpanded.value = false; });
const historyOpen    = computed(() => controller.sidebar.value.historyOpen);
const activeThreadId = computed(() => controller.thread.value.id);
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

const suggestions = Object.freeze([
  'What\'s on my calendar today?',
  'Summarize my unread emails',
  'Help me draft an email',
  'What should I focus on today?',
]);

function onSuggestion(text: string): void {
  controller.send(text);
}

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
    if (!persister.load(id) && !(await persister.loadAsync(id).catch(() => null))) {
      onArchivedClick(id);
      return;
    }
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
const composerRef = ref<HTMLElement | null>(null);
const chatColumnWidth = ref(typeof window === 'undefined' ? 1024 : window.innerWidth);
let mainWidthObserver: ResizeObserver | null = null;

function updateChatColumnWidth(): void {
  chatColumnWidth.value = mainRef.value?.clientWidth ?? window.innerWidth;
}
// The chart sits in the transcript's right gutter from 900px up; below that it is
// WorkerChart's 24px overlay rail and the messages keep the full width.
const chartInGutter = computed(() => hasTranscript.value && Boolean(chartRoot.value) && chatColumnWidth.value >= 900);
onMounted(() => {
  updateChatColumnWidth();
  window.addEventListener('resize', updateChatColumnWidth);
  if (typeof ResizeObserver !== 'undefined' && mainRef.value) {
    mainWidthObserver = new ResizeObserver(updateChatColumnWidth);
    mainWidthObserver.observe(mainRef.value);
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
// (hydrate, rename, etc.) is recorded.
watch(() => controller.thread.value.id, (newId) => {
  if (pendingRestoreId && controller.thread.value.messages.length === 0) return;
  if (props.tabId && newId) persister.setTabThread(props.tabId, newId);
}, { immediate: true });

// ─── Global "new chat" listener ───────────────────────────────────
// Fired by:
//   • Composer slash commands /clear and /new
//   • Right-click context menu → New Chat (TurnUser / TurnSulla)
// Resets the controller to a fresh thread + tells the adapter to
// clear its ChatInterface (thread id, queue, persona messages).
function onNewChatEvent(): void {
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
  persister.save(snapshot);
}

const { createTab, tabs, updateTab } = useBrowserTabs();
const chatFilesOpen = ref(false);

// ─── Dock position: bottom of the chat, or the right-hand side column ───
const { position: dockPosition, sideRatio } = DockPositions.use();
const dockSide = computed(() => dockPosition.value === 'side');
const sideDock = ref<InstanceType<typeof SideDock> | null>(null);
// The right drawer (side dock) holds the agent lanes, results, decisions and files.
// It never takes the message box: that stays at the bottom of the chat.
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

function setChatFilesOpen(open:boolean):void {
  chatFilesOpen.value = open;
  window.dispatchEvent(new CustomEvent('sulla:chat-files-state-changed', { detail: { open } }));
}

function onToggleChatFiles():void {
  if (props.isActive === false) return;
  setChatFilesOpen(!chatFilesOpen.value);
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
    if (name !== controller.thread.value.title) controller.renameThread(name);
    updateTab(props.tabId, { customTitle: undefined });
  },
  { immediate: true },
);
watch(() => props.isActive, (active) => {
  if (active) window.dispatchEvent(new CustomEvent('sulla:chat-files-state-changed', { detail: { open: chatFilesOpen.value } }));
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

onMounted(() => {
  startShelfResume();
  window.addEventListener('chat:new-chat',          onNewChatEvent);
  window.addEventListener('chat:fork',              onForkEvent);
  window.addEventListener('chat:artifact-expand',   onArtifactExpand);
  window.addEventListener('sulla:toggle-chat-files', onToggleChatFiles);
});
onBeforeUnmount(() => {
  window.removeEventListener('chat:new-chat',          onNewChatEvent);
  window.removeEventListener('chat:fork',              onForkEvent);
  window.removeEventListener('chat:artifact-expand',   onArtifactExpand);
  window.removeEventListener('sulla:toggle-chat-files', onToggleChatFiles);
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
.chat-root.artifact-open  .main { right: 436px; }
.chat-root.artifact-open.artifact-expanded .main { right: 70vw; }
.chat-root.chat-files-open .main { right: 300px; }
.chat-root.chat-files-open.artifact-open .main { right: 736px; }
.chat-root.chat-files-open.artifact-open.artifact-expanded .main { right: calc(70vw + 300px); }

/* Rails float over the left/right edges at fixed widths. */
.shell :deep(.history) {
  position: absolute;
  top: 0; bottom: 0; left: 0;
  width: 260px;
  z-index: 6;
}
/* The drawer sizes itself (420px + 8px margins = the 436px .main leaves free);
   this only docks it to the right edge. */
.shell :deep(.sd-artifact-panel) {
  position: absolute;
  top: 0; right: 0;
  z-index: 6;
}
.chat-root.chat-files-open .shell :deep(.sd-artifact-panel) { right: 300px; }

@media (max-width: 1200px) {
}
@media (max-width: 1000px) {
  .shell :deep(.chat-files-drawer) { display: none; }
  .chat-root.chat-files-open .main { right: 0; }
  .chat-root.chat-files-open.artifact-open .main { right: 436px; }
  .chat-root.chat-files-open.artifact-open.artifact-expanded .main { right: 70vw; }
  .chat-root.chat-files-open .shell :deep(.artifact) { right: 0; }
}

/* ─── Side dock: the right drawer holds the tabs; the message box stays at the bottom ─── */
/* Its width is a saved share of the chat area (dragged on its edge), kept between 340px and 70%. */
.chat-root { --side-dock-w: clamp(340px, calc(var(--side-ratio, 0.32) * 100%), 70%); }
.chat-root.dock-side .main { right: var(--side-dock-w, 440px); }
.chat-root.dock-side .shell :deep(.sdk-embed .chat-files-drawer) {
  position: static; display: flex; width: auto; height: 100%; border-left: 0; background: none; backdrop-filter: none;
}
.chat-root.dock-side .shell :deep(.sdk-embed .sd-artifact-panel) {
  position: static; width: auto !important; height: 100%; margin: 0; border-radius: 0; box-shadow: none; background: none; backdrop-filter: none;
}
</style>
