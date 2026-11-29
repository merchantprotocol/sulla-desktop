<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<!--
  The approved mockup's agent-to-agent card (`.a2a-wrap` / `.a2a` / `.ah` / `.ab` / `.af`):
  sender agent with its person and device → recipient agent, time, body, then the footer.
  The footer shows storage state only; Cloud has no delivered/read receipt for these messages.
-->
<script setup lang="ts">
import { computed } from 'vue';
import ConversationMessageText from './ConversationMessageText.vue';
import ConversationPaneIcon from './ConversationPaneIcon.vue';
import type { ConversationA2aMessageCardProps } from './ConversationA2aMessageCard.types';

const props = withDefaults(defineProps<ConversationA2aMessageCardProps>(), {
  canReply: false,
  busy: false,
});

const emit = defineEmits<{ 'open-thread': [rootId: string] }>();

const senderAgent = computed(() => props.card.sender?.agent ?? props.card.agentName);
const senderDetail = computed(() => {
  const sender = props.card.sender;
  if (!sender) return props.card.attribution;
  return [sender.person, sender.device].filter((part): part is string => !!part).join(' · ');
});
</script>

<template>
  <div class="a2a-wrap">
    <span class="rail-ic" title="Agent-to-agent message"><ConversationPaneIcon name="link" /></span>
    <div class="col">
      <div class="a2a">
        <div class="ah">
          <span class="ep">
            <span class="avatar bot sm"><ConversationPaneIcon name="robot" /></span>
            <span><b>{{ senderAgent }}</b><code v-if="senderDetail">{{ senderDetail }}</code></span>
          </span>
          <template v-if="card.recipient">
            <span class="arrow" aria-label="to"><ConversationPaneIcon name="arrow" /></span>
            <span class="ep">
              <span class="avatar bot theirs sm"><ConversationPaneIcon name="robot" /></span>
              <span><b>{{ card.recipient.agent }}</b><code v-if="card.recipient.device">{{ card.recipient.device }}</code></span>
            </span>
          </template>
          <time v-if="row.timeLabel" :datetime="row.isoTime || undefined">{{ row.timeLabel }}</time>
        </div>
        <div class="ab"><p><ConversationMessageText :segments="row.segments" /></p></div>
        <div class="af">
          <span class="pill" :class="card.status === 'Flagged' ? 'warn' : 'idle'">
            <ConversationPaneIcon :name="card.status === 'Flagged' ? 'warn' : 'check'" />{{ card.status }}
          </span>
          <span>{{ card.storageOnlyCaveat }}</span>
          <span class="sp" />
          <code v-if="card.messageRef" :title="row.messageId">{{ card.messageRef }}</code>
          <button v-if="canReply && row.interactive" class="btn sm ghost" type="button" :disabled="busy" @click="emit('open-thread', row.rootId)">Reply</button>
        </div>
      </div>
      <button v-if="canReply && row.interactive && row.replyCount > 0" type="button" class="tsum" :disabled="busy" @click="emit('open-thread', row.rootId)">
        <b>{{ row.replyCount === 1 ? '1 reply' : row.replyCount + ' replies' }}</b>
      </button>
    </div>
  </div>
</template>

<style scoped src="./ConversationPane.css"></style>
<style scoped>
.a2a-wrap{display:flex;gap:10px;align-items:flex-start;max-width:780px}
.a2a-wrap .rail-ic{width:26px;height:26px;border-radius:8px;display:grid;place-items:center;background:var(--agent-soft);color:var(--agent);flex:none}
.a2a-wrap .rail-ic svg.i{width:15px;height:15px}
.col{flex:1;min-width:0}
.a2a{border:1px solid var(--agent-line);border-radius:var(--r);background:var(--card-solid);box-shadow:var(--shadow-sm);max-width:700px;overflow:hidden}
.a2a .ah{display:flex;align-items:center;gap:8px;padding:8px 12px;background:linear-gradient(90deg,var(--agent-soft),transparent 80%);border-bottom:1px solid var(--line);flex-wrap:wrap;row-gap:4px}
.a2a .ep{display:flex;align-items:center;gap:7px;min-width:0}
.a2a .ep b{font-size:12.5px;display:block;white-space:nowrap}
.a2a .ep code{display:block;font-family:var(--mono);font-size:10.5px;color:var(--dim);white-space:nowrap}
.a2a .ep .avatar.bot{color:#fff}
.a2a .arrow{color:var(--agent);display:grid;padding:0 2px}
.a2a .arrow svg.i{width:18px;height:18px}
.a2a .ah time{margin-left:auto;font-size:11px;color:var(--dim)}
.a2a .ab{padding:9px 12px 10px;font-size:13px;line-height:1.55}
.a2a .ab p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.a2a .af{display:flex;align-items:center;gap:8px;padding:6px 12px;border-top:1px solid var(--line);font-size:11px;color:var(--muted);background:var(--bg-surface);flex-wrap:wrap}
.a2a .af .sp{flex:1}
.a2a .af code{font-family:var(--mono);font-size:10.5px;color:var(--dim)}
.tsum{margin-top:6px;display:inline-flex;align-items:center;gap:8px;padding:4px 8px 4px 4px;border-radius:8px;font-size:12px;border:1px solid transparent;background:transparent}
.tsum:hover{border-color:var(--line-2);background:var(--card-solid)}
.tsum b{color:var(--accent-2);font-weight:600}
</style>
