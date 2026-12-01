<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    v-if="isPublishApproval"
    :id="`decision-panel-${record.id}`"
    class="decision-route-panel"
    :data-decision-panel="record.id"
  >
    <header class="decision-route-panel-heading">
      <h3>Publish approval</h3>
      <button type="button" @click="panel.close(record)">Close</button>
    </header>
    <ChatPublishApprovalCard :record="record" :viewer-cap="520" />
  </div>
  <div
    v-else
    :id="`decision-panel-${record.id}`"
    class="decision-route-panel"
    :data-decision-panel="record.id"
  >
    <header class="decision-route-panel-heading">
      <h3>{{ panel.canAnswer(record) ? 'Respond to request' : 'Decision details' }}</h3>
      <button type="button" @click="panel.close(record)">Close</button>
    </header>
    <p v-if="panel.errorFor(record)" class="decision-route-error" role="alert">{{ panel.errorFor(record) }}</p>
    <p v-if="panel.confirmationFor(record)" role="status">{{ panel.confirmationFor(record) }}</p>
    <template v-if="panel.canAnswer(record)">
      <template v-if="record.kind === 'approval'">
        <p v-if="record.payload?.publishBatch">Approval publishes only the selected versions. A changed draft needs a new approval.</p>
        <p v-else>Review the original tool call before approving. Approval resumes only that waiting call.</p>
        <p v-if="record.approvalPresentation?.reason">{{ record.approvalPresentation.reason }}</p>
        <pre v-if="record.approvalPresentation?.command">{{ record.approvalPresentation.command }}</pre>
      </template>
      <p v-if="record.kind === 'question' && panel.isExpired(record)">This question expired, but the original chat still accepts a late answer.</p>
      <fieldset v-for="(question, index) in record.questions || []" :key="index">
        <legend>{{ question.header || question.question }}</legend>
        <p v-if="question.header && question.header !== question.question">{{ question.question }}</p>
        <pre v-if="question.command">{{ question.command }}</pre>
        <textarea
          v-if="panel.isFreeText(question)"
          :value="panel.note(record, index)"
          :aria-label="`Your answer to: ${question.question}`"
          placeholder="Write your answer"
          rows="4"
          maxlength="10000"
          required
          :disabled="panel.isBusy"
          @input="panel.setNote(record, index, ($event.target as HTMLTextAreaElement).value)"
        />
        <template v-else>
          <label v-for="option in question.options" :key="option.label" class="option">
            <input
              :type="question.multiSelect ? 'checkbox' : 'radio'"
              :name="`${record.id}-${index}`"
              :checked="panel.selected(record, index).includes(option.label)"
              :disabled="panel.isBusy"
              @change="panel.select(record, index, option.label, !!question.multiSelect)"
            >
            {{ option.label }} <small>{{ option.description }}</small>
          </label>
          <textarea
            :value="panel.note(record, index)"
            aria-label="Your own answer"
            placeholder="Your own answer"
            maxlength="10000"
            :disabled="panel.isBusy"
            @input="panel.setNote(record, index, ($event.target as HTMLTextAreaElement).value)"
          />
        </template>
      </fieldset>
      <div class="actions">
        <template v-if="record.kind === 'approval'">
          <button type="button" :disabled="panel.isBusy" class="decision-primary" @click="panel.submit(record, 'approved')">Approve</button>
          <button type="button" :disabled="panel.isBusy" @click="panel.submit(record, 'denied')">Deny</button>
        </template>
        <button v-else type="button" :disabled="panel.isBusy" class="decision-primary" @click="panel.submit(record, 'answered')">Send answer</button>
        <button v-if="panel.canDefer(record)" type="button" :disabled="panel.isBusy" @click="panel.submit(record, 'deferred')">Defer</button>
      </div>
      <small v-if="panel.showsExpiry(record)">Expires {{ new Date(record.expiresAt).toLocaleTimeString() }}. Deferring keeps the request waiting until then.</small>
    </template>
    <template v-else>
      <p v-if="panel.agentHold(record)" class="decision-route-hold">
        With {{ panel.agentHold(record)!.agent }}<template v-if="panel.agentHold(record)!.until"> until {{ new Date(panel.agentHold(record)!.until!).toLocaleTimeString() }}</template>
      </p>
      <p v-else-if="panel.isExpired(record)"><strong>Expired.</strong> This request can no longer be answered.</p>
      <p v-else><strong>Outcome:</strong> {{ record.status }}</p>
      <template v-if="record.kind === 'approval'">
        <p v-if="record.approvalPresentation?.reason">{{ record.approvalPresentation.reason }}</p>
        <pre v-if="record.approvalPresentation?.command">{{ record.approvalPresentation.command }}</pre>
      </template>
      <section v-if="record.kind === 'question' && record.questions?.length" class="decision-route-answer">
        <div v-for="(question, index) in record.questions" :key="index">
          <h4>{{ question.header || question.question }}</h4>
          <pre v-if="question.command">{{ question.command }}</pre>
          <p><strong>Answer:</strong> {{ panel.recordedAnswer(record, question, index) }}</p>
        </div>
      </section>
      <p v-else-if="record.kind === 'question'">No question details were recorded.</p>
    </template>
    <div class="actions">
      <button v-if="!record.payload?.publishBatch" type="button" :disabled="opener.isOpening(record)" @click="opener.open(record)">Open original conversation</button>
    </div>
    <p v-if="opener.errorFor(record)" class="decision-route-error" role="alert">
      {{ opener.errorFor(record) }}<template v-if="panel.canAnswer(record)"> You can still answer it here.</template>
    </p>
  </div>
</template>
<script setup lang="ts">
import type { DecisionRecord } from '@pkg/shared/decisions';
import { PublishApprovalViewBuilder } from '@pkg/shared/publishApproval';

import ChatPublishApprovalCard from '../components/publishApproval/ChatPublishApprovalCard.vue';
import type { DecideAnswerPanelController } from './DecideAnswerPanelController';
import type { DecisionConversationOpener } from './DecisionConversationOpener';

const props = defineProps<{
  record: DecisionRecord;
  panel: DecideAnswerPanelController;
  opener: DecisionConversationOpener;
}>();

const isPublishApproval = PublishApprovalViewBuilder.isPublishApproval(props.record);
</script>
<style scoped>
.decision-route-panel { grid-column: 1 / -1; min-width: 0; padding: 16px 18px; margin: 4px 0 10px 36px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-surface); color: var(--text-secondary); }
.decision-route-panel-heading, .actions { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
.decision-route-panel-heading { margin-bottom: 8px; }
.decision-route-panel-heading h3 { flex: 1; margin: 0; color: var(--text-primary); font-size: 15px; font-weight: 500; }
.decision-route-panel p, .decision-route-panel small { color: var(--text-dim); }
.decision-route-panel small { display: block; margin: 5px 0; }
.decision-route-panel fieldset { margin: 10px 0; padding: 12px; border: 0; border-radius: 12px; background: color-mix(in srgb, var(--bg-page) 66%, transparent); box-shadow: inset 0 0 0 1px var(--border-subtle); }
.option { display: flex; gap: 12px; padding: 12px 0; align-items: start; }
.decision-route-panel textarea { box-sizing: border-box; width: 100%; min-height: 72px; padding: 10px 12px; border: 1px solid var(--border-subtle); border-radius: 10px; resize: vertical; background: color-mix(in srgb, var(--bg-page) 66%, transparent); color: var(--text-primary); font: inherit; }
.decision-route-panel pre { max-width: 100%; margin: 8px 0; padding: 10px 12px; overflow-wrap: anywhere; white-space: pre-wrap; border-radius: 8px; background: color-mix(in srgb, var(--bg-page) 66%, transparent); color: var(--text-primary); font: 12px var(--font-mono); }
.decision-route-panel button { padding: 9px 14px; margin: 6px 0; border: 1px solid color-mix(in srgb, var(--border-subtle) 87.5%, transparent); border-radius: 999px; background: transparent; color: var(--text-muted); cursor: pointer; }
.decision-route-panel button:hover { color: var(--text-primary); background: color-mix(in srgb, var(--accent) 9%, transparent); }
.decision-route-panel button:disabled { opacity: .5; cursor: wait; }
.decision-route-panel .decision-primary { border-color: color-mix(in srgb, var(--accent-hover) 45%, transparent); color: var(--text-on-accent); background: linear-gradient(180deg, var(--accent-hover), var(--accent)); }
.decision-route-answer h4 { margin: 10px 0 4px; color: var(--text-primary); font-size: 13px; }
.decision-route-error { color: var(--status-danger, var(--status-warning)) !important; }
</style>
