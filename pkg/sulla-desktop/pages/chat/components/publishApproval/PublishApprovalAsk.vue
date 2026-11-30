<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!-- The amber ask: who wants it, why, what publishing does, then Approve and publish / Decline with a note. -->
<template>
  <div class="pa-ask" :data-declining="state.declineOpen ? '' : undefined">
    <div class="pa-st">
      <span class="pa-who"><span class="pa-dot" />{{ publishing ? 'Publishing…' : 'Waiting for you to publish' }}</span>
      <span class="pa-when">Asked {{ askedLabel }}<template v-if="expiresLabel"><br><span class="pa-exp">Expires {{ expiresLabel }}</span></template></span>
    </div>
    <div class="pa-from">
      <span class="pa-av" aria-hidden="true">{{ copy.requesterInitials }}</span>
      <p><b>{{ copy.requesterId }}</b> asks to publish: {{ copy.reason }}</p>
    </div>
    <p class="pa-does">{{ copy.doesBefore }}<b>{{ copy.toLabel }}</b>{{ copy.doesAfter }} <span>{{ copy.doesTail }}</span></p>
    <p v-if="blockedReason" class="pa-blocked" role="status">{{ blockedReason }}</p>
    <div class="pa-acts pa-main-acts">
      <button
        type="button" class="pa-btn" data-primary
        :data-busy="publishing ? '' : undefined" :disabled="!publishing && !canApprove" :aria-disabled="publishing || !canApprove"
        @click="$emit('approve')"
      >
        <template v-if="publishing"><span class="pa-spin" aria-hidden="true" />Publishing…</template>
        <template v-else>Approve and publish</template>
      </button>
      <button type="button" class="pa-btn" :disabled="busy" @click="openDecline">Decline</button>
    </div>
    <div class="pa-note">
      <div>
        <label :for="noteId">Tell {{ copy.requesterId }} why (optional)</label>
        <textarea
          :id="noteId" ref="noteField" v-model="state.note" rows="2" maxlength="2000"
          placeholder="e.g. Keep the old version until the Activity page stops using it." :disabled="busy"
        />
        <div class="pa-acts pa-note-acts">
          <button type="button" class="pa-btn" :disabled="busy" @click="$emit('decline')">
            <template v-if="declining"><span class="pa-spin" aria-hidden="true" />Declining…</template>
            <template v-else>Decline</template>
          </button>
          <button type="button" class="pa-btn pa-btn-quiet" :disabled="busy" @click="$emit('cancel-decline')">Cancel</button>
        </div>
      </div>
    </div>
    <p v-if="state.error" class="pa-err" role="alert">{{ state.error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';

import type { PublishCardState } from '../../services/publishApproval/PublishApprovalCardController';
import type { PublishApprovalCopy } from '../../services/publishApproval/PublishApprovalPresenter';

const props = defineProps<{
  copy: PublishApprovalCopy;
  state: PublishCardState;
  askedLabel: string;
  expiresLabel: string;
  canApprove: boolean;
  publishing: boolean;
  declining: boolean;
  blockedReason: string;
  decisionId: string;
}>();
const emit = defineEmits<{ approve: []; 'open-decline': []; decline: []; 'cancel-decline': [] }>();

const noteField = ref<HTMLTextAreaElement | null>(null);
const busy = computed(() => props.publishing || props.declining);
const noteId = computed(() => `pa-note-${ props.decisionId }`);

async function openDecline(): Promise<void> {
  emit('open-decline');
  await nextTick();
  setTimeout(() => noteField.value?.focus({ preventScroll: true }), 240);
}
</script>

<style scoped>
.pa-ask { position: relative; padding: 12px 16px 14px; background: var(--approval-warn-wash, color-mix(in oklab, var(--status-warning) 7%, var(--bg-page))); border-top: 1px solid var(--border-warning); }
.pa-st { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 2px 12px; font-size: 12.5px; line-height: 20px; }
.pa-who { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; color: var(--approval-warn-ink, color-mix(in oklab, var(--text-warning) 70%, var(--text-primary))); }
.pa-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--status-warning); flex: none; box-shadow: 0 0 0 3px color-mix(in oklab, var(--status-warning) 22%, transparent); }
.pa-when { color: var(--text-secondary); font-variant-numeric: tabular-nums; text-align: right; }
.pa-exp { color: var(--text-secondary); }
.pa-from { display: flex; align-items: flex-start; gap: 8px; margin: 8px 0 0; font-size: 13.5px; line-height: 20px; min-width: 0; }
.pa-av { width: 20px; height: 20px; border-radius: 6px; display: grid; place-items: center; background: var(--bg-page); border: 1px solid var(--border-default); font: 600 10px/1 var(--font-sans, var(--font-body)); color: var(--text-secondary); flex: none; }
.pa-from p { margin: 0; min-width: 0; overflow-wrap: anywhere; color: var(--text-primary); }
.pa-from b { font: 500 12.5px var(--font-mono); }
.pa-does { margin: 10px 0 0; font-size: 13.5px; line-height: 20px; color: var(--text-primary); max-width: 70ch; }
.pa-does b { font-weight: 600; }
.pa-does span { color: var(--text-secondary); }
.pa-blocked { margin: 10px 0 0; font-size: 12.5px; line-height: 18px; color: var(--text-error); }
.pa-acts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.pa-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; height: 32px; padding: 0 14px; border-radius: 8px; font: inherit; font-size: 13px; font-weight: 500; color: var(--text-primary); border: 1px solid var(--border-strong); background: var(--bg-page); white-space: nowrap; cursor: pointer; transition: background 120ms cubic-bezier(.22,1,.36,1), border-color 120ms cubic-bezier(.22,1,.36,1), transform 120ms cubic-bezier(.22,1,.36,1), opacity 160ms cubic-bezier(.22,1,.36,1); }
.pa-btn:hover { background: var(--bg-surface); }
.pa-btn:active { transform: scale(.97); }
.pa-btn:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in oklab, var(--approval-primary, #2b7694) 30%, transparent); }
.pa-btn[data-primary] { background: var(--approval-primary, #2b7694); border-color: var(--approval-primary, #2b7694); color: var(--approval-on-primary, #fff); }
.pa-btn[data-primary]:hover { background: var(--approval-primary-hover, #235f78); border-color: var(--approval-primary-hover, #235f78); color: var(--approval-on-primary-hover, var(--approval-on-primary, #fff)); }
.pa-btn:disabled { opacity: .45; cursor: default; }
.pa-btn:disabled:active { transform: none; }
.pa-btn[data-busy] { pointer-events: none; opacity: 1; }
.pa-btn-quiet { border-color: transparent; }
.pa-spin { width: 14px; height: 14px; border-radius: 50%; border: 1.5px solid color-mix(in oklab, currentColor 35%, transparent); border-top-color: currentColor; animation: pa-spin .8s linear infinite; }
@keyframes pa-spin { to { transform: rotate(360deg); } }
.pa-note { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 240ms cubic-bezier(.22,1,.36,1); }
.pa-note > div { overflow: hidden; min-height: 0; }
.pa-ask[data-declining] .pa-note { grid-template-rows: 1fr; }
.pa-note label { display: block; margin: 12px 0 6px; font-size: 12.5px; color: var(--text-secondary); }
.pa-note textarea { display: block; box-sizing: border-box; width: 100%; min-height: 64px; resize: vertical; padding: 8px 10px; border: 1px solid var(--border-strong); border-radius: 8px; background: var(--bg-page); color: var(--text-primary); font: 13.5px/1.45 var(--font-sans, var(--font-body)); }
.pa-note textarea::placeholder { color: var(--text-muted); }
.pa-note textarea:focus { outline: 0; border-color: var(--approval-primary, #2b7694); box-shadow: 0 0 0 3px color-mix(in oklab, var(--approval-primary, #2b7694) 22%, transparent); }
.pa-ask[data-declining] .pa-main-acts { display: none; }
.pa-ask:not([data-declining]) .pa-note-acts { visibility: hidden; }
.pa-err { margin: 10px 0 0; font-size: 12.5px; line-height: 18px; color: var(--text-error); overflow-wrap: anywhere; }
@container (max-width: 640px) {
  .pa-ask { padding: 12px 12px 14px; }
  .pa-acts .pa-btn { flex: 1 1 auto; }
}
@media (prefers-reduced-motion: reduce) { .pa-note { transition: none; } .pa-spin { animation: none; } }
</style>
