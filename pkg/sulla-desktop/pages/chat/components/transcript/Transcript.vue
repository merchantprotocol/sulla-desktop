<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Transcript — container. Iterates `controller.messages.value` and
  hands each to MessageRouter. Owns scroll behavior.
-->
<template>
  <div class="transcript transcript-standard">
    <div
      ref="scroller"
      class="scroller"
      :class="{ 'has-scroll-pill': showPill, 'has-aside': Boolean($slots.aside) }"
    >
      <!--
        Sticky layer inside the scroller (the worker chart): it stays put
        over the right gutter while the messages scroll under it, and the
        scroller's scrollbar stays at the far right, after it.
      -->
      <div v-if="$slots.aside" class="scroller-aside">
        <slot name="aside" />
      </div>
      <div ref="dialogue" class="chat-dialogue">
        <!-- Time marker for today (phase-0 scaffold) -->
        <TimeMarker
          v-if="showTodayMarker"
          :label="todayLabel"
        />

        <DetailedTimeline
          v-if="reportingLevel === 'debug'"
          :items="detailedTimeline"
          :segments="detailedSegments"
          :window-start="detailedWindow.start"
          :window-end="detailedWindow.end"
          :top-spacer="detailedWindow.topSpacer"
          :bottom-spacer="detailedWindow.bottomSpacer"
          :browser-sessions="browserSessions"
          :toast-controller="actionToasts"
          :register-element="registerDetailedJumpElement"
          :register-window-element="registerDetailedWindowElement"
          @stop="controller.stop()"
          @resend="resend"
          @toggle-browser="browserExpansion.toggle($event)"
        />
        <template v-else>
          <div
            v-if="standardWindow.topSpacer > 0"
            class="transcript-window-spacer"
            :style="{ height: `${standardWindow.topSpacer}px` }"
            aria-hidden="true"
          />
          <template v-for="entry in visibleStandardEntries" :key="entry.id">
            <div
              v-if="entry.kind === 'browser'"
              :ref="el => registerStandardRow(entry.id, el)"
              class="report-entry browser-report-entry"
            >
              <AgentBrowserCard
                :session="entry.session"
                :expanded="entry.expanded"
                :store="browserSessions"
                :toast-controller="actionToasts"
                @toggle="browserExpansion.toggle(entry.session.sessionId)"
              />
            </div>
            <div
              v-else-if="entry.kind === 'milestone'"
              :ref="el => registerStandardRow(entry.id, el)"
              class="report-entry milestone-report-entry"
            >
              <ChildJobMilestonePill
                :milestone="entry.milestone"
                :root-thread-id="rootThreadId"
                :expanded="entry.expanded"
                @toggle="milestoneExpansion.toggle($event)"
              />
            </div>
            <div
              v-else
              :ref="el => registerStandardRow(entry.id, el)"
              class="report-entry"
            >
              <span
                v-if="reportLabelVisible(entry)"
                class="report-label"
                :class="{ 'report-label-user': entry.kind === 'card' && entry.message.kind === 'user' }"
              >{{ entry.label }}</span>
              <MessageRouter
                v-if="entry.kind === 'card'"
                :msg="entry.message"
                :streaming-paragraph-break="reporting.isStreamingContinuation(transcriptEntries, transcriptEntryIndex.get(entry.id) ?? -1)"
              >
                <template v-if="replyCitations.byReply.has(entry.id)" #sources>
                  <div
                    v-for="citation in replyCitations.byReply.get(entry.id)"
                    :key="citation.id"
                    :ref="el => jumper.register(citation.id, el)"
                  >
                    <CitationRow :msg="citation" />
                  </div>
                </template>
              </MessageRouter>
              <div v-else class="report-activity">
                <span class="report-activity-text">{{ entry.text }}</span>
              </div>
            </div>
          </template>
          <div
            v-if="standardWindow.bottomSpacer > 0"
            class="transcript-window-spacer"
            :style="{ height: `${standardWindow.bottomSpacer}px` }"
            aria-hidden="true"
          />
          <div v-if="waiting && typingIndicator.waitingFallbackVisible" :key="waiting.since" class="report-entry">
            <span class="report-label">Status</span>
            <TurnWaiting
              :since="waiting.since"
              :can-resend="!waiting.message.attachments?.length"
              @stop="controller.stop()"
              @resend="resend"
            />
          </div>
        </template>
        <!-- One tail indicator in every reporting mode; it replaces the waiting row while it renders. -->
        <TypingBubble
          v-if="typingIndicator.shouldRender"
          :state="typingIndicator"
          :can-stop="controller.isRunning.value"
          :can-check-status="!controller.remoteRunning.value"
          :checking-status="manualChecking"
          @stop="controller.stop()"
          @retry="resend"
          @check-status="checkRunState"
        />
      </div>
    </div>

    <!--
      Outside the scroller so it stays put while the transcript scrolls,
      pinned just above the composer (see ScrollPill / --composer-h).
    -->
    <ScrollPill
      :visible="showPill"
      standard
      @jump="scrollToBottom"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, provide, ref, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import AgentBrowserCard from '../browser/AgentBrowserCard.vue';
import ChildJobMilestonePill from './ChildJobMilestonePill.vue';
import { ChildJobMilestoneExpansionState, ChildJobMilestoneProjection, type StandardTranscriptEntry } from './ChildJobMilestoneProjection';
import MessageRouter from './MessageRouter.vue';
import DetailedTimeline from './DetailedTimeline.vue';
import CitationRow from '../citation/CitationRow.vue';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ReplyCitationProjection } from './ReplyCitationProjection';
import { DetailedTraceProjection } from './DetailedTraceProjection';
import { DetailedTimelineProjection, DetailedTimelineSegmenter, type DetailedTimelineItem } from './DetailedTimelineProjection';
import { TranscriptWindowingController } from './TranscriptWindowingController';
import { PaintOrTimeoutGate } from '../../services/PaintOrTimeoutGate';
import { TRANSCRIPT_SCROLL_MEMORY_KEY, TranscriptScrollMemory } from './TranscriptScrollMemory';
import { TranscriptScrollReleaseSaver } from './TranscriptScrollReleaseSaver';
import ScrollPill from './ScrollPill.vue';
import TimeMarker from './TimeMarker.vue';
import TurnWaiting from './TurnWaiting.vue';
import TypingBubble from './TypingBubble.vue';
import { TranscriptReporting, type TranscriptEntry } from './toolGroups';
import { useResultActivity } from '../../composables/useResultActivity';
import { THREAD_AGENT_ACTIVITY_KEY } from '../../composables/useThreadAgentActivity';
import { ChatDecisions } from '../../composables/useChatDecisions';
import { ApprovalTranscriptProjector } from '../../services/ApprovalTranscriptProjector';
import { CHAT_RUN_STATE_RECONCILER_KEY } from '../../services/ChatRunStateReconciler';
import { useScrollAnchor } from '../../composables/useScrollAnchor';
import { useChatController } from '../../controller/useChatController';
import { LineTimeKey, LineTimes } from '../../messages/lineTime';
import { waitingOn } from '../../messages/waitingStatus';
import { TranscriptJump } from '../../messages/transcriptJump';
import type { ReportingLevel } from '../../models/ReportingLevel';
import type { UserMessage } from '../../models/Message';
import { TypingIndicatorState } from './TypingIndicatorState';
import { TypingIndicatorInputBuilder } from './TypingIndicatorInputBuilder';
import { ChatStallTraceClient } from '../../services/ChatStallTraceClient';
import { CHAT_ACTION_TOAST_KEY } from '../../services/browser/ChatActionToastController';
import { INLINE_BROWSER_SESSION_STORE_KEY } from '../../services/browser/InlineBrowserSessionStore';
import { InlineBrowserCardExpansionState, InlineBrowserTranscriptProjection } from '../../services/browser/InlineBrowserTranscriptProjection';

const props = defineProps<{ reportingLevel: ReportingLevel }>();
const controller = useChatController();
const reconciler = inject(CHAT_RUN_STATE_RECONCILER_KEY, null);
const browserSessions = inject(INLINE_BROWSER_SESSION_STORE_KEY);
if (!browserSessions) throw new Error('Transcript requires the ChatPage inline browser session store.');
const actionToasts = inject(CHAT_ACTION_TOAST_KEY);
if (!actionToasts) throw new Error('Transcript requires the ChatPage chat action toast controller.');
const browserExpansion = new InlineBrowserCardExpansionState();
const browserProjection = new InlineBrowserTranscriptProjection();
const milestoneExpansion = new ChildJobMilestoneExpansionState();
const milestoneProjection = new ChildJobMilestoneProjection();
const rootThreadId = computed(() => controller.thread.value.backendThreadId ?? controller.thread.value.id);
const chatBrowserSessions = computed(() => browserSessions.forThread(rootThreadId.value));
watch(rootThreadId, rootId => {
  milestoneExpansion.sync(rootId);
  void browserSessions.load(rootId);
}, { immediate: true });
watch(chatBrowserSessions, sessions => browserExpansion.sync(sessions, rootThreadId.value), { immediate: true });
const scroller = ref<HTMLElement | null>(null);
const manualChecking = computed(() => reconciler?.checking.value ?? false);
const dialogue = ref<HTMLElement | null>(null);
const inheritedScrollMemory = inject<TranscriptScrollMemory | undefined>(TRANSCRIPT_SCROLL_MEMORY_KEY, undefined);
const scrollMemory = inheritedScrollMemory ?? new TranscriptScrollMemory(typeof window === 'undefined' ? undefined : window.localStorage);
// A released hidden tab closes its webContents without unmounting Vue; save the anchor first.
const scrollReleaseSaver = new TranscriptScrollReleaseSaver(
  () => saveScrollPosition(controller.thread.value.id),
  typeof window === 'undefined' ? undefined : window,
  typeof document === 'undefined' ? undefined : document,
  ipcRenderer as any,
);
const reporting = new TranscriptReporting();
const decisions = ChatDecisions.useChatDecisions();
const approvalProjector = new ApprovalTranscriptProjector();
const traceProjection = new DetailedTraceProjection();
const timelineProjection = new DetailedTimelineProjection(traceProjection, reporting);
const citationProjection = new ReplyCitationProjection();
const mainDecisionTranscript = inject('chat:main-decision-transcript', ref(false));
const agentState = inject(AGENT_STATE_CLIENT_KEY, undefined);
const threadAgentActivity = inject(THREAD_AGENT_ACTIVITY_KEY, undefined);
const { activity: resultActivity } = useResultActivity();

const transcriptMessages = computed(() => approvalProjector.project(
  controller.messages.value,
  decisions.decisions.value,
  controller.thread.value.backendThreadId ?? controller.thread.value.id,
  mainDecisionTranscript.value,
));
const transcriptDecisionRecords = computed(() => transcriptMessages.value.flatMap(message => {
  if (message.kind !== 'tool_question' || !message.questionId) return [];
  const record = decisions.inlineRecord(message.questionId, 'question');
  return record ? [record] : [];
}));
const transcriptEntries = computed(() => reporting.standardEntries(
  transcriptMessages.value,
  props.reportingLevel,
  item => !!resultActivity(item).decision,
  transcriptDecisionRecords.value,
  controller.isRunning.value,
));
const transcriptEntryIndex = computed(() => new Map(transcriptEntries.value.map((entry, index) => [entry.id, index] as const)));
const milestoneAgents = computed(() => threadAgentActivity?.projection.value.agents.map(agent => agent.row) ?? agentState?.snapshot.value.rows ?? []);
const renderedEntries = computed<StandardTranscriptEntry[]>(() => milestoneProjection.project(
  browserProjection.project(
    transcriptEntries.value,
    chatBrowserSessions.value,
    rootThreadId.value,
    browserExpansion,
  ),
  {
    rootThreadId: rootThreadId.value,
    agents: milestoneAgents.value,
    traceHistories: threadAgentActivity?.traceHistories.value,
    messages: transcriptMessages.value,
    alreadyScoped: Boolean(threadAgentActivity),
  },
  milestoneExpansion,
));
const replyCitations = computed(() => citationProjection.project(transcriptEntries.value));
function reportLabelVisible(entry: TranscriptEntry): boolean {
  if (entry.kind !== 'card') return true;
  if (entry.message.kind === 'proactive' && entry.message.result) return false;
  return !['Message', 'Reply', 'Evidence', 'Handoff'].includes(entry.label);
}
const { showPill, scrollToBottom: followToBottom, isFollowingBottom } = useScrollAnchor(scroller, transcriptEntries);
const paintGate = new PaintOrTimeoutGate(undefined, 50);
let lastReadyScrollerHeight = 0;

// Detailed activity has its own timestamps; only cards participate in
// the existing shared card-minute stamps.
const times = computed(() => LineTimes.lineTimes(transcriptEntries.value.filter(entry => entry.kind === 'card').map(entry => ({
  id: entry.id,
  at: LineTimes.idTime(entry.sourceId) ?? entry.createdAt,
}))));
provide(LineTimeKey, id => times.value.get(id));

// "Jump to" from the side dock, status line or quick switcher: whichever
// transcript shows the message scrolls to it.
const jumper = new TranscriptJump();
async function onJump(event: Event): Promise<void> {
  const messageId = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
  if (!messageId) return;
  const id = String(messageId);
  const entries = props.reportingLevel === 'debug' ? detailedJumpEntries() : transcriptEntries.value;
  const windowing = activeWindowing();
  let index = windowing.indexOfAnchorMessage(id);
  if (index === undefined && props.reportingLevel !== 'debug') {
    const parentReplyId = [...replyCitations.value.byReply.entries()]
      .find(([, citations]) => citations.some(citation => String(citation.id) === id))?.[0];
    if (parentReplyId) index = standardWindowing.indexOf(parentReplyId);
  }
  const el = scroller.value;
  if (el && index !== undefined && windowing.scrollIndexIntoView(el, activeListStart(), index)) {
    refreshWindowing();
    await nextTick();
  }
  jumper.jump(entries, id, matchMedia('(prefers-reduced-motion: reduce)').matches);
}
let loadingOlder = false;
let historyExhausted = false;
watch(() => controller.hasMoreOlder, hasMore => {
  if (hasMore) historyExhausted = false;
}, { flush: 'sync' });
let pageEpoch = 0;
let restoreGeneration = 0;
let pendingRestoreThreadId: string | null = null;
watch(() => controller.thread.value.id, (_, previousThreadId) => {
  saveScrollPosition(previousThreadId);
  pageEpoch++;
  restoreGeneration++;
  pendingRestoreThreadId = null;
  loadingOlder = false;
  historyExhausted = false;
  reconciler?.setStalled(false);
  resetWindowingControllers();
  void nextTick().then(() => restoreSavedScrollPosition(controller.thread.value.id));
}, { flush: 'sync' });
async function loadOlderOnScroll(): Promise<void> {
  const el = scroller.value;
  if (!el) return;
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) controller.releaseOlderPages();
  if (loadingOlder || historyExhausted || el.scrollTop >= 200) return;
  const messages = controller.messages.value;
  const oldest = messages[0];
  if (!oldest) return;
  const threadId = controller.thread.value.id;
  const epoch = pageEpoch;
  if (!controller.hasMoreOlder) { historyExhausted = true; return; }
  loadingOlder = true;
  try {
    const anchor = activeWindowing().captureAnchor(el);
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    // Controller-owned keyset paging: the cursor lives in ChatController, never here.
    const added = await controller.loadOlder(50);
    if (epoch !== pageEpoch || controller.thread.value.id !== threadId) return;
    if (!controller.hasMoreOlder) historyExhausted = true;
    if (!added) return;
    await nextTick();
    if (epoch !== pageEpoch) return;
    refreshWindowing();
    if (!anchor || !await restoreVisibleAnchor(anchor, threadId)) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
  } finally { if (epoch === pageEpoch) loadingOlder = false; }
}
onMounted(async () => {
  window.addEventListener('chat:jump-to-message', onJump);
  document.addEventListener('visibilitychange', onDocumentVisibilityChange);
  scroller.value?.addEventListener('scroll', onTranscriptScroll, { passive: true });
  scroller.value?.addEventListener('wheel', cancelPendingRestore, { passive: true });
  scroller.value?.addEventListener('touchstart', cancelPendingRestore, { passive: true });
  scroller.value?.addEventListener('pointerdown', cancelPendingRestore, { passive: true });
  scroller.value?.addEventListener('keydown', cancelPendingRestore, { passive: true });
  scrollReleaseSaver.attach();
  attachWindowingObservers();
  await nextTick();
  refreshWindowing();
  await restoreSavedScrollPosition(controller.thread.value.id);
});
onActivated(() => {
  document.addEventListener('visibilitychange', onDocumentVisibilityChange);
  scrollReleaseSaver.attach();
  attachWindowingObservers();
  refreshWindowing();
  void restoreSavedScrollPosition(controller.thread.value.id);
});
onDeactivated(() => {
  document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
  saveScrollPosition(controller.thread.value.id);
  detachWindowingObservers();
  // A kept-alive, detached transcript has no live layout to capture on a later release.
  scrollReleaseSaver.detach();
});
onBeforeUnmount(() => {
  saveScrollPosition(controller.thread.value.id);
  scrollReleaseSaver.detach();
  pageEpoch++;
  restoreGeneration++;
  window.removeEventListener('chat:jump-to-message', onJump);
  document.removeEventListener('visibilitychange', onDocumentVisibilityChange);
  scroller.value?.removeEventListener('scroll', onTranscriptScroll);
  scroller.value?.removeEventListener('wheel', cancelPendingRestore);
  scroller.value?.removeEventListener('touchstart', cancelPendingRestore);
  scroller.value?.removeEventListener('pointerdown', cancelPendingRestore);
  scroller.value?.removeEventListener('keydown', cancelPendingRestore);
  detachWindowingObservers();
  disposeWindowingControllers();
});

// Sent but nothing back yet: show a live "working" row instead of nothing.
const waiting = computed(() => waitingOn(controller.messages.value, controller.isRunning.value));
const detailedTimeline = computed(() => browserProjection.projectDetailed(
  timelineProjection.project(
    transcriptMessages.value,
    transcriptEntries.value,
    agentState?.snapshot.value.rows,
    typingIndicator.waitingFallbackVisible ? waiting.value : null,
    threadAgentActivity?.traceHistories.value,
  ),
  chatBrowserSessions.value,
  rootThreadId.value,
  browserExpansion,
));
interface DetailedWindowEntry {
  id: string;
  item: DetailedTimelineItem;
  anchorMessageId?: string;
  spacingBefore: number;
  spacingAfter: number;
}

const detailedSegmenter = new DetailedTimelineSegmenter();
const detailedSegments = computed(() => detailedSegmenter.segment(detailedTimeline.value));
const detailedWindowEntries = computed<DetailedWindowEntry[]>(() => {
  const firstEventIds = new Set(detailedSegments.value.flatMap(segment => segment.items[0] ? [segment.items[0].id] : []));
  const segmentEndIds = new Set(detailedSegments.value.flatMap(segment => {
    const lastRow = segment.items[segment.items.length - 1] ?? segment.header;
    return lastRow ? [lastRow.id] : [];
  }));
  return detailedTimeline.value.map(item => ({
    id: item.id,
    item,
    ...(item.kind === 'message' ? { anchorMessageId: item.entry.sourceId }
      : item.kind === 'trace' ? { anchorMessageId: item.row.sourceMessageId }
        : item.kind === 'waiting' ? { anchorMessageId: String(item.message.id) } : {}),
    spacingBefore: firstEventIds.has(item.id) ? 6 : 0,
    spacingAfter: segmentEndIds.has(item.id) ? 8 : 0,
  }));
});
const standardWindowEntries = computed(() => renderedEntries.value.filter(entry =>
  entry.kind === 'browser' || entry.kind === 'milestone' || !replyCitations.value.attached.has(entry.id)));
const windowingRevision = ref(0);
const resizeObserverFactory = typeof ResizeObserver === 'undefined'
  ? undefined
  : (callback: ResizeObserverCallback) => new ResizeObserver(callback);
const standardWindowing = new TranscriptWindowingController<StandardTranscriptEntry>({
  idOf: entry => entry.id,
  anchorMessageIdOf: entry => (entry.kind === 'browser' || entry.kind === 'milestone') ? undefined : entry.sourceId,
  estimateHeightOf: entry => {
    if (entry.kind === 'browser') return entry.expanded ? 320 : 74;
    if (entry.kind === 'milestone') return entry.expanded ? 220 : 52;
    if (entry.kind === 'activity') return 36;
    switch (entry.message.kind) {
      case 'user': return 68;
      case 'sulla': case 'html': case 'streaming': case 'proactive': return 160;
      default: return 96;
    }
  },
  onChange: () => { windowingRevision.value++; },
  onScrollerReady,
  overscan: 8,
  gap: 18,
  ...(resizeObserverFactory ? { resizeObserverFactory } : {}),
});
const detailedWindowing = new TranscriptWindowingController<DetailedWindowEntry>({
  idOf: entry => entry.id,
  anchorMessageIdOf: entry => entry.anchorMessageId,
  estimateHeightOf: entry => {
    switch (entry.item.kind) {
      case 'header': return 48 + entry.spacingAfter;
      case 'trace': return 38 + entry.spacingAfter;
      case 'browser': return (entry.item.expanded ? 320 : 74) + entry.spacingAfter;
      case 'waiting': return 80 + entry.spacingAfter;
      case 'message': return (entry.item.entry.kind === 'activity' ? 36
        : entry.item.entry.message.kind === 'user' ? 108 : 140) + entry.spacingAfter;
    }
  },
  spacingBeforeOf: entry => entry.spacingBefore,
  onChange: () => { windowingRevision.value++; },
  onScrollerReady,
  overscan: 8,
  ...(resizeObserverFactory ? { resizeObserverFactory } : {}),
});
watch(standardWindowEntries, entries => standardWindowing.setItems(entries), { immediate: true, flush: 'sync' });
watch(() => props.reportingLevel, async () => { await nextTick(); refreshWindowing(); }, { flush: 'post' });
const standardWindow = computed(() => { void windowingRevision.value; return standardWindowing.window; });
const detailedWindow = computed(() => { void windowingRevision.value; return detailedWindowing.window; });
const visibleStandardEntries = computed(() => {
  void windowingRevision.value;
  const { start, end } = standardWindowing.window;
  return standardWindowEntries.value.slice(start, end);
});

function resetWindowingControllers(): void {
  standardWindowing.reset();
  detailedWindowing.reset();
}

function disposeWindowingControllers(): void {
  standardWindowing.dispose();
  detailedWindowing.dispose();
}

function standardListStart(): number {
  const el = scroller.value;
  const root = dialogue.value;
  if (!el || !root) return 0;
  const marker = root.querySelector<HTMLElement>('.time-marker');
  const scrollerTop = el.getBoundingClientRect().top;
  if (!marker) return root.getBoundingClientRect().top - scrollerTop + el.scrollTop;
  const markerStyle = marker.ownerDocument.defaultView?.getComputedStyle(marker);
  const dialogueStyle = root.ownerDocument.defaultView?.getComputedStyle(root);
  const marginBottom = Number.parseFloat(markerStyle?.marginBottom ?? '0') || 0;
  const rowGap = Number.parseFloat(dialogueStyle?.rowGap ?? '18') || 18;
  return marker.getBoundingClientRect().bottom - scrollerTop + el.scrollTop + marginBottom + rowGap;
}

function detailedListStart(): number {
  const el = scroller.value;
  const root = dialogue.value?.querySelector<HTMLElement>('.dtr-conversation');
  if (!el || !root) return 0;
  const style = root.ownerDocument.defaultView?.getComputedStyle(root);
  const paddingTop = Number.parseFloat(style?.paddingTop ?? '0') || 0;
  return root.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop + paddingTop;
}

function activeWindowing(): TranscriptWindowingController<StandardTranscriptEntry> | TranscriptWindowingController<DetailedWindowEntry> {
  return props.reportingLevel === 'debug' ? detailedWindowing : standardWindowing;
}

function activeListStart(): number {
  return props.reportingLevel === 'debug' ? detailedListStart() : standardListStart();
}

function refreshWindowing(): void {
  const el = scroller.value;
  if (!el) return;
  activeWindowing().refreshViewport(el, activeListStart());
}

function attachWindowingObservers(): void {
  const el = scroller.value;
  if (!el) return;
  standardWindowing.attachScroller(el, standardListStart);
  detailedWindowing.attachScroller(el, detailedListStart);
}

function detachWindowingObservers(): void {
  standardWindowing.detachScroller();
  detailedWindowing.detachScroller();
  lastReadyScrollerHeight = 0;
}

function onScrollerReady(el: HTMLElement): void {
  const height = el.clientHeight;
  if (height <= 0 || height === lastReadyScrollerHeight) return;
  lastReadyScrollerHeight = height;
  const threadId = controller.thread.value.id;
  const restoreEpoch = restoreGeneration;
  // The scroller's ResizeObserver runs before Vue paints the newly-sized
  // window. Wait for that render before pinning the virtual window at the end.
  void nextTick().then(() => {
    if (scroller.value !== el || el.clientHeight <= 0 || height !== lastReadyScrollerHeight ||
      threadId !== controller.thread.value.id || restoreEpoch !== restoreGeneration) return;
    if (pendingRestoreThreadId === threadId || scrollMemory.get(threadId)) {
      pendingRestoreThreadId = threadId;
      void restoreSavedScrollPosition(threadId);
    } else if (isFollowingBottom()) {
      scrollToBottom();
    }
  });
}

function onDocumentVisibilityChange(): void {
  if (document.visibilityState === 'visible') refreshWindowing();
}

function onTranscriptScroll(): void {
  refreshWindowing();
  void loadOlderOnScroll();
}

function cancelPendingRestore(): void {
  restoreGeneration++;
  pendingRestoreThreadId = null;
}

function saveScrollPosition(threadId: string): void {
  const el = scroller.value;
  if (!el) return;
  const anchor = activeWindowing().captureAnchor(el);
  if (anchor) scrollMemory.save(threadId, anchor);
}

async function restoreVisibleAnchor(anchor: { anchorMessageId: string; offset: number }, threadId: string): Promise<boolean> {
  const el = scroller.value;
  if (!el || controller.thread.value.id !== threadId) return false;
  const windowing = activeWindowing();
  if (!windowing.restoreAnchor(el, activeListStart(), anchor.anchorMessageId, anchor.offset)) return false;
  await nextTick();
  await paintGate.wait();
  if (controller.thread.value.id !== threadId) return false;
  windowing.restoreAnchor(el, activeListStart(), anchor.anchorMessageId, anchor.offset);
  refreshWindowing();
  return true;
}

async function loadPagesUntilAnchor(threadId: string, anchorMessageId: string, generation: number): Promise<void> {
  const maxPages = 4;
  const maxRows = 200;
  let pagesLoaded = 0;
  let rowsLoaded = 0;
  while (generation === restoreGeneration && controller.thread.value.id === threadId &&
    activeWindowing().indexOfAnchorMessage(anchorMessageId) === undefined) {
    if (controller.messages.value.some(message => String(message.id) === anchorMessageId)) {
      scrollMemory.forget(threadId);
      void scrollToBottom();
      return;
    }
    if (!controller.hasMoreOlder) {
      historyExhausted = true;
      scrollMemory.forget(threadId);
      void scrollToBottom();
      return;
    }
    if (pagesLoaded >= maxPages || rowsLoaded >= maxRows) break;
    const added = await controller.loadOlder(Math.min(50, maxRows - rowsLoaded));
    pagesLoaded++;
    if (generation !== restoreGeneration || controller.thread.value.id !== threadId) return;
    rowsLoaded += added;
    if (!controller.hasMoreOlder) historyExhausted = true;
    await nextTick();
    refreshWindowing();
  }
  if (generation === restoreGeneration && controller.thread.value.id === threadId &&
    activeWindowing().indexOfAnchorMessage(anchorMessageId) === undefined) {
    scrollMemory.forget(threadId);
    void scrollToBottom();
  }
}

async function restoreSavedScrollPosition(threadId: string): Promise<void> {
  const position = scrollMemory.get(threadId);
  const el = scroller.value;
  if (!position || !el) {
    if (pendingRestoreThreadId === threadId) pendingRestoreThreadId = null;
    if (!position && el) void scrollToBottom();
    return;
  }
  pendingRestoreThreadId = threadId;
  const generation = ++restoreGeneration;
  await nextTick();
  await paintGate.wait();
  if (generation !== restoreGeneration || controller.thread.value.id !== threadId) return;
  if (activeWindowing().indexOfAnchorMessage(position.anchorMessageId) === undefined) {
    await loadPagesUntilAnchor(threadId, position.anchorMessageId, generation);
    await nextTick();
  }
  if (generation !== restoreGeneration || controller.thread.value.id !== threadId) return;
  // Mark this programmatic return as a reader-position change so the existing
  // stick-to-bottom controller does not immediately pull the restored chat down.
  if (el.clientHeight > 0) {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 0 }));
  }
  if (activeWindowing().restoreAnchor(el, activeListStart(), position.anchorMessageId, position.offset)) {
    await nextTick();
    refreshWindowing();
    if (el.clientHeight > 0 && pendingRestoreThreadId === threadId) pendingRestoreThreadId = null;
  }
}

function scrollToBottom(): void {
  void followToBottom();
  const el = scroller.value;
  if (el?.clientHeight) activeWindowing().pinWindowToEnd(el);
}

function registerStandardRow(id: string, element: unknown): void {
  jumper.register(id, element);
  standardWindowing.registerElement(id, element);
}

function registerDetailedJumpElement(id: string, element: unknown): void { jumper.register(id, element); }

function registerDetailedWindowElement(id: string, element: unknown): void {
  detailedWindowing.registerElement(id, element);
}

function detailedJumpEntries(): Array<{ id: string; sourceId?: string }> {
  const entries: Array<{ id: string; sourceId?: string }> = [];
  for (const item of detailedTimeline.value) {
    if (item.kind === 'header') continue;
    if (item.kind === 'trace') entries.push({ id: item.row.id, sourceId: item.row.sourceMessageId });
    else if (item.kind === 'message') entries.push({ id: item.entry.id, sourceId: item.entry.sourceId });
    else if (item.kind === 'waiting') entries.push({ id: item.id, sourceId: String(item.message.id) });
    else entries.push({ id: item.id, sourceId: item.id });
  }
  return entries;
}
function resend(): void {
  const message = waiting.value?.message ?? latestUserMessage.value;
  if (!message?.text.trim() || message.attachments?.length) return;
  if (controller.isRunning.value) controller.stop();
  controller.send(message.text);
}

const latestUserMessage = computed(() => [...controller.messages.value].reverse().find((message): message is UserMessage => message.kind === 'user'));
const canRetryLatestUserMessage = computed(() => {
  const message = latestUserMessage.value;
  return Boolean(message?.text.trim() && !message.attachments?.length);
});

const traceClient = new ChatStallTraceClient(ipcRenderer);
const typingState = new TypingIndicatorState(undefined, transition => {
  traceClient.record({
    threadId: controller.thread.value.backendThreadId ?? controller.thread.value.id,
    ...(transition.clientRunId ? { clientRunId: transition.clientRunId } : {}),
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
const typingIndicator = typingState.state;
const typingInputBuilder = new TypingIndicatorInputBuilder(reporting);
const typingInput = computed(() => typingInputBuilder.build({
  threadId: controller.thread.value.id,
  threadUpdatedAt: controller.thread.value.updatedAt,
  reportingLevel: props.reportingLevel,
  runState: controller.runState.value,
  // Remote/mobile-driven runs never touch the local runState; the composer's remote session publishes them here.
  remoteRunning: controller.remoteRunning.value,
  messages: controller.messages.value,
  agents: threadAgentActivity?.projection.value.agents ?? [],
  waiting: waiting.value !== null,
  retryAvailable: canRetryLatestUserMessage.value,
}));
watch(typingInput, input => typingState.update(input), { immediate: true, flush: 'sync' });
async function checkRunState(): Promise<void> {
  if (controller.remoteRunning.value) return;
  await reconciler?.checkNow({ manual: true });
}
watch(() => typingInput.value.needsRunStateVerification, needsVerification => {
  if (needsVerification && !controller.remoteRunning.value) void reconciler?.checkNow();
}, { immediate: true, flush: 'sync' });
watch(() => typingIndicator.kind === 'stalled' && !controller.remoteRunning.value, stalled => {
  reconciler?.setStalled(stalled);
  if (stalled) void reconciler?.checkNow();
}, { immediate: true, flush: 'sync' });
// The detailed timeline reads typingIndicator, so its eager window watcher must run after
// typingIndicator is declared; registering it earlier threw a TDZ ReferenceError on mount.
watch(detailedWindowEntries, entries => detailedWindowing.setItems(entries), { immediate: true, flush: 'sync' });
const stopSnapshotUnsubscribe = controller.on('stopRequested', () => {
  const snapshot = typingInput.value;
  if (!controller.isRunning.value && !controller.remoteRunning.value) return;
  const now = Date.now();
  const lastActivityAt = snapshot.activityAt > 0 ? snapshot.activityAt : now;
  traceClient.record({
    threadId: controller.thread.value.backendThreadId ?? controller.thread.value.id,
    ...(snapshot.clientRunId ? { clientRunId: snapshot.clientRunId } : {}),
    phase: 'stop_snapshot', source: 'user_stop',
    activitySource: snapshot.activitySource ?? 'unknown',
    quietMs: Math.max(0, now - lastActivityAt),
    lastActivityAt,
    at: now,
  });
});
onBeforeUnmount(() => {
  reconciler?.setStalled(false);
  typingState.dispose();
  stopSnapshotUnsubscribe();
});

const showTodayMarker = computed(() => controller.messages.value.length > 0);
const todayLabel = computed(() => {
  const d = new Date();
  const h = d.getHours() % 12 || 12;
  const m = String(d.getMinutes()).padStart(2, '0');
  const ampm = d.getHours() >= 12 ? 'PM' : 'AM';
  return `Today · ${ h }:${ m } ${ ampm }`;
});

defineExpose({ scroller, scrollToBottom });
</script>

<style scoped>
.transcript {
  position: absolute;
  top: 0; left: 0; right: 0; bottom: 0;
}
.scroller {
  position: absolute;
  top: 0; left: 0; right: 0; bottom: 0;
  overflow-y: auto; overflow-x: hidden;
  padding: 96px 8% var(--scroller-pad-b, 240px);
  scroll-behavior: smooth;
  /* Messages fade out just above the message box instead of running up
     against (or behind) it. --composer-h is the box's live height. */
  --tr-fade-end: calc(var(--composer-h, 140px) - 4px);
  mask-image: linear-gradient(to top, transparent var(--tr-fade-end), #000 calc(var(--tr-fade-end) + 56px));
}
.scroller.has-scroll-pill {
  /* The jump control overlays the transcript; it must not resize the viewport. */
  mask-image: none;
}
.transcript-standard .scroller {
  padding-top: 112px;
}
/*
 * With an aside the scroller drops its side padding so the aside can reach
 * the right edge; the messages get the same 8% inset as margins instead.
 * --chart-gutter-w (set by ChatPage while the chart sits in the gutter)
 * keeps the messages exactly where they were when the chart was a column
 * beside the transcript: 8% of the narrower column on each side, plus the
 * gutter on the right.
 */
.scroller.has-aside { padding-right: 0; padding-left: 0; }
.scroller.has-aside > .chat-dialogue {
  margin-right: calc(8% + 0.92 * var(--chart-gutter-w, 0px));
  margin-left: calc(8% - 0.08 * var(--chart-gutter-w, 0px));
}
/*
 * The aside layer covers the visible transcript from the top edge down to
 * the bottom padding, pinned with sticky. Floated with no width so it takes
 * no room from the messages; its children position against it.
 */
.scroller-aside {
  position: sticky;
  top: 0;
  z-index: 20;
  float: right;
  width: 0;
  height: calc(100% + 96px);
  margin-top: -96px;
}
.transcript-standard .scroller-aside {
  height: calc(100% + 112px);
  margin-top: -112px;
}
/* The jump pill stays centred over the messages, not the gutter. */
.transcript :deep(.scroll-pill) { left: calc(50% - var(--chart-gutter-w, 0px) / 2); }
.report-entry { display: flex; flex-direction: column; min-width: 0; }
.transcript-window-spacer { box-sizing: border-box; width: 100%; flex: none; pointer-events: none; }
.report-label {
  color: var(--text-muted); margin-bottom: 4px;
  font: 10px var(--font-mono, ui-monospace, monospace); letter-spacing: .06em;
  text-transform: uppercase;
}
.report-label-user { align-self: flex-end; }
.report-activity { color: var(--text-secondary); font-size: 13px; }
.report-activity-time { margin-inline-start: 8px; color: var(--text-muted); }
.scroller::-webkit-scrollbar { width: 8px; }
.scroller::-webkit-scrollbar-track { background: transparent; }
.scroller::-webkit-scrollbar-thumb { background: var(--accent-dim); border-radius: 4px; }
.scroller::-webkit-scrollbar-thumb:hover { background: var(--accent-glow); }
</style>
