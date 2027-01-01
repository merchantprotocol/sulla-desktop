<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="editing-area-shell" :class="{ 'markdown-source-shell': markdownSource }">
    <p v-if="lineEnding.mixed" class="line-ending-notice" role="status">
      This file mixes line endings, so it’s open read-only to preserve its exact text.
    </p>
    <textarea v-if="sourceOnly" class="source-only" :value="modelValue" readonly spellcheck="false" aria-label="Read-only file source" />
    <div v-else ref="host" class="editing-area" />
  </div>
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { textPatch, createEditor, type EditorCollaboration } from './codeMirror';
import { DocumentLineEndings, type DocumentLineEndingInfo } from './DocumentLineEndings';
import { MarkdownSourceEditorSetup } from './MarkdownSourceEditorSetup';

const props = defineProps<{ modelValue:string; readOnly:boolean; sourceOnly?:boolean; markdownSource?:boolean; live?:EditorCollaboration|null }>();
const emit = defineEmits<{ 'update:modelValue':[value:string] }>();
const host = ref<HTMLElement>();
const lineEndings = new DocumentLineEndings();
let sourceLineEndingInfo:DocumentLineEndingInfo=lineEndings.inspect(props.modelValue);
let lastEmittedSource=props.modelValue;
const readOnlyCompartment = new Compartment();
const lineSeparatorCompartment = new Compartment();
let view:EditorView|undefined;
let applying = false;
const lineEnding = computed(() => lineEndings.inspect(props.modelValue));

function build():void {
  view?.destroy();
  view = undefined;
  if (!props.sourceOnly && host.value) {
    view = createEditor(
      host.value,
      lineEndings.toEditor(props.modelValue,sourceLineEndingInfo),
      props.readOnly || lineEnding.value.mixed,
      false,
      value => {
        if (applying) return;
        const source=lineEndings.toSource(value,sourceLineEndingInfo);
        lastEmittedSource=source;
        emit('update:modelValue',source);
      },
      props.markdownSource ? new MarkdownSourceEditorSetup().extensions() : [EditorView.lineWrapping],
      props.live,
      readOnlyCompartment,
      lineSeparatorCompartment,
    );
  }
}

function syncSource(value:string, readOnly:boolean):void {
  if(!props.live&&value!==lastEmittedSource)sourceLineEndingInfo=lineEndings.inspect(value);
  lastEmittedSource=value;
  if (!view || props.live) return;
  const info = lineEndings.inspect(value);
  if (info.mixed) {
    // Read-only mixed-EOL documents are rebuilt from source so their display can
    // never become the value later emitted by an editing transaction.
    build();
    return;
  }
  const editorValue=lineEndings.toEditor(value,sourceLineEndingInfo);
  const lineSeparator = sourceLineEndingInfo.hasLineBreak ? EditorState.lineSeparator.of('\n') : [];
  view.dispatch({ effects: [
    readOnlyCompartment.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    lineSeparatorCompartment.reconfigure(lineSeparator),
  ] });
  const current = view.state.doc.toString();
  if (current === editorValue) return;
  applying = true;
  view.dispatch({ changes: textPatch(current, editorValue) });
  applying = false;
}

onMounted(build);
// The live Y.Text is already LF-normalized and is the only source of truth while bound.
watch(() => [props.live, props.sourceOnly, props.markdownSource] as const, build, { flush: 'post' });
watch(() => [props.modelValue, props.readOnly] as const, ([value, readOnly]) => syncSource(value, readOnly));
onBeforeUnmount(() => view?.destroy());
function selectRange(from:number, to:number):void {
  if (!view) return;
  const length = view.state.doc.length;
  view.dispatch({ selection: EditorSelection.range(Math.max(0, Math.min(from, length)), Math.max(0, Math.min(to, length))) });
  view.focus();
}
defineExpose({ selectRange });
</script>
<style scoped>
.editing-area-shell{min-height:420px}
.editing-area{min-height:420px}
.source-only{display:block;box-sizing:border-box;width:100%;min-height:420px;padding:0;border:0;outline:0;resize:vertical;background:transparent;color:var(--text-primary);font:14.5px/1.8 var(--font-mono);white-space:pre;overflow:auto}
.line-ending-notice{margin:0 0 10px;padding:8px 10px;border-radius:7px;background:var(--bg-info);color:var(--text-secondary);font-size:12px}
.markdown-source-shell .editing-area{box-sizing:border-box;height:min(70vh,820px);min-height:420px;overflow:hidden;border:1px solid var(--border-default);border-radius:12px;background:var(--editor-source-paper,var(--editor-card,var(--bg-surface)))}
.markdown-source-shell .editing-area :deep(.cm-editor){height:100%;background:transparent}
.markdown-source-shell .editing-area :deep(.cm-scroller){overflow:auto!important}
.markdown-source-shell .editing-area :deep(.cm-content){padding:12px 0 48px}
.markdown-source-shell :deep(.cm-editor:not(.cm-focused) .cm-activeLine),.markdown-source-shell :deep(.cm-editor:not(.cm-focused) .cm-activeLineGutter){background:transparent}
</style>
