<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section v-if="open" class="rich-link-popover" :aria-label="mode==='preview'?'Link':'Edit link'" role="dialog" @keydown.esc.stop.prevent="emit('close')" @select.stop>
    <template v-if="mode==='preview'">
      <svg class="rich-link-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg>
      <span class="rich-link-preview-text" :title="href">{{ linkTitle || href }}</span>
      <button class="rich-link-button" type="button" :disabled="!normalizedHref" @click="openTarget">Open</button>
      <button class="rich-link-button" type="button" @click="startEditing">Edit</button>
      <button class="rich-link-icon-button" type="button" title="Remove link" aria-label="Remove link" @click="emit('remove')"><svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
    </template>
    <template v-else>
      <label class="rich-link-field">
        <svg class="rich-link-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l2-2a5 5 0 0 0-7-7l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.5-.5l-2 2a5 5 0 0 0 7 7l1.1-1.1"/></svg>
        <input ref="hrefInput" :value="model.query" aria-label="Link to a file or paste a web address" placeholder="Search Files or paste a web address" autocomplete="off" spellcheck="false" @input="setQuery(($event.target as HTMLInputElement).value)" @keydown.down.prevent="moveCandidate(1)" @keydown.up.prevent="moveCandidate(-1)" @keydown.enter.prevent="submitEnter" />
        <kbd>↵</kbd>
      </label>
      <label v-if="showLabel" class="rich-link-label"><span>Text</span><input :value="labelValue" aria-label="Link text" @input="updateLabel(($event.target as HTMLInputElement).value)" @keydown.enter.prevent="apply" /></label>
      <div class="rich-link-group rich-link-results-heading"><h3>{{ model.fileCandidates.length ? 'Files' : 'Web' }}</h3></div>
      <div class="rich-link-results">
        <div v-if="model.fileCandidates.length" class="rich-link-group">
          <button v-for="candidate in model.fileCandidates" :key="candidate.href" type="button" :class="{selected:candidate.href===model.activeHref}" @mousedown.prevent @click="choose(candidate)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h9l5 5v13H5zM14 3v5h5"/></svg><span><b>{{ candidate.title }}</b><small>{{ candidate.path || candidate.href }}</small></span>
          </button>
        </div>
        <div class="rich-link-group">
          <h3 v-if="model.fileCandidates.length">Web</h3>
          <button v-if="isWebQuery" class="rich-web-candidate" type="button" :class="{selected:model.href===model.query}" @mousedown.prevent @click="model.setQuery(model.query)">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18"/></svg><span><b>Use this web address</b><small>{{ model.query }}</small></span>
          </button>
          <p v-else class="rich-link-web-hint">Paste a web address to link to a page outside Files.</p>
        </div>
      </div>
      <footer class="rich-link-footer"><span class="rich-link-shortcut">⌘K</span><span class="rich-link-footnote">to open this anytime</span><span class="rich-link-spacer" /><button class="rich-link-button ghost" type="button" :disabled="!href" @click="emit('remove')">Remove</button><button class="rich-link-button primary" type="button" :disabled="!normalizedHref" @click="apply">Apply</button></footer>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, reactive, ref, watch } from 'vue';
import { RichLinkPopoverModel, type RichLinkCandidate } from './RichLinkPopoverModel';
import { LinkTargetPolicy } from './LinkTargetPolicy';

const props=withDefaults(defineProps<{open:boolean;mode?:'preview'|'edit'|'create';href?:string;linkTitle?:string;candidates?:readonly RichLinkCandidate[];showLabel?:boolean}>(),{mode:'create',href:'',linkTitle:'',candidates:()=>[],showLabel:false});
const emit=defineEmits<{ close:[]; open:[href:string]; remove:[]; apply:[value:{href:string;label:string}]; 'update-label':[label:string] }>();
const model=reactive(new RichLinkPopoverModel(props.candidates,props.href));
const linkTargets=new LinkTargetPolicy();
const normalizedHref=computed(()=>linkTargets.normalize(model.href));
const mode=ref(props.mode);
const labelValue=ref(props.linkTitle);
const hrefInput=ref<HTMLInputElement>();
const isWebQuery=computed(()=>{const target=linkTargets.normalize(model.query);return Boolean(target&&/^https?:\/\//i.test(target))});
watch(()=>props.candidates,candidates=>model.replaceCandidates(candidates));
watch(()=>props.mode,value=>{mode.value=value});
watch(()=>props.open,open=>{if(open)mode.value=props.mode});
watch(()=>props.linkTitle,value=>{labelValue.value=value});
watch(()=>[props.href,props.open] as const,async([href,open])=>{model.setQuery(href);if(open&&props.mode!=='preview'){await nextTick();hrefInput.value?.focus({preventScroll:true});hrefInput.value?.select()}});
function setQuery(value:string){model.setQuery(value)}
function choose(candidate:RichLinkCandidate){model.choose(candidate)}
function moveCandidate(delta:-1|1){model.moveSelection(delta)}
function submitEnter(){const resolved=linkTargets.normalize(model.resolveSubmitHref());if(resolved)emit('apply',{href:resolved,label:labelValue.value})}
function startEditing(){mode.value='edit';model.setQuery(props.href);void nextTick(()=>{hrefInput.value?.focus({preventScroll:true});hrefInput.value?.select()})}
function updateLabel(value:string){labelValue.value=value;emit('update-label',value)}
function openTarget(){if(normalizedHref.value)emit('open',normalizedHref.value)}
function apply(){if(normalizedHref.value)emit('apply',{href:normalizedHref.value,label:labelValue.value})}
</script>

<style scoped>
.rich-link-popover{position:absolute;z-index:36;box-sizing:border-box;display:flex;align-items:center;gap:6px;max-width:calc(100% - 16px);padding:4px;border:1px solid var(--editor-line,var(--border-default));border-radius:10px;background:var(--editor-card,var(--bg-surface));box-shadow:0 1px 2px color-mix(in srgb,var(--editor-text,var(--text-primary)) 6%,transparent),0 16px 40px color-mix(in srgb,var(--editor-text,var(--text-primary)) 14%,transparent);color:var(--editor-text,var(--text-primary));font-family:var(--font-body,inherit);font-size:12.5px}
.rich-link-popover:has(.rich-link-field){display:block;width:340px;padding:10px}
.rich-link-popover:has(.rich-link-field){display:flex;flex-direction:column;align-items:stretch;box-sizing:border-box;max-height:420px;overflow:hidden}
.rich-link-results-heading,.rich-link-field,.rich-link-label,.rich-link-footer{flex:none}.rich-link-results{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}
.rich-link-mark{width:16px;height:16px;fill:none;stroke:var(--editor-muted,var(--text-secondary));stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;flex:none}
.rich-link-preview-text{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--editor-muted,var(--text-secondary))}
.rich-link-button{display:inline-flex;align-items:center;justify-content:center;min-height:30px;padding:0 11px;border:1px solid var(--editor-line,var(--border-default));border-radius:8px;background:var(--editor-card,var(--bg-surface));color:var(--editor-text,var(--text-primary));font:500 12.5px/1 var(--font-body,inherit);white-space:nowrap;cursor:pointer}.rich-link-button:hover:not(:disabled){border-color:var(--border-info,var(--accent-primary));color:var(--accent-primary-hover,var(--accent-primary))}.rich-link-button:disabled{opacity:.45;cursor:default}.rich-link-button.primary{border-color:var(--editor-accent,var(--accent-primary));background:var(--editor-accent,var(--accent-primary));color:var(--text-on-accent,#fff)}.rich-link-button.primary:hover:not(:disabled){background:var(--editor-accent-hover,var(--accent-primary-hover));color:var(--text-on-accent,#fff)}.rich-link-button.ghost{border-color:transparent;background:transparent;color:var(--editor-muted,var(--text-secondary))}
.rich-link-icon-button{display:grid;place-items:center;width:30px;height:30px;border:0;border-radius:8px;background:transparent;color:var(--editor-muted,var(--text-secondary));cursor:pointer}.rich-link-icon-button:hover{background:var(--bg-hover,rgba(0,0,0,.04));color:var(--editor-text,var(--text-primary))}.rich-link-icon-button svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}
.rich-link-field{display:flex;align-items:center;gap:8px;height:36px;padding:0 10px;border:1px solid var(--editor-accent,var(--accent-primary));border-radius:9px;background:var(--input-bg,var(--bg-page));box-shadow:0 0 0 3px color-mix(in srgb,var(--editor-accent,var(--accent-primary)) 18%,transparent)}.rich-link-field input{flex:1;min-width:0;border:0;outline:0;background:transparent;color:var(--editor-text,var(--text-primary));font:inherit}.rich-link-field kbd,.rich-link-shortcut{padding:1px 5px;border:1px solid var(--editor-line,var(--border-default));border-radius:5px;background:var(--editor-paper,var(--bg-page));color:var(--editor-dim,var(--text-muted));font:10.5px var(--font-mono,monospace)}
.rich-link-label{display:flex;align-items:center;gap:9px;margin-top:9px;color:var(--editor-dim,var(--text-muted));font-size:11.5px}.rich-link-label input{flex:1;min-width:0;padding:6px 8px;border:1px solid var(--editor-line,var(--border-default));border-radius:7px;background:var(--editor-paper,var(--bg-page));color:var(--editor-text,var(--text-primary));font:inherit}
.rich-link-group h3{margin:10px 4px 4px;color:var(--editor-dim,var(--text-muted));font-size:10.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase}.rich-link-group button{display:flex;align-items:center;gap:10px;width:100%;padding:6px;border:0;border-radius:8px;background:transparent;color:var(--editor-text,var(--text-primary));text-align:left;cursor:pointer}.rich-link-group button:hover,.rich-link-group button.selected{background:var(--editor-accent-soft,var(--bg-info,rgba(14,165,233,.1)))}.rich-link-group svg{width:17px;height:17px;fill:none;stroke:var(--editor-muted,var(--text-secondary));stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;flex:none}.rich-link-group span{display:block;min-width:0}.rich-link-group b{display:block;overflow:hidden;text-overflow:ellipsis;font-size:13px;font-weight:500;white-space:nowrap}.rich-link-group small{display:block;overflow:hidden;text-overflow:ellipsis;color:var(--editor-dim,var(--text-muted));font-size:11.5px;white-space:nowrap}.rich-link-web-hint{margin:0 6px 2px;color:var(--editor-dim,var(--text-muted));font-size:11.5px}
.rich-link-footer{display:flex;align-items:center;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--editor-line,var(--border-default))}.rich-link-footnote{color:var(--editor-dim,var(--text-muted));font-size:12px}.rich-link-spacer{flex:1}
</style>
