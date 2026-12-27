<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { ref } from 'vue';

import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';

import { RunawayAlarmThresholds } from '@pkg/agent/app/ValueObjects/RunawayAlarmThresholds';
import { useSullaSetting, type SullaSetting } from '@pkg/composables/preferences/useSullaSetting';

const enabled = useSullaSetting(RunawayAlarmThresholds.ENABLED_KEY, true, 'boolean', { refreshOnFocus: true });
const perAgent = useSullaSetting(RunawayAlarmThresholds.AGENT_KEY, RunawayAlarmThresholds.DEFAULT_AGENT, 'number');
const fleet = useSullaSetting(RunawayAlarmThresholds.FLEET_KEY, RunawayAlarmThresholds.DEFAULT_FLEET, 'number');
const agentHint = ref('');
const fleetHint = ref('');

/** Shared validation: blank/0/negative switches the rule off, huge is capped, non-numeric is rejected. */
async function saveLimit(event: Event, setting: SullaSetting<number>, max: number, hint: typeof agentHint) {
  const input = event.target as HTMLInputElement;
  const reading = input.validity?.badInput
    ? { value: null, status: 'invalid' as const, hint: 'Enter a whole number.' }
    : RunawayAlarmThresholds.parseLimit(input.value, max);

  if (reading.status === 'invalid') {
    await setting.reload();
    input.value = String(setting.value.value);
    hint.value = '';
    setting.error.value = reading.hint;

    return;
  }
  const stored = reading.value ?? 0;

  await setting.save(stored);
  input.value = String(stored);
  hint.value = reading.hint;
}

function offHint(value: number): string {
  return value <= 0 ? 'Off: this rule never fires.' : '';
}
</script>

<template>
  <PrefCard
    title="Runaway alarm"
    subtitle="If an agent keeps waking up and doing nothing, Sulla stops it, tells its manager, and shows you one card."
  >
    <PrefRow title="Watch for runaway agents">
      <PrefToggle
        :model-value="enabled.value.value"
        label="Watch for runaway agents"
        @update:model-value="enabled.save($event)"
      />
    </PrefRow>
    <PrefRow
      title="Empty turns per agent per hour"
      subtitle="Turns with no tool call and an empty or [SILENT] reply. 0 or blank turns this rule off."
      :off="!enabled.value.value"
    >
      <input
        class="inp sm"
        type="number"
        min="0"
        :max="RunawayAlarmThresholds.MAX_AGENT"
        aria-label="Empty turns per agent per hour"
        :value="perAgent.value.value"
        :disabled="!enabled.value.value"
        @change="saveLimit($event, perAgent, RunawayAlarmThresholds.MAX_AGENT, agentHint)"
      > <span class="dimc">empty turns</span>
      <span
        v-if="agentHint || offHint(perAgent.value.value)"
        class="dimc"
      > {{ agentHint || offHint(perAgent.value.value) }}</span>
    </PrefRow>
    <PrefRow
      title="Turns per hour for all agents"
      subtitle="Every agent turn added up. 0 or blank turns this rule off."
      :off="!enabled.value.value"
    >
      <input
        class="inp sm"
        type="number"
        min="0"
        :max="RunawayAlarmThresholds.MAX_FLEET"
        aria-label="Turns per hour for all agents"
        :value="fleet.value.value"
        :disabled="!enabled.value.value"
        @change="saveLimit($event, fleet, RunawayAlarmThresholds.MAX_FLEET, fleetHint)"
      > <span class="dimc">turns</span>
      <span
        v-if="fleetHint || offHint(fleet.value.value)"
        class="dimc"
      > {{ fleetHint || offHint(fleet.value.value) }}</span>
    </PrefRow>
    <p
      v-if="enabled.error.value || perAgent.error.value || fleet.error.value"
      class="note badc"
    >
      {{ enabled.error.value || perAgent.error.value || fleet.error.value }}
    </p>
  </PrefCard>
</template>
