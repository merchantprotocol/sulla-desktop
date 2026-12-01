<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  Publish approval card (mockups/publish-approval.html v5.0): the exact draft version first, then the amber
  ask, then Approve and publish / Decline. Once settled the viewer folds into the header, which becomes the
  file chip. Same component for chat and Decide; Decide passes a taller viewer cap.
-->
<template>
  <article
    class="pa-card"
    :data-state="cardState"
    :data-settled="settled ? '' : undefined"
    :data-open="settled && open ? '' : undefined"
    :data-publish-decision-id="view.decisionId"
    :aria-label="`Publish request: ${ copy.itemName } ${ copy.toLabel }`"
  >
    <header class="pa-head" @click="toggleChip">
      <span class="pa-glyph" aria-hidden="true">
        <svg v-if="isCode" class="pa-i" viewBox="0 0 16 16"><path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" /></svg>
        <svg v-else class="pa-i" viewBox="0 0 16 16"><path d="M4 1.75h5.25L12.5 5v9.25H4z" /><path d="M9 1.75V5.25h3.5M6 8.25h4.5M6 10.75h4.5" /></svg>
      </span>
      <span class="pa-id">
        <span class="pa-name" :title="copy.itemName">{{ copy.itemName }}</span>
        <span v-if="copy.fileName" class="pa-file" :title="path">{{ copy.fileName }}</span>
      </span>
      <span class="pa-meta">
        <span class="pa-type">{{ copy.kindLabel }}</span>
        <span class="pa-ver"><span v-if="copy.fromLabel && !settled" class="pa-from-ver">{{ copy.fromLabel }}&nbsp;→&nbsp;</span><b>{{ copy.toLabel }}</b></span>
      </span>
      <span v-if="!settled" class="pa-tools" @click.stop>
        <div v-if="content.state.diff" class="pa-seg" role="group" aria-label="View" :data-v="mode">
          <button type="button" :aria-pressed="mode === 'changes'" title="Changes since the published version" @click="setMode('changes')">Changes</button>
          <button type="button" :aria-pressed="mode === 'full'" title="The whole draft" @click="setMode('full')">Full draft</button>
        </div>
        <span v-else-if="!view.publishedVersionId" class="pa-first">First version</span>
        <button v-if="content.state.draft && content.state.draft.state !== 'unavailable'" type="button" class="pa-ibtn" title="Open full size" :aria-label="`Open ${ copy.itemName } full size`" @click="openFull">
          <svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" /></svg><span class="pa-lbl">Open full size</span>
        </button>
      </span>
      <button v-if="settled" type="button" class="pa-show" :aria-expanded="open" :aria-label="open ? 'Hide file' : 'Show file'" @click.stop="toggleChip">
        {{ open ? 'Hide' : 'Show' }}<svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </button>
    </header>
    <div class="pa-fold">
      <div>
        <PublishApprovalViewer
          v-if="wantContent"
          :loading="content.state.loading || !content.state.draft"
          :draft="content.state.draft"
          :diff="content.state.diff"
          :segments="content.state.segments"
          :more-changes="content.state.moreChanges"
          :more-rows="content.state.moreRows"
          :diff-notice="content.state.diffNotice"
          :mode="mode"
          :cap="viewerCap ?? 360"
          :file-id="view.fileId"
          :path="path"
          :name="copy.fileName || copy.itemName"
          :from-label="copy.fromLabel"
          :to-label="copy.toLabel"
          @open-full="openFull"
          @retry="reload"
          @expand="index => content.expandGap(index)"
        />
      </div>
    </div>
    <PublishApprovalAsk
      v-if="!settled"
      :copy="copy"
      :state="card.state"
      :asked-label="presenter.time(view.askedAt, clock)"
      :expires-label="view.expiresAt ? presenter.time(view.expiresAt, clock) : ''"
      :can-approve="canApprove"
      :publishing="display === 'publishing'"
      :declining="display === 'declining'"
      :blocked-reason="blockedReason"
      :decision-id="view.decisionId"
      @approve="approve"
      @open-decline="card.openDecline(view)"
      @cancel-decline="card.cancelDecline()"
      @decline="decline"
    />
    <PublishApprovalOutcome
      v-else
      :status="settledStatus"
      :copy="copy"
      :settled-label="presenter.time(view.settledAt, clock)"
      :asked-label="presenter.time(view.askedAt, clock)"
      :by-name="presenter.settledByName(view)"
      :note="view.note"
      :error="view.error"
      :newer-label="view.supersededBy?.versionLabel ?? ''"
      @jump="jumpToNewer"
    />
  </article>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { PublishApprovalViewBuilder, type PublishApprovalStatus } from '@pkg/shared/publishApproval';

import PublishApprovalAsk from './PublishApprovalAsk.vue';
import PublishApprovalOutcome from './PublishApprovalOutcome.vue';
import PublishApprovalViewer from './PublishApprovalViewer.vue';
import { PublishApprovalCardController, type PublishApprovalSettler } from '../../services/publishApproval/PublishApprovalCardController';
import { PublishApprovalContentController, type PublishViewMode } from '../../services/publishApproval/PublishApprovalContentController';
import type { PublishApprovalFullSizeOpener } from '../../services/publishApproval/PublishApprovalFullSizeOpener';
import { PublishApprovalPresenter } from '../../services/publishApproval/PublishApprovalPresenter';
import type { PublishDraftLoader } from '../../services/publishApproval/PublishDraftContent';

const props = defineProps<{
  record: DecisionRecord;
  settler: PublishApprovalSettler;
  loader: PublishDraftLoader;
  opener: PublishApprovalFullSizeOpener;
  /** Shared decision clock; expiry flips the card without a per-card timer. */
  now?: number;
  /** Viewer height cap in px: 360 in chat, 520 on Decide. */
  viewerCap?: number;
  humanName?: string;
  /** A settle error kept by the decision store (survives re-mounts). */
  actionError?: string;
}>();

const presenter = new PublishApprovalPresenter(() => props.humanName ?? '');
const card = new PublishApprovalCardController(props.settler, () => props.now ?? Date.now());
const content = new PublishApprovalContentController(props.loader);

const view = computed(() => PublishApprovalViewBuilder.fromRecord(props.record));
// The path Files returned for the exact version wins over whatever the request claimed.
const path = computed(() => {
  const draft = content.state.draft;
  return draft && draft.state !== 'unavailable' ? draft.path : view.value.path;
});
const copy = computed(() => presenter.copy({ ...view.value, path: path.value }, props.record));
const clock = computed(() => props.now ?? Date.now());
const display = computed(() => card.display(view.value, clock.value));
const status = computed(() => card.status(view.value, clock.value));
const settled = computed(() => card.settled(view.value, clock.value));
const settledStatus = computed(() => status.value as Exclude<PublishApprovalStatus, 'pending' | 'publishing'>);
const draftReady = computed(() => content.draftReady());
const canApprove = computed(() => card.canAct(view.value, draftReady.value, clock.value));
const isCode = computed(() => content.state.draft?.state === 'ready' && content.state.draft.kind === 'code');
const cardState = computed(() => {
  switch (display.value) {
    case 'published': return 'approved';
    case 'superseded': return 'replaced';
    case 'publishing':
    case 'declining': return 'pending';
    default: return display.value;
  }
});
const blockedReason = computed(() => {
  if (status.value !== 'pending' || display.value !== 'pending') return '';
  const draft = content.state.draft;
  if (draft?.state === 'unavailable') return draft.reason === 'missing' ? 'Can\'t publish: the draft is missing.' : 'Approve unlocks once the draft loads.';
  if (draft?.state === 'unsupported' && draft.reason === 'outside-use-cases') return 'Can\'t publish from here: only files in Abilities can be checked and published in this card.';
  if (!draft) return 'Approve unlocks once the draft loads.';
  return '';
});

const mode = ref<PublishViewMode>('full');
const open = ref(false);
// A card that was pending in this session keeps its viewer so it can fold; settled history loads on Show.
const everOpened = ref(!settled.value);
const wantContent = computed(() => !settled.value || everOpened.value);
let modeChosen = false;

watch(() => [view.value.fileId, view.value.versionId, view.value.publishedVersionId, wantContent.value], () => {
  if (!wantContent.value) return;
  void content.load(view.value).then(() => { if (!modeChosen) mode.value = content.defaultMode(); });
}, { immediate: true });

function setMode(next: PublishViewMode): void {
  mode.value = next;
  modeChosen = true;
}
watch(() => props.actionError, error => { if (error && !card.state.inFlight && !card.state.error) card.state.error = error; });

function reload(): void {
  void content.load(view.value, true).then(() => { if (!modeChosen) mode.value = content.defaultMode(); });
}

function toggleChip(): void {
  if (!settled.value) return;
  open.value = !open.value;
  if (open.value) everOpened.value = true;
}

async function approve(): Promise<void> {
  await card.approve(view.value, draftReady.value);
}

async function decline(): Promise<void> {
  await card.decline(view.value);
}

function openFull(): void {
  const target = { fileId: view.value.fileId, versionId: view.value.versionId, path: path.value, title: copy.value.itemName };
  void props.opener.open(target).catch(() => { card.state.error = 'The draft could not be opened full size.'; });
}

function jumpToNewer(): void {
  const id = view.value.supersededBy?.decisionId;
  if (!id) return;
  document.querySelector(`[data-publish-decision-id="${ CSS.escape(id) }"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}
</script>

<style scoped>
.pa-card { container-type: inline-size; max-width: 720px; border: 1px solid var(--border-default); border-radius: 12px; background: var(--bg-page); color: var(--text-primary); box-shadow: var(--shadow-sm); min-width: 0; overflow: hidden; font-family: var(--font-sans, var(--font-body)); font-size: 14px; line-height: 1.5; letter-spacing: -.005em; transition: border-color 240ms cubic-bezier(.22,1,.36,1); }
.pa-card[data-state="pending"] { border-color: var(--border-warning); }
.pa-card[data-state="approved"] { border-color: var(--border-success); }
.pa-head { display: flex; align-items: center; gap: 10px; min-height: 44px; padding: 6px 8px 6px 12px; min-width: 0; }
.pa-glyph { width: 28px; height: 28px; border-radius: 7px; display: grid; place-items: center; background: var(--bg-surface-alt); color: var(--text-secondary); flex: none; }
.pa-id { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex: 1 1 auto; }
.pa-name { font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.pa-file { font: 12px var(--font-mono); color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
.pa-meta { display: flex; gap: 8px; align-items: center; flex: none; }
.pa-type { flex: none; height: 20px; padding: 0 7px; border-radius: 6px; border: 1px solid var(--border-default); font-size: 11.5px; line-height: 18px; color: var(--text-secondary); }
.pa-ver { flex: none; white-space: nowrap; font-size: 12px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.pa-ver b { font-weight: 600; color: var(--text-primary); }
.pa-tools { display: flex; align-items: center; gap: 4px; flex: none; }
.pa-show { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: none; font: inherit; font-size: 12px; color: var(--text-secondary); flex: none; cursor: pointer; transition: background 120ms cubic-bezier(.22,1,.36,1), color 120ms cubic-bezier(.22,1,.36,1); }
.pa-show:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.pa-show .pa-i { width: 14px; height: 14px; transition: transform 240ms cubic-bezier(.22,1,.36,1); }
.pa-card[data-open] .pa-show .pa-i { transform: rotate(180deg); }
.pa-card[data-settled] .pa-head { cursor: pointer; }
.pa-seg { position: relative; display: grid; grid-template-columns: 1fr 1fr; height: 28px; padding: 2px; border-radius: 8px; background: var(--bg-surface-alt); box-sizing: border-box; }
.pa-seg::before { content: ""; position: absolute; top: 2px; bottom: 2px; left: 2px; width: calc(50% - 2px); border-radius: 6px; background: var(--bg-page); box-shadow: var(--shadow-sm), 0 0 0 1px var(--border-default); transition: transform 240ms cubic-bezier(.22,1,.36,1); }
.pa-seg[data-v="full"]::before { transform: translateX(100%); }
.pa-seg button { position: relative; padding: 0 10px; border: 0; background: none; font: inherit; font-size: 12px; color: var(--text-secondary); white-space: nowrap; cursor: pointer; transition: color 160ms cubic-bezier(.22,1,.36,1); }
.pa-seg button[aria-pressed="true"] { color: var(--text-primary); font-weight: 500; }
.pa-first { font-size: 12px; color: var(--text-secondary); padding: 0 6px; white-space: nowrap; }
.pa-ibtn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: none; font: inherit; font-size: 12px; color: var(--text-secondary); cursor: pointer; transition: background 120ms cubic-bezier(.22,1,.36,1), color 120ms cubic-bezier(.22,1,.36,1), transform 120ms cubic-bezier(.22,1,.36,1); }
.pa-ibtn:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.pa-ibtn:active { transform: scale(.97); }
.pa-card button:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in oklab, var(--approval-primary, #2b7694) 30%, transparent); }
.pa-i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.pa-fold { display: grid; grid-template-rows: 1fr; transition: grid-template-rows 480ms cubic-bezier(.22,1,.36,1); }
.pa-card[data-settled]:not([data-open]) .pa-fold { grid-template-rows: 0fr; }
.pa-fold > div { overflow: hidden; min-height: 0; }
@container (max-width: 640px) {
  .pa-head { flex-wrap: wrap; row-gap: 6px; }
  .pa-id { flex-basis: calc(100% - 46px); }
  .pa-meta { order: 3; margin-left: 38px; flex: 1 1 auto; }
  .pa-tools { order: 4; margin-left: auto; }
  .pa-ibtn .pa-lbl { display: none; }
}
@media (prefers-reduced-motion: reduce) { .pa-fold { transition: none; } }
</style>
