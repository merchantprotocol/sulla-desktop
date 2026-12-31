<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section
    class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
    data-testid="slack-activity"
  >
    <h3 class="text-lg font-semibold text-[var(--text-primary)]">
      Recent Slack activity
    </h3>
    <p
      v-if="loading"
      class="mt-2 text-sm text-[var(--text-secondary)]"
    >
      Loading…
    </p>
    <p
      v-else-if="events === null"
      class="mt-2 text-sm text-[var(--text-secondary)]"
    >
      Activity shows here once the Slack service starts reporting events.
    </p>
    <p
      v-else-if="!events.length"
      class="mt-2 text-sm text-[var(--text-secondary)]"
    >
      No Slack messages handled yet.
    </p>
    <ul
      v-else
      class="mt-4 space-y-2"
    >
      <li
        v-for="(event, index) in events"
        :key="index"
        class="flex items-start gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm"
      >
        <span class="w-28 shrink-0 text-xs text-[var(--text-muted)]">{{ formatTime(event.at) }}</span>
        <span class="min-w-0 flex-1 text-[var(--text-primary)]">
          <span
            v-if="event.channelName"
            class="text-[var(--text-secondary)]"
          >#{{ event.channelName }} · </span>{{ event.summary }}
        </span>
        <span
          v-if="event.status"
          class="shrink-0 text-xs text-[var(--text-muted)]"
        >{{ event.status }}</span>
      </li>
    </ul>
  </section>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue';

import { SlackRoutingSettingsClient } from './SlackRoutingSettingsClient';

import { formatFuzzyTime } from '@pkg/utils/dateFormat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import type { SlackRoutingEvent } from './SlackRoutingSettingsClient';

const client = new SlackRoutingSettingsClient({ invoke: (channel, ...args) => (ipcRenderer as any).invoke(channel, ...args) });
const events = ref<SlackRoutingEvent[] | null>(null);
const loading = ref(true);

function formatTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : formatFuzzyTime(date);
}

onMounted(async() => {
  events.value = await client.recentEvents();
  loading.value = false;
});
</script>
