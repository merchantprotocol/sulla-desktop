<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  OpenDecisionBanner — keeps live questions and approvals reachable directly
  in the main chat column (above the composer) when the inline transcript card
  scrolls out of view, without requiring the right-hand "For You" sidebar.
-->
<template>
  <section
    v-if="featured"
    class="odb"
    :class="{ 'odb-open': expanded, 'odb-stale': featuredStaleCount > 0 }"
    role="region"
    :aria-label="featured.kind === 'approval' ? 'Pending approval' : 'Open question'"
  >
    <div class="odb-bar">
      <button
        type="button"
        class="odb-main"
        :aria-expanded="expanded"
        @click="expanded = !expanded"
      >
        <span class="odb-dot" aria-hidden="true" />
        <span class="odb-badge">{{ featuredLabel }}</span>
        <span class="odb-title" :title="featured.title">{{ featured.title }}</span>
        <span v-if="featuredStaleCount > 0" class="odb-stale-tag">
          Earlier turn
        </span>
        <span v-if="extraCount > 0" class="odb-more">+{{ extraCount }} more</span>
      </button>
      <div class="odb-actions">
        <button
          v-if="featuredMessage"
          type="button"
          class="odb-btn"
          @click="jumpToCard"
        >
          Jump
        </button>
        <button
          type="button"
          class="odb-btn odb-primary"
          @click="expanded = !expanded"
        >
          {{ expanded ? 'Hide' : (featured.kind === 'approval' ? 'Review' : 'Answer') }}
        </button>
      </div>
    </div>

    <div v-if="expanded" class="odb-panel">
      <p v-if="store.actionError(featured.id)" class="odb-error" role="alert">
        {{ store.actionError(featured.id) }}
      </p>
      <template v-if="featured.kind === 'question'">
        <ToolTask
          v-if="featured.questions?.length === 1 && featured.questions[0].task"
          :msg="questionMessage(featured)"
          :draft="store.draft(featured)"
          :blocked="store.busy(featured.id)"
          :submit-answer="value => taskAnswer(featured!, value)"
        />
        <ToolQuestion
          v-else
          :msg="questionMessage(featured)"
          persistent
          :draft="store.draft(featured)"
          :blocked="store.busy(featured.id)"
          :submit-answers="answers => answer(featured!, answers)"
        />
      </template>
      <template v-else>
        <ToolApproval
          :msg="approvalMessage(featured)"
          :decision="featured"
          :now="store.now.value"
          :blocked="store.busy(featured.id)"
          :decide="action => decide(featured!, action)"
        />
      </template>
      <div class="odb-footer">
        <button
          type="button"
          class="odb-btn"
          :disabled="store.busy(featured.id)"
          @click="dismissFeatured"
        >
          Dismiss
        </button>
        <span v-if="extraCount > 0" class="odb-hint">
          {{ extraCount }} other open {{ extraCount === 1 ? 'request' : 'requests' }} in this chat
        </span>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import type { DecisionRecord } from '@pkg/shared/decisions';

import { ChatDecisions } from '../../composables/useChatDecisions';
import { useChatController } from '../../controller/useChatController';
import { ChatDecisionStaleness } from '../../decisions/ChatDecisionStaleness';
import type { ToolApprovalMessage, ToolQuestionAnswerItem, ToolQuestionMessage } from '../../models/Message';
import ToolApproval from '../tool/ToolApproval.vue';
import ToolQuestion from '../tool/ToolQuestion.vue';
import ToolTask from '../tool/ToolTask.vue';

const store = ChatDecisions.useChatDecisions();
const controller = useChatController();
const actionability = new DecisionActionability({ now: () => store.now.value });
const staleness = new ChatDecisionStaleness();
const expanded = ref(false);

const actionable = computed(() =>
  actionability.filterHumanActionable(store.decisions.value)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)),
);
const featured = computed<DecisionRecord | undefined>(() => {
  const list = actionable.value;
  if (!list.length) return undefined;
  const fresh = list.find(record => !staleness.isStale(record, controller.messages.value));
  return fresh ?? list[0];
});
const featuredStaleCount = computed(() =>
  featured.value ? staleness.countHumanRepliesAfter(featured.value, controller.messages.value) : 0,
);
const extraCount = computed(() => Math.max(0, actionable.value.length - 1));
const featuredLabel = computed(() =>
  featured.value?.kind === 'approval' ? 'Approval needed' : 'Needs your answer',
);
const featuredMessage = computed(() => {
  const record = featured.value;
  if (!record) return undefined;
  return controller.messages.value.find(message =>
    (message.kind === 'tool_question' && message.questionId === record.id)
    || (message.kind === 'tool_approval' && message.approvalId === record.id),
  );
});

watch(() => featured.value?.id, (next, prev) => {
  if (!next || next !== prev) expanded.value = false;
});

function jumpToCard(): void {
  const message = featuredMessage.value;
  if (!message) return;
  window.dispatchEvent(new CustomEvent('chat:jump-to-message', { detail: { messageId: message.id } }));
}

function questionMessage(record: DecisionRecord): ToolQuestionMessage {
  return {
    id:         record.id as ToolQuestionMessage['id'],
    kind:       'tool_question',
    createdAt:  record.createdAt,
    questionId: record.id,
    questions:  record.questions ?? [],
    status:     'pending',
  };
}

function approvalMessage(record: DecisionRecord): ToolApprovalMessage {
  return {
    id:          record.id as ToolApprovalMessage['id'],
    kind:        'tool_approval',
    createdAt:   record.createdAt,
    title:       record.title,
    reason:      record.approvalPresentation?.reason ?? `Approval details for ${ record.toolName || record.title }.`,
    command:     record.approvalPresentation?.command ?? record.toolName ?? record.title,
    expiresAt:   record.expiresAt,
    decision:    'pending',
    approvalId:  record.id,
    requestedBy: record.requestedBy
      ? { agentId: record.requestedBy.agentId || record.requestedBy.label || 'default agent', label: record.requestedBy.label }
      : undefined,
  };
}

function answer(record: DecisionRecord, answers: ToolQuestionAnswerItem[]): Promise<void> {
  return store.resolve(record, 'answered', answers.map(item => ({ question: item.question, selected: [...item.selected] })));
}

function taskAnswer(record: DecisionRecord, value: string): Promise<void> {
  return answer(record, [{ question: record.questions![0].question, selected: [value] }]);
}

function decide(record: DecisionRecord, action: 'approved' | 'denied'): Promise<void> {
  return store.resolve(record, action).catch(() => { /* The shared store displays the error. */ });
}

function dismissFeatured(): void {
  const record = featured.value;
  if (!record) return;
  void store.dismiss(record).catch(() => { /* The shared store displays the error. */ });
}
</script>

<style scoped>
.odb {
  margin: 0 0 8px;
  border: 1px solid color-mix(in srgb, var(--accent) 40%, var(--border-default));
  border-radius: 10px;
  background: var(--bg-surface);
  color: var(--text-primary);
  overflow: hidden;
}
.odb-stale {
  border-color: var(--border-strong);
}
.odb-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px 6px 10px;
}
.odb-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  border: 0;
  padding: 2px 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.odb-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--accent);
  flex-shrink: 0;
}
.odb-stale .odb-dot { background: var(--text-secondary); }
.odb-badge {
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}
.odb-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.odb-stale-tag,
.odb-more {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}
.odb-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.odb-btn {
  font: inherit;
  font-size: 12px;
  line-height: 1.2;
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.odb-btn:hover { border-color: var(--accent); }
.odb-btn:disabled { opacity: 0.5; cursor: default; }
.odb-btn.odb-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
  font-weight: 600;
}
.odb-panel {
  border-top: 1px solid var(--border-default);
  padding: 10px 12px;
  max-height: min(46vh, 360px);
  overflow-y: auto;
}
.odb-footer {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}
.odb-hint,
.odb-error {
  font-size: 12px;
  color: var(--text-secondary);
}
.odb-error { color: var(--status-error, #f87171); margin: 0 0 8px; }
</style>
