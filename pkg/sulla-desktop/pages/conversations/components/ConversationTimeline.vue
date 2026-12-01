<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's `.msgs` list: `.welcome` at the start of history, `.day` breaks, `.msg` rows, `.a2a-wrap` cards, `.sys` pills. -->
<script setup lang="ts">
import { onBeforeUpdate, onMounted, onUpdated, ref } from 'vue';
import ConversationA2aMessageCard from './ConversationA2aMessageCard.vue';
import ConversationMessageRow from './ConversationMessageRow.vue';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import type { ConversationPinToggle, ConversationReactionToggle } from './ConversationMessageRow.types';
import type { ConversationTimelineProps } from './ConversationTimeline.types';

const props = withDefaults(defineProps<ConversationTimelineProps>(), {
  welcome: null,
  canReact: false,
  canThread: false,
  canPin: false,
  busyMessageIds: () => new Set<string>(),
  loading: false,
  loadingOlder: false,
  hasMore: false,
  historyError: null,
  pageError: null,
});

const emit = defineEmits<{
  'load-older': [];
  retry: [];
  'open-thread': [rootId: string];
  reaction: [payload: ConversationReactionToggle];
  pin: [payload: ConversationPinToggle];
}>();

const list = ref<HTMLElement | null>(null);
let distanceFromBottom = 0;
let pinnedToBottom = true;

onMounted(() => {
  if (list.value) list.value.scrollTop = list.value.scrollHeight;
});
// Keep the newest message in view while reading at the bottom; keep the reading position when older messages load above.
onBeforeUpdate(() => {
  const element = list.value;
  if (!element) return;
  distanceFromBottom = element.scrollHeight - element.scrollTop;
  pinnedToBottom = distanceFromBottom - element.clientHeight < 40;
});
onUpdated(() => {
  const element = list.value;
  if (!element) return;
  element.scrollTop = pinnedToBottom ? element.scrollHeight : element.scrollHeight - distanceFromBottom;
});

function atStartOfHistory(): boolean {
  return !!props.welcome && !props.hasMore && !props.loading && !props.historyError;
}
</script>

<template>
  <div ref="list" class="msgs" role="log" aria-live="polite" aria-relevant="additions">
    <button v-if="hasMore && !historyError" class="btn sm older" type="button" :disabled="loadingOlder" @click="emit('load-older')">{{ loadingOlder ? 'Loading…' : 'Load older messages' }}</button>
    <div v-if="historyError" class="sys bad" role="status"><ConversationPaneIcon name="warn" /><span>{{ historyError }}</span><button type="button" @click="emit('retry')">Retry</button></div>
    <div v-if="atStartOfHistory() && welcome" class="welcome">
      <div class="wi" aria-hidden="true">
        <ConversationPaneIcon v-if="welcome.channelKind === 'a2a'" name="link" />
        <ConversationPaneIcon v-else-if="welcome.isPrivate" name="lock" />
        <template v-else>#</template>
      </div>
      <h2>Welcome to #{{ welcome.channelName }}</h2>
      <p>
        <template v-if="welcome.channelKind === 'a2a'">Agent-to-agent messages in {{ welcome.serverName }} show up here as cards. People can read them and reply.</template>
        <template v-else>This is the start of #{{ welcome.channelName }} in {{ welcome.serverName }}.</template>
        <template v-if="welcome.isPrivate"> Only people with access to this private channel can see it.</template>
      </p>
    </div>
    <div v-if="loading && !items.length" class="sys" role="status">Loading messages…</div>
    <template v-for="item in items" :key="item.key">
      <div v-if="item.kind === 'day'" class="day" role="separator">{{ item.label }}</div>
      <div v-else-if="item.kind === 'system'" class="sys" :class="item.tone"><ConversationPaneIcon :name="item.tone === 'bad' ? 'warn' : 'info'" /><span>{{ item.text }}</span></div>
      <ConversationA2aMessageCard
        v-else-if="item.kind === 'a2a'"
        :card="item.card"
        :row="item.row"
        :can-reply="canThread"
        :busy="busyMessageIds.has(item.row.messageId)"
        @open-thread="emit('open-thread', $event)"
      />
      <ConversationMessageRow
        v-else
        :row="item.row"
        :can-react="canReact"
        :can-thread="canThread"
        :can-pin="canPin"
        :busy="busyMessageIds.has(item.row.messageId)"
        @open-thread="emit('open-thread', $event)"
        @reaction="emit('reaction', $event)"
        @pin="emit('pin', $event)"
      />
    </template>
    <div v-if="pageError" class="sys bad" role="status"><ConversationPaneIcon name="warn" /><span>{{ pageError }}</span></div>
  </div>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.msgs{flex:1;min-height:0;overflow-y:auto;padding:18px 20px 10px;display:flex;flex-direction:column;gap:14px}
.day{align-self:center;font-size:11px;color:var(--dim);font-weight:600;letter-spacing:.04em}
.older{align-self:center}
.welcome{padding:6px 0 4px}
.welcome .wi{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;background:var(--accent-soft);color:var(--accent-2);font-size:26px;margin-bottom:8px}
.welcome .wi svg.i{width:26px;height:26px}
.welcome h2{margin:0 0 3px;font-size:19px;font-weight:700}
.welcome p{margin:0;color:var(--muted);font-size:12.5px;max-width:560px}
</style>
