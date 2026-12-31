<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="code-area">
    <div v-if="validationIssue" class="code-validation-warning" role="alert" :title="validationIssue.message">
      <span class="warning-icon" aria-hidden="true">!</span>
      <span class="validation-location"><b>Invalid {{ validationIssue.kind }}</b> · {{ validationIssue.line }}:{{ validationIssue.column }}</span>
      <span class="validation-detail">{{ validationIssue.message }}</span>
    </div>
    <div ref="host" class="code-editor-host" />
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { EditorState, Compartment, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { lintGutter, linter, setDiagnostics } from '@codemirror/lint';
import { CodeDocumentValidator, type CodeDocumentIssue } from './CodeDocumentValidator';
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
const lineEndings = new DocumentLineEndings();
let view:EditorView | undefined;
let applying = false;
let flushSnapshot:(() => string | undefined) | undefined;
let validatedDocument:EditorState['doc'] | undefined;
const validator = new CodeDocumentValidator();

function build():void {
  flushSnapshot?.();
  flushSnapshot = undefined;
  view?.destroy();
  view = undefined;
  validationIssue.value = null;
  if (!host.value) return;

  const path = props.filePath;
  const normalizedPath = path.toLowerCase();
  validatedDocument = undefined;
  const extensions:Extension[] = [EditorView.lineWrapping, ...new CodeLanguageExtensionFactory().create(path)];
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
        return issue ? [validator.diagnostic(issue)] : [];
      }, { delay: 850 }),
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
    editor.dispatch(setDiagnostics(editor.state, issue ? [validator.diagnostic(issue)] : []));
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
defineExpose({ flushPendingSnapshot });
</script>

<style scoped>
.code-area{display:flex;min-height:420px;flex-direction:column;gap:10px}
.code-editor-host{height:min(70vh,820px);min-height:420px;overflow:hidden;border:1px solid var(--border-default);border-radius:10px;background:var(--bg-page)}
.code-editor-host :deep(.cm-editor){height:100%;background:transparent}
.code-editor-host :deep(.cm-scroller){overflow:auto!important}
.code-editor-host :deep(.cm-content){padding:14px 0 48px}
.code-validation-warning{display:flex;align-items:center;gap:8px;min-height:34px;padding:6px 10px;border:1px solid var(--border-error);border-radius:8px;background:var(--bg-error);color:var(--status-error);font-size:12px}
.warning-icon{display:grid;width:16px;height:16px;flex:none;place-items:center;border:1px solid currentColor;border-radius:50%;font-size:11px;font-weight:700}
.validation-location{flex:none;white-space:nowrap}
.validation-detail{min-width:0;overflow:hidden;color:var(--text-secondary);text-overflow:ellipsis;white-space:nowrap}
</style>
