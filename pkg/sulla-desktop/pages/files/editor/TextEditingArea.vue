<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template><div class="editing-area-shell"><p v-if="lineEnding.mixed" class="line-ending-notice" role="status">This file mixes line endings, so it’s open read-only to preserve its exact text.</p><div ref="host" class="editing-area" /></div></template>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { EditorView } from '@codemirror/view';
import { textPatch, createEditor, type EditorCollaboration } from './codeMirror';
import { DocumentLineEndings } from './DocumentLineEndings';
const props=defineProps<{ modelValue:string; readOnly:boolean; live?:EditorCollaboration|null }>();
const emit=defineEmits<{ 'update:modelValue':[value:string] }>();
const host=ref<HTMLElement>(); let view:EditorView|undefined; let applying=false;
const lineEnding=computed(()=>new DocumentLineEndings().inspect(props.modelValue));
function build(){view?.destroy();view=undefined;if(host.value)view=createEditor(host.value,props.modelValue,props.readOnly||lineEnding.value.mixed,false,value=>{if(!applying)emit('update:modelValue',value)},[EditorView.lineWrapping],props.live);}
onMounted(build);
// Live editing arrives after the file loads; rebind CodeMirror to the Automerge-backed Y.Text.
watch(()=>props.live,build);
watch(()=>props.modelValue,value=>{if(!view||view.state.doc.toString()===value)return;applying=true;view.dispatch({changes:textPatch(view.state.doc.toString(),value)});applying=false});
onBeforeUnmount(()=>view?.destroy());
</script>
<style scoped>.editing-area-shell{min-height:420px}.editing-area{min-height:420px}.line-ending-notice{margin:0 0 10px;padding:8px 10px;border-radius:7px;background:var(--bg-info);color:var(--text-secondary);font-size:12px}</style>
