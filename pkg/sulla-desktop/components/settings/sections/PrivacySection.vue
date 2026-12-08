<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import PrefCard from '../PrefCard.vue';
import PrefRow from '../PrefRow.vue';
import PrefToggle from '../PrefToggle.vue';

import { AGENT_SCREENSHOT_MASKING_SETTING_KEY } from '@pkg/agent/services/AgentScreenshotMaskingSetting';
import { useEngineSettings } from '@pkg/composables/preferences/useEngineSettings';
import { useSullaSetting } from '@pkg/composables/preferences/useSullaSetting';

const { get, set, isLocked } = useEngineSettings();
const maskAgentScreenshotPasswordFields = useSullaSetting(AGENT_SCREENSHOT_MASKING_SETTING_KEY, false, 'boolean', { refreshOnFocus: true });
// "Allow administrator access" was removed: nothing in Sulla reads
// application.adminAccess or asks for an administrator password, so it did nothing.
</script>

<template>
  <div>
    <div class="ph">
      <div>
        <h1>Privacy &amp; security</h1>
        <p>What Sulla may do on this Mac.</p>
      </div>
    </div>

    <PrefCard title="This Mac">
      <PrefRow
        title="Let agents run commands on this Mac"
        subtitle="Off keeps all agent work inside Sulla’s sandbox."
      >
        <PrefToggle
          :model-value="get('application.hostAccess')"
          :disabled="isLocked('application.hostAccess')"
          label="Let agents run commands on this Mac"
          @update:model-value="set('application.hostAccess', $event)"
        />
      </PrefRow>
    </PrefCard>

    <PrefCard title="Usage data">
      <PrefRow
        title="Share anonymous usage statistics"
        subtitle="Never includes your files, chats or passwords."
      >
        <PrefToggle
          :model-value="get('application.telemetry.enabled')"
          :disabled="isLocked('application.telemetry.enabled')"
          label="Share anonymous usage statistics"
          @update:model-value="set('application.telemetry.enabled', $event)"
        />
      </PrefRow>
    </PrefCard>

    <PrefCard title="Agent screenshots">
      <PrefRow
        title="Mask password fields in agent screenshots"
        subtitle="When off, password fields appear normally in agent screenshots."
      >
        <PrefToggle
          :model-value="maskAgentScreenshotPasswordFields.value.value"
          label="Mask password fields in agent screenshots"
          @update:model-value="maskAgentScreenshotPasswordFields.save($event)"
        />
      </PrefRow>
    </PrefCard>
  </div>
</template>
