<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- One settled line under the folded file chip: published, declined, replaced, expired or failed. -->
<template>
  <div class="pa-res" :data-kind="status" :role="status === 'failed' ? 'alert' : 'status'">
    <svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true">
      <template v-if="status === 'published'"><circle cx="8" cy="8" r="6.25" /><path d="m5.5 8.2 1.8 1.8 3.3-3.6" /></template>
      <template v-else-if="status === 'superseded'"><circle cx="8" cy="8" r="6.25" /><path d="M5.5 7h5l-1.6-1.6M10.5 9h-5l1.6 1.6" /></template>
      <template v-else-if="status === 'expired'"><circle cx="8" cy="8" r="6.25" /><path d="M8 5v3.2l2 1.3" /></template>
      <template v-else><circle cx="8" cy="8" r="6.25" /><path d="m6 6 4 4M10 6l-4 4" /></template>
    </svg>
    <template v-if="status === 'published'">
      <span><b>Published {{ copy.toLabel }}</b><template v-if="settledLabel"> · {{ settledLabel }}</template> · by {{ byName }}</span>
      <span class="pa-when">Every agent uses {{ copy.toLabel }} from its next run</span>
    </template>
    <template v-else-if="status === 'declined'">
      <span><b>Declined</b><template v-if="settledLabel"> · {{ settledLabel }}</template> · by {{ byName }}</span>
      <span class="pa-when">{{ copy.fromLabel ? copy.fromLabel + ' stays live' : 'Nothing was published' }}</span>
      <span v-if="note" class="pa-quote">{{ note }}</span>
    </template>
    <template v-else-if="status === 'superseded'">
      <span><b>Replaced by a newer draft</b> · asked {{ askedLabel }}</span>
      <span class="pa-when">Can't be published</span>
      <a v-if="newerLabel" class="pa-sublink" href="#" @click.prevent="$emit('jump')">Go to the {{ newerLabel }} request</a>
    </template>
    <template v-else-if="status === 'expired'">
      <span><b>Expired</b> · asked {{ askedLabel }}</span>
      <span class="pa-when">Nothing was published</span>
    </template>
    <template v-else>
      <span><b>Not published</b><template v-if="settledLabel"> · {{ settledLabel }}</template></span>
      <span class="pa-when">{{ copy.fromLabel ? copy.fromLabel + ' stays live' : 'Nothing is live' }}</span>
      <span class="pa-quote">{{ error || 'Files did not confirm the publish.' }}</span>
    </template>
  </div>
</template>

<script setup lang="ts">
import type { PublishCardStatus } from '../../services/publishApproval/PublishApprovalCardController';
import type { PublishApprovalCopy } from '../../services/publishApproval/PublishApprovalPresenter';

defineProps<{
  status: Exclude<PublishCardStatus, 'pending' | 'publishing'>;
  copy: PublishApprovalCopy;
  settledLabel: string;
  askedLabel: string;
  byName: string;
  note: string | null;
  error: string | null;
  newerLabel: string;
}>();
defineEmits<{ jump: [] }>();
</script>

<style scoped>
.pa-res { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 9px 14px 10px; border-top: 1px solid var(--border-subtle); font-size: 13px; line-height: 20px; color: var(--text-secondary); animation: pa-in 240ms cubic-bezier(.16,1,.3,1); }
.pa-res b { font-weight: 600; color: var(--text-primary); }
.pa-res[data-kind="published"] { background: var(--bg-success); border-top-color: var(--border-success); color: var(--approval-ok-ink, color-mix(in oklab, var(--text-success) 78%, var(--text-primary))); }
.pa-res[data-kind="published"] b { color: inherit; }
.pa-res[data-kind="failed"] { background: var(--bg-error); color: var(--text-error); }
.pa-res[data-kind="failed"] b { color: inherit; }
.pa-when { margin-left: auto; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.pa-res[data-kind="published"] .pa-when { color: inherit; }
.pa-quote { flex-basis: 100%; margin: 2px 0 0 26px; padding-left: 10px; border-left: 2px solid var(--border-strong); color: var(--text-secondary); font-size: 13px; overflow-wrap: anywhere; white-space: pre-wrap; }
.pa-sublink { flex-basis: 100%; margin: 0 0 0 26px; font-size: 12.5px; color: var(--approval-primary-hover, #235f78); }
.pa-i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
@keyframes pa-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: none; } }
@container (max-width: 640px) { .pa-when { margin-left: 26px; flex-basis: 100%; } }
@media (prefers-reduced-motion: reduce) { .pa-res { animation: none; } }
</style>
