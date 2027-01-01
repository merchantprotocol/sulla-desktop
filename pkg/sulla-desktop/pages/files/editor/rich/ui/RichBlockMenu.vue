<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="open" class="rich-block-menu">
    <label class="rich-menu-inline-query">
      <input ref="searchInput" :value="searchText" aria-label="Insert block" autocomplete="off" spellcheck="false" @input="setQuery(($event.target as HTMLInputElement).value)" @keydown="handleKey" />
    </label>
    <div class="rich-block-menu-panel" role="listbox" aria-label="Insert block">
      <div class="rich-menu-items">
        <template v-for="group in groups" :key="group.label">
          <h3>{{ group.label }}</h3>
          <button v-for="entry in group.items" :id="`rich-menu-${entry.id}`" :key="entry.id" type="button" role="option" :aria-selected="entry.id===model.selected?.id" @mouseenter="model.selectIndex(indexOf(entry))" @mousedown.prevent @click="choose(entry)">
            <span class="rich-menu-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path v-for="(path,index) in iconPaths(entry.command)" :key="index" :d="path" /></svg></span>
            <span class="rich-menu-copy"><b><template v-if="labelParts(entry.label).match"><span>{{ labelParts(entry.label).before }}</span><mark>{{ labelParts(entry.label).match }}</mark><span>{{ labelParts(entry.label).after }}</span></template><template v-else>{{ entry.label }}</template></b><small>{{ entry.description }}</small></span>
          </button>
        </template>
        <p v-if="!model.items.length" class="rich-menu-empty">No blocks match “{{ model.query }}”. Keep typing to write it as text.</p>
      </div>
      <footer class="rich-menu-foot"><span>↑↓ move</span><span>↵ insert</span><span>esc close</span></footer>
    </div>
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
import type { RichToolbarCommand } from './RichEditorActions';
import { RichBlockMenuModel } from './RichBlockMenuModel';

const props=withDefaults(defineProps<{open:boolean;items?:readonly RichBlockMenuItem[];initialQuery?:string}>(),{initialQuery:''});
const emit=defineEmits<{ insert:[item:RichBlockMenuItem]; close:[query:string] }>();
const model=reactive(new RichBlockMenuModel(props.items??defaultItems));
const searchText=ref('');
const searchInput=ref<HTMLInputElement>();
const paths:Partial<Record<RichToolbarCommand,readonly string[]>>={
  'heading-1':['M6 5v14M18 5v14M6 12h12'],
  'heading-2':['M6 5v14M18 5v14M6 12h12'],
  'heading-3':['M6 5v14M18 5v14M6 12h12'],
  'bullet-list':['M4 6h.01M10 6h10M4 12h.01M10 12h10M4 18h.01M10 18h10'],
  'ordered-list':['M3 5h2v3M3 11c2-1 3 1 1 2l-1 1h2M3 17h2l-2 2h2M10 6h11M10 12h11M10 18h11'],
  checklist:['M3 6l2 2 3-4M10 6h11M3 14l2 2 3-4M10 14h11'],
  table:['M3 4h18v16H3zM3 10h18M9 4v16'],
  quote:['M4 7v10M4 8h5v5H4M14 8h5v5h-5M14 13c0 3-2 4-4 5M9 13c0 3-2 4-4 5'],
  'code-block':['m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16'],
  divider:['M4 12h16'],
  image:['M4 4h16v16H4zM4 16l5-5 4 4 3-3 4 4'],
  paragraph:['M5 6h14M5 12h14M5 18h9'],
};

watch(()=>props.items,items=>model.replaceItems(items??defaultItems));
watch(()=>props.open,async open=>{
  if(!open)return;
  setInitialQuery(props.initialQuery);
  await nextTick();
  searchInput.value?.focus({preventScroll:true});
});
watch(()=>props.initialQuery,query=>{if(props.open)setInitialQuery(query)});
const groups=computed(()=>{
  const grouped=new Map<string,RichBlockMenuItem[]>();
  for(const entry of model.items){const values=grouped.get(entry.group)||[];values.push(entry);grouped.set(entry.group,values)}
  return [...grouped].map(([label,items])=>({label,items}));
});
function setInitialQuery(query:string):void{
  searchText.value=query;
  model.setQuery(query.startsWith('/')?query.slice(1):query);
}
function setQuery(value:string):void{
  const query=value.startsWith('/')?value:`/${value.replace(/^\/+/, '')}`;
  searchText.value=query;
  model.setQuery(query.slice(1));
}
function queryText():string{return searchText.value}
function indexOf(item:RichBlockMenuItem):number{return model.items.findIndex(candidate=>candidate.id===item.id)}
function choose(item:RichBlockMenuItem):void{model.selectIndex(indexOf(item));emit('insert',item)}
function handleKey(event:KeyboardEvent):void{
  const result=model.handleKey(event);
  if(result.kind==='ignored')return;
  event.preventDefault();event.stopPropagation();
  if(result.kind==='close')emit('close',searchText.value);
  else if(result.kind==='insert')emit('insert',result.item);
}
function iconPaths(command:RichBlockMenuItem['command']):readonly string[]{return paths[command]??paths.paragraph!}
function labelParts(label:string):{before:string;match:string;after:string}{
  const query=model.query.trim();
  const index=query?label.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()):-1;
  return index<0?{before:'',match:'',after:label}:{before:label.slice(0,index),match:label.slice(index,index+query.length),after:label.slice(index+query.length)};
}
defineExpose({queryText});
</script>

<style scoped>
.rich-block-menu{position:absolute;z-index:35;width:300px;max-width:calc(100vw - 16px);color:var(--editor-text,var(--text-primary));font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"Segoe UI",sans-serif}
.rich-menu-inline-query{position:absolute;left:0;top:-31px;display:flex;align-items:center;height:25px;padding:0 1px;color:var(--editor-text,var(--text-primary));pointer-events:auto}
.rich-menu-inline-query input{width:18ch;max-width:calc(100vw - 24px);border:0;outline:0;background:transparent;color:var(--editor-text,var(--text-primary));caret-color:var(--editor-accent,var(--accent-primary));font:400 15.5px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"Segoe UI",sans-serif}
.rich-block-menu-panel{display:flex;flex-direction:column;max-height:min(360px,calc(100vh - 24px));overflow:hidden;padding:6px;border:1px solid var(--editor-line,var(--border-default));border-radius:12px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent)}
.rich-menu-items{max-height:270px;overflow:auto;padding:3px 0}.rich-menu-items h3{margin:8px 10px 4px;color:var(--editor-dim,var(--text-muted));font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase}.rich-menu-items button{display:flex;align-items:center;gap:12px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:inherit;text-align:left;cursor:pointer}.rich-menu-items button:hover,.rich-menu-items button[aria-selected=true],.rich-menu-items button:focus-visible{outline:0;background:var(--editor-accent-soft,var(--bg-info,rgba(14,165,233,.1)))}
.rich-menu-icon{display:grid;place-items:center;flex:none;width:30px;height:30px;border:1px solid var(--editor-line,var(--border-default));border-radius:7px;background:var(--editor-paper,var(--bg-page));color:var(--editor-accent,var(--accent-primary-hover))}.rich-menu-icon svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}.rich-menu-copy{display:block;min-width:0;flex:1}.rich-menu-copy b{display:block;font-size:13px;font-weight:600}.rich-menu-copy mark{background:transparent;color:var(--editor-accent,var(--accent-primary-hover));font-weight:700}.rich-menu-copy small{display:block;color:var(--editor-dim,var(--text-muted));font-size:11.5px}.rich-menu-empty{margin:0;padding:12px 10px;color:var(--editor-muted,var(--text-secondary));font-size:12.5px}
.rich-menu-foot{display:flex;gap:12px;padding:8px 10px 4px;border-top:1px solid var(--editor-line,var(--border-default));color:var(--editor-dim,var(--text-muted));font-size:11px}
</style>
