<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<!--
  The exact draft version, height-capped. Changes view when a published version exists, else the full draft
  through the shared inline previews. Unsupported files fall back to a file chip with Open.
-->
<template>
  <div class="pa-viewwrap" :data-overflow="overflow ? '' : undefined" :data-end="atEnd ? '' : undefined">
    <p v-if="loading" class="pa-msg" role="status">Loading the draft…</p>
    <div v-else-if="draft?.state === 'unavailable'" class="pa-msg pa-msg-error" role="alert">
      <span>{{ draft.message }}</span>
      <button v-if="draft.reason === 'failed'" type="button" class="pa-ibtn" @click="$emit('retry')">Try again</button>
    </div>
    <div v-else-if="draft?.state === 'unsupported'" class="pa-chip">
      <span class="pa-chip-text">{{ unsupportedLabel }}</span>
      <button type="button" class="pa-ibtn" @click="$emit('open-full')">
        <svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" /></svg>Open
      </button>
    </div>
    <template v-else-if="draft?.state === 'ready'">
      <p v-if="diffNotice" class="pa-msg" role="status">{{ diffNotice }}</p>
      <div v-if="mode === 'changes' && diff" class="pa-sum">
        <span>Changes since published <b>{{ fromLabel }}</b></span>
        <span class="pa-add">+{{ diff.added }}</span><span class="pa-del">−{{ diff.removed }}</span>
        <span class="pa-grow" />
        <span>{{ lineCount }} lines in {{ toLabel }}</span>
      </div>
      <div ref="viewport" class="pa-view" :style="{ '--pa-cap': cap + 'px' }" tabindex="0" @scroll="measure">
        <template v-if="mode === 'changes' && diff">
          <PublishApprovalDiff :segments="segments" :language="language" @expand="expand" />
          <div v-if="moreRows" class="pa-more">
            <span>{{ moreLabel }}</span>
            <button type="button" class="pa-ibtn" @click="$emit('open-full')">Open full size</button>
          </div>
        </template>
        <template v-else-if="draft.kind === 'markdown'">
          <div class="pa-md">
            <dl v-if="frontMatter.fields.length" class="pa-fm">
              <template v-for="field in frontMatter.fields" :key="field.key"><dt>{{ field.key }}</dt><dd>{{ field.value }}</dd></template>
            </dl>
            <InlineTextPreview kind="markdown" :content="frontMatter.body" :file-name="name" :complete="!draft.truncated" />
          </div>
        </template>
        <div v-else-if="draft.kind === 'code' || draft.kind === 'csv'" class="pa-code">
          <InlineTextPreview :kind="draft.kind" :content="draft.text" :file-name="name" :language="language" :complete="!draft.truncated" />
        </div>
        <InlineHtmlPreview
          v-else-if="draft.kind === 'html'"
          :file-id="fileId" :name="name" :path="path" :source="draft.text" view="desktop"
          @open-in-tab="$emit('open-full')"
        />
        <InlineImagePreview
          v-else-if="draft.kind === 'image'"
          :file-id="fileId" :name="name" :path="path" :bytes="draft.bytes" :mime-type="draft.mime" :alt-text="name"
          @open-in-tab="$emit('open-full')"
        />
        <InlinePdfPreview v-else-if="draft.kind === 'pdf' && pdfLoader" :bytes="draft.bytes" :document-loader="pdfLoader" />
        <p v-else-if="draft.kind === 'pdf'" class="pa-msg">Loading the PDF viewer…</p>
      </div>
      <div class="pa-capnote">
        <span>{{ shownLabel }}</span>
        <button type="button" class="pa-ibtn" @click="$emit('open-full')">
          <svg class="pa-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" /></svg>Open full size
        </button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';

import InlineTextPreview from '../files/inline/InlineTextPreview.vue';
import InlineHtmlPreview from '../files/InlineHtmlPreview.vue';
import InlineImagePreview from '../files/InlineImagePreview.vue';
import InlinePdfPreview from '../files/InlinePdfPreview.vue';
import type { InlinePdfDocumentLoader } from '../files/inlinePdfPreviewController';
import PublishApprovalDiff from './PublishApprovalDiff.vue';
import { MarkdownFrontMatter } from '../../services/publishApproval/MarkdownFrontMatter';
import type { PublishDraftDocument } from '../../services/publishApproval/PublishDraftContent';
import type { PublishDiffSegment, PublishLineDiff } from '../../services/publishApproval/PublishLineDiffer';
import type { PublishViewMode } from '../../services/publishApproval/PublishApprovalContentController';

const props = defineProps<{
  loading: boolean;
  draft: PublishDraftDocument | null;
  diff: PublishLineDiff | null;
  segments: PublishDiffSegment[];
  /** Diff rows past the render cap, and how many of them are changes. */
  moreRows?: number;
  moreChanges?: number;
  /** Why the changes view isn't offered (e.g. the diff was too large); the full draft shows instead. */
  diffNotice?: string;
  mode: PublishViewMode;
  cap: number;
  fileId: string;
  path: string;
  name: string;
  fromLabel: string | null;
  toLabel: string;
}>();
const emit = defineEmits<{ 'open-full': []; retry: []; expand: [index: number] }>();

const LINE_HEIGHT = 20;
const viewport = ref<HTMLElement | null>(null);
const overflow = ref(false);
const atEnd = ref(false);
const visibleLines = ref(0);
const pdfLoader = shallowRef<InlinePdfDocumentLoader>();
const frontMatterSplitter = new MarkdownFrontMatter();

const frontMatter = computed(() => props.draft?.state === 'ready' && props.draft.kind === 'markdown'
  ? frontMatterSplitter.split(props.draft.text)
  : { fields: [], body: '' });
const language = computed(() => (props.path.split('.').pop() ?? '').toLowerCase());
const lineCount = computed(() => props.draft?.state === 'ready' && 'lineCount' in props.draft ? props.draft.lineCount : 0);
const lineView = computed(() => (props.mode === 'changes' && !!props.diff) || (props.draft?.state === 'ready' && props.draft.kind === 'code'));
const moreLabel = computed(() => {
  const changes = props.moreChanges ?? 0;
  if (changes) return `${ changes.toLocaleString() } more ${ changes === 1 ? 'change' : 'changes' } not shown`;
  return `${ (props.moreRows ?? 0).toLocaleString() } more lines not shown`;
});
const shownLabel = computed(() => {
  if (!lineView.value) return lineCount.value ? `${ lineCount.value } lines · scroll for the rest` : 'Scroll for the rest';
  const total = props.mode === 'changes' && props.diff ? props.segments.reduce((sum, segment) => sum + (segment.type === 'row' ? 1 : 0), 0) : lineCount.value;
  const more = props.mode === 'changes' && props.diff && props.moreRows ? ` · ${ moreLabel.value }` : ' · scroll for more';
  return `Showing about ${ Math.min(visibleLines.value, total) } of ${ total } lines${ more }`;
});
const unsupportedLabel = computed(() => {
  if (props.draft?.state !== 'unsupported') return '';
  if (props.draft.reason === 'outside-use-cases') return 'This file is outside Abilities, so it isn\'t shown inline.';
  if (props.draft.reason === 'too-large') return 'This file is too large to show inline.';
  return 'This file type can\'t be shown inline.';
});

function measure(): void {
  const element = viewport.value;
  if (!element) { overflow.value = false; return; }
  overflow.value = element.scrollHeight > element.clientHeight + 4;
  atEnd.value = element.scrollTop + element.clientHeight >= element.scrollHeight - 2;
  visibleLines.value = Math.max(1, Math.floor((element.clientHeight - 6) / LINE_HEIGHT));
}

function expand(index: number): void {
  emit('expand', index);
}

let observer: ResizeObserver | undefined;
function observe(): void {
  observer?.disconnect();
  if (!viewport.value || typeof ResizeObserver === 'undefined') return;
  observer = new ResizeObserver(() => measure());
  observer.observe(viewport.value);
  const content = viewport.value.firstElementChild;
  if (content) observer.observe(content);
}

watch(() => [props.draft, props.mode, props.segments.length, props.cap], async() => {
  await nextTick();
  observe();
  measure();
});
watch(() => props.draft, async draft => {
  if (draft?.state !== 'ready' || draft.kind !== 'pdf' || pdfLoader.value) return;
  try {
    const { InlinePdfJsDocumentLoaderFactory } = await import('../files/inlinePdfJsRuntime');
    pdfLoader.value = new InlinePdfJsDocumentLoaderFactory().create();
  } catch { /* The capnote's Open full size still works. */ }
}, { immediate: true });
onMounted(async() => { await nextTick(); observe(); measure(); });
onBeforeUnmount(() => observer?.disconnect());
defineExpose({ measure });
</script>

<style scoped>
.pa-viewwrap { position: relative; }
.pa-sum { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 7px 14px; border-top: 1px solid var(--border-default); border-bottom: 1px solid var(--border-subtle); background: var(--bg-surface); font-size: 12px; color: var(--text-secondary); }
.pa-sum b { color: var(--text-primary); font-weight: 500; }
.pa-add { color: var(--text-success); font-weight: 500; font-variant-numeric: tabular-nums; }
.pa-del { color: var(--text-error); font-weight: 500; font-variant-numeric: tabular-nums; }
.pa-grow { flex: 1; }
.pa-view { position: relative; max-height: var(--pa-cap, 360px); overflow: auto; overscroll-behavior: contain; border-top: 1px solid var(--border-default); }
.pa-view:focus-visible { outline: none; box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--approval-primary, #2b7694) 30%, transparent); }
.pa-sum + .pa-view { border-top: 0; }
.pa-capnote { display: none; align-items: center; justify-content: space-between; gap: 10px; height: 34px; padding: 0 8px 0 14px; border-top: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-secondary); }
.pa-viewwrap[data-overflow] .pa-capnote { display: flex; }
.pa-viewwrap[data-overflow]::after { content: ""; position: absolute; left: 0; right: 0; bottom: 34px; height: 40px; background: linear-gradient(to bottom, transparent, var(--bg-page)); pointer-events: none; transition: opacity 160ms cubic-bezier(.22,1,.36,1); }
.pa-viewwrap[data-end]::after { opacity: 0; }
.pa-msg { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin: 0; padding: 12px 14px; border-top: 1px solid var(--border-default); color: var(--text-secondary); font-size: 13px; }
.pa-msg-error { color: var(--text-error); background: var(--bg-error); }
.pa-more { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 8px 6px 14px; border-top: 1px solid var(--border-subtle); background: var(--bg-surface); font-size: 12px; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
.pa-chip { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 8px 8px 14px; border-top: 1px solid var(--border-default); background: var(--bg-surface); font-size: 12.5px; color: var(--text-secondary); }
.pa-chip-text { min-width: 0; }
.pa-ibtn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: 0; border-radius: 7px; background: none; font: inherit; font-size: 12px; color: var(--text-secondary); cursor: pointer; transition: background 120ms cubic-bezier(.22,1,.36,1), color 120ms cubic-bezier(.22,1,.36,1), transform 120ms cubic-bezier(.22,1,.36,1); }
.pa-ibtn:hover { background: var(--bg-surface-alt); color: var(--text-primary); }
.pa-ibtn:active { transform: scale(.97); }
.pa-ibtn:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in oklab, var(--approval-primary, #2b7694) 30%, transparent); }
.pa-i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }

/* Rendered Markdown: the shared InlineTextPreview, uncapped here because the viewer caps and scrolls. */
.pa-md { padding: 16px 22px 18px; max-width: 760px; }
.pa-fm { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 2px 14px; margin: 0 0 14px; padding: 8px 12px; border-radius: 8px; background: var(--bg-surface); font: 12px/1.6 var(--font-mono); }
.pa-fm dt { color: var(--text-muted); }
.pa-fm dd { margin: 0; color: var(--text-primary); overflow-wrap: anywhere; }
.pa-md :deep(.inline-markdown-body) { max-height: none; overflow: visible; padding: 0; font-size: 14px; line-height: 1.65; color: var(--text-primary); }
.pa-md :deep(.inline-markdown-body::after) { display: none; }
.pa-md :deep(.inline-preview-expand) { display: none; }
.pa-md :deep(.inline-preview-cap) { margin: 8px 0 0; }
.pa-md :deep(h1) { font-size: 19px; line-height: 1.25; font-weight: 600; letter-spacing: -.02em; margin: 4px 0 6px; }
.pa-md :deep(h2), .pa-md :deep(h3) { font-size: 14.5px; font-weight: 600; margin: 18px 0 4px; }
.pa-md :deep(p) { margin: 0 0 8px; color: var(--text-primary); }
.pa-md :deep(ul), .pa-md :deep(ol) { margin: 0 0 8px; padding-left: 20px; }
.pa-md :deep(li) { margin-bottom: 3px; }
.pa-md :deep(code) { font: 12.5px var(--font-mono); background: var(--bg-surface-alt); padding: 1px 5px; border-radius: 4px; overflow-wrap: anywhere; }
.pa-md :deep(pre code) { padding: 0; background: none; }

/* Code: the shared preview's lines, uncapped, numbered like the diff. */
.pa-code :deep(.inline-code-body) { max-height: none; overflow: visible; padding: 6px 0; }
.pa-code :deep(.inline-code-body::after) { display: none; }
.pa-code :deep(.inline-preview-expand) { display: none; }
.pa-code :deep(.inline-code-line-number) { width: 44px; margin-right: 0; padding-right: 10px; box-sizing: border-box; }
.pa-code :deep(.inline-code-keyword) { color: var(--approval-primary-hover, #235f78); font-weight: 500; }
.pa-code :deep(.inline-code-string) { color: var(--text-secondary); }
.pa-code :deep(.inline-csv-scroll) { max-height: none; }

@container (max-width: 640px) {
  .pa-md { padding: 14px 16px; }
  .pa-code :deep(.inline-code-line-number) { width: 34px; }
}
</style>
