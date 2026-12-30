<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed } from 'vue';
import type { MacLinkRoute } from '../../services/MacLinkPeersClient';

const props = defineProps<{ route: MacLinkRoute | 'reconnecting'; rttMs?: number }>();
const label = computed(() => ({ direct: 'Direct', cloud: 'Cloud', offline: 'Offline', reconnecting: 'Reconnecting' })[props.route]);
const tooltip = computed(() => {
  if (props.route === 'direct') return props.rttMs === undefined ? 'Direct over Tailscale' : `Direct over Tailscale · ${ props.rttMs } ms`;
  if (props.route === 'cloud') return props.rttMs === undefined ? 'Using the Cloud relay' : `Using the Cloud relay · ${ props.rttMs } ms`;
  if (props.route === 'offline') return 'This Mac is offline';
  return 'Reconnecting to this Mac';
});
</script>

<template>
  <span class="device-route" :title="tooltip" :aria-label="`${ label } route`">
    <i class="device-route-dot" :class="route" aria-hidden="true" />{{ label }}
  </span>
</template>

<style scoped>
.device-route { display: inline-flex; align-items: center; gap: 5px; padding-left: 8px; border-left: 1px solid var(--border-default); white-space: nowrap; }
.device-route-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--border-strong); flex: none; }
.device-route-dot.direct { background: var(--status-success); }
.device-route-dot.cloud { background: var(--status-warning); }
.device-route-dot.reconnecting { width: 9px; height: 9px; background: transparent; border: 1.5px solid var(--border-strong); border-top-color: var(--text-secondary); animation: route-spin 1s linear infinite; }
@keyframes route-spin { to { transform: rotate(360deg); } }
</style>
