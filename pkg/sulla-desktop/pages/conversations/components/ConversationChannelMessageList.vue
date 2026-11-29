<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed, useSlots } from 'vue';
import type {
  ConversationChannelCapabilities,
  ConversationChannelMessage,
  ConversationChannelPinRequest,
} from '../../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from '../ConversationChannelMessagePresentation';
import ConversationChannelMessageView from './ConversationChannelMessage.vue';
import ConversationChannelStates from './ConversationChannelStates.vue';

const props = withDefaults(defineProps<{
  messages: readonly ConversationChannelMessage[];
  serverId: string;
  channelId: string;
  serverVisibility?: 'organization' | 'public';
  serverName?: string;
  channelName?: string;
  description?: string;
  loading?: boolean;
  historyError?: string | null;
  capabilities?: ConversationChannelCapabilities;
  names?: ReadonlyMap<string, string>;
  viewerUserId?: string;
  canManagePins?: boolean;
  busyMessageIds?: ReadonlySet<string>;
  presentation?: ConversationChannelMessagePresentation;
}>(), {
  serverName: '',
  channelName: '',
  serverVisibility: 'organization',
  description: '',
  loading: false,
  historyError: null,
  capabilities: () => ({
    conversationChannelThreads: false,
    conversationChannelReactions: false,
    conversationChannelPins: false,
  }),
  names: () => new Map(),
  viewerUserId: '',
  canManagePins: false,
  busyMessageIds: () => new Set(),
  presentation: () => new ConversationChannelMessagePresentation(),
});

const emit = defineEmits<{
  'open-thread': [payload: { serverId: string; channelId: string; rootId: string }];
  reaction: [payload: { serverId: string; channelId: string; messageId: string; emoji: string; add: boolean }];
  pin: [payload: { input: ConversationChannelPinRequest; pinned: boolean }];
  'retry-history': [];
}>();

const slots = useSlots();
const hasAgentCardSlot = computed(() => Boolean(slots['agent-card']));
const entries = computed(() => props.presentation.timeline(props.messages, props.names, props.viewerUserId));
const stateKind = computed<'welcome' | 'empty' | 'loading' | 'history-error' | null>(() => {
  if (props.loading) return 'loading';
  if (props.historyError) return 'history-error';
  if (props.messages.length) return null;
  return props.channelName ? 'welcome' : 'empty';
});

</script>

<template>
  <ConversationChannelStates
    v-if="stateKind"
    :kind="stateKind"
    :channel-name="channelName"
    :server-name="serverName"
    :description="description"
    :error-message="historyError || ''"
    @retry="emit('retry-history')"
  />
  <section v-else class="cc-message-list" aria-label="Channel messages">
    <div class="cc-messages" role="log" aria-live="polite">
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
          :can-manage-pins="canManagePins"
          :busy="busyMessageIds.has(entry.message.id)"
          @open-thread="emit('open-thread', $event)"
          @reaction="emit('reaction', $event)"
          @pin="emit('pin', $event)"
        >
          <template v-if="hasAgentCardSlot" #agent-card="{ message, entry: presentationEntry }">
            <slot name="agent-card" :message="message" :entry="presentationEntry" />
          </template>
        </ConversationChannelMessageView>
      </template>
    </div>
  </section>
</template>

<style scoped src="./conversation-channel.css"></style>
