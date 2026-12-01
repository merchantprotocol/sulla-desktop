<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="showContext" class="decision-request-context" :data-kind="record.kind">
    <p v-if="record.kind === 'question' || task" class="decision-request-context__asker">
      <DecisionActorMarker :role="presentation.requesterRole" :initials="presentation.requesterInitial" />
      <span>{{ record.kind === 'question' ? 'Question' : 'Approval request' }} from <b>{{ presentation.requesterLabel }}</b></span>
    </p>
    <DecisionHolderLine :presentation="presentation" />
    <DecisionTrail v-if="task && record.route" :rows="presentation.trail" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { DecisionRecord } from '@pkg/shared/decisions';
import DecisionActorMarker from '../../decisions/DecisionActorMarker.vue';
import { DecisionRoutePresenter } from '../../decisions/DecisionRoutePresenter';
import DecisionHolderLine from './DecisionHolderLine.vue';
import DecisionTrail from './DecisionTrail.vue';

const props = defineProps<{ record: DecisionRecord; task?: boolean; now?: number }>();
const presenter = new DecisionRoutePresenter({ now: () => props.now ?? Date.now() });
const presentation = computed(() => presenter.present(props.record));
const showContext = computed(() => !props.record.route || props.task === true);
</script>

<style scoped>
.decision-request-context { display: grid; gap: 4px; max-width: 640px; margin: 4px 0 8px; min-width: 0; }
.decision-request-context__asker { display: flex; align-items: flex-start; gap: 7px; margin: 0; color: var(--text-secondary); font-size: 12.5px; line-height: 20px; }
.decision-request-context__asker b { color: var(--text-primary); font-weight: 600; overflow-wrap: anywhere; }
</style>
