<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's `.composer`: optional `.as` line, textarea, `.cr` row (attach, @ Agent, hint, Send). -->
<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { ConversationComposerEditor, type ConversationMentionCandidate, type ConversationMentionTrigger } from '../ConversationComposerEditor';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import type { ConversationComposerProps } from './ConversationComposer.types';

const props = withDefaults(defineProps<ConversationComposerProps>(), {
  agentChannel: false,
  lockedReason: null,
  lockedAction: null,
  disabled: false,
  sending: false,
  sendError: null,
  mentionCandidates: () => [],
  agentMentionsAvailable: false,
  attachmentsAvailable: false,
});

const emit = defineEmits<{
  'update:value': [value: string];
  submit: [value: string];
  attach: [];
  'mention-selected': [candidate: ConversationMentionCandidate];
  'locked-action': [];
}>();

const editor = new ConversationComposerEditor();
const textarea = ref<HTMLTextAreaElement | null>(null);
const mention = ref<(ConversationMentionTrigger & { kind?: ConversationMentionCandidate['kind'] }) | null>(null);

const canSend = computed(() => editor.canSend(props.value, { disabled: props.disabled, sending: props.sending }));
// Agent candidates only count when agent mentions are supported; otherwise they are never pickable.
const pickable = computed(() => props.agentMentionsAvailable ? props.mentionCandidates : editor.filter(props.mentionCandidates, '', 'human'));
const agentCandidates = computed(() => editor.filter(pickable.value, '', 'agent'));
const visibleCandidates = computed(() => mention.value ? editor.filter(pickable.value, mention.value.query, mention.value.kind) : []);
const hint = computed(() => props.agentChannel ? 'Enter to send' : 'Enter to send · Shift+Enter for a new line');

function onInput(event: Event): void {
  const input = event.target as HTMLTextAreaElement;
  const value = editor.clamp(input.value);
  if (value !== input.value) input.value = value;
  emit('update:value', value);
  const trigger = editor.trigger(value, input.selectionStart ?? value.length);
  mention.value = trigger && pickable.value.length ? trigger : null;
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && mention.value) {
    event.preventDefault();
    mention.value = null;
    return;
  }
  if (editor.isSubmitKey(event)) {
    event.preventDefault();
    submit();
  }
}

function submit(): void {
  if (!canSend.value) return;
  mention.value = null;
  emit('submit', props.value);
}

function openAgentPicker(): void {
  const cursor = textarea.value?.selectionStart ?? props.value.length;
  mention.value = mention.value ? null : { start: cursor, end: cursor, query: '', kind: 'agent' };
  void nextTick(() => textarea.value?.focus());
}

async function pick(candidate: ConversationMentionCandidate): Promise<void> {
  const range = mention.value;
  if (!range) return;
  const inserted = editor.insert(props.value, range, candidate);
  mention.value = null;
  if (!inserted) return;
  emit('update:value', inserted.value);
  emit('mention-selected', candidate);
  await nextTick();
  textarea.value?.focus();
  textarea.value?.setSelectionRange(inserted.cursor, inserted.cursor);
}
</script>

<template>
  <div class="composer" :class="{ locked: !!lockedReason }">
    <div class="box">
      <div v-if="agentChannel && !lockedReason" class="as"><ConversationPaneIcon name="eye" />People and agents in this channel see your reply.<template v-if="agentMentionsAvailable"> Only agents you @mention act on it.</template></div>
      <div v-if="lockedReason" class="cr"><span class="hint">{{ lockedReason }}</span><template v-if="lockedAction"><span class="sp" /><button class="btn sm pri" type="button" @click="emit('locked-action')">{{ lockedAction }}</button></template></div>
      <template v-else>
        <textarea
          ref="textarea"
          :value="value"
          rows="2"
          :maxlength="editor.maxLength"
          :placeholder="placeholder"
          :disabled="disabled"
          :aria-label="placeholder"
          @input="onInput"
          @keydown="onKeydown"
        />
        <div v-if="mention && visibleCandidates.length" class="mention-menu" role="listbox" aria-label="Mention">
          <button v-for="candidate in visibleCandidates" :key="candidate.id" type="button" role="option" :aria-selected="false" @mousedown.prevent @click="pick(candidate)">
            {{ candidate.name }}<small v-if="candidate.kind === 'agent'">Agent</small>
          </button>
        </div>
        <div class="cr">
          <button v-if="attachmentsAvailable" class="btn sm ghost" type="button" title="Attach" aria-label="Attach" :disabled="disabled" @click="emit('attach')"><ConversationPaneIcon name="clip" /></button>
          <button v-if="agentCandidates.length" class="btn sm ghost" type="button" title="Mention an agent" :disabled="disabled" @click="openAgentPicker">@ Agent</button>
          <span class="hint">{{ hint }}</span>
          <span class="sp" />
          <button class="btn sm pri" type="button" :disabled="!canSend" @click="submit"><ConversationPaneIcon name="send" />{{ sending ? 'Sending…' : 'Send' }}</button>
        </div>
      </template>
    </div>
    <div v-if="sendError" class="err" role="alert">{{ sendError }}</div>
  </div>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.composer{position:relative;padding:10px 20px 16px}
.composer .box{border:1px solid var(--line-2);border-radius:12px;background:var(--card-solid);box-shadow:var(--shadow-sm);padding:8px 10px}
.composer .box:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.composer textarea{width:100%;border:0;outline:0;resize:none;background:transparent;min-height:38px;font:inherit;font-size:13px;color:var(--text)}
.composer .cr{display:flex;align-items:center;gap:6px}
.composer .cr .sp{flex:1}
.composer .hint{font-size:11px;color:var(--dim)}
.composer .as{font-size:11px;color:var(--muted);display:flex;align-items:center;gap:6px;margin-bottom:4px}
.composer .as svg.i{width:12px;height:12px}
.composer.locked .box{background:var(--bg-surface);box-shadow:none}
.composer .err{margin-top:6px;font-size:11.5px;color:var(--bad)}
.mention-menu{position:absolute;bottom:calc(100% - 8px);left:20px;z-index:30;width:225px;max-height:220px;overflow-y:auto;padding:8px;background:var(--card-solid);border:1px solid var(--line-2);border-radius:10px;box-shadow:var(--shadow-lg)}
.mention-menu button{width:100%;display:flex;align-items:center;gap:6px;border:0;background:transparent;text-align:left;padding:6px 7px;border-radius:6px;font-size:11.5px}
.mention-menu button:hover{background:var(--accent-soft);color:var(--accent-2)}
.mention-menu small{margin-left:auto;font-size:10px;color:var(--agent)}
</style>
