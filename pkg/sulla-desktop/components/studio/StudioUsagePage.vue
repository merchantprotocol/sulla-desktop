<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="studio-page">
    <StudioTopbar v-model:search="search" :crumbs="['Token Usage']" search-placeholder="Search providers or models">
      <template #actions><button class="btn" type="button" :disabled="!summary" @click="exportCsv">⤓ Export CSV</button></template>
    </StudioTopbar>
    <div class="studio-content">
      <div class="tb"><h1>Token Usage</h1><span>{{ rangeLabel }} · all recorded usage on this Desktop</span><div class="acts"><select v-model.number="hours" class="range" aria-label="Usage range"><option :value="24">24 hours</option><option :value="168">7 days</option><option :value="336">14 days</option><option :value="720">30 days</option></select></div></div>
      <div v-if="error" class="banner error"><div>{{ error }}</div><button class="btn sm" type="button" @click="load">Try again</button></div>
      <div v-if="loading && !summary" class="card empty">Loading token usage…</div>
      <template v-else-if="summary">
        <div v-if="limitRows.length" class="limits"><div v-for="limit in limitRows" :key="limit.key" class="card limit" :class="{ 'not-live': limit.state !== 'live' }" :data-limit-state="limit.state"><div class="top"><b>{{ limit.provider }} · {{ limit.label }}</b><small :title="staleReasonText(limit.staleReason)">{{ limitStatusLabel(limit) }}</small></div><small v-if="limit.state === 'not_reported'">Not reported by {{ limit.provider }}</small><template v-else><div class="bar"><i :class="{ warn: limit.state === 'live' && limit.usedPercent > 75 }" :style="{ width: `${limit.usedPercent}%` }" /></div><small :class="{ warning: limit.state === 'live' && limit.usedPercent > 75 }">{{ formatPercent(limit.usedPercent / 100) }} used{{ limit.state === 'stale' ? ' when last seen' : '' }}</small></template></div></div>
        <div class="stats">
          <div class="card stat"><div class="lbl">Tokens</div><b>{{ compact(summary.totals.totalTokens) }}</b><small>{{ summary.providers.filter(p => p.records).length }} providers</small></div>
          <div class="card stat"><div class="lbl">Est. cost</div><b>{{ money(summary.totals.estimatedCostUsd) }}</b><small>at known API prices</small></div>
          <div class="card stat"><div class="lbl">Cache hit</div><b>{{ formatPercent(cacheHit) }}</b><small>of eligible input tokens</small></div>
          <div class="card stat"><div class="lbl">Top agent</div><b class="unavailable">Unavailable</b><small>usage records do not identify agents</small></div>
        </div>
        <div class="card trend"><div class="sec-title"><h2>Token trend</h2><small>per day, by provider</small></div>
          <div v-if="!summary.totals.totalTokens" class="empty"><b>No token records</b>Usage will appear after a supported model run reports tokens.</div>
          <template v-else><div class="legend"><span v-for="provider in chartProviders" :key="provider.id"><i class="dot" :style="{ background: color(provider.id) }" />{{ provider.label }}</span></div><div class="chart"><div v-for="day in summary.daily" :key="day.date" :title="`${day.date}: ${compact(day.totalTokens)} tokens`"><i v-for="part in day.providers" :key="part.id" :style="{ height: `${barHeight(part.totalTokens)}%`, background: color(part.id) }" /></div></div><div class="xlab"><span v-for="day in summary.daily" :key="day.date">{{ dayLabel(day.date) }}</span></div></template>
        </div>
        <div class="two">
          <div class="card"><div class="sec-title"><h2>Providers</h2></div><table><thead><tr><th>Provider</th><th>Tokens</th><th>Share</th></tr></thead><tbody><tr v-for="provider in filteredProviders" :key="provider.id"><td><b>{{ provider.label }}</b></td><td>{{ compact(provider.totalTokens) }}</td><td><div class="bar share"><i :style="{ width: `${share(provider.totalTokens)}%` }" /></div></td></tr><tr v-if="!filteredProviders.length"><td colspan="3" class="empty-cell">No matching providers.</td></tr></tbody></table></div>
          <div class="card"><div class="sec-title"><h2>By agent</h2></div><div class="empty"><b>Agent breakdown unavailable</b>Current usage records contain provider and model totals, but no agent or channel identifier.</div></div>
        </div>
        <div class="card models"><div class="sec-title"><h2>By model</h2></div><table><thead><tr><th>Model</th><th>Tokens</th><th>Input (uncached)</th><th>Cache read</th><th>Cache write</th><th>Output</th><th>Cache hit</th><th>Est. cost / 1M</th></tr></thead><tbody><tr v-for="model in filteredModels" :key="`${model.providerId}:${model.model}`"><td><b>{{ model.model }}</b><small>{{ model.providerLabel }}</small></td><td>{{ compact(model.totalTokens) }}</td><td>{{ compact(model.inputTokens) }}</td><td>{{ compact(model.cacheReadTokens) }}</td><td>{{ compact(model.cacheWriteTokens) }}</td><td>{{ compact(model.outputTokens) }}</td><td>{{ formatPercent(model.cacheHitRate) }}</td><td>{{ model.estimatedCostPerMillionTokens == null ? '—' : money(model.estimatedCostPerMillionTokens) }}</td></tr><tr v-if="!filteredModels.length"><td colspan="8" class="empty-cell">No matching models.</td></tr></tbody></table></div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { UsageLimitStaleReason, UsageLimitState, UsageSummary } from '@pkg/agent/usage/providerUsage';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import StudioTopbar from './StudioTopbar.vue';

const hours=ref(168);const search=ref('');const summary=ref<UsageSummary|null>(null);const loading=ref(false);const error=ref('');
const rangeLabel=computed(()=>hours.value===24?'Last 24 hours':`Last ${Math.round(hours.value/24)} days`);
const cacheHit=computed(()=>{const total=(summary.value?.totals.inputTokens||0)+(summary.value?.totals.cacheReadTokens||0);return total?(summary.value?.totals.cacheReadTokens||0)/total:0});
type LimitRow={key:string;provider:string;label:string;state:UsageLimitState;staleReason:UsageLimitStaleReason|null;usedPercent:number;resetsAt:string|null;capturedAt:string|null};
// Every provider with a quota source gets a card: live windows, stale windows (never shown as live), or "Not reported".
const limitRows=computed<LimitRow[]>(()=>summary.value?Object.entries(summary.value.limits).flatMap(([id,report]):LimitRow[]=>{if(!report)return[];const provider=summary.value?.providers.find(p=>p.id===id)?.label||id;if(report.state==='not_reported'||!report.windows.length)return[{key:`${id}:not-reported`,provider,label:'Quota',state:'not_reported',staleReason:null,usedPercent:0,resetsAt:null,capturedAt:null}];return report.windows.map(window=>({key:`${id}:${window.id}`,provider,label:window.label,state:window.state,staleReason:window.staleReason,usedPercent:window.usedPercent,resetsAt:window.resetsAt,capturedAt:window.capturedAt}))}):[]);
const filteredProviders=computed(()=>{const q=search.value.toLowerCase();return(summary.value?.providers||[]).filter(p=>p.records&&(!q||p.label.toLowerCase().includes(q)))});const filteredModels=computed(()=>{const q=search.value.toLowerCase();return(summary.value?.models||[]).filter(m=>!q||m.model.toLowerCase().includes(q)||m.providerLabel.toLowerCase().includes(q))});
const chartProviders=computed(()=>{const ids=new Set((summary.value?.daily||[]).flatMap(d=>d.providers.map(p=>p.id)));return(summary.value?.providers||[]).filter(p=>ids.has(p.id))});const maxDay=computed(()=>Math.max(1,...(summary.value?.daily||[]).map(d=>d.totalTokens)));
async function load(){loading.value=true;error.value='';try{summary.value=await ipcRenderer.invoke('usage:summary',{hours:hours.value})}catch(err){error.value=err instanceof Error?err.message:'Token usage could not be loaded.'}finally{loading.value=false}}
function compact(value:number){return new Intl.NumberFormat(undefined,{notation:'compact',maximumFractionDigits:1}).format(value)}function money(value:number){return new Intl.NumberFormat(undefined,{style:'currency',currency:'USD',maximumFractionDigits:value<10?2:0}).format(value)}function formatPercent(value:number){return `${Math.round(value*100)}%`}function share(value:number){return summary.value?.totals.totalTokens?Math.round(value/summary.value.totals.totalTokens*100):0}function barHeight(value:number){return Math.max(value?2:0,value/maxDay.value*100)}
function dayLabel(date:string){const d=new Date(`${date}T12:00:00`);return d.toLocaleDateString(undefined,{weekday:'short'})}function limitStatusLabel(limit:LimitRow){if(limit.state==='live')return resetLabel(limit.resetsAt||undefined);if(limit.state==='not_reported')return'';const d=limit.capturedAt?new Date(limit.capturedAt):null;return d&&!Number.isNaN(d.getTime())?`Last seen ${d.toLocaleDateString(undefined,{month:'short',day:'numeric'})}, stale`:'Stale'}function staleReasonText(reason:UsageLimitStaleReason|null){return reason?{reset_passed:'Its reset time has passed',captured_over_1h:'Captured more than an hour ago',captured_before_window:'Captured before this window started',captured_in_future:'Capture time is in the future',capture_time_unknown:'Capture time unknown'}[reason]:undefined}function resetLabel(value?:string){if(!value)return'Reset not reported';const d=new Date(value);return Number.isNaN(d.getTime())?'Reset time unavailable':`resets ${d.toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit'})}`}function color(id:string){const colors=['var(--uc-accent)','var(--uc-success)','#7656d8','#c47a00','var(--uc-danger)'];let hash=0;for(const c of id)hash=(hash*31+c.charCodeAt(0))>>>0;return colors[hash%colors.length]}
function csvCell(value:unknown){const text=String(value??'');return`"${text.replace(/"/g,'""')}"`}function exportCsv(){if(!summary.value)return;const rows:(string|number)[][]=[['Providers'],['Provider','Tokens','Input (uncached)','Cache read','Cache write','Output','Estimated cost'],...filteredProviders.value.map(p=>[p.label,p.totalTokens,p.inputTokens,p.cacheReadTokens,p.cacheWriteTokens,p.outputTokens,p.estimatedCostUsd]),[],['Models'],['Model','Provider','Tokens','Input (uncached)','Cache read','Cache write','Output','Cache hit','Estimated cost per 1M'],...filteredModels.value.map(m=>[m.model,m.providerLabel,m.totalTokens,m.inputTokens,m.cacheReadTokens,m.cacheWriteTokens,m.outputTokens,m.cacheHitRate,m.estimatedCostPerMillionTokens??''])];const blob=new Blob([rows.map(r=>r.map(csvCell).join(',')).join('\n')],{type:'text/csv;charset=utf-8'});const url=URL.createObjectURL(blob);const link=document.createElement('a');link.href=url;link.download=`sulla-token-usage-${hours.value}h.csv`;link.click();URL.revokeObjectURL(url)}
watch(hours,load);onMounted(load);
</script>

<style scoped lang="scss">
@import '@pkg/assets/styles/studio-ui.scss';
.range{min-height:32px;padding:0 28px 0 10px;border:1px solid var(--uc-line-strong);border-radius:8px;background:var(--uc-card);color:var(--uc-text)}.limits{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;margin-bottom:16px}.limit{padding:14px 16px}.limit .top{display:flex;justify-content:space-between;gap:10px;margin-bottom:10px}.limit small{color:var(--uc-dim)}.limit>.bar{margin-bottom:7px}.limit.not-live>.bar{opacity:.45}.warning{color:#c47a00!important}.unavailable{font-size:17px!important}.trend{margin-bottom:16px}.legend{display:flex;flex-wrap:wrap;gap:14px;padding:12px 16px 0;color:var(--uc-muted);font-size:11px}.legend span{display:flex;align-items:center;gap:6px}.chart{display:flex;align-items:flex-end;gap:clamp(8px,4vw,48px);height:190px;padding:18px 28px 0}.chart>div{display:flex;flex:1;flex-direction:column-reverse;justify-content:flex-start;height:100%;border-bottom:1px solid var(--uc-line)}.chart i{display:block;min-height:0}.xlab{display:flex;justify-content:space-around;padding:8px 22px 14px;color:var(--uc-dim);font-size:10px}.share{width:110px}.models{margin-top:16px}.empty-cell{padding:30px;text-align:center}.models{overflow:auto}.models table{min-width:700px}@media(max-width:700px){.limits{grid-template-columns:1fr}.chart{gap:5px;padding-inline:12px}}
</style>
