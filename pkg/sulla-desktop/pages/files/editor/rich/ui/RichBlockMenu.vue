<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="open" class="rich-block-menu" role="listbox" aria-label="Insert block">
    <label class="rich-menu-search">
      <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>
      <input ref="searchInput" :value="model.query" aria-label="Filter blocks" autocomplete="off" spellcheck="false" placeholder="Find a block…" @input="setQuery(($event.target as HTMLInputElement).value)" @keydown="handleKey" />
      <kbd>esc</kbd>
    </label>
    <div class="rich-menu-items">
      <template v-for="group in groups" :key="group.label">
        <h3>{{ group.label }}</h3>
        <button v-for="entry in group.items" :id="`rich-menu-${entry.id}`" :key="entry.id" type="button" role="option" :aria-selected="entry.id===model.selected?.id" @mouseenter="model.selectIndex(indexOf(entry))" @mousedown.prevent @click="choose(entry)">
          <span class="rich-menu-icon" aria-hidden="true">{{ glyph(entry.command) }}</span>
          <span class="rich-menu-copy"><b>{{ entry.label }}</b><small>{{ entry.description }}</small></span>
          <span v-if="entry.command==='table'" class="rich-menu-kbd">⌘⇧T</span>
        </button>
      </template>
      <p v-if="!model.items.length" class="rich-menu-empty">No blocks match “{{ model.query }}”. Keep typing to write it as text.</p>
    </div>
    <footer class="rich-menu-foot"><span>↑↓ move</span><span>↵ insert</span><span>esc close</span></footer>
  </div>
</template>

<script lang="ts">
import type { RichBlockMenuItem } from './RichBlockMenuModel';

const defaultItems:readonly RichBlockMenuItem[]=[
  {id:'heading-1',label:'Heading 1',description:'Title for a new section',group:'Text',keywords:'heading title h1',command:'heading-1'},
  {id:'heading-2',label:'Heading 2',description:'Section heading',group:'Text',keywords:'heading h2',command:'heading-2'},
  {id:'heading-3',label:'Heading 3',description:'Smaller section heading',group:'Text',keywords:'heading h3',command:'heading-3'},
  {id:'bullet-list',label:'Bulleted list',description:'List items without numbering',group:'Lists',keywords:'bullet unordered ul',command:'bullet-list'},
  {id:'ordered-list',label:'Numbered list',description:'Ordered steps',group:'Lists',keywords:'ordered number ol steps',command:'ordered-list'},
  {id:'checklist',label:'Checklist',description:'Track tasks you need to do',group:'Lists',keywords:'todo task checkbox',command:'checklist'},
  {id:'table',label:'Table',description:'Rows and columns',group:'Insert',keywords:'grid cells',command:'table'},
  {id:'quote',label:'Quote',description:'Pull out a quote',group:'Insert',keywords:'blockquote cite',command:'quote'},
  {id:'code-block',label:'Code block',description:'Monospace, with colours',group:'Insert',keywords:'code snippet pre',command:'code-block'},
  {id:'divider',label:'Divider',description:'A line between sections',group:'Insert',keywords:'horizontal rule separator',command:'divider'},
  {id:'image',label:'Image',description:'Upload or pick from Files',group:'Insert',keywords:'picture photo',command:'image'},
];
</script>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { RichBlockMenuModel } from './RichBlockMenuModel';


const props=defineProps<{open:boolean;items?:readonly RichBlockMenuItem[]}>();
const emit=defineEmits<{ insert:[item:RichBlockMenuItem]; close:[] }>();
const model=reactive(new RichBlockMenuModel(props.items??defaultItems));
const searchInput=ref<HTMLInputElement>();
watch(()=>props.items,items=>model.replaceItems(items??defaultItems));
watch(()=>props.open,async open=>{if(open){model.setQuery('');await nextTick();searchInput.value?.focus({preventScroll:true})}});
const groups=computed(()=>{
  const grouped=new Map<string,RichBlockMenuItem[]>();
  for(const entry of model.items){const values=grouped.get(entry.group)||[];values.push(entry);grouped.set(entry.group,values)}
  return [...grouped].map(([label,items])=>({label,items}));
});
function setQuery(query:string){model.setQuery(query)}
function indexOf(item:RichBlockMenuItem){return model.items.findIndex(candidate=>candidate.id===item.id)}
function choose(item:RichBlockMenuItem){model.selectIndex(indexOf(item));emit('insert',item)}
function handleKey(event:KeyboardEvent){const result=model.handleKey(event);if(result.kind==='ignored')return;event.preventDefault();event.stopPropagation();if(result.kind==='close')emit('close');else if(result.kind==='insert')emit('insert',result.item)}
function glyph(command:RichBlockMenuItem['command']):string{
  if(command.startsWith('heading-'))return 'H';
  if(command==='ordered-list')return '1.';
  if(command==='bullet-list')return '•';
  if(command==='checklist')return '☑';
  if(command==='table')return '▦';
  if(command==='quote')return '❝';
  if(command==='code-block')return '</>';
  if(command==='divider')return '—';
  if(command==='image')return '▧';
  return '¶';
}
</script>

<style scoped>
.rich-block-menu{position:absolute;z-index:35;width:300px;max-width:calc(100vw - 16px);max-height:min(360px,calc(100vh - 24px));overflow:hidden;padding:6px;border:1px solid var(--editor-line,var(--border-default));border-radius:12px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent);color:var(--editor-text,var(--text-primary));font-family:var(--font-body,inherit)}
.rich-menu-search{display:flex;align-items:center;gap:8px;height:36px;padding:0 9px;border:1px solid var(--editor-line,var(--border-default));border-radius:9px;background:var(--editor-paper,var(--bg-page))}.rich-menu-search:focus-within{border-color:var(--editor-accent,var(--accent-primary));box-shadow:0 0 0 3px color-mix(in srgb,var(--accent-primary) 18%,transparent)}
.rich-menu-search svg{width:15px;height:15px;fill:none;stroke:var(--editor-dim,var(--text-muted));stroke-width:1.8;stroke-linecap:round}.rich-menu-search input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--editor-text,var(--text-primary));font:inherit;font-size:12.5px}.rich-menu-search input::placeholder{color:var(--editor-dim,var(--text-muted))}.rich-menu-search kbd{padding:1px 5px;border:1px solid var(--editor-line,var(--border-default));border-radius:5px;color:var(--editor-dim,var(--text-muted));font:10.5px var(--font-mono,monospace)}
.rich-menu-items{max-height:270px;overflow:auto;padding:3px 0}.rich-menu-items h3{margin:8px 10px 4px;color:var(--editor-dim,var(--text-muted));font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase}.rich-menu-items button{display:flex;align-items:center;gap:12px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer}.rich-menu-items button:hover,.rich-menu-items button[aria-selected=true],.rich-menu-items button:focus-visible{outline:0;background:var(--editor-accent-soft,var(--bg-info,rgba(14,165,233,.1)))}
.rich-menu-icon{display:grid;place-items:center;flex:none;width:30px;height:30px;border:1px solid var(--editor-line,var(--border-default));border-radius:7px;background:var(--editor-paper,var(--bg-page));color:var(--editor-accent,var(--accent-primary-hover));font-size:14px;font-weight:650}.rich-menu-copy{display:block;min-width:0;flex:1}.rich-menu-copy b{display:block;font-size:13px;font-weight:600}.rich-menu-copy small{display:block;color:var(--editor-dim,var(--text-muted));font-size:11.5px}.rich-menu-kbd{color:var(--editor-dim,var(--text-muted));font:10.5px var(--font-mono,monospace)}.rich-menu-empty{margin:0;padding:12px 10px;color:var(--editor-muted,var(--text-secondary));font-size:12.5px}
.rich-menu-foot{display:flex;gap:12px;padding:8px 10px 4px;border-top:1px solid var(--editor-line,var(--border-default));color:var(--editor-dim,var(--text-muted));font-size:11px}
</style>
