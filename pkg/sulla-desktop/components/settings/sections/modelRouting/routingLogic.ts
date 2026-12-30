// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Pure logic behind Preferences → AI models (approved mockup:
 * Projects/sulla-desktop/mockups/model-routing). No DOM, no IPC: the
 * components render what these functions compute, so every chip, summary
 * and trace on the page comes from one source.
 */

import {
  effectiveEffort, isAutoEntry, isLiveList, isPairBlocked, isUnlisted,
} from '@pkg/agent/languagemodels/modelCatalogRules';
import {
  MODEL_CLASSES, type AgentModelChoice, type ClassModel, type ModelClass, type ModelRoutingState, type RoutingProviderInfo, type RoutingRow,
} from '@pkg/agent/languagemodels/modelRoutingTypes';
import { modelSelectionModeLabel, providerAccessLabel } from '@pkg/shared/providerAccess';

export type RoutingListKey = 'agents' | 'subconscious';

export const CLASS_LABELS: Record<ModelClass, string> = { frontier: 'Frontier', standard: 'Standard', fast: 'Fast', coding: 'Coding', subconscious: 'Subconscious', local: 'Local' };
export const CLASS_DESCRIPTIONS: Record<ModelClass, string> = {
  frontier:     'Hardest reasoning, planning, reviews',
  standard:     'Everyday chat and most workers',
  fast:         'Cheap, light, background work',
  coding:       'Code-writing workers',
  subconscious: 'Memory curators, observers, and background watchers',
  local:        'Stays on this Mac',
};
/** Where an agent that asks for an empty class goes instead. Local never leaves the Mac. */
export const CLASS_FALLBACK: Partial<Record<ModelClass, ModelClass>> = { frontier: 'standard', coding: 'standard', fast: 'standard', subconscious: 'fast', standard: 'frontier' };

// ── Provider and model display ────────────────────────────────────────────

interface ProviderMeta { name: string; letter: string }

/** Display names for the AI Infrastructure catalog (the backend sends ids as names). */
const PROVIDER_META: Record<string, ProviderMeta> = {
  'claude-code':      { name: 'Claude Code', letter: 'C' },
  codex:              { name: 'OpenAI Codex', letter: 'X' },
  anthropic:          { name: 'Anthropic', letter: 'A' },
  openai:             { name: 'OpenAI', letter: 'O' },
  google:             { name: 'Google Gemini', letter: 'G' },
  antigravity:        { name: 'Google Antigravity', letter: 'G' },
  grok:               { name: 'Grok', letter: 'K' },
  deepseek:           { name: 'DeepSeek', letter: 'D' },
  kimi:               { name: 'Kimi', letter: 'K' },
  alibaba:            { name: 'Alibaba Cloud', letter: 'Q' },
  nvidia:             { name: 'NVIDIA', letter: 'N' },
  arcee:              { name: 'Arcee AI', letter: 'R' },
  cerebras:           { name: 'Cerebras', letter: 'C' },
  together:           { name: 'Together AI', letter: 'T' },
  'vertex-ai':        { name: 'Google Vertex AI Express', letter: 'V' },
  opencode:           { name: 'OpenCode', letter: 'O' },
  cursor:             { name: 'Cursor CLI', letter: 'U' },
  enterprise_gateway: { name: 'Praxeic Enterprise Gateway', letter: 'P' },
  custom:             { name: 'OpenAI-compatible endpoint', letter: '·' },
  ollama:             { name: 'Ollama', letter: 'L' },
};

const MODEL_NAMES: Record<string, string> = {
  'claude-fable-5-2': 'Claude Fable 5.2', 'claude-opus-5-6': 'Claude Opus 5.6', 'claude-sonnet-5-6': 'Claude Sonnet 5.6', 'claude-haiku-5-5': 'Claude Haiku 5.5',
  'claude-opus-5-5': 'Claude Opus 5.5', 'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-5': 'Claude Opus 5', 'claude-sonnet-5': 'Claude Sonnet 5',
  'gpt-6.3-astra': 'GPT-6.3 Astra', 'gpt-6.2-sol': 'GPT-6.2 Sol', 'gpt-6.1-terra': 'GPT-6.1 Terra', 'gpt-6-luna': 'GPT-6 Luna',
  'gemini-4-neon': 'Gemini 4 Neon', 'gemini-4-carbon': 'Gemini 4 Carbon', 'gemini-4-hydrogen': 'Gemini 4 Hydrogen', 'gemini-helium': 'Gemini Helium',
  'gpt-5.5': 'GPT-5.5', 'gpt-5.5-pro': 'GPT-5.5 Pro', 'gpt-5.4': 'GPT-5.4', 'gpt-5.3': 'GPT-5.3', 'gpt-5.3-codex': 'GPT-5.3 Codex',
  'gpt-5.1-codex-mini': 'GPT-5.1 Codex mini', 'gpt-5-mini': 'GPT-5 mini', 'gpt-5.6-luna': 'GPT-5.6 Luna', 'gpt-5.6-sol': 'GPT-5.6 Sol',
  'grok-4.6': 'Grok 4.6', 'grok-4.5': 'Grok 4.5', 'grok-4.1-fast': 'Grok 4.1 Fast', 'grok-code-fast-1': 'Grok Code Fast 1', 'grok-composer-2.5-fast': 'Grok Composer 2.5 Fast',
  'deepseek-v4-pro': 'DeepSeek V4 Pro', 'deepseek-v4-flash': 'DeepSeek V4 Flash', 'deepseek-chat': 'DeepSeek Chat', 'deepseek-coder': 'DeepSeek Coder', 'deepseek-reasoner': 'DeepSeek Reasoner',
  'gemini-3-pro': 'Gemini 3 Pro', 'gemini-3-flash': 'Gemini 3 Flash', 'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'kimi-k2.5': 'Kimi K2.5', 'qwen3-max': 'Qwen3 Max', 'qwen3-plus': 'Qwen3 Plus', 'qwen3-turbo': 'Qwen3 Turbo', 'qwen3-coder-plus': 'Qwen3 Coder Plus',
};

export function findProvider(state: Pick<ModelRoutingState, 'providers'>, id: string): RoutingProviderInfo | undefined {
  return state.providers?.find(p => p.id === id);
}

export function providerName(state: Pick<ModelRoutingState, 'providers'> | null | undefined, id: string): string {
  const info = state ? findProvider(state, id) : undefined;
  if (info?.name && info.name !== id) return info.name;
  return PROVIDER_META[id]?.name ?? info?.name ?? id;
}

export function providerLetter(state: Pick<ModelRoutingState, 'providers'>, id: string): string {
  return PROVIDER_META[id]?.letter ?? (providerName(state, id).match(/[A-Za-z0-9]/)?.[0] ?? '·').toUpperCase();
}

export function providerKind(state: Pick<ModelRoutingState, 'providers'>, id: string): string {
  const info = findProvider(state, id);
  if (info?.accessLabel) return info.accessLabel;
  if (info?.accessMethod) return providerAccessLabel(info.accessMethod);
  if (info?.local) return 'On this Mac';
  return 'Connection method unavailable';
}

export function modelName(state: Pick<ModelRoutingState, 'providers'>, provider: string, model: string): string {
  const label = findProvider(state, provider)?.models.find(m => m.id === model)?.label;
  if (label && label !== model) return label;
  return MODEL_NAMES[model] ?? model;
}

export function modelSelectionLabel(state: Pick<ModelRoutingState, 'providers'>, provider: string, model: string): string {
  const info = findProvider(state, provider)?.models.find(candidate => candidate.id === model);
  return modelSelectionModeLabel(info?.selectionMode, model);
}

/** Compact name for one-line summaries: "Claude Opus 5.5" → "Opus 5.5". */
export function shortModelName(name: string): string {
  return name.replace(/^Claude /, '').replace(/^Grok Composer (\S+) Fast$/, 'Composer $1').replace(/^DeepSeek /, '').replace(/^Qwen3 Coder Plus$/, 'Qwen3 Coder');
}

export function formatClock(iso: string | null | undefined): string {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'later';
}

/** "28 min", "1 hr 5 min" until the ISO time; "a moment" once it has passed. */
export function timeLeft(iso: string | null | undefined, now: number): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return 'a while';
  const min = Math.ceil((t - now) / 60_000);
  if (min <= 0) return 'a moment';
  if (min < 60) return `${ min } min`;
  return `${ Math.floor(min / 60) } hr${ min % 60 ? ` ${ min % 60 } min` : '' }`;
}

// ── List editing ──────────────────────────────────────────────────────────

export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from < 0 || to < 0 || from >= items.length || to >= items.length || from === to) return [...items];
  const next = [...items]; const [item] = next.splice(from, 1); next.splice(to, 0, item); return next;
}

export function rowKey(row: Pick<RoutingRow, 'provider' | 'class'>): string { return `${ row.provider }:${ row.class }`; }
export function modelKey(m: ClassModel): string { return `${ m.provider }/${ m.model }`; }

/** Only providers that run on this Mac may use the Local class. */
export function canUseClass(state: Pick<ModelRoutingState, 'providers'>, modelClass: ModelClass, providerId: string): boolean {
  return modelClass !== 'local' || !!findProvider(state, providerId)?.local;
}

/** Classes this provider has at least one model in. */
export function modelsForProvider(state: ModelRoutingState, provider: RoutingProviderInfo): ModelClass[] {
  return MODEL_CLASSES.filter(c => canUseClass(state, c, provider.id) && (state.classes?.[c] ?? []).some(m => m.provider === provider.id));
}

export interface ClassOption { value: ModelClass; label: string; disabled: boolean }

/** The class selector of one list row: classes the provider has models in, plus the row's own class even if it's empty. */
export function classOptions(state: ModelRoutingState, rows: readonly RoutingRow[], row: RoutingRow): ClassOption[] {
  return MODEL_CLASSES.filter(c => canUseClass(state, c, row.provider)).flatMap((c) => {
    const has = (state.classes?.[c] ?? []).some(m => m.provider === row.provider);
    if (!has && c !== row.class) return [];
    const taken = c !== row.class && rows.some(r => r !== row && r.provider === row.provider && r.class === c);
    return [{ value: c, label: `${ CLASS_LABELS[c] }${ has ? '' : ' (no models)' }${ taken ? ' (in list)' : '' }`, disabled: taken }];
  });
}

/** A row resolves to its provider's first model in that class's list (in the order Sulla tries them). */
export function resolvedModel(state: ModelRoutingState, row: Pick<RoutingRow, 'provider' | 'class'>): ClassModel | undefined {
  return orderedClassModels(state, row.class).find(m => m.provider === row.provider);
}

/** First appearance in the Agents list, then every other connected provider, then the rest. */
export function providerOrder(state: ModelRoutingState): string[] {
  return [...new Set([
    ...(state.agentsList ?? []).map(r => r.provider),
    ...(state.providers ?? []).filter(p => p.connected).map(p => p.id),
    ...(state.providers ?? []).map(p => p.id),
  ])];
}

/** Stable sort of class models by provider order (models of the same provider keep their order). */
export function sortByProviderOrder(state: ModelRoutingState, models: readonly ClassModel[]): ClassModel[] {
  const order = providerOrder(state);
  const ix = (id: string) => { const i = order.indexOf(id); return i < 0 ? Number.MAX_SAFE_INTEGER : i; };
  return models.map((m, i) => [m, i] as const).sort((a, b) => ix(a[0].provider) - ix(b[0].provider) || a[1] - b[1]).map(x => x[0]);
}

export function orderedClassModels(state: ModelRoutingState, modelClass: ModelClass): ClassModel[] {
  const list = state.classes?.[modelClass] ?? [];
  return state.followProviderOrder?.[modelClass] ? sortByProviderOrder(state, list) : [...list];
}

/** Class lists re-sorted wherever "Follow provider order" is on, so the saved order is the order Sulla tries. */
export function applyFollowOrder(state: ModelRoutingState): Record<ModelClass, ClassModel[]> {
  const out = {} as Record<ModelClass, ClassModel[]>;
  for (const c of MODEL_CLASSES) out[c] = orderedClassModels(state, c);
  return out;
}

export function sameModels(a: readonly ClassModel[], b: readonly ClassModel[]): boolean {
  return a.length === b.length && a.every((m, i) => modelKey(m) === modelKey(b[i]));
}

/** Provider + class pairs a list can add, grouped by connected provider in provider order. */
export function addRowGroups(state: ModelRoutingState, rows: readonly RoutingRow[]): { provider: RoutingProviderInfo; classes: { value: ModelClass; model?: ClassModel; inList: boolean }[] }[] {
  return providerOrder(state)
    .map(id => findProvider(state, id)!)
    .filter(p => p?.connected)
    .map(p => ({ provider: p, classes: modelsForProvider(state, p).map(c => ({ value: c, model: resolvedModel(state, { provider: p.id, class: c }), inList: rows.some(r => r.provider === p.id && r.class === c) })) }))
    .filter(g => g.classes.length);
}

// ── Availability and status ───────────────────────────────────────────────

export interface Availability { ok: boolean; kind?: 'cool' | 'err' | 'off'; why?: string }

/** Can this provider take a request right now? Cooldown is per provider, so it applies to every row and model of it. */
export function availability(state: Pick<ModelRoutingState, 'providers'>, providerId: string, now = Date.now()): Availability {
  const p = findProvider(state, providerId);
  if (!p || !p.connected || p.status === 'disconnected') return { ok: false, kind: 'off', why: 'Not connected' };
  if (p.status === 'cooling') {
    const until = p.coolingUntil ? Date.parse(p.coolingUntil) : NaN;
    if (Number.isFinite(until) && until <= now) return { ok: true };
    return { ok: false, kind: 'cool', why: `Usage limit until ${ formatClock(p.coolingUntil) }` };
  }
  if (p.status === 'error') return { ok: false, kind: 'err', why: p.lastError || 'Error' };
  if (p.status === 'skipped') return { ok: false, kind: 'off', why: 'Skipped' };
  return { ok: true };
}

export type ChipKind = 'ready' | 'cool' | 'err' | 'off';
export interface Chip { kind: ChipKind; label: string }

export function providerChip(state: Pick<ModelRoutingState, 'providers'>, providerId: string, now = Date.now()): Chip {
  const a = availability(state, providerId, now);
  if (a.ok) return { kind: 'ready', label: 'Ready' };
  if (a.kind === 'cool') return { kind: 'cool', label: `Cooling down until ${ formatClock(findProvider(state, providerId)?.coolingUntil) }` };
  if (a.kind === 'err') return { kind: 'err', label: 'Error' };
  return { kind: 'off', label: a.why ?? 'Skipped' };
}

/** The chip on a list row: Skipped, the provider's state, or "No Fast model" when the row can't resolve. */
export function rowChip(state: ModelRoutingState, row: RoutingRow, now = Date.now()): Chip {
  if (!row.enabled) return { kind: 'off', label: 'Skipped' };
  const chip = providerChip(state, row.provider, now);
  if (chip.kind !== 'ready') return chip;
  if (!resolvedModel(state, row)) return { kind: 'off', label: `No ${ CLASS_LABELS[row.class] } model` };
  return chip;
}

// ── Routing traces ────────────────────────────────────────────────────────

export type StepKind = 'use' | 'off' | 'missing' | 'cool' | 'err';
export interface TraceStep { index: number; row: RoutingRow; model?: ClassModel; kind: StepKind; why: string }
export interface ListTrace { steps: TraceStep[]; chosen?: TraceStep; next?: TraceStep; waits: TraceStep[] }

/**
 * Walk a list top to bottom: skip rows that are off, have no model in their class, or whose provider is
 * cooling down or erroring; use the first ready row. `next` is the row Sulla moves to if the chosen
 * provider hits a limit (other rows of the same provider would be cooling down too).
 */
export function traceRoute(state: ModelRoutingState, list: RoutingListKey, now = Date.now()): ListTrace {
  const rows = (list === 'agents' ? state.agentsList : state.subconsciousList) ?? [];
  const steps: TraceStep[] = []; const waits: TraceStep[] = []; let chosen: TraceStep | undefined; let next: TraceStep | undefined;
  for (const [index, row] of rows.entries()) {
    const model = resolvedModel(state, row); const a = availability(state, row.provider, now);
    if (chosen) {
      if (row.enabled && model && a.ok && row.provider !== chosen.row.provider) { next = { index, row, model, kind: 'use', why: '' }; break; }
      continue;
    }
    if (!row.enabled) { steps.push({ index, row, model, kind: 'off', why: 'Turned off' }); continue; }
    if (!model) { steps.push({ index, row, kind: 'missing', why: `No ${ CLASS_LABELS[row.class] } model` }); continue; }
    if (!a.ok) {
      const step: TraceStep = { index, row, model, kind: a.kind === 'cool' ? 'cool' : a.kind === 'err' ? 'err' : 'off', why: a.why ?? '' };
      steps.push(step); if (step.kind === 'cool') waits.push(step); continue;
    }
    chosen = { index, row, model, kind: 'use', why: '' }; steps.push(chosen);
  }
  return { steps, chosen, next, waits };
}

export interface ClassStep { model: ClassModel; kind: 'use' | 'cool' | 'err' | 'off'; why: string; modelClass?: ModelClass }
export interface ClassTrace { steps: ClassStep[]; chosen?: ClassModel; next?: ClassModel; waits: ClassModel[]; via?: ModelClass; empty: ModelClass[] }

function candidateIssue(
  state: ModelRoutingState,
  m: ClassModel,
  now: number,
): { kind: 'cool' | 'err' | 'off'; why: string } | null {
  const a = availability(state, m.provider, now);
  if (!a.ok) return { kind: a.kind ?? 'off', why: a.why ?? '' };
  const provider = findProvider(state, m.provider);
  const models = provider?.models ?? [];
  if (isPairBlocked(state.neverUse ?? [], m.provider, m.model, effectiveEffort(m, models))) {
    return { kind: 'off', why: 'On your never-use list' };
  }
  if (
    provider &&
    !(m.provider === 'antigravity' && models.some(x => x.id === m.model)) &&
    isLiveList(models.filter(x => !isAutoEntry(m.provider, x.id))) &&
    isUnlisted(m, models)
  ) {
    return { kind: 'off', why: 'Not offered by this account' };
  }
  return null;
}

/**
 * Walk a role's model list top to bottom, skipping unavailable, never-use, and unlisted entries.
 * Empty roles or roles with zero runnable candidates (and none cooling down to wait on) fall back
 * along CLASS_FALLBACK without looping, preserving skipped steps from earlier roles.
 */
export function traceClass(state: ModelRoutingState, modelClass: ModelClass, now = Date.now(), seen: ModelClass[] = []): ClassTrace {
  const list = orderedClassModels(state, modelClass);
  const nextSeen = [...seen, modelClass];
  if (!list.length) {
    const fb = CLASS_FALLBACK[modelClass];
    if (!fb || nextSeen.includes(fb)) return { steps: [], waits: [], empty: [modelClass] };
    const r = traceClass(state, fb, now, nextSeen);
    return { ...r, via: r.via ?? (r.chosen || r.waits.length ? fb : undefined), empty: [modelClass, ...r.empty] };
  }
  const steps: ClassStep[] = []; const waits: ClassModel[] = []; let chosen: ClassModel | undefined; let next: ClassModel | undefined;
  for (const m of list) {
    const issue = candidateIssue(state, m, now);
    if (chosen) { if (!issue && m.provider !== chosen.provider) { next = m; break; } continue; }
    if (issue) {
      steps.push({ model: m, kind: issue.kind, why: issue.why, modelClass });
      if (issue.kind === 'cool') waits.push(m);
      continue;
    }
    steps.push({ model: m, kind: 'use', why: '', modelClass }); chosen = m;
  }
  if (!chosen && !waits.length) {
    const fb = CLASS_FALLBACK[modelClass];
    if (fb && !nextSeen.includes(fb)) {
      const r = traceClass(state, fb, now, nextSeen);
      return {
        steps:  [...steps, ...r.steps],
        chosen: r.chosen,
        next:   r.next,
        waits:  r.waits,
        via:    r.via ?? (r.chosen || r.waits.length ? fb : undefined),
        empty:  r.empty,
      };
    }
  }
  return { steps, chosen, next, waits, empty: [] };
}

/** Fallback chain for a class: ['coding', 'standard', 'frontier'] — stops before repeating. */
export function fallbackChain(modelClass: ModelClass): ModelClass[] {
  const chain: ModelClass[] = [modelClass];
  for (let c = CLASS_FALLBACK[modelClass]; c && !chain.includes(c); c = CLASS_FALLBACK[c]) chain.push(c);
  return chain;
}

function fallbackReason(start: ModelClass, t: ClassTrace, compact = false): string {
  if (!t.via) return '';
  const from = CLASS_LABELS[start];
  const to = CLASS_LABELS[t.via];
  if (t.empty.includes(start)) return compact ? `${ from } is empty, so ${ to }` : `${ from } is empty, so it uses ${ to }`;
  return compact ? `nothing in ${ from } can run, so ${ to }` : `nothing in ${ from } can run, so it uses ${ to }`;
}

// ── Agent model choice ────────────────────────────────────────────────────

/** Short label for an agent's Model setting: "Standard (default)", "Class: Coding" or "Claude Code · claude-opus-5-5". */
export function choiceLabel(choice: AgentModelChoice | null | undefined, state?: Pick<ModelRoutingState, 'providers'> | null): string {
  if (!choice || choice.mode === 'list') return 'Standard (default)';
  if (choice.mode === 'class') return `Class: ${ CLASS_LABELS[choice.class] ?? choice.class }`;
  return `${ providerName(state, choice.provider) } · ${ choice.model }`;
}

export interface ChoiceResolution {
  model?: string;
  provider?: string;
  /** Availability of the selected route, separate from the warning copy (a healthy pin still warns about no fallback). */
  availability: 'ready' | 'waiting' | 'unavailable';
  text: string;
  warn?: boolean;
}

/** What an agent's Model setting resolves to right now ("Right now: <model> through …"). */
export function resolveChoice(state: ModelRoutingState, choice: AgentModelChoice, now = Date.now()): ChoiceResolution {
  if (choice.mode === 'pin') {
    const name = providerName(state, choice.provider); const p = findProvider(state, choice.provider);
    if (!p?.connected) return { model: choice.model, provider: choice.provider, availability: 'unavailable', text: `${ name } isn’t connected. A pinned agent doesn’t fall back, so it can’t run.`, warn: true };
    const a = availability(state, choice.provider, now);
    if (a.kind === 'cool') return { model: choice.model, provider: choice.provider, availability: 'waiting', text: `${ name } is cooling down until ${ formatClock(p.coolingUntil) }. A pinned agent doesn’t fall back, so this agent waits until then.`, warn: true };
    if (!a.ok) return { model: choice.model, provider: choice.provider, availability: 'unavailable', text: `${ name }: ${ a.why ?? 'Unavailable' }. A pinned agent doesn’t fall back.`, warn: true };
    return { model: choice.model, provider: choice.provider, availability: 'ready', text: `A pinned agent doesn’t fall back. If ${ name } hits its limit, this agent waits until it resets.`, warn: true };
  }
  const startClass: ModelClass = choice.mode === 'list' ? 'standard' : choice.class;
  const t = traceClass(state, startClass, now);
  if (t.chosen) return { model: t.chosen.model, provider: t.chosen.provider, availability: 'ready', text: `through ${ providerName(state, t.chosen.provider) }${ t.via ? ` (${ fallbackReason(startClass, t) })` : '' }` };
  if (t.waits.length) return { availability: 'waiting', text: `waiting for ${ providerName(state, t.waits[0].provider) } at ${ formatClock(findProvider(state, t.waits[0].provider)?.coolingUntil) }`, warn: true };
  return { availability: 'unavailable', text: `no model in ${ CLASS_LABELS[startClass] } can run`, warn: true };
}

// ── Reset links ───────────────────────────────────────────────────────────

export function sameRows(a: readonly RoutingRow[], b: readonly RoutingRow[]): boolean {
  return a.length === b.length && a.every((r, i) => r.provider === b[i].provider && r.class === b[i].class && r.enabled === b[i].enabled);
}

/** True when a list already equals what its Reset link restores (the link is disabled then). */
export function listIsRecommended(state: ModelRoutingState, list: RoutingListKey): boolean {
  if (!state.recommended) return false;
  return list === 'agents'
    ? sameRows(state.agentsList ?? [], state.recommended.agentsList ?? [])
    : sameRows(state.subconsciousList ?? [], state.recommended.subconsciousList ?? []);
}

// ── Defaults (new chats, heartbeat) ───────────────────────────────────────

export interface DefaultResolution {
  /** Who runs it: the chosen agent, or the row's shipped default agent for a model default. */
  agent:  string;
  /** "Standard (default)", "Class: Coding", "its pinned model" or "a pinned model". */
  uses:   string;
  /** Short model name in bold, when something can run. */
  model?: string;
  /** Provider or availability details shown after the model. */
  text:   string;
  warn:   boolean;
}

export interface DefaultResolutionOptions {
  /** How a disconnected pinned provider should be described in this defaults row. */
  disconnectedPinBehavior?: 'warn' | 'skip';
}

/**
 * The live "→ Account Manager · Standard (default) · Opus 5.5 · Claude Code" line under a
 * Defaults row, from the same routing state and router rules as the rest of the page.
 */
export function defaultResolution(
  state: ModelRoutingState,
  agent: string,
  choice: AgentModelChoice,
  ownChoice: boolean,
  now = Date.now(),
  options: DefaultResolutionOptions = {},
): DefaultResolution {
  if (choice.mode === 'pin') {
    const uses = ownChoice ? 'its pinned model' : 'a pinned model';
    const name = providerName(state, choice.provider); const p = findProvider(state, choice.provider);
    if (!p || p.status === 'disconnected') {
      if (options.disconnectedPinBehavior === 'skip') return { agent, uses, text: `Skips wakes until ${ name } is signed in`, warn: false };
      return { agent, uses, text: `${ name } isn’t connected`, warn: true };
    }
    if (!p.connected) {
      // The provider service represents a timed-out status probe as an error,
      // not a confirmed sign-out. Runtime routing still uses its last-known-good
      // auth state in that case, so don't claim that Heartbeat will skip.
      if (options.disconnectedPinBehavior === 'skip' && p.status === 'error') {
        return { agent, uses, text: `${ name } connection status is unknown; wakes will still try it`, warn: false };
      }
      return { agent, uses, text: `${ name } isn’t connected`, warn: true };
    }
    const a = availability(state, choice.provider, now);
    if (a.kind === 'cool') return { agent, uses, text: `waits for ${ name } until ${ formatClock(p.coolingUntil) } (no fallback)`, warn: true };
    if (!a.ok) return { agent, uses, text: `${ name }: ${ a.why ?? 'Error' } (no fallback)`, warn: true };
    return { agent, uses, model: shortModelName(modelName(state, choice.provider, choice.model)), text: `${ name } (no fallback)`, warn: false };
  }
  const startClass: ModelClass = choice.mode === 'list' ? 'standard' : choice.class;
  const uses = choice.mode === 'list' ? 'Standard (default)' : `Class: ${ CLASS_LABELS[choice.class] }`;
  const t = traceClass(state, startClass, now);
  if (t.chosen) {
    const via = t.via ? ` (${ fallbackReason(startClass, t, true) })` : '';
    return { agent, uses, model: shortModelName(modelName(state, t.chosen.provider, t.chosen.model)), text: `${ providerName(state, t.chosen.provider) }${ via }`, warn: false };
  }
  if (t.waits.length) return { agent, uses, text: `waits for ${ providerName(state, t.waits[0].provider) } until ${ formatClock(findProvider(state, t.waits[0].provider)?.coolingUntil) }`, warn: true };
  return { agent, uses, text: 'nothing can run right now', warn: true };
}
