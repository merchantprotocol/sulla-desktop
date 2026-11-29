<!-- Sulla Desktop · https://sulladesktop.com -->
<!-- Copyright (c) 2026 Merchant Protocol LLC. -->
<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- One .side section: <h3>Title <span>count</span></h3>, its rows, and the mockup's .more line. -->
<script setup lang="ts">
import { computed, ref } from 'vue';
import ConversationMemberRow from './ConversationMemberRow.vue';
import type { ConversationMemberRailGroup } from './ConversationMemberRail.types';

const props = defineProps<{ group: ConversationMemberRailGroup }>();
const expanded = ref(false);
const rows = computed(() => (expanded.value ? props.group.members : props.group.visible));
</script>

<template>
  <h3>{{ group.title }}<span v-if="group.countInHeading">{{ group.count.toLocaleString('en-US') }}</span></h3>
  <ConversationMemberRow v-for="row in rows" :key="row.id" :row="row" />
  <button
    v-if="group.moreLabel && !expanded"
    type="button"
    class="more"
    @click="expanded = true"
  >{{ group.moreLabel }}</button>
</template>

<style scoped>
h3{margin:10px 4px 4px;font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);display:flex;align-items:center;gap:6px}
h3:first-child{margin-top:0}
h3 span{margin-left:auto;font-weight:500;letter-spacing:0;text-transform:none}
.more{font:inherit;font-size:11.5px;color:var(--accent-2);padding:4px 6px;cursor:pointer;background:none;border:0;text-align:left}
</style>
