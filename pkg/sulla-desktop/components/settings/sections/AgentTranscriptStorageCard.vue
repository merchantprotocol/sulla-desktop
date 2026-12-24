<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';

import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { StorageRetentionSettingsClient } from '@pkg/agent/services/StorageRetentionSettingsClient';
import {
  AgentTranscriptStorageController,
  AgentTranscriptStorageLimits,
  DocumentVisibility,
  WindowUsageTimer,
} from '@pkg/composables/preferences/AgentTranscriptStorageSettings';
import type { SullaSettingsStore } from '@pkg/composables/preferences/useSullaSetting';

const storage = new AgentTranscriptStorageController(
  SullaSettingsModel as unknown as SullaSettingsStore,
  new StorageRetentionSettingsClient(),
  new WindowUsageTimer(),
  new DocumentVisibility(),
);
const limits = AgentTranscriptStorageLimits;
const noCap = computed(() => storage.capGb.value === null);
const usageLine = computed(() => storage.usageLine());

async function saveCap(event: Event) {
  const input = event.target as HTMLInputElement;
  const shown = await storage.saveCapText(input.value);

  input.value = shown === null ? '' : String(shown);
}

async function saveMaxAge(event: Event) {
  const input = event.target as HTMLInputElement;

  input.value = String(await storage.saveMaxAgeText(input.value));
}

onMounted(() => {
  window.addEventListener('focus', storage.onShown);
  document.addEventListener('visibilitychange', storage.onShown);
  void storage.start();
});

onBeforeUnmount(() => {
  window.removeEventListener('focus', storage.onShown);
  document.removeEventListener('visibilitychange', storage.onShown);
  storage.stop();
});
</script>

<template>
  <PrefCard
    title="Agent transcripts"
    subtitle="When agent transcripts pass the cap, the oldest finished ones are removed first and the disk space is returned."
  >
    <PrefRow
      title="Agent transcript storage cap"
      :subtitle="usageLine"
    >
      <input
        class="inp sm"
        type="number"
        :min="limits.minCapGb"
        :max="limits.maxCapGb"
        step="0.5"
        aria-label="Agent transcript storage cap in gigabytes"
        :value="noCap ? '' : storage.capGb.value"
        :disabled="noCap"
        @change="saveCap"
      > <span class="dimc">GB</span>
    </PrefRow>
    <PrefRow
      title="No cap"
      subtitle="Transcripts are then removed by age only."
    >
      <PrefToggle
        :model-value="noCap"
        label="No cap on agent transcript storage"
        @update:model-value="storage.setNoCap($event)"
      />
    </PrefRow>
    <PrefRow
      title="Keep agent transcripts for"
      subtitle="Between 1 and 365 days. Whichever rule frees more space wins."
    >
      <input
        class="inp sm"
        type="number"
        :min="limits.minMaxAgeDays"
        :max="limits.maxMaxAgeDays"
        step="1"
        aria-label="Days to keep agent transcripts"
        :value="storage.maxAgeDays.value"
        @change="saveMaxAge"
      > <span class="dimc">days</span>
    </PrefRow>
    <p
      v-if="storage.capError.value || storage.maxAgeError.value"
      class="note badc"
      role="alert"
    >
      {{ storage.capError.value || storage.maxAgeError.value }}
    </p>
  </PrefCard>
</template>
