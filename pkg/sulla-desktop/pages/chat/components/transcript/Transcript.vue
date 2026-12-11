<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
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
      <div class="chat-dialogue">
        <!-- Time marker for today (phase-0 scaffold) -->
        <TimeMarker
          v-if="showTodayMarker"
          :label="todayLabel"
        />

        <DetailedTimeline
          v-if="reportingLevel === 'debug'"
          :items="detailedTimeline"
          :browser-sessions="browserSessions"
          :toast-controller="actionToasts"
          :register-element="(id, element) => jumper.register(id, element)"
          @stop="controller.stop()"
          @resend="resend"
          @toggle-browser="browserExpansion.toggle($event)"
        />
        <template v-else>
          <template v-for="(entry, index) in renderedEntries" :key="entry.id">
            <div
              v-if="entry.kind === 'browser'"
              :ref="el => jumper.register(entry.id, el)"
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
              v-else-if="!replyCitations.attached.has(entry.id)"
              :ref="el => jumper.register(entry.id, el)"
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
                :streaming-paragraph-break="reporting.isStreamingContinuation(transcriptEntries, transcriptEntries.findIndex(candidate => candidate.id === entry.id))"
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
import { computed, inject, nextTick, onBeforeUnmount, onMounted, provide, ref, watch } from 'vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import AgentBrowserCard from '../browser/AgentBrowserCard.vue';
import MessageRouter from './MessageRouter.vue';
import DetailedTimeline from './DetailedTimeline.vue';
import CitationRow from '../citation/CitationRow.vue';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { ReplyCitationProjection } from './ReplyCitationProjection';
import { DetailedTraceProjection } from './DetailedTraceProjection';
import { DetailedTimelineProjection } from './DetailedTimelineProjection';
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
const rootThreadId = computed(() => controller.thread.value.backendThreadId ?? controller.thread.value.id);
const chatBrowserSessions = computed(() => browserSessions.forThread(rootThreadId.value));
watch(rootThreadId, rootId => { void browserSessions.load(rootId); }, { immediate: true });
watch(chatBrowserSessions, sessions => browserExpansion.sync(sessions, rootThreadId.value), { immediate: true });
const scroller = ref<HTMLElement | null>(null);
const manualChecking = ref(false);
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
const renderedEntries = computed(() => browserProjection.project(
  transcriptEntries.value,
  chatBrowserSessions.value,
  rootThreadId.value,
  browserExpansion,
));
const replyCitations = computed(() => citationProjection.project(transcriptEntries.value));
function reportLabelVisible(entry: TranscriptEntry): boolean {
  if (entry.kind !== 'card') return true;
  if (entry.message.kind === 'proactive' && entry.message.result) return false;
  return !['Message', 'Reply', 'Evidence', 'Handoff'].includes(entry.label);
}
const { showPill, scrollToBottom } = useScrollAnchor(scroller, transcriptEntries);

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
function onJump(event: Event): void {
  const messageId = (event as CustomEvent<{ messageId?: string }>).detail?.messageId;
  if (messageId) jumper.jump(props.reportingLevel === 'debug' ? detailedJumpEntries() : transcriptEntries.value,
    String(messageId), matchMedia('(prefers-reduced-motion: reduce)').matches);
}
let loadingOlder = false;
let historyExhausted = false;
let pageEpoch = 0;
watch(() => controller.thread.value.id, () => {
  pageEpoch++;
  loadingOlder = false;
  historyExhausted = false;
  reconciler?.setStalled(false);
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
  loadingOlder = true;
  try {
    const count = await ipcRenderer.invoke('chat-messages:message-count', threadId);
    if (epoch !== pageEpoch) return;
    if (!count.success || count.count <= messages.length) { historyExhausted = true; return; }
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    const page = await ipcRenderer.invoke('chat-messages:load-before', { threadId, beforeMessageId: oldest.id, limit: 50 });
    if (epoch !== pageEpoch || !page.success) return;
    const older = page.data ?? [];
    controller.prependOlder(older);
    if (older.length < 50) historyExhausted = true;
    await nextTick();
    if (epoch === pageEpoch) el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
  } finally { if (epoch === pageEpoch) loadingOlder = false; }
}
onMounted(() => { window.addEventListener('chat:jump-to-message', onJump); scroller.value?.addEventListener('scroll', loadOlderOnScroll, { passive: true }); });
onBeforeUnmount(() => {
  pageEpoch++;
  window.removeEventListener('chat:jump-to-message', onJump);
  scroller.value?.removeEventListener('scroll', loadOlderOnScroll);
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
  manualChecking.value = true;
  try {
    await reconciler?.checkNow({ manual: true });
  } finally {
    manualChecking.value = false;
  }
}
watch(() => typingInput.value.needsRunStateVerification, needsVerification => {
  if (needsVerification && !controller.remoteRunning.value) void reconciler?.checkNow();
}, { immediate: true, flush: 'sync' });
watch(() => typingIndicator.kind === 'stalled' && !controller.remoteRunning.value, stalled => {
  reconciler?.setStalled(stalled);
  if (stalled) void reconciler?.checkNow();
}, { immediate: true, flush: 'sync' });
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
