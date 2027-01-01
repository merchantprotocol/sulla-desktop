<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="rich-table-controls" role="toolbar" aria-label="Table">
    <button class="rich-table-header" type="button" :aria-pressed="hasHeader" title="Toggle header row" :disabled="disabled" @click="emit('toggle-header')"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg><span>Header row</span></button>
    <i />
    <b>Row</b>
    <button type="button" title="Insert row above" aria-label="Insert row above" :disabled="disabled" @click="emit('row-above')"><svg viewBox="0 0 24 24"><path d="m6 9 6-6 6 6M12 3v9"/></svg><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
    <button type="button" title="Insert row below" aria-label="Insert row below" :disabled="disabled" @click="emit('row-below')"><svg viewBox="0 0 24 24"><path d="m6 15 6 6 6-6M12 21V9"/></svg><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
    <button class="danger" type="button" title="Delete row" aria-label="Delete row" :disabled="disabled || !canDeleteRow" @click="emit('delete-row')"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg></button>
    <i />
    <b>Column</b>
    <button type="button" title="Insert column left" aria-label="Insert column left" :disabled="disabled" @click="emit('column-left')"><svg viewBox="0 0 24 24"><path d="m9 6-6 6 6 6M3 12h9"/></svg><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></button>
    <button type="button" title="Insert column right" aria-label="Insert column right" :disabled="disabled" @click="emit('column-right')"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg><svg viewBox="0 0 24 24"><path d="m15 6 6 6-6 6M21 12h-9"/></svg></button>
    <button class="danger" type="button" title="Delete column" aria-label="Delete column" :disabled="disabled || !canDeleteColumn" @click="emit('delete-column')"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg></button>
    <i />
    <button class="rich-delete-table" type="button" title="Delete table" aria-label="Delete table" :disabled="disabled" @click="emit('delete-table')"><svg viewBox="0 0 24 24"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg><span>Table</span></button>
  </div>
</template>

<script setup lang="ts">
withDefaults(defineProps<{disabled?:boolean;hasHeader?:boolean;canDeleteRow?:boolean;canDeleteColumn?:boolean}>(),{disabled:false,hasHeader:true,canDeleteRow:true,canDeleteColumn:true});
const emit=defineEmits<{ 'toggle-header':[]; 'row-above':[]; 'row-below':[]; 'delete-row':[]; 'column-left':[]; 'column-right':[]; 'delete-column':[]; 'delete-table':[] }>();
</script>

<style scoped>
.rich-table-controls{position:absolute;z-index:32;top:10px;left:26px;display:flex;align-items:center;gap:2px;max-width:calc(100% - 34px);overflow-x:auto;scrollbar-width:none;padding:4px;border:1px solid var(--editor-line,var(--border-default));border-radius:11px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent);white-space:nowrap;color:var(--editor-text,var(--text-primary))}.rich-table-controls::-webkit-scrollbar{display:none}
.rich-table-controls button{display:inline-flex;align-items:center;justify-content:center;gap:5px;flex:none;min-width:30px;height:30px;padding:0 6px;border:0;border-radius:8px;background:transparent;color:var(--editor-muted,var(--text-secondary));font:500 12px var(--font-body,inherit);cursor:pointer}.rich-table-controls button:hover:not(:disabled){background:var(--bg-hover,rgba(0,0,0,.04));color:var(--editor-text,var(--text-primary))}.rich-table-controls button:disabled{opacity:.38;cursor:default}.rich-table-controls svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.rich-table-controls i{flex:none;width:1px;height:18px;margin:0 4px;background:var(--editor-line,var(--border-default))}.rich-table-controls b{padding:0 4px;color:var(--editor-dim,var(--text-muted));font-size:11px;font-weight:500}.rich-table-header{padding:0 8px!important;background:var(--bg-surface-alt)!important;color:var(--editor-dim,var(--text-muted))!important}.rich-table-controls .danger{color:var(--editor-muted,var(--text-secondary))}.rich-table-controls .danger:hover:not(:disabled){background:var(--bg-error);color:var(--text-error)}.rich-delete-table{padding:0 8px!important;color:var(--editor-muted,var(--text-secondary))!important}
@media(max-width:760px){.rich-table-controls{max-width:calc(100vw - 24px)}}
</style>
