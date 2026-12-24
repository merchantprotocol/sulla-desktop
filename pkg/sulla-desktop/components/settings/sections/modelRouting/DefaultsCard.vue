<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
/**
 * Defaults: who answers a new chat when no agent is picked, and who runs the heartbeat. Both rows
 * choose the same enabled-agent or model shape; a model choice runs that row's shipped default agent.
 * The line under each row shows what it resolves to right now, from the same routing state as the rest
 * of the page. Approved mockup: Projects/sulla-desktop/mockups/model-routing.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

import RoutingIcon from './RoutingIcon.vue';
import { CLASS_LABELS, defaultResolution, modelName, providerName, providerOrder, type DefaultResolution } from './routingLogic';
import {
  MODEL_DEFAULTS_IPC, sameModelDefaults, type DefaultAgentOption, type ModelDefaultChoice, type ModelDefaultKey, type ModelDefaultValue, type ModelDefaultsState,
} from '@pkg/agent/languagemodels/modelDefaultsTypes';
import { MODEL_CLASSES, type AgentModelChoice, type ModelClass, type ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{ state: ModelRoutingState; now: number }>();
const emit = defineEmits<{
  (e: 'saved'): void;
  (e: 'error', message: string): void;
  (e: 'toast', message: string): void;
}>();

const ROWS: { key: ModelDefaultKey; title: string; icon: string; help: string; defaultAgentId: string }[] = [
  { key: 'chat', title: 'New chats', icon: 'chat', help: 'Used when a chat has no selection.', defaultAgentId: 'sulla' },
  { key: 'heartbeat', title: 'Heartbeat', icon: 'heart', help: 'Scheduled check-ins.', defaultAgentId: 'heartbeat' },
];

const ds = ref<ModelDefaultsState | null>(null);
const root = ref<HTMLElement | null>(null);
const pop = ref<HTMLElement | null>(null);
const openKey = ref<ModelDefaultKey | null>(null);
type AgentDefaultChoice = Extract<ModelDefaultChoice, { kind: 'agent' }>;
type ModelDefaultChoiceOption = Extract<ModelDefaultChoice, { kind: 'model' }>;
const lastKindChoice = ref<Record<ModelDefaultKey, { agent?: AgentDefaultChoice; model?: ModelDefaultChoiceOption }>>({ chat: {}, heartbeat: {} });
let snapshot = '';
let saving = 0;

const agents = computed<DefaultAgentOption[]>(() => ds.value?.agents ?? []);
const atDefault = computed(() => !!ds.value && sameModelDefaults(ds.value.defaults, ds.value.recommended));
const heartbeatLastSkipText = computed(() => {
  const skip = ds.value?.heartbeatLastSkip;
  if (!skip) return '';
  if (skip.reason.startsWith('picked_model_unavailable:')) {
    const providerId = (skip.providerId ?? skip.reason.slice('picked_model_unavailable:'.length)).trim();
    if (!providerId) return 'Last wake skipped: the selected model was unavailable.';
    const provider = props.state.providers.find(row => row.id === providerId);
    const state = provider?.status === 'disconnected' ? 'signed out' : 'unavailable';
    return `Last wake skipped: ${ providerName(props.state, providerId) } ${ state }.`;
  }
  if (skip.reason.startsWith('picked_agent_unavailable:')) {
    return `Last wake skipped: ${ skip.reason.slice('picked_agent_unavailable:'.length) } unavailable.`;
  }
  if (skip.reason === 'heartbeat_default_unavailable') return 'Last wake skipped: Heartbeat defaults were unavailable.';
  return `Last wake skipped: ${ skip.reason }`;
});
function rowFor(key: ModelDefaultKey) { return ROWS.find(row => row.key === key)!; }
function pinProviderIds(key?: ModelDefaultKey): string[] {
  const ids = providerOrder(props.state).filter(id => props.state.providers.find(provider => provider.id === id)?.connected);
  const choice = key ? current(key) as ModelDefaultChoice : undefined;
  const selectedProvider = choice?.kind === 'model' && choice.choice.mode === 'pin' ? choice.choice.provider : undefined;
  if (selectedProvider && !ids.includes(selectedProvider)) ids.push(selectedProvider);
  return ids;
}

function clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }
function initials(name: string) { return name.split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase(); }
function agentFor(id: string) { return agents.value.find(a => a.slug === id); }
function current(key: ModelDefaultKey): ModelDefaultValue { return ds.value!.defaults[key]; }
function currentKind(key: ModelDefaultKey): 'agent' | 'model' { return (current(key) as ModelDefaultChoice).kind; }
function choiceOf(key: ModelDefaultKey): AgentModelChoice {
  const value = current(key) as ModelDefaultChoice;
  if (value.kind !== 'model') return { mode: 'list' };
  return value.choice;
}
function agentIdOf(key: ModelDefaultKey): string {
  const value = current(key) as ModelDefaultChoice;
  return value.kind === 'agent' ? value.agentId : rowFor(key).defaultAgentId;
}
/** A saved agent that is now off or deleted: the row's shipped default agent stands in. */
function missingAgent(key: ModelDefaultKey): string | null {
  const value = current(key) as ModelDefaultChoice;
  return value.kind === 'agent' && !agentFor(value.agentId) ? value.agentId : null;
}
function shownAgent(key: ModelDefaultKey): DefaultAgentOption | undefined {
  const row = rowFor(key);
  if (key === 'heartbeat' && missingAgent(key)) return undefined;
  return agentFor(agentIdOf(key)) ?? agentFor(row.defaultAgentId);
}

function rememberChoice(key: ModelDefaultKey, value: ModelDefaultValue) {
  const currentChoices = lastKindChoice.value[key];
  lastKindChoice.value[key] = value.kind === 'agent'
    ? { ...currentChoices, agent: clone(value) }
    : { ...currentChoices, model: clone(value) };
}

function rememberDefaults(defaults: ModelDefaultsState['defaults']) {
  for (const key of ['chat', 'heartbeat'] as const) rememberChoice(key, defaults[key]);
}

function adopt(next: ModelDefaultsState) { ds.value = next; snapshot = JSON.stringify(next); rememberDefaults(next.defaults); }

async function load() {
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.get);
    adopt(next);
  } catch {
    ds.value = null; // An older backend without Defaults: the card stays hidden.
  }
}

/** Changes show at once; the main process validates them, and a rejected save puts the last saved value back. */
async function save(key: ModelDefaultKey, value: ModelDefaultValue) {
  if (!ds.value) return;
  const previous = clone(current(key));
  rememberChoice(key, value);
  ds.value.defaults[key] = clone(value as ModelDefaultChoice);
  const ticket = ++saving;
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.set, { [key]: clone(value) });
    if (ticket === saving) adopt(next); else snapshot = JSON.stringify(next);
    emit('saved');
  } catch (e) {
    if (ticket === saving) {
      ds.value = JSON.parse(snapshot);
      rememberChoice(key, previous);
    }
    emit('error', e instanceof Error ? e.message : String(e));
  }
}

function setKind(key: ModelDefaultKey, kind: 'agent' | 'model') {
  if (!ds.value || currentKind(key) === kind) return;
  closeMenu();
  rememberChoice(key, current(key));
  const remembered = lastKindChoice.value[key][kind];
  const next = remembered ?? (kind === 'agent'
    ? { kind, agentId: rowFor(key).defaultAgentId }
    : { kind, choice: { mode: 'list' } });
  void save(key, next);
}
function onSegKey(e: KeyboardEvent, key: ModelDefaultKey) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const kind = currentKind(key) === 'agent' ? 'model' : 'agent';
  setKind(key, kind);
  void nextTick(() => root.value?.querySelector<HTMLElement>(`[data-def="${ key }"] [data-kind="${ kind }"]`)?.focus());
}

function choiceValue(choice: AgentModelChoice) { return choice.mode === 'class' ? `class:${ choice.class }` : choice.mode; }
function setChoice(key: ModelDefaultKey, raw: string) {
  let choice: AgentModelChoice;
  if (raw === 'list') choice = { mode: 'list' };
  else if (raw.startsWith('class:')) choice = { mode: 'class', class: raw.slice(6) as ModelClass };
  else {
    const prev = choiceOf(key);
    const providers = pinProviderIds(key);
    const connectedProviders = pinProviderIds();
    const provider = prev.mode === 'pin' && providers.includes(prev.provider) ? prev.provider : connectedProviders[0];
    if (!provider) return;
    choice = { mode: 'pin', provider, model: prev.mode === 'pin' && prev.provider === provider ? prev.model : firstModel(provider) };
  }
  void save(key, { kind: 'model', choice });
}
function pinModels(provider: string, selected?: string) {
  const list = (props.state.providers.find(p => p.id === provider)?.models ?? []).map(m => ({ id: m.id, label: modelName(props.state, provider, m.id) }));
  if (selected && !list.some(m => m.id === selected)) list.unshift({ id: selected, label: modelName(props.state, provider, selected) });
  return list;
}
function firstModel(provider: string) { return pinModels(provider)[0]?.id ?? ''; }
function setPin(key: ModelDefaultKey, field: 'provider' | 'model', value: string) {
  const choice = choiceOf(key);
  if (choice.mode !== 'pin') return;
  const nextChoice = field === 'provider'
    ? { mode: 'pin' as const, provider: value, model: firstModel(value) }
    : { mode: 'pin' as const, provider: choice.provider, model: value };
  void save(key, { kind: 'model', choice: nextChoice });
}

function resolution(key: ModelDefaultKey): DefaultResolution {
  const value = current(key) as ModelDefaultChoice;
  const row = rowFor(key);
  const agent = shownAgent(key);
  if (key === 'heartbeat' && missingAgent(key)) {
    return { agent: agentIdOf(key), uses: 'Selected agent', text: 'unavailable; wakes are skipped', warn: false };
  }
  const ownsModel = value.kind === 'agent' && agent?.hasModelChoice === true;
  const modelChoice = value.kind === 'model'
    ? value.choice
    : ownsModel ? agent!.modelChoice : value.modelChoice ?? { mode: 'list' as const };
  return defaultResolution(
    props.state,
    agent?.name ?? row.defaultAgentId,
    modelChoice,
    ownsModel,
    props.now,
    { disconnectedPinBehavior: row.key === 'heartbeat' ? 'skip' : 'warn' },
  );
}

async function reset() {
  if (!ds.value) return;
  closeMenu();
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.reset);
    saving++;
    lastKindChoice.value = { chat: {}, heartbeat: {} };
    adopt(next);
    emit('saved');
    emit('toast', 'Defaults restored.');
  } catch (e) {
    emit('error', e instanceof Error ? e.message : String(e));
  }
}

// ── Agent dropdown: a listbox, so each agent can show its one-line "when to call" ──
const menuAgents = computed(() => {
  const firstSlug = openKey.value === 'heartbeat' ? 'heartbeat' : 'sulla';
  return {
    first: agents.value.filter(a => a.slug === firstSlug),
    rest: agents.value.filter(a => a.slug !== firstSlug),
  };
});
function trigger(key: ModelDefaultKey) { return root.value?.querySelector<HTMLElement>(`.mr-dd[data-def="${ key }"]`) ?? null; }
function place() {
  const key = openKey.value; const btn = key ? trigger(key) : null;
  if (!pop.value || !btn || !root.value) return;
  const r = btn.getBoundingClientRect(); const rr = root.value.getBoundingClientRect(); const w = pop.value.offsetWidth;
  const below = window.innerHeight - r.bottom - 16; const above = r.top - 16; const up = below < 280 && above > below;
  pop.value.style.maxHeight = `${ Math.max(160, Math.min(420, up ? above : below)) }px`;
  pop.value.style.left = `${ Math.max(12, Math.min(r.right - w, window.innerWidth - w - 12)) - rr.left }px`;
  pop.value.style.top = `${ up ? r.top - rr.top - 6 - pop.value.offsetHeight : r.bottom - rr.top + 6 }px`;
}
function onOutside(e: PointerEvent) {
  const t = e.target as Node;
  if (!pop.value?.contains(t) && !(openKey.value && trigger(openKey.value)?.contains(t))) closeMenu();
}
async function openMenu(key: ModelDefaultKey) {
  if (openKey.value === key) return closeMenu(true);
  closeMenu();
  openKey.value = key;
  await nextTick();
  place();
  (pop.value?.querySelector<HTMLElement>('[aria-selected="true"]') ?? pop.value?.querySelector<HTMLElement>('.mr-ddi'))?.focus({ preventScroll: true });
  document.addEventListener('pointerdown', onOutside, true);
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
}
function closeMenu(refocus = false) {
  const key = openKey.value;
  if (!key) return;
  openKey.value = null;
  document.removeEventListener('pointerdown', onOutside, true);
  window.removeEventListener('resize', place);
  window.removeEventListener('scroll', place, true);
  if (refocus) trigger(key)?.focus({ preventScroll: true });
}
function pick(slug: string) {
  const key = openKey.value; if (!key) return;
  closeMenu(true);
  if (currentKind(key) !== 'agent' || agentIdOf(key) !== slug || missingAgent(key)) void save(key, { kind: 'agent', agentId: slug });
}
function onMenuKey(e: KeyboardEvent) {
  const items = [...(pop.value?.querySelectorAll<HTMLElement>('.mr-ddi') ?? [])]; const i = items.indexOf(document.activeElement as HTMLElement);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
  else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); items[e.key === 'Home' ? 0 : items.length - 1]?.focus(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
  else if (e.key === 'Tab') closeMenu();
}

onMounted(() => { void load(); });
onBeforeUnmount(() => closeMenu());
</script>

<template>
  <section
    v-if="ds"
    ref="root"
    class="card mr-card mr-def"
    :class="{ picking: !!openKey }"
    aria-labelledby="mr-def-h"
  >
    <div class="card-h">
      <div>
        <h2 id="mr-def-h">
          Defaults
        </h2>
      </div>
      <div class="r">
        <button
          type="button"
          class="link mr-link"
          :disabled="atDefault"
          :title="atDefault ? 'Already the default' : undefined"
          @click="reset"
        >
          Reset to default
        </button>
      </div>
    </div>

    <div
      v-for="row in ROWS"
      :key="row.key"
      class="set mr-def-set"
      :data-def="row.key"
    >
      <div class="l">
        <b><RoutingIcon :name="row.icon" />{{ row.title }}</b>
        <small>{{ row.help }}</small>
        <div
          class="mr-resolve"
          aria-live="polite"
        >
          <template v-if="missingAgent(row.key)">
            <span :class="{ 'mr-wt': row.key !== 'heartbeat' }">
              {{ missingAgent(row.key) }} is unavailable.
              <template v-if="row.key !== 'heartbeat'">Using {{ shownAgent(row.key)?.name ?? row.defaultAgentId }}.</template>
              <template v-else>Heartbeat wakes are skipped.</template>
            </span>
          </template>
          <span v-if="currentKind(row.key) === 'model' || (row.key === 'heartbeat' && missingAgent(row.key))">{{ resolution(row.key).agent }} · </span>{{ resolution(row.key).uses }} ·
          <template v-if="resolution(row.key).model">
            <b>{{ resolution(row.key).model }}</b> ·
          </template>
          <span :class="{ 'mr-wt': resolution(row.key).warn }">{{ resolution(row.key).text }}</span>
        </div>
        <small
          v-if="row.key === 'heartbeat' && heartbeatLastSkipText"
          style="display:block;margin-top:5px;color:var(--dim);font-size:11px;line-height:1.4"
        >{{ heartbeatLastSkipText }}</small>
      </div>
      <div class="c">
        <div class="mr-defctl">
          <div
            class="seg mr-seg"
            role="radiogroup"
            :aria-label="`${ row.title }: answer with`"
          >
            <button
              v-for="k in (['agent', 'model'] as const)"
              :key="k"
              type="button"
              role="radio"
              :data-kind="k"
              :aria-checked="currentKind(row.key) === k"
              :tabindex="currentKind(row.key) === k ? 0 : -1"
              :class="{ on: currentKind(row.key) === k }"
              @click="setKind(row.key, k)"
              @keydown="onSegKey($event, row.key)"
            >
              {{ k === 'agent' ? 'Agent' : 'Model' }}
            </button>
          </div>
          <button
            v-if="currentKind(row.key) === 'agent'"
            type="button"
            class="mr-dd"
            :data-def="row.key"
            aria-haspopup="listbox"
            :aria-expanded="openKey === row.key"
            :aria-label="`${ row.title }: agent, ${ shownAgent(row.key)?.name ?? agentIdOf(row.key) }`"
            @click="openMenu(row.key)"
            @keydown.down.prevent="openMenu(row.key)"
            @keydown.up.prevent="openMenu(row.key)"
          >
            <span
              class="mr-av"
              :class="{ me: shownAgent(row.key)?.slug === 'sulla' }"
              aria-hidden="true"
            >{{ initials(shownAgent(row.key)?.name ?? agentIdOf(row.key)) }}</span>
            <span class="mr-dd-name">{{ shownAgent(row.key)?.name ?? agentIdOf(row.key) }}</span>
            <RoutingIcon name="chev" />
          </button>
          <select
            v-if="currentKind(row.key) === 'model'"
            class="sel"
            :aria-label="`${ row.title } model`"
            :value="choiceValue(choiceOf(row.key))"
            @change="setChoice(row.key, ($event.target as HTMLSelectElement).value)"
          >
            <option value="list">
              Standard (default)
            </option>
            <option
              v-for="c in MODEL_CLASSES"
              :key="c"
              :value="`class:${ c }`"
            >
              Class: {{ CLASS_LABELS[c] }}
            </option>
            <option
              value="pin"
              :disabled="!pinProviderIds(row.key).length"
            >
              Pin a specific model{{ pinProviderIds(row.key).length ? '' : ' (connect a provider first)' }}
            </option>
          </select>
        </div>
        <div
          v-if="currentKind(row.key) === 'model' && choiceOf(row.key).mode === 'pin'"
          class="mr-defctl"
        >
          <select
            class="sel"
            aria-label="Pinned provider"
            :value="(choiceOf(row.key) as { provider: string }).provider"
            @change="setPin(row.key, 'provider', ($event.target as HTMLSelectElement).value)"
          >
            <option
              v-for="providerId in pinProviderIds(row.key)"
              :key="providerId"
              :value="providerId"
            >
              {{ providerName(state, providerId) }}
            </option>
          </select>
          <select
            class="sel"
            aria-label="Pinned model"
            :value="(choiceOf(row.key) as { model: string }).model"
            @change="setPin(row.key, 'model', ($event.target as HTMLSelectElement).value)"
          >
            <option
              v-for="m in pinModels((choiceOf(row.key) as { provider: string }).provider, (choiceOf(row.key) as { model: string }).model)"
              :key="m.id"
              :value="m.id"
            >
              {{ m.label }}
            </option>
          </select>
        </div>
      </div>
    </div>

    <div
      v-if="openKey"
      ref="pop"
      class="mr-ddp"
      role="listbox"
      :aria-label="`${ ROWS.find(r => r.key === openKey)?.title }: choose an agent`"
      @keydown="onMenuKey"
    >
      <template
        v-for="(group, gi) in [menuAgents.first, menuAgents.rest]"
        :key="gi"
      >
        <template v-if="gi === 1 && group.length">
          <div
            class="mr-ddsep"
            role="presentation"
          />
          <div
            class="mr-ddh"
            role="presentation"
          >
            Agent Directory
          </div>
        </template>
        <button
          v-for="a in group"
          :key="a.slug"
          type="button"
          class="mr-ddi"
          role="option"
          :aria-selected="agentIdOf(openKey) === a.slug"
          :title="a.whenToCall"
          @click="pick(a.slug)"
        >
          <span
            class="mr-av"
            :class="{ me: a.slug === 'sulla' }"
            aria-hidden="true"
          >{{ initials(a.name) }}</span>
          <span><b>{{ a.name }}</b><small>{{ a.whenToCall }}</small></span>
          <RoutingIcon name="check" />
        </button>
      </template>
    </div>
  </section>
</template>
