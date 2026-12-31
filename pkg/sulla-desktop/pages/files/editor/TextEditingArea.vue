<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template><div ref="host" class="editing-area" /></template>
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { textPatch, createEditor, type EditorCollaboration } from './codeMirror';
const props=defineProps<{ modelValue:string; readOnly:boolean; live?:EditorCollaboration|null }>();
const emit=defineEmits<{ 'update:modelValue':[value:string] }>();
const host=ref<HTMLElement>(); let view:EditorView|undefined; let applying=false;
function build(){view?.destroy();view=undefined;if(host.value)view=createEditor(host.value,props.modelValue,props.readOnly,false,value=>{if(!applying)emit('update:modelValue',value)},[EditorView.lineWrapping],props.live);}
onMounted(build);
// Live editing arrives after the file loads; rebind CodeMirror to the Automerge-backed Y.Text.
watch(()=>props.live,build);
watch(()=>props.modelValue,value=>{if(!view||view.state.doc.toString()===value)return;applying=true;view.dispatch({changes:textPatch(view.state.doc.toString(),value)});applying=false});
onBeforeUnmount(()=>view?.destroy());
function selectRange(from:number,to:number):void{
  if(!view)return;
  const length=view.state.doc.length;
  view.dispatch({selection:EditorSelection.range(Math.max(0,Math.min(from,length)),Math.max(0,Math.min(to,length)))});
  view.focus();
}
defineExpose({selectRange});
</script>
<style scoped>.editing-area{min-height:420px}</style>
