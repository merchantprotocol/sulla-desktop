<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="code-area" :class="{ 'json-code-area': filePath.toLowerCase().endsWith('.json') }">
    <div v-if="validationIssue" class="code-validation-warning" role="alert" :title="validationIssue.message">
      <svg class="warning-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/></svg>
      <span class="validation-detail"><b>This isn't valid {{ validationIssue.kind }}.</b> {{ validationIssue.message }}</span>
      <button type="button" class="validation-action" @click="goToIssueLine">Go to line {{ validationIssue.line }}</button>
      <button v-if="validationIssue.kind==='JSON' && validationIssue.missingCommaAt!==undefined && !readOnly" type="button" class="validation-action" @click="addMissingComma">Add the comma</button>
    </div>
    <div ref="host" class="code-editor-host" />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { EditorSelection, EditorState, Compartment, type Extension } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
import { lintGutter, linter, setDiagnostics } from '@codemirror/lint';
import { CodeDocumentValidator, type CodeDocumentIssue } from './CodeDocumentValidator';
import { CodeDocumentPresentation } from './CodeDocumentPresentation';
import { CodeLanguageExtensionFactory } from './CodeLanguageExtensionFactory';
import { LogSyntaxLanguage } from './LogSyntaxLanguage';
import { createEditor, textPatch, type EditorCollaboration, type EditorSnapshotDebounce } from './codeMirror';
import { DocumentLineEndings } from './DocumentLineEndings';

const props = defineProps<{ modelValue:string; readOnly:boolean; live?:EditorCollaboration|null; filePath:string }>();
const emit = defineEmits<{ 'update:modelValue':[value:string] }>();
const host = ref<HTMLElement>();
const validationIssue = shallowRef<CodeDocumentIssue | null>(null);
const readOnlyCompartment = new Compartment();
const lineSeparatorCompartment = new Compartment();
const wrapCompartment = new Compartment();
const wrapEnabled = ref(false);
const lineEndings = new DocumentLineEndings();
let view:EditorView | undefined;
let applying = false;
let flushSnapshot:(() => string | undefined) | undefined;
let validatedDocument:EditorState['doc'] | undefined;
const validator = new CodeDocumentValidator();
const presentation = new CodeDocumentPresentation(lineEndings);
const canFormat = computed(() => props.filePath.toLowerCase().endsWith('.json') && !props.readOnly && validator.validate(props.modelValue, props.filePath) === null);

function build():void {
  flushSnapshot?.();
  flushSnapshot = undefined;
  view?.destroy();
  view = undefined;
  validationIssue.value = validator.validate(props.modelValue, props.filePath);
  if (!host.value) return;

  const path = props.filePath;
  const normalizedPath = path.toLowerCase();
  validatedDocument = undefined;
  const extensions:Extension[] = [
    lineNumbers(),
    wrapCompartment.of(wrapEnabled.value ? EditorView.lineWrapping : []),
    ...new CodeLanguageExtensionFactory().create(path),
  ];
  if (normalizedPath.endsWith('.log')) {
    extensions.push(new LogSyntaxLanguage().extension(), EditorView.theme({
      '.cm-log-timestamp': { color: 'var(--text-muted)' },
      '.cm-log-level-error': { color: 'var(--status-error)', fontWeight: '700' },
      '.cm-log-level-warning': { color: 'var(--text-warning)', fontWeight: '700' },
      '.cm-log-level-info': { color: 'var(--text-info)', fontWeight: '600' },
      '.cm-log-level-debug': { color: 'var(--text-secondary)' },
    }));
  }
  if (normalizedPath.endsWith('.json') || normalizedPath.endsWith('.yaml') || normalizedPath.endsWith('.yml')) {
    extensions.push(
      lintGutter(),
      linter(editor => {
        const issue = validator.validate(editor.state.doc.toString(), path);
        validatedDocument = editor.state.doc;
        validationIssue.value = issue;
        if (!issue) return [];
        const line = editor.state.doc.line(Math.max(1, Math.min(editor.state.doc.lines, issue.line)));
        return [validator.diagnostic(issue, line.from, Math.min(line.to, line.from + 1))];
      }, { delay: 850 }),
      EditorView.theme({ '.cm-line:has(.cm-lintRange-error)': { backgroundColor:'var(--bg-error)' } }),
    );
    extensions.push(EditorView.updateListener.of(update => {
      if (update.docChanged) validationIssue.value = null;
    }));
  }

  const snapshotDebounce:EditorSnapshotDebounce = {
    delayMs: 350,
    registerFlush: flush => { flushSnapshot = flush; },
  };
  view = createEditor(
    host.value,
    props.modelValue,
    props.readOnly,
    false,
    value => { if (!applying) emit('update:modelValue', value); },
    extensions,
    props.live,
    readOnlyCompartment,
    lineSeparatorCompartment,
    snapshotDebounce,
  );
}

function toggleWrap():void {
  wrapEnabled.value = !wrapEnabled.value;
  view?.dispatch({ effects:wrapCompartment.reconfigure(wrapEnabled.value ? EditorView.lineWrapping : []) });
}

function formatDocument():void {
  const editor = view;
  if (!editor || !canFormat.value) return;
  // A live session keeps LF-normalized text; only a non-live view mirrors the disk EOL.
  const formatted = presentation.formatJson(editor.state.doc.toString(), props.live ? editor.state.doc.toString() : props.modelValue);
  if (formatted === null) return;
  applying = true;
  editor.dispatch({ changes:{ from:0, to:editor.state.doc.length, insert:formatted } });
  applying = false;
  emit('update:modelValue', formatted);
  validationIssue.value = null;
}

function goToIssueLine():void {
  if (!view || !validationIssue.value) return;
  const lineNumber = Math.max(1, Math.min(view.state.doc.lines, validationIssue.value.line));
  const line = view.state.doc.line(lineNumber);
  view.dispatch({
    selection:EditorSelection.cursor(line.from),
    effects:EditorView.scrollIntoView(line.from, { y:'center' }),
  });
  view.focus();
}

function addMissingComma():void {
  if (!view || props.readOnly) return;
  const issue = validator.validate(view.state.doc.toString(), props.filePath);
  if (issue?.kind !== 'JSON' || issue.missingCommaAt === undefined) return;
  const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, issue.line)));
  const insertAt = line.to - (line.text.length - line.text.trimEnd().length);
  view.dispatch({ changes:{ from:insertAt, insert:',' } });
  view.focus();
}

async function flushPendingSnapshot():Promise<void> {
  const editor = view;
  if (!editor) return;
  let snapshot = flushSnapshot?.();
  const path = props.filePath;
  const normalizedPath = path.toLowerCase();
  const shouldValidate = normalizedPath.endsWith('.json') || normalizedPath.endsWith('.yaml') || normalizedPath.endsWith('.yml');
  if (!shouldValidate || validatedDocument === editor.state.doc) return;

  while (editor === view) {
    const document = editor.state.doc;
    const source = snapshot ?? document.toString();
    snapshot = undefined;
    const issue = await new Promise<CodeDocumentIssue | null>(resolve => {
      setTimeout(() => resolve(validator.validate(source, path)), 0);
    });
    if (editor !== view) return;
    if (editor.state.doc !== document) {
      snapshot = flushSnapshot?.();
      continue;
    }
    validatedDocument = document;
    validationIssue.value = issue;
    const line = issue ? document.line(Math.max(1, Math.min(document.lines, issue.line))) : undefined;
    editor.dispatch(setDiagnostics(editor.state, issue && line ? [validator.diagnostic(issue, line.from, Math.min(line.to, line.from + 1))] : []));
    return;
  }
}

onMounted(build);
watch(() => props.live, build);
watch(() => props.filePath, build);
watch(() => [props.modelValue, props.readOnly] as const, ([value, readOnly]) => {
  if (!view) return;
  const info = lineEndings.inspect(value);
  if (info.mixed) {
    view.dispatch({ effects: [
      readOnlyCompartment.reconfigure([EditorState.readOnly.of(true), EditorView.editable.of(false)]),
      lineSeparatorCompartment.reconfigure([]),
    ] });
    return;
  }
  const separator = info.hasLineBreak ? EditorState.lineSeparator.of(props.live ? '\n' : info.separator) : [];
  view.dispatch({ effects: [
    readOnlyCompartment.reconfigure([EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]),
    lineSeparatorCompartment.reconfigure(separator),
  ] });
  // The live Y.Text is LF-normalized and already drives the view; never patch it
  // from the shell's disk-EOL snapshot while the collaboration binding is active.
  if (props.live || view.state.doc.toString() === value) return;
  applying = true;
  view.dispatch({ changes: textPatch(view.state.doc.toString(), value) });
  applying = false;
});
onBeforeUnmount(() => {
  flushSnapshot?.();
  flushSnapshot = undefined;
  view?.destroy();
});
defineExpose({ flushPendingSnapshot, toggleWrap, formatDocument, canFormat, wrapEnabled });
</script>

<style scoped>
.code-area{box-sizing:border-box;display:flex;min-height:420px;flex-direction:column;gap:10px;width:min(980px,calc(100% - 44px));margin:0 auto}
.code-editor-host{height:min(70vh,820px);min-height:420px;overflow:hidden;border:1px solid var(--border-default);border-radius:12px;background:var(--editor-source-paper,var(--editor-card,var(--bg-surface)))}
.code-editor-host :deep(.cm-editor){height:100%;background:transparent}
.code-editor-host :deep(.cm-scroller){overflow:auto!important}
.json-code-area .code-editor-host :deep(.cm-content){padding:14px 0 48px;font-family:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;font-size:13px;line-height:1.7}
.json-code-area .code-editor-host :deep(.cm-gutters){font-family:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;font-size:13px;line-height:1.7}
.code-validation-warning{display:flex;align-items:center;gap:10px;min-height:34px;padding:9px 10px 9px 12px;border:1px solid var(--border-warning);border-radius:10px;background:var(--bg-warning);color:var(--text-primary);font-size:13px}
.warning-icon{display:block;width:16px;height:16px;flex:none;fill:none;stroke:var(--text-warning);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.validation-detail{flex:1;min-width:0;color:var(--text-secondary)}
.validation-detail b{color:var(--text-primary);font-weight:600}
.validation-action{flex:none;padding:5px 9px;border:1px solid var(--border-default);border-radius:7px;background:var(--editor-source-paper,var(--editor-card,var(--bg-surface)));color:var(--text-primary);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.validation-action:hover{border-color:var(--border-warning);background:var(--bg-surface)}
</style>
