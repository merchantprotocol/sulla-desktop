<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- The approved mockup's `.main` column: `.top` header, `.msgs` timeline and `.composer`, for a channel or a direct message. -->
<script setup lang="ts">
import { computed } from 'vue';
import { ConversationChannelPaneCopy } from '../ConversationChannelPaneCopy';
import ConversationComposer from './ConversationComposer.vue';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import ConversationTimeline from './ConversationTimeline.vue';
import type { ConversationChannelPaneProps } from './ConversationChannelPane.types';
import type { ConversationMentionCandidate } from './ConversationComposer.types';
import type { ConversationPinToggle, ConversationReactionToggle } from './ConversationMessageRow.types';

const props = withDefaults(defineProps<ConversationChannelPaneProps>(), {
  actions: () => ({}),
  interactionError: null,
});

const emit = defineEmits<{
  'update:draft': [value: string];
  send: [value: string];
  attach: [];
  'mention-selected': [candidate: ConversationMentionCandidate];
  'load-older': [];
  retry: [];
  'open-thread': [rootId: string];
  reaction: [payload: ConversationReactionToggle];
  pin: [payload: ConversationPinToggle];
  'show-threads': [];
  'show-pinned': [];
  notifications: [];
  search: [query: string];
  'toggle-members': [];
  'locked-action': [];
}>();

const copy = new ConversationChannelPaneCopy();
const subtitle = computed(() => props.header.kind === 'channel' ? copy.subtitle(props.header) : null);

function onSearch(event: Event): void {
  emit('search', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <main class="main">
    <div class="top">
      <template v-if="header.kind === 'channel'">
        <span class="hh" aria-hidden="true">
          <ConversationPaneIcon v-if="header.channelKind === 'a2a'" name="link" />
          <ConversationPaneIcon v-else-if="header.channelKind === 'announcement'" name="megaphone" />
          <template v-else>#</template>
        </span>
        <div class="ttl">
          <b>
            {{ header.channelName }}
            <span v-if="header.isPrivate" class="pill idle"><ConversationPaneIcon name="lock" />Private</span>
            <span v-if="header.channelKind === 'a2a'" class="pill agent">a2a</span>
            <span v-if="header.serverVisibility === 'organization' && header.organizationName" class="pill acc">{{ header.organizationName }}</span>
          </b>
          <small>{{ subtitle }}</small>
        </div>
      </template>
      <template v-else-if="header.kind === 'agent-dm'">
        <span class="hh" aria-hidden="true"><ConversationPaneIcon name="link" /></span>
        <div class="ttl">
          <b>
            {{ header.name }}
            <span class="pill agent">a2a</span>
            <span class="pill acc">{{ header.scopeName }}</span>
          </b>
          <small>Agent direct message · {{ header.scopeType === 'server' ? 'Server' : 'Organization' }}: {{ header.scopeName }} · Read only</small>
        </div>
      </template>
      <template v-else>
        <span class="avatar lg" :class="header.tone" aria-hidden="true">{{ header.initials }}</span>
        <div class="ttl">
          <b>
            {{ header.name }}
            <span v-if="header.metIn" class="pill idle">Met in {{ header.metIn }}</span>
          </b>
          <small>Direct message<template v-if="header.status"> · {{ header.status }}</template></small>
        </div>
      </template>
      <div class="acts">
        <button v-if="actions.threads" class="btn sm ghost" type="button" title="Threads" aria-label="Threads" @click="emit('show-threads')"><ConversationPaneIcon name="thread" /></button>
        <button v-if="actions.pinnedList" class="btn sm ghost" type="button" title="Pinned" aria-label="Pinned messages" @click="emit('show-pinned')"><ConversationPaneIcon name="pin" /></button>
        <button v-if="actions.notifications" class="btn sm ghost" type="button" title="Notifications" aria-label="Notifications" @click="emit('notifications')"><ConversationPaneIcon name="bell" /></button>
        <div v-if="actions.search" class="search"><ConversationPaneIcon name="search" /><input type="search" placeholder="Search" aria-label="Search this channel" @input="onSearch"></div>
        <button v-if="actions.members" class="btn sm ghost" :class="{ on: actions.membersOpen }" type="button" title="Members" aria-label="Members" :aria-pressed="!!actions.membersOpen" @click="emit('toggle-members')"><ConversationPaneIcon name="people" /></button>
      </div>
    </div>
    <ConversationTimeline
      v-bind="timeline"
      @load-older="emit('load-older')"
      @retry="emit('retry')"
      @open-thread="emit('open-thread', $event)"
      @reaction="emit('reaction', $event)"
      @pin="emit('pin', $event)"
    />
    <div v-if="interactionError" class="sys bad notice" role="status"><ConversationPaneIcon name="warn" /><span>{{ interactionError }}</span></div>
    <ConversationComposer
      v-bind="composer"
      @update:value="emit('update:draft', $event)"
      @submit="emit('send', $event)"
      @attach="emit('attach')"
      @mention-selected="emit('mention-selected', $event)"
      @locked-action="emit('locked-action')"
    />
  </main>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.main{min-width:0;min-height:0;display:flex;flex-direction:column}
.top{display:flex;align-items:center;gap:10px;padding:10px 20px;border-bottom:1px solid var(--line);background:var(--top-bg);backdrop-filter:blur(10px);min-height:57px;flex-wrap:wrap;row-gap:8px}
.top .hh{font-size:20px;color:var(--dim);font-weight:400;line-height:1;display:grid}
.top .hh svg.i{width:19px;height:19px}
.top .ttl{min-width:0;flex:1 1 220px}
.top .ttl b{display:flex;align-items:center;gap:7px;font-size:14px;font-weight:650;white-space:nowrap}
.top .ttl small{display:block;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.top .acts{margin-left:auto;display:flex;gap:6px;align-items:center}
.search{display:flex;align-items:center;gap:8px;width:160px;padding:4px 8px;border:1px solid var(--line-2);border-radius:9px;background:var(--card-solid);color:var(--dim);font-size:12.5px}
.search svg.i{width:14px;height:14px}
.search input{border:0;outline:0;background:transparent;flex:1;min-width:0;padding:0;font:inherit;color:var(--text)}
.notice{margin:0 20px}
</style>
