<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useSlots, watch } from 'vue';
import type {
  ConversationChannelCapabilities,
  ConversationChannelPinRequest,
} from '../../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import { ConversationChannelThreadPaneModel } from '../ConversationChannelThreadPaneModel';
import ConversationChannelMessageView from './ConversationChannelMessage.vue';
import ConversationChannelStates from './ConversationChannelStates.vue';

const props = withDefaults(defineProps<{
  model: ConversationChannelThreadPaneModel;
  orgId: string;
  serverId: string;
  channelId: string;
  rootId: string;
  serverVisibility?: 'organization' | 'public';
  capabilities: ConversationChannelCapabilities;
  canReply?: boolean;
  canManagePins?: boolean;
  online?: boolean;
  names?: ReadonlyMap<string, string>;
  viewerUserId?: string;
  presentation?: ConversationChannelMessagePresentation;
  busyMessageIds?: ReadonlySet<string>;
}>(), {
  canReply: false,
  canManagePins: false,
  online: true,
  serverVisibility: 'organization',
  names: () => new Map(),
  viewerUserId: '',
  presentation: () => new ConversationChannelMessagePresentation(),
  busyMessageIds: () => new Set(),
});

const emit = defineEmits<{
  close: [];
  reaction: [payload: { serverId: string; channelId: string; messageId: string; emoji: string; add: boolean }];
  pin: [payload: { input: ConversationChannelPinRequest; pinned: boolean }];
  'reply-sent': [];
  'retry-load': [];
}>();

const slots = useSlots();
const hasAgentCardSlot = computed(() => Boolean(slots['agent-card']));
const state = ref(props.model.state);
const replyBody = ref('');
const threadContent = ref<HTMLElement | null>(null);
let currentModel = props.model;
let unsubscribe = currentModel.subscribe((nextState) => { state.value = nextState; });
let scopeRevision = 0;

watch(() => props.model, (nextModel) => {
  unsubscribe();
  currentModel = nextModel;
  state.value = nextModel.state;
  unsubscribe = nextModel.subscribe((nextState) => { state.value = nextState; });
});

watch(
  () => [props.model, props.orgId, props.serverId, props.channelId, props.rootId] as const,
  ([model, orgId, serverId, channelId, rootId]) => {
    if (orgId && serverId && channelId && rootId) {
      void model.load({ serverId, channelId, rootId });
    } else {
      model.close();
    }
  },
  { immediate: true, flush: 'sync' },
);

watch(() => [props.orgId, props.serverId, props.channelId, props.rootId] as const, () => {
  scopeRevision += 1;
  replyBody.value = '';
});

onBeforeUnmount(() => {
  unsubscribe();
  currentModel.close();
});

const messages = computed(() => state.value.root ? [state.value.root, ...state.value.replies] : state.value.replies);
const entries = computed(() => props.presentation.timeline(messages.value, props.names, props.viewerUserId));

function reload(): void {
  emit('retry-load');
  void props.model.load({ serverId: props.serverId, channelId: props.channelId, rootId: props.rootId });
}

async function loadOlder(): Promise<void> {
  const model = props.model;
  const scopeRevisionAtRequest = scopeRevision;
  const scopeKey = [props.orgId, props.serverId, props.channelId, props.rootId].join(':');
  const content = threadContent.value;
  const scrollHeight = content?.scrollHeight ?? 0;
  const scrollTop = content?.scrollTop ?? 0;
  await model.loadOlder();
  await nextTick();
  if (content && threadContent.value === content && props.model === model && scopeRevision === scopeRevisionAtRequest
    && [props.orgId, props.serverId, props.channelId, props.rootId].join(':') === scopeKey) {
    content.scrollTop = scrollTop + content.scrollHeight - scrollHeight;
  }
}

async function submitReply(): Promise<void> {
  const submitted = replyBody.value;
  if (!props.online || !props.canReply || !submitted.trim() || submitted.length > 4000) return;
  if (await props.model.reply(submitted)) {
    if (replyBody.value === submitted) replyBody.value = '';
    emit('reply-sent');
  }
}

</script>

<template>
  <aside class="cc-thread-pane" aria-label="Thread">
    <header class="cc-thread-header">
      <h3>Thread</h3>
      <div class="cc-thread-header-actions">
        <button
          v-if="state.hasMore"
          type="button"
          aria-label="Load older replies"
          :disabled="state.loadingOlder"
          @click="loadOlder"
        >
          {{ state.loadingOlder ? 'Loading…' : 'Older' }}
        </button>
        <button type="button" aria-label="Close thread" @click="emit('close')">×</button>
      </div>
    </header>
    <ConversationChannelStates
      v-if="state.loading && !state.root"
      kind="loading"
    />
    <ConversationChannelStates
      v-else-if="state.loadError"
      kind="history-error"
      :error-message="state.loadError"
      @retry="reload"
    />
    <div v-else ref="threadContent" class="cc-thread-content" role="log" aria-live="polite">
      <template v-for="entry in entries" :key="entry.key">
        <div v-if="entry.kind === 'day'" class="cc-day" role="separator">
          <span>{{ entry.label }}</span>
        </div>
        <ConversationChannelMessageView
          v-else-if="entry.kind === 'message'"
          :entry="entry"
          :server-id="serverId"
          :channel-id="channelId"
          :server-visibility="serverVisibility"
          :capabilities="capabilities"
          :show-thread-button="false"
          :can-manage-pins="canManagePins"
          :busy="busyMessageIds.has(entry.message.id)"
          @reaction="emit('reaction', $event)"
          @pin="emit('pin', $event)"
        >
          <template v-if="hasAgentCardSlot" #agent-card="{ message, entry: presentationEntry }">
            <slot name="agent-card" :message="message" :entry="presentationEntry" />
          </template>
        </ConversationChannelMessageView>
      </template>
      <p v-if="state.root && !state.replies.length && !state.loading" role="status">No replies yet.</p>
      <div v-if="state.pageError" class="cc-thread-error" role="status">{{ state.pageError }}</div>
    </div>
    <form
      v-if="state.root && canReply && !state.loading && !state.loadError"
      class="cc-thread-reply"
      @submit.prevent="submitReply"
    >
      <label for="cc-thread-reply">Reply in thread</label>
      <textarea
        id="cc-thread-reply"
        v-model="replyBody"
        maxlength="4000"
        rows="2"
        :disabled="state.sending"
        placeholder="Write a reply…"
      />
      <p v-if="state.replyError" class="cc-thread-error" role="status">{{ state.replyError }}</p>
      <button type="submit" :disabled="!online || state.sending || !replyBody.trim() || replyBody.length > 4000">
        {{ state.sending ? 'Sending…' : 'Send reply' }}
      </button>
    </form>
  </aside>
</template>

<style scoped src="./conversation-channel.css"></style>
