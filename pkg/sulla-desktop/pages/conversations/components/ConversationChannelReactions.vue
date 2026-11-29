<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
import { computed } from 'vue';
import type { ConversationChannelReaction } from '../../../shared/conversationChannelContract';

const props = withDefaults(defineProps<{
  messageId: string;
  reactions?: readonly ConversationChannelReaction[];
  enabled?: boolean;
  busy?: boolean;
}>(), {
  reactions: () => [],
  enabled: true,
  busy: false,
});

const emit = defineEmits<{
  toggle: [payload: { messageId: string; emoji: string; add: boolean }];
}>();

const visibleReactions = computed(() => {
  const reactions = [...props.reactions];
  if (!reactions.some((reaction) => reaction.emoji === '👍')) {
    reactions.push({ emoji: '👍', count: 0, reacted: false });
  }
  return reactions;
});

function toggle(emoji: string): void {
  if (!props.enabled || props.busy) return;
  const reaction = props.reactions.find((row) => row.emoji === emoji);
  emit('toggle', { messageId: props.messageId, emoji, add: reaction?.reacted !== true });
}
</script>

<template>
  <div v-if="enabled" class="cc-reactions" role="group" aria-label="Message reactions">
    <button
      v-for="reaction in visibleReactions"
      :key="reaction.emoji"
      type="button"
      :disabled="busy"
      :aria-label="'React ' + reaction.emoji"
      :aria-pressed="reaction.reacted"
      @click="toggle(reaction.emoji)"
    >
      {{ reaction.emoji }}<span v-if="reaction.count > 0" class="cc-reaction-count">{{ reaction.count }}</span>
    </button>
  </div>
</template>

<style scoped src="./conversation-channel.css"></style>
