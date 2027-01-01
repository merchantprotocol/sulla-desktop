<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="rich-block-handle" :class="{'is-visible':visible}" :style="{top:`${top}px`}" aria-label="Block actions" @pointerenter="emit('pointer-enter')" @pointerleave="emit('pointer-leave')">
    <button type="button" class="rich-insert-button" :disabled="disabled" aria-label="Insert block" title="Insert block" @mousedown.prevent @click="emit('insert')"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
    <button type="button" class="rich-drag-button" :disabled="disabled" aria-label="Move block" title="Drag to move" @mousedown.prevent="emit('drag-start',$event)"><svg viewBox="0 0 24 24"><path d="M8 5h.01M16 5h.01M8 12h.01M16 12h.01M8 19h.01M16 19h.01"/></svg></button>
  </div>
</template>

<script setup lang="ts">
withDefaults(defineProps<{top:number;disabled?:boolean;visible?:boolean}>(),{disabled:false,visible:false});
const emit=defineEmits<{insert:[];'drag-start':[event:MouseEvent];'pointer-enter':[];'pointer-leave':[]}>();
</script>

<style scoped>
.rich-block-handle{position:absolute;z-index:20;left:-52px;display:flex;align-items:center;gap:1px;opacity:0;visibility:hidden;pointer-events:none;transition:opacity 120ms ease,visibility 120ms ease}.rich-block-handle.is-visible,.rich-block-handle:focus-within{opacity:1;visibility:inherit;pointer-events:auto}.rich-block-handle button{display:grid;place-items:center;width:22px;height:24px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--editor-dim,var(--text-muted));cursor:pointer}.rich-block-handle button:hover:not(:disabled){background:var(--bg-hover,rgba(0,0,0,.04));color:var(--editor-text,var(--text-primary))}.rich-block-handle button:disabled{opacity:.38;cursor:default}.rich-block-handle svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.rich-drag-button{cursor:grab!important}
@media(max-width:640px){.rich-block-handle{left:0;transform:translateY(-100%);padding:1px;border-radius:7px;background:var(--editor-card,var(--bg-surface,#fff));box-shadow:0 1px 4px rgba(15,23,42,.16)}}
</style>
