<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  MessageRouter — picks the right component for a given Message.kind.

  To add a new kind:
    1. Add a type in models/Message.ts
    2. Add a case below
    3. Done.

  The dedicated `<component :is>` switch keeps the transcript free of
  v-if ladders and keeps kinds orthogonal.
-->
<template>
  <A2aMessage      v-if="msg.metadata?.remoteA2a || msg.metadata?.remoteA2aStop" :msg="msg" />
  <InlineFileMessage v-else-if="msg.kind === 'inline_file_reference'" :reference="{ fileId: msg.fileId, collectionId: msg.collectionId, toolCallId: msg.toolCallId, threadId: msg.threadId }" />
  <PaneReferenceChip v-else-if="msg.kind === 'pane_reference'" :msg="msg" />
  <TurnUser        v-else-if="msg.kind === 'user'"          :msg="msg" @edit="onEdit" />
  <TurnSulla       v-else-if="msg.kind === 'sulla'"    :msg="msg"
    @regenerate="controller.regenerate(msg.id)"
    @pin="controller.togglePin(msg.id)"
  >
    <template v-if="$slots.sources" #sources><slot name="sources" /></template>
  </TurnSulla>
  <div v-else-if="msg.kind === 'html'" class="chat-turn sulla chat-fade-in">
    <InlineReplyBody class="chat-body" :text="msg.html" legacy-html />
    <slot name="sources" />
  </div>
  <TurnStreaming   v-else-if="msg.kind === 'streaming'" :msg="msg" :paragraph-break="streamingParagraphBreak">
    <template v-if="$slots.sources" #sources><slot name="sources" /></template>
  </TurnStreaming>
  <TurnInterim     v-else-if="msg.kind === 'interim'"   :msg="msg" />
  <div v-else-if="msg.kind === 'tool_approval' && decisionId && !inlineRecord && !inboxRecord" class="approval-unavailable" role="status">
    <span>{{ checking ? 'Loading approval details…' : 'Approval details are unavailable.' }}</span>
    <button v-if="checking && decisions.inlineReadFailed.value" type="button" @click="decisions.refreshInline">Retry loading request</button>
  </div>
  <div v-else-if="decisionId && (mainDecisionTranscript || msg.kind === 'tool_approval') && (!inboxRecord || inlineRecord) && (msg.kind === 'tool_approval' || msg.kind === 'tool_question')">
    <DecisionRequestContext
      v-if="descendantContextRecord"
      :record="descendantContextRecord"
      :task="msg.kind === 'tool_question' && TaskAsks.isTask(msg)"
      :now="decisions.now.value"
    />
    <ToolApproval
      v-if="msg.kind === 'tool_approval'"
      :msg="approvalMessage(msg)" :now="decisions.now.value" :blocked="blocked"
      :state-label="decisionLabel" :decide="inlineRecord ? decide : undefined" :show-decide-link="Boolean(inlineRecord)"
    />
    <ToolTask
      v-else-if="TaskAsks.isTask(msg)"
      :key="decisionCardKey"
      :msg="questionMessage(msg)" :draft="questionDraft(msg)"
      :blocked="blocked" :state-label="decisionLabel"
      :submit-answer="inlineRecord ? taskAnswer : undefined"
    />
    <ToolQuestion
      v-else
      :key="decisionCardKey"
      :msg="questionMessage(msg)" :draft="questionDraft(msg)"
      :blocked="blocked" :state-label="decisionLabel"
      :retain-options="!!inlineRecord || checking" :submit-answers="inlineRecord ? answer : undefined"
    />
    <button v-if="checking && decisions.inlineReadFailed.value" type="button" @click="decisions.refreshInline">Retry loading request</button>
  </div>
  <!-- A publish approval always shows its own card (exact draft, then the ask), never a For You reference. -->
  <ToolApproval v-else-if="msg.kind === 'tool_approval' && publishInboxRecord" :msg="msg" :decision="publishInboxRecord" :now="decisions.now.value" />
  <DecisionReference v-else-if="inboxRecord && (msg.kind === 'tool_question' || msg.kind === 'tool_approval')" :msg="msg" />
  <ToolApproval v-else-if="msg.kind === 'tool_approval' && !decisionId" :msg="msg" :now="decisions.now.value" />
  <ToolTask v-else-if="TaskAsks.isTask(msg)" :msg="msg" :draft="questionDraft(msg)" />
  <ToolQuestion v-else-if="msg.kind === 'tool_question'" :msg="msg" :draft="questionDraft(msg)" />
  <PatchBlock      v-else-if="msg.kind === 'patch'"     :msg="msg" />
  <ChannelMessage  v-else-if="msg.kind === 'channel'"   :msg="msg" />
  <CitationRow     v-else-if="msg.kind === 'citation'"  :msg="msg" />
  <MemoryNote      v-else-if="msg.kind === 'memory'"    :msg="msg" />
  <ProactiveCard   v-else-if="msg.kind === 'proactive'" :msg="msg" />
  <HeartbeatMessage v-else-if="msg.kind === 'heartbeat'" :msg="msg" />
  <TtsIndicator    v-else-if="msg.kind === 'tts'"       :msg="msg" />
  <ErrorCard       v-else-if="msg.kind === 'error'"     :msg="msg" @action="onErrorAction" />
  <NoticeCard
    v-else-if="msg.kind === 'notice'"
    :msg="msg" @action="onErrorAction"
  />
  <div v-else />
</template>

<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import { DecisionAttention } from '@pkg/shared/decisionAttention';
import { PublishApprovalViewBuilder } from '@pkg/shared/publishApproval';
import DecisionReference from './DecisionReference.vue';
import DecisionRequestContext from '../tool/DecisionRequestContext.vue';
import InlineReplyBody from './InlineReplyBody.vue';
import InlineFileMessage from '../files/InlineFileMessage.vue';
import PaneReferenceChip from './PaneReferenceChip.vue';
import A2aMessage      from '../channel/A2aMessage.vue';
import ErrorCard       from './ErrorCard.vue';
import NoticeCard      from './NoticeCard.vue';
import TtsIndicator    from './TtsIndicator.vue';
import TurnInterim     from './TurnInterim.vue';
import TurnStreaming   from './TurnStreaming.vue';
import TurnSulla       from './TurnSulla.vue';
import TurnUser        from './TurnUser.vue';
import { ChatDecisions } from '../../composables/useChatDecisions';
import { useChatController } from '../../controller/useChatController';
import { TaskAsks } from '../../messages/taskAsk';
import ChannelMessage  from '../channel/ChannelMessage.vue';
import CitationRow     from '../citation/CitationRow.vue';
import HeartbeatMessage from '../heartbeat/HeartbeatMessage.vue';
import MemoryNote      from '../memory/MemoryNote.vue';
import PatchBlock      from '../patch/PatchBlock.vue';
import ProactiveCard   from '../proactive/ProactiveCard.vue';
import ToolApproval    from '../tool/ToolApproval.vue';
import ToolQuestion    from '../tool/ToolQuestion.vue';
import ToolTask        from '../tool/ToolTask.vue';
import type { CardMessage } from './toolGroups';
import type { ToolApprovalMessage, ToolQuestionAnswerItem, ToolQuestionMessage } from '../../models/Message';

const props = defineProps<{ msg: CardMessage; streamingParagraphBreak?: boolean }>();
const streamingParagraphBreak = computed(() => props.streamingParagraphBreak ?? false);
const controller = useChatController();
const decisions = ChatDecisions.useChatDecisions();
const mainDecisionTranscript = inject('chat:main-decision-transcript', ref(false));
const decisionId = computed(() => props.msg.kind === 'tool_question' ? props.msg.questionId :
  props.msg.kind === 'tool_approval' ? props.msg.approvalId : undefined);
const inboxRecord = computed(() => decisions.decisions.value.find(record => record.id === decisionId.value));
const publishInboxRecord = computed(() => props.msg.kind === 'tool_approval' && inboxRecord.value &&
  PublishApprovalViewBuilder.isPublishApproval(inboxRecord.value) ? inboxRecord.value : undefined);
const inlineRecord = computed(() => {
  const kind = props.msg.kind === 'tool_question' ? 'question' : 'approval';
  const canInline = mainDecisionTranscript.value || props.msg.kind === 'tool_approval';
  const record = canInline && decisionId.value ? decisions.inlineRecord(decisionId.value, kind) : undefined;
  return record?.kind === kind ? record : undefined;
});
const descendantContextRecord = computed(() => {
  if (!mainDecisionTranscript.value || !inlineRecord.value) return undefined;
  const conversationId = controller.thread.value.backendThreadId ?? controller.thread.value.id;
  const record = inlineRecord.value;
  return record.conversationId !== conversationId && record.relatedConversationIds?.includes(conversationId) &&
    !record.payload?.filesPublishRequestId ? record : undefined;
});
const checking = computed(() => !!((mainDecisionTranscript.value || props.msg.kind === 'tool_approval') && decisionId.value && decisions.checkingInline(decisionId.value)));
const decisionCardKey = computed(() => inlineRecord.value ? 'saved' : checking.value ? 'loading' : 'original');
const blocked = computed(() => checking.value || !!(inlineRecord.value && decisions.busy(inlineRecord.value.id)));
const answerable = computed(() => {
  const record = inlineRecord.value;
  if (!record) return false;
  return record.kind === 'question'
    ? DecisionAttention.acceptsHumanAnswer(record, decisions.now.value)
    : DecisionAttention.humanActionable(record, decisions.now.value);
});
const decisionLabel = computed(() => {
  const record = inlineRecord.value;
  if (!record) return undefined;
  if (DecisionActionability.isAskerEndedExpiry(record)) return 'Expired';
  if (record.kind === 'approval' && (record.status === 'expired' || record.expiresAt <= decisions.now.value)) return 'Expired';
  if ((record.status === 'answered' || record.answerDelivery === 'delivered') && DecisionAttention.isAnsweredInChat(record)) return 'Answered in chat';
  // Keep the original Done/Replied or Answered state for a finished answer.
  if (record.status === 'answered' || record.answerDelivery === 'delivered') return undefined;
  if (answerable.value && record.status === 'expired' && !record.answerDelivery) return 'Sulla stopped waiting. Your answer will be queued in this chat.';
  return !answerable.value || record.answerDelivery ? DecisionAttention.label(record, decisions.now.value) : undefined;
});
function approvalMessage(message: ToolApprovalMessage): ToolApprovalMessage {
  const record = inlineRecord.value;
  if (!record) return message;
  const decision = record.status === 'approved' || record.status === 'denied' ? record.status : answerable.value ? 'pending' : 'timed_out';
  const presentation = record.approvalPresentation;
  return {
    ...message,
    title: record.title,
    expiresAt: record.expiresAt,
    reason: presentation?.reason ?? `Approval details for ${ record.toolName || record.title }.`,
    command: presentation?.command ?? record.toolName ?? record.title,
    origin: presentation?.origin,
    requestedBy: record.requestedBy ? { ...(record.requestedBy.agentId ? { agentId: record.requestedBy.agentId } : {}), ...(record.requestedBy.label ? { label: record.requestedBy.label } : {}) } : undefined,
    decision,
    resolutionError: decisions.actionError(record.id),
  };
}
function questionMessage(message: ToolQuestionMessage): ToolQuestionMessage {
  const record = inlineRecord.value;
  if (!record) return message;
  const askerEndedExpiry = DecisionActionability.isAskerEndedExpiry(record);
  const answered = record.status === 'answered' || record.attention === 'answered' || record.answers?.length;
  const status = askerEndedExpiry ? 'timed_out' : answerable.value ? 'pending' : answered ? 'answered' : 'timed_out';
  return {
    ...message,
    status,
    expiresAt: record.expiresAt,
    answers: answerable.value ? undefined : record.answers,
    resolutionError: decisions.actionError(record.id),
    resolutionNote: undefined,
  };
}
function questionDraft(message: ToolQuestionMessage) {
  if (checking.value) return undefined;
  return decisions.draft(inlineRecord.value ?? { id: message.questionId ?? message.id, questions: message.questions });
}
function answer(answers: ToolQuestionAnswerItem[]) {
  const record = inlineRecord.value;
  if (!record) return Promise.reject(new Error('Request unavailable.'));
  return decisions.resolve(record, 'answered', answers.map(item => ({ question: item.question, selected: [...item.selected] })));
}
function taskAnswer(value: string) {
  if (props.msg.kind !== 'tool_question') return Promise.reject(new Error('Task unavailable.'));
  return answer([{ question: props.msg.questions[0].question, selected: [value] }]);
}
async function decide(action: 'approved' | 'denied') {
  const record = inlineRecord.value;
  if (record) await decisions.resolve(record, action).catch(() => { /* The shared store displays the error. */ });
}

function onEdit(): void {
  // Placeholder — a future EditMessageOverlay fires this; wire into
  // controller.editMessage(msg.id, newText) from there.
}

function onErrorAction(kind: 'retry' | 'continue' | 'dismiss' | 'connect'): void {
  if (kind === 'connect') window.dispatchEvent(new CustomEvent('sulla:open-ai-connections'));
}
</script>

<style scoped>
.approval-unavailable { display: flex; align-items: center; gap: 10px; color: var(--text-secondary); font-size: 12px; padding: 8px 0; }
.approval-unavailable button { border: 0; padding: 0; background: none; color: var(--accent); font: inherit; text-decoration: underline; cursor: pointer; }
</style>
