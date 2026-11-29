<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<script setup lang="ts">
import type {
  ConversationChannelCapabilities,
  ConversationChannelPinRequest,
} from '../../../shared/conversationChannelContract';
import type { ConversationChannelMessageEntry, ConversationChannelMessageSegment } from '../ConversationChannelMessagePresentation';
import type { ConversationServerA2aCardViewModel } from '../ConversationServerA2aCardAdapter';
import ConversationChannelReactions from './ConversationChannelReactions.vue';

const props = withDefaults(defineProps<{
  card: ConversationServerA2aCardViewModel;
  entry?: ConversationChannelMessageEntry | null;
  serverId?: string;
  channelId?: string;
  capabilities?: ConversationChannelCapabilities;
  canManagePins?: boolean;
  showThreadButton?: boolean;
  busy?: boolean;
}>(), {
  entry: null,
  serverId: '',
  channelId: '',
  capabilities: () => ({ conversationChannelThreads: false, conversationChannelReactions: false, conversationChannelPins: false }),
  canManagePins: false,
  showThreadButton: true,
  busy: false,
});

const emit = defineEmits<{
  'open-thread': [payload: { serverId: string; channelId: string; rootId: string }];
  reaction: [payload: { serverId: string; channelId: string; messageId: string; emoji: string; add: boolean }];
  pin: [payload: { input: ConversationChannelPinRequest; pinned: boolean }];
}>();

function openThread(): void {
  const message = props.entry?.message;
  if (!message) return;
  emit('open-thread', { serverId: props.serverId, channelId: props.channelId, rootId: message.threadRootId || message.id });
}

function togglePin(): void {
  const message = props.entry?.message;
  if (!message) return;
  emit('pin', {
    input: { serverId: props.serverId, channelId: props.channelId, messageId: message.id },
    pinned: !message.pinnedAt,
  });
}

function react(payload: { messageId: string; emoji: string; add: boolean }): void {
  emit('reaction', { serverId: props.serverId, channelId: props.channelId, ...payload });
}

function segmentKey(segment: ConversationChannelMessageSegment, index: number): string {
  return segment.kind + ':' + index;
}
</script>

<template>
  <div class="conversation-server-a2a-card-wrap sv-agent-wrap">
    <span class="sv-avatar" aria-hidden="true">{{ card.agentName.slice(0, 1).toUpperCase() }}</span>
    <article class="conversation-server-a2a-card">
      <header class="conversation-server-a2a-card__header">
        <strong>{{ card.agentName }}</strong>
        <time v-if="entry?.timeLabel" :datetime="entry.message.createdAt">{{ entry.timeLabel }}</time>
      </header>
      <div class="conversation-server-a2a-card__body">
        <template v-if="entry">
          <template v-for="(segment, index) in entry.segments" :key="segmentKey(segment, index)">
            <span v-if="segment.kind === 'text'">{{ segment.text }}</span>
            <span v-else-if="segment.kind === 'emoji'" class="cs-a2a-emoji">{{ segment.text }}</span>
            <span v-else-if="segment.kind === 'mention'" class="cs-a2a-mention">{{ segment.label }}</span>
            <a v-else-if="segment.kind === 'link'" :href="segment.href" target="_blank" rel="noopener noreferrer">{{ segment.text }}</a>
            <code v-else-if="segment.kind === 'inline-code'" class="cs-a2a-inline-code">{{ segment.text }}</code>
            <pre v-else class="cs-a2a-code-block"><code>{{ segment.text }}</code></pre>
          </template>
        </template>
        <template v-else>{{ card.body }}</template>
      </div>
      <footer class="conversation-server-a2a-card__footer">
        <span class="conversation-server-a2a-card__status" :class="{ 'conversation-server-a2a-card__status--flagged': card.status === 'Flagged' }">{{ card.status }}</span>
        <small>Attributed by {{ card.attribution }} · {{ card.storageOnlyCaveat }}</small>
      </footer>
    </article>
    <div v-if="entry" class="cs-a2a-actions">
      <button v-if="showThreadButton && capabilities.conversationChannelThreads && !entry.message.threadRootId" type="button" :disabled="busy" @click="openThread">{{ entry.message.replyCount ? `${entry.message.replyCount} ${entry.message.replyCount === 1 ? 'reply' : 'replies'}` : 'Thread' }}</button>
      <span v-if="entry.message.pinnedAt" class="cs-a2a-pinned" role="status">Pinned</span>
      <button v-if="capabilities.conversationChannelPins && canManagePins" type="button" :disabled="busy" @click="togglePin">{{ entry.message.pinnedAt ? 'Unpin' : 'Pin' }}</button>
      <ConversationChannelReactions
        :message-id="entry.message.id"
        :reactions="entry.message.reactions || []"
        :enabled="capabilities.conversationChannelReactions"
        :busy="busy"
        @toggle="react"
      />
    </div>
  </div>
</template>

<style scoped>
.conversation-server-a2a-card-wrap{display:flex;align-items:flex-start;gap:10px;min-width:0;max-width:780px;overflow-wrap:anywhere}
.sv-avatar{display:grid;width:26px;height:26px;flex:none;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--accent-primary) 45%,var(--surface-1,var(--bg-surface)));color:var(--text-on-accent,var(--text-primary));font-size:11px;font-weight:700}
.conversation-server-a2a-card{min-width:0;max-width:700px;overflow:hidden;border:1px solid var(--border-subtle);border-radius:12px;background:var(--surface-1,var(--bg-surface));color:var(--text-primary)}
.conversation-server-a2a-card__header{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--border-subtle);background:color-mix(in srgb,var(--accent-primary) 10%,var(--surface-1,var(--bg-surface)))}
.conversation-server-a2a-card__header strong{font-size:13px;font-weight:600}
.conversation-server-a2a-card__header time{color:var(--text-muted);font-size:11px}
.conversation-server-a2a-card__body{padding:9px 12px 10px;font-size:13px;line-height:1.55;overflow-wrap:anywhere;white-space:pre-wrap}
.conversation-server-a2a-card__body a{color:var(--accent-primary);text-decoration:underline;text-underline-offset:2px}
.cs-a2a-mention{border-radius:4px;background:var(--accent-dim);color:var(--accent-primary-hover);font-weight:600}
.cs-a2a-inline-code,.cs-a2a-code-block{border-radius:4px;background:var(--surface-2,var(--bg-surface-alt));font-family:var(--font-mono,ui-monospace,SFMono-Regular,Consolas,monospace)}
.cs-a2a-inline-code{padding:1px 4px}
.cs-a2a-code-block{display:block;overflow-x:auto;padding:8px 10px;white-space:pre}
.conversation-server-a2a-card__footer{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap;padding:6px 12px;border-top:1px solid var(--border-subtle);color:var(--text-muted)}
.conversation-server-a2a-card__status{border-radius:999px;padding:2px 7px;background:var(--accent-dim);color:var(--accent-primary-hover);font-size:11px;font-weight:600}
.conversation-server-a2a-card__status--flagged{background:color-mix(in srgb,var(--status-warning) 12%,var(--surface-1,var(--bg-surface)));color:var(--status-warning)}
.conversation-server-a2a-card__footer small{font-size:11px}
.cs-a2a-actions{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin-top:6px}
.cs-a2a-actions>button{padding:3px 7px;border:1px solid var(--border-default);border-radius:7px;background:var(--surface-1,var(--bg-surface));color:var(--text-secondary);font:inherit;font-size:11px;cursor:pointer}
.cs-a2a-actions>button:hover{border-color:var(--accent-primary);color:var(--accent-primary-hover)}
.cs-a2a-actions>button:disabled{cursor:not-allowed;opacity:.55}
.cs-a2a-actions .cc-reactions button{padding:2px 7px;border-radius:999px}
.cs-a2a-pinned{color:var(--text-muted);font-size:11px}
</style>
