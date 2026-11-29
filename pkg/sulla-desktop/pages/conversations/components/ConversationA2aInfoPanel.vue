<!-- Sulla Desktop · https://sulladesktop.com -->
<!-- Copyright (c) 2026 Merchant Protocol LLC. -->
<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- A2A channel info panel from the approved mockup's sideHtml(). Pure: build the view with ConversationA2aInfoViewBuilder. -->
<script setup lang="ts">
import { computed } from 'vue';
import ConversationMemberRail from './ConversationMemberRail.vue';
import ConversationMemberRailGroup from './ConversationMemberRailGroup.vue';
import type { ConversationA2aInfoPanelProps } from './ConversationA2aInfoPanel.types';

const props = defineProps<ConversationA2aInfoPanelProps>();
const organization = computed(() => (props.view.layout === 'organization' ? props.view : null));
const deliveryRows = computed(() => organization.value?.deliveryRows ?? []);
const publicAgents = computed(() => (props.view.layout === 'public' ? props.view.agents : null));
const channelRules = computed(() => (props.view.layout === 'public' ? props.view.channelRules : null));
</script>

<template>
  <ConversationMemberRail v-if="organization" :view="organization.rail">
    <template v-if="deliveryRows.length" #lead>
      <h3>Delivery today</h3>
      <div class="card">
        <dl class="kv">
          <template v-for="row in deliveryRows" :key="row.label">
            <dt>{{ row.label }}</dt>
            <dd :class="{ bad: row.bad }">{{ row.value }}</dd>
          </template>
        </dl>
      </div>
    </template>
  </ConversationMemberRail>
  <aside v-else class="side" aria-label="A2A channel information">
    <ConversationMemberRailGroup v-if="publicAgents" :group="publicAgents" />
    <template v-if="channelRules">
      <h3>Channel rules</h3>
      <div class="card meta">{{ channelRules }}</div>
    </template>
  </aside>
</template>

<style scoped>
.side{min-height:0;overflow-y:auto;border-left:1px solid var(--line);background:var(--nav-bg);padding:14px 12px;display:flex;flex-direction:column;gap:4px;font-family:var(--sans);font-size:13px;line-height:1.45;color:var(--text)}
h3{margin:10px 4px 4px;font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);display:flex;align-items:center;gap:6px}
h3:first-child{margin-top:0}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow-sm);padding:11px 12px}
.meta{font-size:11.5px;color:var(--muted);line-height:1.55}
.kv{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;font-size:11.5px;margin:0}
.kv dt{color:var(--dim)}
.kv dd{margin:0;color:var(--text);font-weight:500}
.kv dd.bad{color:var(--bad)}
</style>
