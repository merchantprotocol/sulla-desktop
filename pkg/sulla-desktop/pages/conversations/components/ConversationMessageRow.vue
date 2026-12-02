<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's `.msg` row: avatar, `.hd` (name, `.who` pill, time), `.tx`, `.react`, `.tsum`. -->
<script setup lang="ts">
import ConversationMessageText from './ConversationMessageText.vue';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import type { ConversationMessageRowProps, ConversationPinToggle, ConversationReactionToggle } from './ConversationMessageRow.types';

const props = withDefaults(defineProps<ConversationMessageRowProps>(), {
  canReact: false,
  canThread: false,
  canPin: false,
  busy: false,
});

const emit = defineEmits<{
  'open-thread': [rootId: string];
  reaction: [payload: ConversationReactionToggle];
  pin: [payload: ConversationPinToggle];
}>();

const QUICK_REACTION = '👍';

function toggleReaction(emoji: string): void {
  if (!props.canReact || props.busy || !props.row.interactive) return;
  const current = props.row.reactions.find((reaction) => reaction.emoji === emoji);
  emit('reaction', { messageId: props.row.messageId, emoji, add: current?.reacted !== true });
}

function hasQuickReaction(): boolean {
  return props.row.reactions.some((reaction) => reaction.emoji === QUICK_REACTION);
}
</script>

<template>
  <div class="msg" :class="{ mine: row.mine }">
    <span v-if="row.isAgent" class="avatar bot" :class="{ theirs: row.role?.tone === 'theirs' }"><ConversationPaneIcon name="robot" /></span>
    <span v-else class="avatar" :class="row.tone" aria-hidden="true">{{ row.initials }}</span>
    <div class="body">
      <div class="hd">
        <b>{{ row.authorName }}</b>
        <span v-if="row.role" class="who" :class="row.role.tone">{{ row.role.text }}</span>
        <time v-if="row.timeLabel" :datetime="row.isoTime || undefined">{{ row.timeLabel }}</time>
        <span v-if="row.deliveryStatus" class="who role">{{ row.deliveryStatus }}</span>
        <span v-if="row.pinned" class="who role" title="Pinned"><ConversationPaneIcon name="pin" />Pinned</span>
      </div>
      <div class="tx"><ConversationMessageText :segments="row.segments" /></div>
      <div v-if="row.reactions.length" class="react" role="group" aria-label="Reactions">
        <button
          v-for="reaction in row.reactions"
          :key="reaction.emoji"
          type="button"
          :class="{ me: reaction.reacted }"
          :disabled="!canReact || busy || !row.interactive"
          :aria-pressed="reaction.reacted"
          @click="toggleReaction(reaction.emoji)"
        >{{ reaction.emoji }} · {{ reaction.count }}</button>
      </div>
      <button v-if="canThread && row.interactive && row.replyCount > 0" type="button" class="tsum" :disabled="busy" @click="emit('open-thread', row.rootId)">
        <b>{{ row.replyCount === 1 ? '1 reply' : row.replyCount + ' replies' }}</b>
      </button>
    </div>
    <div v-if="row.interactive && (canThread || canReact || canPin)" class="hov" role="toolbar" aria-label="Message actions">
      <button v-if="canReact && !hasQuickReaction()" class="btn sm ghost" type="button" title="React" :disabled="busy" @click="toggleReaction(QUICK_REACTION)">{{ QUICK_REACTION }}</button>
      <button v-if="canThread && row.replyCount === 0" class="btn sm ghost" type="button" title="Reply in thread" aria-label="Reply in thread" :disabled="busy" @click="emit('open-thread', row.rootId)"><ConversationPaneIcon name="thread" /></button>
      <button v-if="canPin" class="btn sm ghost" type="button" :title="row.pinned ? 'Unpin' : 'Pin'" :aria-label="row.pinned ? 'Unpin message' : 'Pin message'" :disabled="busy" @click="emit('pin', { messageId: row.messageId, pin: !row.pinned })"><ConversationPaneIcon name="pin" /></button>
    </div>
  </div>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.msg{position:relative;display:flex;gap:10px;max-width:780px}
.msg .body{min-width:0;flex:1}
.msg .hd{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap}
.msg .hd b{font-size:13px;font-weight:600}
.msg .hd time{font-size:11px;color:var(--dim)}
.msg .hd .who svg.i{width:10px;height:10px;vertical-align:-1px;margin-right:3px}
.msg .tx{margin-top:2px;font-size:13px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere}
.msg.mine .tx{color:var(--text)}
.avatar.bot{color:#fff}
.react{display:flex;gap:4px;margin-top:6px;flex-wrap:wrap}
.react button{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:1px solid var(--line-2);background:var(--card-solid);font-size:11px;color:var(--muted)}
.react button.me{border-color:var(--accent-line);background:var(--accent-soft);color:var(--accent-2)}
.react button:disabled{cursor:default}
.tsum{margin-top:6px;display:inline-flex;align-items:center;gap:8px;padding:4px 8px 4px 4px;border-radius:8px;font-size:12px;border:1px solid transparent;background:transparent}
.tsum:hover{border-color:var(--line-2);background:var(--card-solid)}
.tsum b{color:var(--accent-2);font-weight:600}
.hov{position:absolute;top:-6px;right:0;display:none;gap:2px;padding:2px;border:1px solid var(--line-2);border-radius:8px;background:var(--card-solid);box-shadow:var(--shadow-sm)}
.msg:hover .hov,.msg:focus-within .hov{display:flex}
</style>
