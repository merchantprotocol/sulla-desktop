<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="rich-toolbar-scroll" :class="{'menu-open':headingOpen||moreOpen}">
    <div class="rich-toolbar" role="toolbar" aria-label="Formatting">
      <template v-if="!sourceMode">
      <button class="rich-tool" type="button" title="Undo · ⌘Z" aria-label="Undo" :disabled="disabled || !canUndo" @mousedown.prevent @click="emit('command','undo')">
        <svg viewBox="0 0 24 24"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-2"/></svg>
      </button>
      <button class="rich-tool rich-ov" type="button" title="Redo · ⇧⌘Z" aria-label="Redo" :disabled="disabled || !canRedo" @mousedown.prevent @click="emit('command','redo')">
        <svg viewBox="0 0 24 24"><path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h2"/></svg>
      </button>

      <span class="rich-toolbar-separator" />
      <div class="rich-style-wrap">
        <button class="rich-tool rich-style" type="button" :disabled="disabled || sourceMode" :aria-expanded="headingOpen" aria-haspopup="menu" title="Text style" @mousedown.prevent @click="headingOpen=!headingOpen;moreOpen=false">
          <span>{{ styleLabel }}</span><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <div v-if="headingOpen" class="rich-style-menu" role="menu" aria-label="Text style" @keydown.esc.stop.prevent="headingOpen=false">
          <button type="button" role="menuitem" @mousedown.prevent @click="chooseBlock('paragraph')">Normal text</button>
          <button v-for="level in 6" :key="level" type="button" role="menuitem" :class="`rich-heading-${level}`" @mousedown.prevent @click="chooseBlock(`heading-${level}`)">Heading {{ level }}</button>
        </div>
      </div>

      <span class="rich-toolbar-separator" />
      <button class="rich-tool rich-letter" type="button" title="Bold · ⌘B" aria-label="Bold" :aria-pressed="active.bold" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','bold')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4h6a4 4 0 0 1 0 8H7zM7 12h7a4 4 0 0 1 0 8H7z" /></svg></button>
      <button class="rich-tool rich-letter italic" type="button" title="Italic · ⌘I" aria-label="Italic" :aria-pressed="active.italic" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','italic')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h10M5 20h10M15 4 9 20" /></svg></button>
      <button class="rich-tool rich-letter strike rich-ov" type="button" title="Strikethrough · ⇧⌘X" aria-label="Strikethrough" :aria-pressed="active.strike" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','strike')"><s>S</s></button>
      <button class="rich-tool rich-ov" type="button" title="Inline code · ⌘E" aria-label="Inline code" :aria-pressed="active.code" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','code')"><svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></svg></button>
      <button class="rich-tool" type="button" title="Link · ⌘K" aria-label="Link" :aria-pressed="active.link" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','link')"><svg viewBox="0 0 24 24"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg></button>

      <span class="rich-toolbar-separator rich-ov-sep" />
      <button class="rich-tool rich-ov" type="button" title="Bulleted list · ⇧⌘8" aria-label="Bulleted list" :aria-pressed="active.bulletList" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','bullet-list')"><svg viewBox="0 0 24 24"><path d="M9 6h12M9 12h12M9 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Numbered list · ⇧⌘7" aria-label="Numbered list" :aria-pressed="active.orderedList" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','ordered-list')"><svg viewBox="0 0 24 24"><path d="M10 6h11M10 12h11M10 18h11"/><path d="M3 5h2v3M3 11c2-1 3 1 1 2l-1 1h2M3 17h2l-2 2h2"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Checklist" aria-label="Checklist" :aria-pressed="active.checklist" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','checklist')"><svg viewBox="0 0 24 24"><path d="m3 6 2 2 3-4M10 6h11M3 14l2 2 3-4M10 14h11"/></svg></button>

      <span class="rich-toolbar-separator rich-ov-sep" />
      <button class="rich-tool rich-ov" type="button" title="Quote" aria-label="Quote" :aria-pressed="active.quote" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','quote')"><svg viewBox="0 0 24 24"><path d="M4 6v12M4 7h6M4 17h6M14 10h6v7h-6zM14 10l3-4"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Code block" aria-label="Code block" :aria-pressed="active.codeBlock" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','code-block')"><svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Table" aria-label="Table" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','table')"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Divider" aria-label="Divider" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','divider')"><svg viewBox="0 0 24 24"><path d="M4 12h16"/></svg></button>
      <button class="rich-tool rich-ov" type="button" title="Image" aria-label="Image" :disabled="disabled || sourceMode" @mousedown.prevent @click="emit('command','image')"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="1.5"/><path d="m21 15-5-5L5 20"/></svg></button>

      <div class="rich-more-wrap">
        <button class="rich-tool rich-more-btn" type="button" title="More formatting" aria-label="More formatting" :aria-expanded="moreOpen" aria-haspopup="menu" :disabled="disabled || sourceMode" @mousedown.prevent @click="moreOpen=!moreOpen;headingOpen=false">
          <svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg>
        </button>
        <div v-if="moreOpen" class="rich-style-menu rich-more-menu" role="menu" aria-label="More formatting" @keydown.esc.stop.prevent="moreOpen=false">
          <button type="button" role="menuitem" :disabled="!canRedo" @mousedown.prevent @click="chooseOverflow('redo')">Redo</button>
          <button type="button" role="menuitem" :aria-pressed="active.strike" @mousedown.prevent @click="chooseOverflow('strike')">Strikethrough</button>
          <button type="button" role="menuitem" :aria-pressed="active.code" @mousedown.prevent @click="chooseOverflow('code')">Inline code</button>
          <button type="button" role="menuitem" :aria-pressed="active.bulletList" @mousedown.prevent @click="chooseOverflow('bullet-list')">Bulleted list</button>
          <button type="button" role="menuitem" :aria-pressed="active.orderedList" @mousedown.prevent @click="chooseOverflow('ordered-list')">Numbered list</button>
          <button type="button" role="menuitem" :aria-pressed="active.checklist" @mousedown.prevent @click="chooseOverflow('checklist')">Checklist</button>
          <button type="button" role="menuitem" :aria-pressed="active.quote" @mousedown.prevent @click="chooseOverflow('quote')">Quote</button>
          <button type="button" role="menuitem" :aria-pressed="active.codeBlock" @mousedown.prevent @click="chooseOverflow('code-block')">Code block</button>
          <button type="button" role="menuitem" @mousedown.prevent @click="chooseOverflow('table')">Table</button>
          <button type="button" role="menuitem" @mousedown.prevent @click="chooseOverflow('divider')">Divider</button>
          <button type="button" role="menuitem" @mousedown.prevent @click="chooseOverflow('image')">Image</button>
        </div>
      </div>
      </template>

      <div v-if="sourceMode" class="rich-source-mode"><span class="rich-pill">Markdown</span><span>Raw file. Edits here show up formatted when you switch back.</span></div>
      <button class="rich-source-toggle" type="button" :aria-pressed="sourceMode" :disabled="disabled" title="View source" @mousedown.prevent @click="emit('toggle-source')">
        <svg viewBox="0 0 24 24"><path d="m8 8-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></svg><span>View source</span><span class="rich-switch" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import type { RichToolbarCommand } from './RichEditorActions';

const props=withDefaults(defineProps<{
  disabled?:boolean;
  sourceMode?:boolean;
  canUndo?:boolean;
  canRedo?:boolean;
  styleLabel?:string;
  active?:Partial<Record<'bold'|'italic'|'strike'|'code'|'link'|'bulletList'|'orderedList'|'checklist'|'quote'|'codeBlock',boolean>>;
}>(),{ disabled:false,sourceMode:false,canUndo:false,canRedo:false,styleLabel:'Normal text',active:()=>({}) });
const emit=defineEmits<{ command:[command:RichToolbarCommand]; 'toggle-source':[] }>();
const headingOpen=ref(false);
const moreOpen=ref(false);
watch(()=>props.sourceMode,()=>{headingOpen.value=false;moreOpen.value=false});
function chooseBlock(command:RichToolbarCommand){headingOpen.value=false;emit('command',command)}
function chooseOverflow(command:RichToolbarCommand){moreOpen.value=false;emit('command',command)}
</script>

<style scoped>
.rich-toolbar-scroll{position:sticky;top:52px;z-index:9;width:100%;container-type:inline-size;padding:6px 0 8px;background:var(--editor-card,var(--bg-surface));overflow:visible}
.rich-toolbar-scroll.menu-open{z-index:40}
.rich-toolbar{display:flex;align-items:center;gap:0;width:100%;min-width:0;max-width:820px;box-sizing:border-box;margin:0 auto;padding:4px;border:1px solid var(--editor-line,var(--border-default));border-radius:12px;background:var(--editor-card,var(--bg-surface));box-shadow:var(--shadow-sm,0 1px 2px rgba(0,0,0,.05));}
.rich-tool{position:relative;display:grid;place-items:center;box-sizing:border-box;flex:none;width:30px;min-width:30px;height:30px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--editor-muted,var(--text-secondary));cursor:pointer;transition:background 120ms ease,color 120ms ease,transform 120ms ease}
.rich-tool svg,.rich-source-toggle svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none}
.rich-tool:hover:not(:disabled),.rich-source-toggle:hover:not(:disabled){background:var(--bg-hover,rgba(0,0,0,.04));color:var(--editor-text,var(--text-primary))}
.rich-tool:active:not(:disabled){transform:scale(.94)}
.rich-tool[aria-pressed=true]{background:var(--editor-accent-soft,var(--bg-info,rgba(14,165,233,.1)));color:var(--editor-accent,var(--accent-primary-hover))}
.rich-tool:disabled,.rich-source-toggle:disabled{opacity:.38;cursor:default}
.rich-tool:focus-visible,.rich-source-toggle:focus-visible{outline:2px solid var(--accent-primary);outline-offset:1px}
.rich-letter{color:var(--editor-text,var(--text-primary))}.rich-letter svg{width:18px;height:18px;stroke-width:1.5}.rich-letter.italic{font-style:italic}.rich-letter.strike{font-size:14px}
.rich-toolbar-separator{width:1px;height:18px;margin:0 3px;background:var(--editor-line,var(--border-default));flex:none}
.rich-style-wrap{position:relative;flex:none}
.rich-style{display:flex;box-sizing:border-box;justify-content:space-between;gap:8px;width:124px;padding:0 8px 0 10px;color:var(--editor-text,var(--text-primary));font-size:12.5px;font-weight:500}
.rich-style svg{width:14px;height:14px;color:var(--editor-dim,var(--text-muted))}
.rich-style-menu{position:absolute;top:calc(100% + 7px);left:0;z-index:30;display:grid;gap:2px;min-width:190px;padding:5px;border:1px solid var(--editor-line,var(--border-default));border-radius:11px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent)}
.rich-style-menu button{padding:6px 9px;border:0;border-radius:7px;background:transparent;color:var(--editor-text,var(--text-primary));text-align:left;cursor:pointer}.rich-style-menu button:hover,.rich-style-menu button:focus-visible{outline:0;background:var(--editor-accent-soft,var(--bg-info))}
.rich-heading-1{font-size:18px;font-weight:700}.rich-heading-2{font-size:16px;font-weight:650}.rich-heading-3{font-size:14px;font-weight:650}
.rich-source-toggle{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none;height:30px;padding:0 6px;border:0;border-radius:8px;background:transparent;color:var(--editor-muted,var(--text-secondary));font:500 12.5px/1 var(--font-body,inherit);white-space:nowrap;cursor:pointer}
.rich-switch{position:relative;width:26px;height:16px;border-radius:999px;background:var(--border-strong,#cbd5e1);transition:background 160ms ease}
.rich-switch::after{content:"";position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.25);transition:transform 200ms cubic-bezier(.16,1,.3,1)}
.rich-source-toggle[aria-pressed=true] .rich-switch{background:var(--editor-accent,var(--accent-primary))}.rich-source-toggle[aria-pressed=true] .rich-switch::after{transform:translateX(10px)}
.rich-source-mode{display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden;padding:0 8px;color:var(--editor-muted,var(--text-secondary));font-size:12.5px;white-space:nowrap}.rich-source-mode>span:last-child{overflow:hidden;text-overflow:ellipsis}.rich-pill{flex:none;padding:1px 8px;border:1px solid var(--editor-line,var(--border-default));border-radius:999px;color:var(--editor-muted,var(--text-secondary));font-size:11.5px}
.rich-more-wrap{position:relative;display:none;flex:none}
.rich-more-menu{left:auto;right:0;min-width:170px}
.rich-more-menu button[aria-pressed=true]{background:var(--editor-accent-soft,var(--bg-info));color:var(--editor-accent,var(--accent-primary-hover))}
@media (max-width: 640px) {
  .rich-toolbar-scroll{top:48px;padding:6px 0 8px;background:var(--editor-paper,var(--bg-page));overflow:visible}
  .rich-toolbar{max-width:100%;margin:0}
  .rich-ov,.rich-ov-sep{display:none}
  .rich-more-wrap{display:block}
  .rich-style{width:auto;min-width:0;gap:4px}
  .rich-source-toggle>span{display:none}
  .rich-source-toggle{padding:0 8px;margin-left:auto}
  .rich-source-toggle[aria-pressed=true]{background:var(--editor-accent-soft,var(--bg-info));color:var(--editor-accent,var(--accent-primary-hover))}
}
</style>
