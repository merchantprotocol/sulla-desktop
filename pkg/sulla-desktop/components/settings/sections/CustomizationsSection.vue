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

import { useChatDrawerSettingControl } from '@pkg/pages/chat/composables/useChatDrawerSetting';

const { enabled, error, setEnabled } = useChatDrawerSettingControl();
</script>

<template>
  <div>
    <div class="ph">
      <div>
        <h1>Customizations</h1>
        <p>Optional features that change how Sulla works.</p>
      </div>
    </div>

    <PrefCard title="Chat">
      <PrefRow
        title="Enable Chat Drawer"
        :subtitle="error || 'Show the tabbed side drawer in chat windows.'"
      >
        <PrefToggle
          :model-value="enabled"
          label="Enable Chat Drawer"
          @update:model-value="setEnabled"
        />
      </PrefRow>
    </PrefCard>
  </div>
</template>
