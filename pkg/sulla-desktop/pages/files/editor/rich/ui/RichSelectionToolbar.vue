<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="visible" class="rich-selection-toolbar" role="toolbar" aria-label="Format selection" :style="{left:`${left}px`,top:`${top}px`}" @mousedown.prevent>
    <button class="rich-selection-tool rich-letter" type="button" title="Bold · ⌘B" aria-label="Bold" :aria-pressed="active.bold" :disabled="disabled" @click="emit('command','bold')"><b>B</b></button>
    <button class="rich-selection-tool rich-letter italic" type="button" title="Italic · ⌘I" aria-label="Italic" :aria-pressed="active.italic" :disabled="disabled" @click="emit('command','italic')"><i>I</i></button>
    <button class="rich-selection-tool rich-letter strike" type="button" title="Strikethrough" aria-label="Strikethrough" :aria-pressed="active.strike" :disabled="disabled" @click="emit('command','strike')"><s>S</s></button>
    <button class="rich-selection-tool" type="button" title="Inline code · ⌘E" aria-label="Inline code" :aria-pressed="active.code" :disabled="disabled" @click="emit('command','code')"><svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></svg></button>
    <span />
    <button class="rich-selection-tool" type="button" title="Link · ⌘K" aria-label="Link" :aria-pressed="active.link" :disabled="disabled" @click="emit('command','link')"><svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg></button>
  </div>
</template>

<script setup lang="ts">
import type { RichToolbarCommand } from './RichEditorActions';

withDefaults(defineProps<{visible:boolean;left:number;top:number;disabled?:boolean;active?:Partial<Record<'bold'|'italic'|'strike'|'code'|'link',boolean>>}>(),{disabled:false,active:()=>({})});
const emit=defineEmits<{command:[command:RichToolbarCommand]}>();
</script>

<style scoped>
.rich-selection-toolbar{position:absolute;z-index:37;display:flex;align-items:center;gap:2px;padding:4px;border:1px solid var(--editor-line,var(--border-default));border-radius:11px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent)}.rich-selection-tool{display:grid;place-items:center;min-width:28px;height:28px;padding:0 5px;border:0;border-radius:8px;background:transparent;color:var(--editor-muted,var(--text-secondary));cursor:pointer}.rich-selection-tool:hover:not(:disabled){background:var(--bg-hover,rgba(0,0,0,.04));color:var(--editor-text,var(--text-primary))}.rich-selection-tool[aria-pressed=true]{background:var(--editor-accent-soft,var(--bg-info,rgba(14,165,233,.1)));color:var(--editor-accent,var(--accent-primary-hover))}.rich-selection-tool:disabled{opacity:.38;cursor:default}.rich-selection-tool svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}.rich-selection-tool.rich-letter{font:16px Georgia,serif;color:var(--editor-text,var(--text-primary))}.rich-selection-tool.italic{font-style:italic}.rich-selection-tool.strike{font:14px var(--font-body,inherit)}.rich-selection-toolbar>span{width:1px;height:18px;margin:0 4px;background:var(--editor-line,var(--border-default))}
</style>
