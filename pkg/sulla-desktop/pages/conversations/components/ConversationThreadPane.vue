<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!--
  An opened thread. The approved mockup shows thread summaries (`.tsum`) but no opened-thread
  layout, so this uses only mockup primitives: the `.side` panel with `h3` headings, `.msg` rows /
  `.a2a-wrap` cards, `.sys` pills and the `.composer`. Flagged to Jonathon as a design gap.
-->
<script setup lang="ts">
import { computed } from 'vue';
import ConversationA2aMessageCard from './ConversationA2aMessageCard.vue';
import ConversationComposer from './ConversationComposer.vue';
import ConversationMessageRow from './ConversationMessageRow.vue';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import type { ConversationMentionCandidate } from './ConversationComposer.types';
import type { ConversationPinToggle, ConversationReactionToggle } from './ConversationMessageRow.types';
import type { ConversationThreadPaneProps } from './ConversationThreadPane.types';

const props = withDefaults(defineProps<ConversationThreadPaneProps>(), {
  canReact: false,
  canPin: false,
  busyMessageIds: () => new Set<string>(),
  loading: false,
  loadingOlder: false,
  hasMore: false,
  loadError: null,
  pageError: null,
  canReply: false,
});

const emit = defineEmits<{
  close: [];
  'load-older': [];
  retry: [];
  'update:draft': [value: string];
  reply: [value: string];
  'mention-selected': [candidate: ConversationMentionCandidate];
  reaction: [payload: ConversationReactionToggle];
  pin: [payload: ConversationPinToggle];
}>();

const messages = computed(() => props.items.filter((item) => item.kind === 'message' || item.kind === 'a2a'));
const root = computed(() => messages.value[0] ?? null);
const replies = computed(() => messages.value.slice(1));
</script>

<template>
  <aside class="side" aria-label="Thread">
    <h3>Thread · #{{ channelName }}<button class="btn sm ghost close" type="button" title="Close thread" aria-label="Close thread" @click="emit('close')"><ConversationPaneIcon name="x" /></button></h3>
    <div v-if="loadError" class="sys bad" role="status"><ConversationPaneIcon name="warn" /><span>{{ loadError }}</span><button type="button" @click="emit('retry')">Retry</button></div>
    <div v-else-if="loading && !root" class="sys" role="status">Loading thread…</div>
    <template v-if="root">
      <ConversationA2aMessageCard v-if="root.kind === 'a2a'" :card="root.card" :row="root.row" />
      <ConversationMessageRow
        v-else-if="root.kind === 'message'"
        :row="root.row"
        :can-react="canReact"
        :can-pin="canPin"
        :busy="busyMessageIds.has(root.row.messageId)"
        @reaction="emit('reaction', $event)"
        @pin="emit('pin', $event)"
      />
      <h3>{{ replies.length === 1 ? '1 reply' : replies.length + ' replies' }}<span v-if="hasMore">more above</span></h3>
      <button v-if="hasMore" class="btn sm older" type="button" :disabled="loadingOlder" @click="emit('load-older')">{{ loadingOlder ? 'Loading…' : 'Load older replies' }}</button>
      <template v-for="item in replies" :key="item.key">
        <ConversationA2aMessageCard v-if="item.kind === 'a2a'" :card="item.card" :row="item.row" />
        <ConversationMessageRow
          v-else-if="item.kind === 'message'"
          :row="item.row"
          :can-react="canReact"
          :can-pin="canPin"
          :busy="busyMessageIds.has(item.row.messageId)"
          @reaction="emit('reaction', $event)"
          @pin="emit('pin', $event)"
        />
      </template>
      <div v-if="pageError" class="sys bad" role="status"><ConversationPaneIcon name="warn" /><span>{{ pageError }}</span></div>
    </template>
    <ConversationComposer
      v-if="canReply"
      class="thread-composer"
      v-bind="composer"
      @update:value="emit('update:draft', $event)"
      @submit="emit('reply', $event)"
      @mention-selected="emit('mention-selected', $event)"
    />
  </aside>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.side{min-height:0;overflow-y:auto;border-left:1px solid var(--line);background:var(--nav-bg);padding:14px 12px;display:flex;flex-direction:column;gap:10px}
.side h3{margin:10px 4px 4px;font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);display:flex;align-items:center;gap:6px}
.side h3:first-child{margin-top:0}
.side h3 span{margin-left:auto;font-weight:500;letter-spacing:0;text-transform:none}
.side h3 .close{margin-left:auto;padding:2px 4px}
.older{align-self:center}
.thread-composer{margin-top:auto;padding:10px 0 0;position:sticky;bottom:0}
</style>
