<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- Choices reuse the inline answer route or the persistent decision callback shared with Decide. -->
<template>
  <section
    class="qc"
    :class="{ 'qc-settled': locked, 'qc-original': retainOptions, 'qc-route': routePresentation }"
    :aria-disabled="locked"
    :aria-label="routePresentation ? `Question from ${routePresentation.requesterLabel}` : 'Question from Sulla'"
  >
    <template v-if="routePresentation">
      <DecisionHolderLine :presentation="routePresentation" />
      <p class="qc-route-from">
        <DecisionActorMarker
          :role="routePresentation.requesterRole"
          :initials="routePresentation.requesterInitial"
        />
        <span>Question from <b>{{ routePresentation.requesterLabel }}</b></span>
      </p>
      <DecisionTrail :rows="routePresentation.trail" />
    </template>
    <header v-else class="qc-status">
      <span
        class="qc-state"
        :class="stateTone"
      >
        <span
          class="qc-state-dot"
          aria-hidden="true"
        />{{ stateText }}
      </span>
      <span
        v-if="remaining !== null"
        class="qc-countdown"
        :class="{ urgent: remaining < 60_000 }"
      >Expires in {{ countdown }}</span>
    </header>

    <div :class="{ 'qc-route-body': routePresentation }">
    <p
      v-if="msg.resolutionError"
      class="qc-error"
      role="alert"
    >
      {{ msg.resolutionError }}
    </p>
    <p
      v-if="expiredUnsent"
      class="qc-note"
    >
      This question expired before an answer was sent, so Sulla moved on without it.
      <button
        v-if="hasDraft"
        type="button"
        class="qc-late"
        @click="sendAsMessage"
      >
        Send my answers as a message
      </button>
    </p>
    <p
      v-if="msg.resolutionNote"
      class="qc-note"
    >
      {{ msg.resolutionNote }}
    </p>

    <fieldset
      v-for="(q, qi) in msg.questions"
      v-show="!persistent || currentStep === qi"
      :key="qi"
      :ref="el => { blocks[qi] = el as HTMLElement | null }"
      class="qc-block"
      :class="{ 'qc-open': !locked && missing.length < msg.questions.length && missing.some(m => m.qi === qi) }"
      :disabled="locked"
    >
      <legend class="qc-question">
        <span
          v-if="q.header"
          class="qc-topic"
        >{{ q.header }}</span>
        {{ q.question }}
      </legend>
      <pre v-if="submitAnswers && !persistent && q.command">{{ q.command }}</pre>
      <p
        v-if="!locked"
        class="qc-hint"
      >
        {{ q.multiSelect ? 'Choose any that apply' : 'Choose one' }}
      </p>

      <div
        v-if="retainOptions || !locked || picks[qi]?.length"
        class="qc-options"
        :role="q.multiSelect ? 'group' : 'radiogroup'"
      >
        <button
          v-for="(opt, oi) in q.options"
          :key="oi"
          type="button"
          class="qc-option"
          :class="{ picked: selection.isPicked(qi, opt.label), multi: q.multiSelect }"
          :role="q.multiSelect ? 'checkbox' : 'radio'"
          :aria-checked="selection.isPicked(qi, opt.label)"
          @click="selection.toggle(qi, opt.label, q.multiSelect === true)"
        >
          <span
            class="qc-mark"
            aria-hidden="true"
          ><svg
            v-if="q.multiSelect"
            viewBox="0 0 16 16"
          ><path d="M3.5 8.5l3 3 6-7" /></svg></span>
          <span class="qc-option-text">
            <span class="qc-label">{{ opt.label }}</span>
            <span
              v-if="opt.description"
              class="qc-desc"
            >{{ opt.description }}</span>
          </span>
        </button>
        <div
          v-if="!locked"
          class="qc-option qc-custom"
          :class="{ picked: customSelected[qi], multi: q.multiSelect }"
          @click.self="selection.selectCustom(qi, true)"
        >
          <input
            class="qc-mark qc-custom-choice"
            :type="q.multiSelect ? 'checkbox' : 'radio'"
            :name="`custom-${msg.id}-${qi}`"
            :checked="customSelected[qi]"
            :aria-label="`Write your own answer to: ${q.question}`"
            @change="selection.selectCustom(qi, ($event.target as HTMLInputElement).checked)"
          >
          <input
            v-model="otherText[qi]"
            class="qc-other"
            type="text"
            placeholder="Or write your own answer"
            :aria-label="`Your own answer to: ${q.question}`"
            @focus="selection.selectCustom(qi, true)"
            @input="selection.selectCustom(qi, true)"
            @keyup.enter="submit"
          >
        </div>
      </div>
    </fieldset>

    <div
      v-if="persistent && msg.questions.length > 1"
      class="qc-actions"
    >
      <button
        v-if="currentStep > 0"
        type="button"
        class="qc-jump"
        @click="currentStep--"
      >
        Back
      </button>
      <span class="qc-hint">{{ currentStep + 1 }} of {{ msg.questions.length }} questions</span>
      <button
        v-if="currentStep < msg.questions.length - 1"
        type="button"
        class="qc-submit"
        @click="currentStep++"
      >
        Next question
      </button>
    </div>
    <footer
      v-if="!locked && (!persistent || currentStep === msg.questions.length - 1)"
      class="qc-actions"
    >
      <button
        class="qc-submit"
        type="button"
        :disabled="!canSubmit"
        @click="submit"
      >
        Submit answer
      </button>
      <span
        v-if="!canSubmit && missing.length && missing.length < msg.questions.length"
        class="qc-hint"
      >Answer {{ missing.length }} more {{ missing.length === 1 ? 'question' : 'questions' }} first: <button
        v-for="(m, mi) in missing"
        :key="m.qi"
        type="button"
        class="qc-jump"
        @click="jumpTo(m.qi)"
      >{{ m.name }}{{ mi < missing.length - 1 ? ',' : '' }}</button></span>
      <span
        v-else-if="!canSubmit"
        class="qc-hint"
      >Pick an option or write an answer{{ msg.questions.length > 1 ? ' for each question' : '' }} to continue.</span>
      <span
        v-if="routePresentation?.turn === 'with-agent'"
        class="qc-hint qc-route-hint"
      >You can answer now. Your answer goes straight to {{ routePresentation.requesterLabel }} and {{ routePresentation.holderLabel }} stops.</span>
    </footer>

    <dl
      v-else-if="msg.answers?.length && !picksShown"
      class="qc-answers"
    >
      <template
        v-for="(a, ai) in msg.answers"
        :key="ai"
      >
        <dt>{{ a.question }}</dt>
        <dd>{{ a.selected.join(', ') || 'No selection' }}</dd>
      </template>
    </dl>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { ToolQuestionMessage, ToolQuestionAnswerItem } from '../../models/Message';
import { useChatController } from '../../controller/useChatController';
import { answerSelection, explicitQuestionAnswer } from '../../messages/questionAnswer';
import { ChatDecisions } from '../../composables/useChatDecisions';
import { useDecisionRoutePresenter } from '../../decisions/useDecisionRoutePresenter';
import DecisionHolderLine from './DecisionHolderLine.vue';
import DecisionTrail from './DecisionTrail.vue';
import DecisionActorMarker from '../../decisions/DecisionActorMarker.vue';
import { ToolQuestionSelection } from './ToolQuestionSelection';
import './ToolQuestion.css';

const props = defineProps<{ msg: ToolQuestionMessage; decision?: DecisionRecord; persistent?: boolean; blocked?: boolean; retainOptions?: boolean; stateLabel?: string; draft?: { picks: string[][]; other: string[]; customSelected?: boolean[] }; submitAnswers?: (answers: ToolQuestionAnswerItem[]) => Promise<void> }>();
const controller = useChatController();
const decisionStore = ChatDecisions.useChatDecisions();
const routePresenter = useDecisionRoutePresenter({ now: () => decisionStore.now.value });
const routePresentation = computed(() => { const record = props.decision ?? (props.msg.questionId ? decisionStore.inlineRecord(props.msg.questionId, 'question') : undefined); return record?.route ? routePresenter.present(record) : undefined });

const currentStep = ref(0);

// Per-question selected option labels and free-text. Index-aligned with
// msg.questions. reactive so the template updates on toggle.
const picks = reactive<string[][]>(props.draft?.picks ?? props.msg.questions.map(() => []));
const otherText = reactive<string[]>(props.draft?.other ?? props.msg.questions.map(() => ''));
const customSelected = reactive<boolean[]>(props.draft?.customSelected ?? props.msg.questions.map((q, qi) => !!otherText[qi]?.trim() && (!!q.multiSelect || !picks[qi]?.length)));

const selection = new ToolQuestionSelection(() => props, picks, otherText, customSelected, () => locked.value);

// Countdown to the backend's deadline; the card used to give no sign it would expire.
const now = ref(Date.now());
const ticker = setInterval(() => { now.value = Date.now() }, 1_000);
onBeforeUnmount(() => clearInterval(ticker));

const remaining = computed(() => !props.persistent && !props.submitAnswers && props.msg.status === 'pending' && !sending.value && props.msg.expiresAt ? Math.max(0, props.msg.expiresAt - now.value) : null);
const countdown = computed(() => {
  const seconds = Math.ceil((remaining.value ?? 0) / 1_000);
  return `${ Math.floor(seconds / 60) }:${ String(seconds % 60).padStart(2, '0') }`;
});
const stateText = computed(() => {
  if (props.stateLabel) return props.stateLabel;
  if (props.msg.status === 'answered') return 'Answered';
  if (props.msg.status === 'timed_out') return 'Expired';
  if (props.msg.resolutionError) return 'Not sent';
  return sending.value ? (props.submitAnswers ? 'Saving answer…' : 'Answer sent') : 'Waiting for your answer';
});
const stateTone = computed(() => props.msg.status === 'answered' || sending.value ? 'done' : props.msg.status === 'timed_out' ? 'closed' : 'open');
const expiredUnsent = computed(() => !props.submitAnswers && props.msg.status === 'timed_out' && !(props.msg.answers?.length));
const hasDraft = computed(() => picks.some(p => p.length > 0) || otherText.some(t => t.trim()));

/** The answered card already shows each question with the option picked; the summary list is only for when those picks are not known (e.g. after a restart). */
const picksShown = computed(() => !!props.msg.answers?.length && props.msg.answers.every((answer, qi) =>
  answer.selected.length > 0 && answer.selected.every(choice => props.retainOptions
    ? props.msg.questions.find(question => question.question === answer.question)?.options.some(option => option.label === choice)
    : picks[qi]?.includes(choice))));

/** The deadline passed while the user was still choosing: keep their work by sending it as a chat message. */
function sendAsMessage(): void {
  const lines = props.msg.questions.map((q, qi) => {
    const selected = answerSelection(picks[qi] ?? [], selection.customAnswer(qi), !!q.multiSelect);
    return selected.length ? `- ${ q.question }\n  ${ selected.join(', ') }` : '';
  }).filter(Boolean);
  if (lines.length) controller.send(`My answers to your expired question:\n${ lines.join('\n') }`);
}

// Locks the card the moment Submit is pressed, before the backend confirms,
// so the answered card can't read as a second open prompt or be re-submitted.
const sending = ref(false);
const locked = computed(() => !!props.blocked || sending.value || props.msg.status !== 'pending');
// The backend rejected the answer: reopen the card so it can be fixed and resent.
watch(() => props.msg.resolutionError, (error) => {
  if (error && props.msg.status !== 'answered' && props.msg.status !== 'timed_out') sending.value = false;
});


// Every question must have at least one selection or a non-empty "Other".
const canSubmit = computed(() =>
  props.msg.questions.every((_q, qi) =>
    (picks[qi]?.length ?? 0) > 0 || selection.customAnswer(qi).trim().length > 0));

/** Questions still without an answer, named by their short header when they have one. */
const missing = computed(() => props.msg.questions
  .map((q, qi) => ({ qi, name: q.header || `Question ${ qi + 1 }`, done: (picks[qi]?.length ?? 0) > 0 || selection.customAnswer(qi).trim().length > 0 }))
  .filter(x => !x.done));

const blocks = reactive<(HTMLElement | null)[]>([]);
function jumpTo(qi: number): void {
  currentStep.value = qi;
  const el = blocks[qi];
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el?.querySelector<HTMLElement>('.qc-option')?.focus({ preventScroll: true });
}

async function submit(): Promise<void> {
  if (locked.value || !canSubmit.value) return;
  const answers: ToolQuestionAnswerItem[] = props.msg.questions.map((q, qi) => {
    const { question, selected, selection: explicit } = explicitQuestionAnswer(q.question, picks[qi] ?? [], selection.customAnswer(qi), !!q.multiSelect);
    return props.submitAnswers ? { question, selected, selection: explicit } : { question, selected };
  });
  sending.value = true;
  if (props.submitAnswers) {
    try { await props.submitAnswers(answers) } catch { /* The inbox displays the error and preserves the draft. */ } finally { sending.value = false }
  } else controller.answerQuestion(props.msg.id, answers);
}
</script>
