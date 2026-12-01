<!-- Sulla Desktop · https://sulladesktop.com · SPDX-License-Identifier: GPL-2.0-or-later -->
<script setup lang="ts">
withDefaults(defineProps<{
  kind: 'welcome' | 'empty' | 'loading' | 'history-error';
  channelName?: string;
  serverName?: string;
  description?: string;
  errorMessage?: string;
}>(), {
  channelName: '',
  serverName: '',
  description: '',
  errorMessage: '',
});

const emit = defineEmits<{
  retry: [];
}>();
</script>

<template>
  <section v-if="kind === 'loading'" class="cc-state" role="status" aria-live="polite">
    <span class="cc-state-loading">Loading channel…</span>
  </section>
  <section v-else-if="kind === 'history-error'" class="cc-state" role="status" aria-live="polite">
    <h2>Channel history unavailable</h2>
    <p>{{ errorMessage || 'Channel messages could not be loaded.' }}</p>
    <button type="button" @click="emit('retry')">Try again</button>
  </section>
  <section v-else-if="kind === 'welcome'" class="cc-state cc-welcome">
    <span class="cc-state-icon" aria-hidden="true">#</span>
    <h2>Welcome to #{{ channelName }}</h2>
    <p>{{ description || (serverName ? 'A channel in ' + serverName + '.' : 'A channel conversation.') }}</p>
  </section>
  <section v-else class="cc-state cc-empty" role="status">
    <span class="cc-state-icon" aria-hidden="true">#</span>
    <h2>No channel selected</h2>
    <p>Choose a channel to see its messages.</p>
  </section>
</template>

<style scoped src="./conversation-channel.css"></style>
