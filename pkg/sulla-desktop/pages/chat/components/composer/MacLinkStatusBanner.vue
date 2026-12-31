<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';

const props = withDefaults(defineProps<{
  state: 'fallback' | 'reconnecting' | 'offline' | 'catching-up' | 'caught-up' | 'asleep';
  deviceName: string;
  lastSeen?: string;
  messages?: number;
  toolCards?: number;
}>(), { messages: 0, toolCards: 0 });
const emit = defineEmits<{ retry: [] }>();
const visible = ref(true);
let fadeTimer: ReturnType<typeof setTimeout> | undefined;
watch(() => props.state, state => {
  visible.value = true;
  if (fadeTimer) clearTimeout(fadeTimer);
  if (state === 'caught-up') fadeTimer = setTimeout(() => { visible.value = false; }, 3000);
}, { immediate: true });
onBeforeUnmount(() => { if (fadeTimer) clearTimeout(fadeTimer); });
</script>

<template>
  <div v-if="visible" class="mac-link-banner" role="status" aria-live="polite">
    <i class="banner-dot" :class="state" aria-hidden="true" />
    <span v-if="state === 'fallback'"><b>{{ deviceName }}</b> · The direct connection isn't reachable, so this chat is going through the Cloud relay. It'll switch back to direct on its own.</span>
    <span v-else-if="state === 'reconnecting'"><b>{{ deviceName }}</b> · Reconnecting… Your message is queued and goes out once the link is back.</span>
    <span v-else-if="state === 'offline'"><b>{{ deviceName }}</b> is offline<span v-if="lastSeen"> · last seen {{ lastSeen }}</span>. Your draft is kept. Nothing is sent until you retry.</span>
    <span v-else-if="state === 'catching-up'"><b>Link to {{ deviceName }} dropped.</b> Catching up. The device kept working and nothing is lost.</span>
    <span v-else-if="state === 'caught-up'"><b>Caught up.</b> {{ messages }} messages and {{ toolCards }} tool cards came in from {{ deviceName }}.</span>
    <span v-else><b>{{ deviceName }} is asleep.</b> The reply will finish when it wakes up. You can keep reading this thread.</span>
    <button v-if="state === 'offline' || state === 'catching-up'" type="button" class="banner-retry" @click="emit('retry')">Retry now</button>
  </div>
</template>

<style scoped>
.mac-link-banner { display: flex; align-items: flex-start; gap: 10px; margin: 0 6px 8px; padding: 9px 12px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-page); color: var(--text-secondary); font-size: 12.5px; line-height: 1.45; }
.mac-link-banner b { color: var(--text-primary); font-weight: 600; }
.banner-dot { width: 6px; height: 6px; margin-top: 5px; border-radius: 50%; flex: none; background: var(--status-success); }
.banner-dot.fallback { background: var(--status-warning); }
.banner-dot.offline, .banner-dot.asleep { background: var(--border-strong); }
.banner-dot.reconnecting, .banner-dot.catching-up { width: 9px; height: 9px; margin-top: 3px; background: transparent; border: 1.5px solid var(--border-strong); border-top-color: var(--text-secondary); animation: banner-spin 1s linear infinite; }
.banner-retry { flex: none; margin-left: auto; padding: 0; border: 0; background: transparent; color: var(--accent-primary-hover); font: 500 12.5px var(--font-body); cursor: pointer; }
.banner-retry:hover { text-decoration: underline; }
.banner-retry:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@keyframes banner-spin { to { transform: rotate(360deg); } }
</style>
