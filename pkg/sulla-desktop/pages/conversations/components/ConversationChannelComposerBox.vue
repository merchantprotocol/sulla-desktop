<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  ConversationChannelComposer,
  type ConversationChannelSubmission,
  type ConversationChannelTarget,
} from '../ConversationChannelComposer';

interface ConversationChannelMentionCandidate {
  id: string;
  name: string;
}

const props = withDefaults(defineProps<{
  composer: ConversationChannelComposer;
  serverId: string;
  channelId: string;
  channelName: string;
  sendMessage: (submission: ConversationChannelSubmission) => Promise<unknown>;
  online?: boolean;
  sending?: boolean;
  mentions?: readonly ConversationChannelMentionCandidate[];
  mentionError?: string | null;
}>(), {
  online: true,
  sending: false,
  mentions: () => [],
  mentionError: null,
});

const emit = defineEmits<{
  submit: [submission: ConversationChannelSubmission];
  sent: [submission: ConversationChannelSubmission];
  'send-error': [payload: { submission: ConversationChannelSubmission; error: unknown }];
  'draft-change': [body: string];
  'mention-selected': [candidate: ConversationChannelMentionCandidate];
}>();

const target = computed<ConversationChannelTarget>(() => ({
  serverId: props.serverId,
  channelId: props.channelId,
}));
const draft = ref(props.composer.draft(target.value));
const textarea = ref<HTMLTextAreaElement | null>(null);
const localSending = ref(false);
const mentionOpen = ref(false);
const mentionQuery = ref('');
const mentionRange = ref<{ start: number; end: number } | null>(null);
const sendError = ref<string | null>(null);
const isSending = computed(() => props.sending || localSending.value);
const canSend = computed(() => props.online && !isSending.value && Boolean(draft.value.trim()) && draft.value.length <= 4000);
const filteredMentions = computed(() => {
  const query = mentionQuery.value.toLocaleLowerCase();
  return props.mentions.filter((candidate) => !query || candidate.name.toLocaleLowerCase().includes(query));
});

watch(target, (nextTarget) => {
  draft.value = props.composer.draft(nextTarget);
  mentionOpen.value = false;
  mentionRange.value = null;
}, { deep: true });

function onInput(event: Event): void {
  const input = event.target as HTMLTextAreaElement;
  const body = input.value.slice(0, 4000);
  const cursor = Math.min(input.selectionStart ?? body.length, body.length);
  if (body !== input.value) {
    input.value = body;
    input.setSelectionRange(cursor, cursor);
  }
  draft.value = body;
  sendError.value = null;
  props.composer.updateDraft(target.value, body);
  updateMentionTrigger(cursor);
  emit('draft-change', body);
}

function updateMentionTrigger(cursor: number): void {
  const beforeCursor = draft.value.slice(0, cursor);
  const match = /(?:^|\s)@([\w.-]*)$/u.exec(beforeCursor);
  if (!match) {
    mentionOpen.value = false;
    mentionRange.value = null;
    return;
  }
  const atOffset = match[0].lastIndexOf('@');
  const start = (match.index ?? 0) + atOffset;
  mentionRange.value = { start, end: cursor };
  mentionQuery.value = match[1].toLocaleLowerCase();
  mentionOpen.value = props.mentions.length > 0;
}

function toggleMentionPicker(): void {
  const cursor = textarea.value?.selectionStart ?? draft.value.length;
  mentionOpen.value = !mentionOpen.value;
  mentionQuery.value = '';
  mentionRange.value = { start: cursor, end: cursor };
  if (mentionOpen.value) nextTick(() => textarea.value?.focus());
}

async function selectMention(candidate: ConversationChannelMentionCandidate): Promise<void> {
  const cursor = textarea.value?.selectionStart ?? draft.value.length;
  const range = mentionRange.value ?? { start: cursor, end: cursor };
  const token = '<@' + candidate.id + '> ';
  const nextDraft = draft.value.slice(0, range.start) + token + draft.value.slice(range.end);
  if (nextDraft.length > 4000) return;
  draft.value = nextDraft;
  props.composer.updateDraft(target.value, nextDraft);
  mentionOpen.value = false;
  mentionRange.value = null;
  emit('mention-selected', candidate);
  emit('draft-change', nextDraft);
  await nextTick();
  textarea.value?.focus();
  const nextCursor = range.start + token.length;
  textarea.value?.setSelectionRange(nextCursor, nextCursor);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && mentionOpen.value) {
    event.preventDefault();
    mentionOpen.value = false;
    mentionRange.value = null;
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void submitMessage();
  }
}

async function submitMessage(): Promise<void> {
  if (!canSend.value) return;
  const submittedTarget = { ...target.value };
  const submission = props.composer.capture(submittedTarget, draft.value);
  if (!submission || submission.body.length > 4000) return;
  const send = props.sendMessage;
  emit('submit', submission);
  localSending.value = true;
  sendError.value = null;
  try {
    await send(submission);
    props.composer.clearAfterSend(submission);
    if (target.value.serverId === submittedTarget.serverId && target.value.channelId === submittedTarget.channelId) {
      draft.value = props.composer.draft(submittedTarget);
    }
    emit('sent', submission);
  } catch (error) {
    sendError.value = 'Could not send this message. Try again.';
    emit('send-error', { submission, error });
  } finally {
    localSending.value = false;
  }
}
</script>

<template>
  <form class="cc-compose" aria-label="Send a channel message" @submit.prevent="submitMessage">
    <label class="cc-sr-only" for="cc-channel-compose">Message</label>
    <textarea
      id="cc-channel-compose"
      ref="textarea"
      :value="draft"
      :maxlength="4000"
      rows="2"
      :placeholder="'Message #' + channelName"
      @input="onInput"
      @keydown="onKeydown"
    />
    <div class="cc-compose-foot">
      <button
        v-if="mentions.length"
        type="button"
        aria-label="Insert a mention"
        :aria-expanded="mentionOpen"
        aria-haspopup="listbox"
        @click="toggleMentionPicker"
      >
        @
      </button>
      <span>{{ online ? 'Enter to send · Shift+Enter for a new line' : 'Offline · message will stay in this draft' }}</span>
      <small aria-live="polite">{{ draft.length }}/4000</small>
      <button class="cc-send" type="submit" :disabled="!canSend">
        {{ isSending ? 'Sending…' : 'Send' }}
      </button>
    </div>
    <p v-if="mentionError" class="cc-compose-error" role="status">{{ mentionError }}</p>
    <p v-if="sendError" class="cc-compose-error" role="status">{{ sendError }}</p>
    <div v-if="mentionOpen" id="cc-mention-picker" class="cc-mention-picker" role="listbox" aria-label="Mention a member">
      <button
        v-for="candidate in filteredMentions"
        :key="candidate.id"
        type="button"
        role="option"
        @mousedown.prevent="selectMention(candidate)"
      >
        {{ candidate.name }}
      </button>
      <span v-if="!filteredMentions.length" role="status">No members found.</span>
    </div>
  </form>
</template>

<style scoped src="./conversation-channel.css"></style>
