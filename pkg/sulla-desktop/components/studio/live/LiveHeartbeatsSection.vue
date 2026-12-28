<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="card group heartbeats">
    <div class="group-head">
      <span class="fi blue">♡</span><div><b>Heartbeats</b><small> · {{ rows.length }} running</small></div>
    </div>
    <p v-if="controller.error.value" class="hb-feedback error-text" role="alert">Couldn't load heartbeats: {{ controller.error.value }}</p>
    <div v-if="!rows.length" class="hb-empty">
      {{ !controller.loaded.value ? 'Loading heartbeats…' : search.trim() && controller.heartbeats.value.length ? 'No matching heartbeats.' : 'No heartbeats running.' }}
    </div>
    <div
      v-for="view in rows"
      :key="view.threadId"
      class="agent-row hb-row"
    >
      <span class="tree">♡</span><div class="hb-main">
        <b>
          <button
            v-if="selectable(view)"
            class="hb-link"
            type="button"
            @click="emit('select', view)"
          >{{ view.label }}</button><template v-else>{{ view.label }}</template>
          <span v-if="view.contract.legacy" class="tag">legacy — no contract</span>
        </b>
        <small v-if="presenter.contract(view)" :title="presenter.contractTitle(view)">{{ presenter.contract(view) }}</small>
        <small>{{ presenter.interval(view) }} · started {{ presenter.started(view, now) }}</small>
        <small v-if="controller.rowErrors.value[view.threadId]" class="error-text" role="alert">{{ controller.rowErrors.value[view.threadId] }}</small>
      </div><span class="st run"><i />Running</span><span class="mono muted" :title="`Expires ${ new Date(view.expiresAt).toLocaleString() }`">expires {{ presenter.expires(view, now) }}</span><div class="row-actions">
        <button
          class="btn sm danger"
          type="button"
          :disabled="controller.isPending(view.threadId)"
          @click="controller.turnOff(view.threadId)"
        >
          {{ controller.isPending(view.threadId) ? 'Turning off…' : 'Turn off' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { ActiveChatHeartbeatView } from '@pkg/shared/chatHeartbeat';

import type { LiveHeartbeatPresenter } from './LiveHeartbeatPresenter';
import type { LiveHeartbeatsController } from './LiveHeartbeatsController';

const props = defineProps<{
  controller: LiveHeartbeatsController;
  presenter:  LiveHeartbeatPresenter;
  now:        number;
  search:     string;
  selectable: (view: ActiveChatHeartbeatView) => unknown;
}>();
const emit = defineEmits<{ select: [view: ActiveChatHeartbeatView] }>();
const rows = computed(() => props.controller.heartbeats.value.filter(view => props.presenter.matches(view, props.search)));
</script>

<style scoped lang="scss">
@import '@pkg/assets/styles/studio-ui.scss';
.group{margin-bottom:12px}.group-head{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--uc-line)}.group-head small,.muted{color:var(--uc-dim)}.agent-row{display:grid;grid-template-columns:22px minmax(220px,1fr) 160px 190px auto;align-items:center;gap:10px;padding:11px 14px;border-bottom:1px solid var(--uc-line)}.agent-row:last-child{border-bottom:0}.agent-row b,.agent-row small{display:block}.agent-row small{margin-top:2px;color:var(--uc-dim)}.hb-main{min-width:0}.hb-main small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.agent-row b .tag{margin-left:6px;font-weight:400}.tree{color:var(--uc-dim)}.row-actions{display:flex;justify-content:flex-end;gap:6px}.hb-link{padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer}.hb-link:hover{color:var(--uc-accent)}.hb-empty{padding:14px;color:var(--uc-muted)}.hb-feedback{margin:0;padding:10px 14px 0}.error-text{color:var(--uc-danger)!important}@media(max-width:900px){.agent-row{grid-template-columns:20px 1fr}.agent-row>.st,.agent-row>.mono,.row-actions{grid-column:2}}
</style>
