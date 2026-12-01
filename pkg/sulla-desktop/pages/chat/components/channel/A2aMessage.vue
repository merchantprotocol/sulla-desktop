<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="stopText" class="a2a-inline-card" role="status">
    <div class="a2a-inline-head">
      <span class="a2a-inline-status">{{ stopText }}</span>
    </div>
  </div>
  <div v-else v-html="remoteMarkup" />
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { A2aCardMarkup } from '../../messages/a2aCardMarkup';
import type { Message } from '../../models/Message';

const props = defineProps<{ msg: Message }>();
const markup = new A2aCardMarkup();

const stopText = computed(() => {
  const stop = props.msg.metadata?.remoteA2aStop;
  return stop ? `Agent conversation stopped: hop limit of ${stop.maxHops} reached.` : '';
});

const remoteMarkup = computed(() => {
  const envelope = props.msg.metadata?.remoteA2a;
  return envelope ? markup.renderRemote(envelope.body, envelope.sender, envelope.scope) : '';
});
</script>
