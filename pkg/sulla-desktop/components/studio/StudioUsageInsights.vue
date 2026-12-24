<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="insights" aria-labelledby="where-tokens-went">
    <div class="card">
      <div class="sec-title">
        <h2 id="where-tokens-went">Where tokens went</h2>
        <small>Today vs yesterday · Pacific time<template v-if="insights"> · updated {{ timeLabel(insights.generatedAt) }}</template></small>
      </div>
      <div v-if="error" class="banner error inner"><div>{{ error }}</div><button class="btn sm" type="button" @click="$emit('retry')">Try again</button></div>
      <div v-else-if="!insights" class="empty">Loading where tokens went…</div>
      <template v-else>
        <div class="headline"><ul><li v-for="(line, index) in insights.headlines" :key="index">{{ line }}</li></ul></div>
        <div v-if="horizonNote" class="horizon">{{ horizonNote }}</div>
        <div class="stats inner">
          <div class="card stat"><div class="lbl">Tokens today</div><b>{{ compact(today.totals.totalTokens) }}</b><small><span :class="['delta', tokenDelta.dir]">{{ tokenDelta.text }}</span> vs {{ compact(yesterday.totals.totalTokens) }} yesterday</small></div>
          <div class="card stat"><div class="lbl">Turns today</div><b>{{ count(today.turns) }}</b><small>vs {{ count(yesterday.turns) }} yesterday</small></div>
          <div class="card stat"><div class="lbl">Empty turns</div><b>{{ percent(today.emptyTurnShare) }}</b><small>{{ count(today.emptyTurns) }} of {{ count(today.turns) }} · no tool call, empty/[SILENT]</small></div>
          <div class="card stat"><div class="lbl">Alarms</div><b>{{ insights.incidents.length }}</b><small>last 7 days</small></div>
        </div>
      </template>
    </div>

    <template v-if="insights">
      <div class="two">
        <div class="card"><div class="sec-title"><h2>Top agents today</h2><small>by tokens</small></div>
          <table><thead><tr><th>Agent / chat</th><th class="right">Tokens</th><th class="right">Turns</th><th class="right hide-sm">Empty</th></tr></thead><tbody>
            <tr v-for="agent in today.topAgents" :key="agent.key"><td><div class="ellip" :title="agent.label"><b>{{ agent.label }}</b></div><small>{{ agentDetail(agent) }}</small></td><td class="right">{{ compact(agent.totalTokens) }}</td><td class="right">{{ count(agent.turns) }}</td><td class="right hide-sm"><span :class="['st', emptyTone(agent.emptyTurnShare, agent.turns)]"><i />{{ agent.turns ? percent(agent.emptyTurnShare) : '—' }}</span></td></tr>
            <tr v-if="!today.topAgents.length"><td colspan="4" class="empty-cell">No tokens recorded today.</td></tr>
          </tbody></table></div>

        <div class="card"><div class="sec-title"><h2>What woke agents today</h2><small>turns by wake reason</small></div>
          <table class="wake"><thead><tr><th>Wake reason</th><th class="hide-sm">Share of turns</th><th class="right">Turns</th><th class="right">Empty</th><th class="right">Tokens</th></tr></thead><tbody>
            <tr v-for="reason in wakeRows" :key="reason.wakeReason"><td><b>{{ reason.label }}</b></td><td class="hide-sm"><div class="bar"><i :class="{ warn: reason.emptyTurnShare > 0.5 && reason.turns > 0 }" :style="{ width: `${Math.round(reason.turnShare * 100)}%` }" /></div></td><td class="right">{{ count(reason.turns) }}</td><td class="right">{{ reason.turns ? percent(reason.emptyTurnShare) : '—' }}</td><td class="right">{{ compact(reason.tokens) }}</td></tr>
          </tbody></table></div>
      </div>

      <div class="two">
        <div class="card"><div class="sec-title"><h2>Quota used</h2><small>per provider</small></div>
          <div v-if="insights.quotas.length" class="quota">
            <div v-for="quota in insights.quotas" :key="quota.key">
              <div class="top"><b>{{ quota.providerLabel }} · {{ quota.windowLabel }}</b><span v-if="quota.state === 'not_reported'" class="tag">not reported</span><span v-else :class="['st', quota.state === 'live' ? 'ok' : 'warn']"><i />{{ quota.state }}</span></div>
              <div class="bar"><i :class="{ warn: (quota.usedPercent ?? 0) > 75 }" :style="{ width: `${quota.usedPercent ?? 0}%` }" /></div>
              <small :title="staleReasonText(quota.staleReason)">{{ quotaDetail(quota) }}</small>
            </div>
          </div>
          <div v-else class="empty-cell">No provider reports a quota.</div>
        </div>

        <div class="card"><div class="sec-title"><h2>Runaway alarms</h2><small>last 7 days</small></div>
          <div v-for="incident in insights.incidents" :key="incident.id" class="inc"><span :class="['st', incident.parked ? 'bad' : 'warn']"><i /></span><div><b>{{ incident.label }} {{ incident.parked ? 'paused' : 'flagged' }}</b><small>{{ incidentDetail(incident) }}</small></div></div>
          <div v-if="!insights.incidents.length" class="empty-cell">No runaway alarms.</div>
        </div>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { AgentInsight, ProviderQuotaInsight, RunawayIncidentInsight, TokenInsights } from '@pkg/agent/usage/providerUsage';

const props = defineProps<{ insights: TokenInsights | null; error?: string }>();
defineEmits<{ retry: [] }>();

const zeroPeriod = { totals: { totalTokens: 0 }, turns: 0, emptyTurns: 0, emptyTurnShare: 0, topAgents: [], wakeReasons: [] };
const today = computed(() => props.insights?.today ?? zeroPeriod as unknown as TokenInsights['today']);
const yesterday = computed(() => props.insights?.yesterday ?? zeroPeriod as unknown as TokenInsights['yesterday']);
const wakeRows = computed(() => [...today.value.wakeReasons].sort((a, b) => b.turns - a.turns || b.tokens - a.tokens));
const tokenDelta = computed(() => {
  const now = today.value.totals.totalTokens; const before = yesterday.value.totals.totalTokens;
  if (!before) return { text: now ? 'new' : '±0%', dir: now ? 'up' : '' };
  const change = (now - before) / before;
  return { text: `${change >= 0 ? '+' : '−'}${Math.round(Math.abs(change) * 100)}%`, dir: change > 0 ? 'up' : change < 0 ? 'down' : '' };
});
const horizonNote = computed(() => {
  const h = props.insights?.horizon; if (!h) return '';
  if (!h.ledgerSince) return 'No usage history is stored yet.';
  const parts = [`Usage history starts ${dateLabel(h.ledgerSince)}`];
  parts.push(h.turnFactsSince ? `wake reasons and empty turns from ${dateLabel(h.turnFactsSince)}` : 'no usage is linked to wake reasons yet');
  return `${parts.join('; ')}.${h.windowIncomplete ? ' Longer ranges only show what was retained.' : ''}`;
});

const wakeWords: Record<string, string> = { human_message: 'human message', heartbeat: 'heartbeat', peer_message: 'peer message', orchestrator_message: 'orchestrator message', wait_complete: 'wait complete', child_result: 'child result', reminder: 'reminder', other: 'other' };
function agentDetail(agent: AgentInsight) { const parts = [agent.providerLabel]; if (agent.kind === 'chat') parts.push('top-level chat'); if (agent.topWakeReason) parts.push(`woken by ${wakeWords[agent.topWakeReason] ?? agent.topWakeReason}`); return parts.join(' · ') }
function emptyTone(share: number, turns: number) { if (!turns) return ''; return share >= 0.5 ? 'bad' : share >= 0.2 ? 'warn' : 'ok' }
function quotaDetail(quota: ProviderQuotaInsight) {
  if (quota.state === 'not_reported') return 'This provider hasn’t reported a quota.';
  const used = quota.usedPercent == null ? 'Usage unknown' : `${Math.round(quota.usedPercent)}% used`;
  if (quota.state === 'stale') return `${used} when last seen${quota.capturedAt ? ` ${dateLabel(quota.capturedAt)}` : ''} · may be out of date`;
  return `${used} · ${quota.resetsAt ? `resets ${new Date(quota.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : 'reset not reported'}`;
}
const staleReasonWords: Record<string, string> = { reset_passed: 'Its reset time has passed', captured_over_1h: 'Captured more than an hour ago', captured_before_window: 'Captured before this window started', captured_in_future: 'Capture time is in the future', capture_time_unknown: 'Capture time unknown' };
function staleReasonText(reason: ProviderQuotaInsight['staleReason']) { return reason ? staleReasonWords[reason] ?? reason : undefined }
function incidentDetail(incident: RunawayIncidentInsight) {
  const parts: string[] = [];
  if (incident.emptyTurns != null) parts.push(`${count(incident.emptyTurns)} empty turns`);
  else if (incident.turns != null) parts.push(`${count(incident.turns)} turns`);
  if (incident.wakeReason) parts.push(`woken by ${wakeWords[incident.wakeReason] ?? incident.wakeReason}`);
  if (incident.tokens != null) parts.push(`${compact(incident.tokens)} tokens`);
  if (incident.firedAt) parts.push(new Date(incident.firedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  return parts.join(' · ');
}
function compact(value: number) { return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(value || 0) }
function count(value: number) { return new Intl.NumberFormat().format(value || 0) }
function percent(value: number) { return `${Math.round((value || 0) * 100)}%` }
function dateLabel(value: string) { return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }
function timeLabel(value: string) { return new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) }
</script>

<style scoped lang="scss">
@import '@pkg/assets/styles/studio-ui.scss';
.insights{margin-bottom:16px}.insights>.two:first-of-type{margin-top:16px}
.inner{margin:14px 16px}.stats.inner{margin-bottom:14px}
.headline{padding:14px 16px;border-bottom:1px solid var(--uc-line)}.headline ul{margin:0;padding-left:18px;color:var(--uc-text);font-size:13.5px;line-height:1.6}
.horizon{padding:8px 16px;border-bottom:1px solid var(--uc-line);color:var(--uc-dim);font-size:12px}
.delta.up{color:var(--uc-danger)}.delta.down{color:var(--uc-success)}
.right{font-variant-numeric:tabular-nums}.wake td:nth-child(2){width:34%}
.ellip{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.quota{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px;padding:14px 16px}.quota>div{min-width:0}.quota .top{display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px;margin-bottom:8px}.quota small{color:var(--uc-dim)}.quota .bar{margin-bottom:7px}
.inc{align-items:flex-start}.inc:last-child{border-bottom:0}
.empty{padding:30px 20px}.empty-cell{padding:30px;color:var(--uc-muted);text-align:center}
@media(max-width:700px){.quota{grid-template-columns:1fr}th,td{padding:8px 10px}.hide-sm{display:none}.ellip{max-width:150px}.stat b{font-size:20px}.inner{margin:12px}}
</style>
