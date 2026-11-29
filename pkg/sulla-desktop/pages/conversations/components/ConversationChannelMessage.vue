<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed } from 'vue';
import type {
  ConversationChannelCapabilities,
  ConversationChannelMessage,
  ConversationChannelPinRequest,
} from '../../../shared/conversationChannelContract';
import type { ConversationChannelMessageEntry, ConversationChannelMessageSegment } from '../ConversationChannelMessagePresentation';
import { ConversationServerA2aCardAdapter } from '../ConversationServerA2aCardAdapter';
import ConversationServerA2aCard from './ConversationServerA2aCard.vue';
import ConversationChannelReactions from './ConversationChannelReactions.vue';

const props = withDefaults(defineProps<{
  entry: ConversationChannelMessageEntry;
  serverId: string;
  channelId: string;
  serverVisibility?: 'organization' | 'public';
  capabilities: ConversationChannelCapabilities;
  canManagePins?: boolean;
  showThreadButton?: boolean;
  busy?: boolean;
}>(), {
  canManagePins: false,
  serverVisibility: 'organization',
  showThreadButton: true,
  busy: false,
});

const emit = defineEmits<{
  'open-thread': [payload: { serverId: string; channelId: string; rootId: string }];
  reaction: [payload: { serverId: string; channelId: string; messageId: string; emoji: string; add: boolean }];
  pin: [payload: { input: ConversationChannelPinRequest; pinned: boolean }];
}>();

const cardAdapter = new ConversationServerA2aCardAdapter();
const agentCard = computed(() => cardAdapter.adapt(
  props.serverVisibility,
  props.entry.message,
  props.entry.authorName,
));
const authorLabel = computed(() => {
  const agentId = props.entry.message.authorAgentId;
  return agentId ? `Agent ${agentId} · attributed by ${props.entry.authorName}` : props.entry.authorName;
});

function message(): ConversationChannelMessage {
  return props.entry.message;
}

function openThread(): void {
  const row = message();
  emit('open-thread', {
    serverId: props.serverId,
    channelId: props.channelId,
    rootId: row.threadRootId || row.id,
  });
}

function togglePin(): void {
  const row = message();
  emit('pin', {
    input: { serverId: props.serverId, channelId: props.channelId, messageId: row.id },
    pinned: !row.pinnedAt,
  });
}

function react(payload: { messageId: string; emoji: string; add: boolean }): void {
  emit('reaction', {
    serverId: props.serverId,
    channelId: props.channelId,
    messageId: payload.messageId,
    emoji: payload.emoji,
    add: payload.add,
  });
}

function segmentKey(segment: ConversationChannelMessageSegment, index: number): string {
  return segment.kind + ':' + index;
}
</script>

<template>
  <article class="cc-message">
    <span v-if="!agentCard" class="cc-avatar" aria-hidden="true">{{ entry.message.authorAgentId ? '↔' : entry.avatarInitials }}</span>
    <div class="cc-message-body">
      <template v-if="agentCard">
        <div class="cc-agent-card">
          <slot name="agent-card" :message="entry.message" :entry="entry">
            <header class="cc-message-header" aria-label="Agent message time">
              <time v-if="entry.timeLabel" :datetime="entry.message.createdAt">{{ entry.timeLabel }}</time>
            </header>
            <ConversationServerA2aCard :card="agentCard" />
          </slot>
        </div>
      </template>
      <template v-else>
        <header class="cc-message-header">
          <strong>{{ authorLabel }}</strong>
          <time v-if="entry.timeLabel" :datetime="entry.message.createdAt">{{ entry.timeLabel }}</time>
        </header>
        <div class="cc-message-content">
          <template v-for="(segment, index) in entry.segments" :key="segmentKey(segment, index)">
            <span v-if="segment.kind === 'text'">{{ segment.text }}</span>
            <span v-else-if="segment.kind === 'emoji'" class="cc-emoji">{{ segment.text }}</span>
            <span v-else-if="segment.kind === 'mention'" class="cc-mention">{{ segment.label }}</span>
            <a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noopener noreferrer">{{ segment.text }}</a>
            <code v-else-if="segment.kind === 'inline-code'" class="cc-inline-code">{{ segment.text }}</code>
            <pre v-else class="cc-code-block"><code>{{ segment.text }}</code></pre>
          </template>
        </div>
      </template>
      <div class="cc-message-actions">
        <button
          v-if="capabilities.conversationChannelThreads && showThreadButton"
          type="button"
          :disabled="busy"
          :aria-label="entry.message.replyCount ? entry.message.replyCount + ' replies' : 'Open thread'"
          @click="openThread"
        >
          {{ entry.message.replyCount ? entry.message.replyCount + (entry.message.replyCount === 1 ? ' reply' : ' replies') : 'Thread' }}
        </button>
        <span v-if="entry.message.pinnedAt" class="cc-pinned" role="status">Pinned</span>
        <button
          v-if="capabilities.conversationChannelPins && canManagePins"
          type="button"
          :disabled="busy"
          :aria-label="entry.message.pinnedAt ? 'Unpin message' : 'Pin message'"
          @click="togglePin"
        >
          {{ entry.message.pinnedAt ? 'Unpin' : 'Pin' }}
        </button>
        <ConversationChannelReactions
          :message-id="entry.message.id"
          :reactions="entry.message.reactions || []"
          :enabled="capabilities.conversationChannelReactions"
          :busy="busy"
          @toggle="react"
        />
      </div>
    </div>
  </article>
</template>

<style scoped src="./conversation-channel.css"></style>
