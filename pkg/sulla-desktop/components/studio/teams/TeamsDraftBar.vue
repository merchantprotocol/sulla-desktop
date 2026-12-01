<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <section v-if="session.count || session.approval || session.nothingChanged" class="draft-bar" aria-label="Teams drafts">
    <p v-if="session.count" role="status">
      {{ session.count }} {{ session.count === 1 ? 'agent' : 'agents' }} with pending changes · Nothing goes live without approval.
    </p>
    <p v-if="session.busy" role="status">Preparing drafts and requesting approval…</p>
    <p v-if="session.started && !session.busy && session.writtenCount" role="status">
      {{ session.writtenCount }} Files {{ session.writtenCount === 1 ? 'draft saved' : 'drafts saved' }}. Retrying won’t rewrite them.
    </p>
    <ul v-if="failed.length" role="alert">
      <li v-for="edit in failed" :key="edit.input.slug">{{ edit.input.slug }}: {{ edit.failure?.message }}</li>
    </ul>
    <p v-if="session.approvalError" role="alert">{{ session.approvalError }}</p>
    <p v-if="session.approval" role="status">
      Decide request created. Review each draft’s result and retry eligible publication failures in Decide.
      <button type="button" @click="emit('open-decide')">Open Decide</button>
    </p>
    <p v-if="session.nothingChanged" role="status">No new drafts were needed.</p>
    <div v-if="session.count" class="actions">
      <template v-if="!session.started">
        <button type="button" @click="session.discard()">Discard</button>
        <button type="button" @click="session.requestPublish()">Request publish</button>
      </template>
      <template v-else>
        <button type="button" :disabled="session.busy || !session.canRetry" @click="session.requestPublish()">Retry</button>
        <button v-if="!session.busy" type="button" @click="confirmClear = !confirmClear">Clear local edits…</button>
      </template>
    </div>
    <div v-if="confirmClear && session.started && !session.busy">
      <p>Clearing removes your local edits only. Files drafts and any Decide request are kept.</p>
      <button type="button" @click="confirmClear = false">Keep edits</button>
      <button type="button" @click="clear">Clear local edits</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import type { TeamsEditSession } from './TeamsEditSession';

const props = defineProps<{ session: TeamsEditSession }>();
const emit = defineEmits<{ cleared: []; 'open-decide': [] }>();
const failed = computed(() => props.session.attempts.filter(edit => edit.failure));
const confirmClear = ref(false);

function clear() {
  if (props.session.clearLocalAttempt()) emit('cleared');
  confirmClear.value = false;
}
</script>

<style scoped>
.draft-bar { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--border-muted); border-radius: 10px; background: var(--surface-2); }
.draft-bar p { margin: 0; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
