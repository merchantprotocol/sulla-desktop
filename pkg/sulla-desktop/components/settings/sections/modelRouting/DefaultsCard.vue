<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
/**
 * Defaults: who answers a new chat when no agent is picked, and who runs the heartbeat. New chats
 * choose either an enabled agent or a model; Heartbeat always stores an agent plus its default model.
 * The line under each row shows what it resolves to right now, from the same routing state as the rest
 * of the page. Approved mockup: Projects/sulla-desktop/mockups/model-routing.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';

import RoutingIcon from './RoutingIcon.vue';
import { CLASS_LABELS, defaultResolution, modelName, providerName, providerOrder, type DefaultResolution } from './routingLogic';
import {
  MODEL_DEFAULTS_IPC, sameModelDefaults, type DefaultAgentOption, type HeartbeatDefaultChoice, type ModelDefaultChoice, type ModelDefaultKey, type ModelDefaultValue, type ModelDefaultsState,
} from '@pkg/agent/languagemodels/modelDefaultsTypes';
import { MODEL_CLASSES, type AgentModelChoice, type ModelClass, type ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { HeartbeatModelOwnershipPolicy } from '@pkg/agent/languagemodels/HeartbeatModelOwnershipPolicy';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const props = defineProps<{ state: ModelRoutingState; now: number }>();
const emit = defineEmits<{
  (e: 'saved'): void;
  (e: 'error', message: string): void;
  (e: 'toast', message: string): void;
}>();

const ROWS: { key: ModelDefaultKey; title: string; icon: string; help: string }[] = [
  { key: 'chat', title: 'New chats', icon: 'chat', help: 'Used when a chat has no selection.' },
  { key: 'heartbeat', title: 'Heartbeat', icon: 'heart', help: 'Scheduled check-ins.' },
];

const ds = ref<ModelDefaultsState | null>(null);
const root = ref<HTMLElement | null>(null);
const pop = ref<HTMLElement | null>(null);
const openKey = ref<ModelDefaultKey | null>(null);
let snapshot = '';
let saving = 0;

/** New chats remember the hidden mode value; Heartbeat always saves both its agent and default model. */
const remembered = reactive<Record<ModelDefaultKey, { agentId: string; choice: AgentModelChoice }>>({
  chat:      { agentId: 'sulla', choice: { mode: 'list' } },
  heartbeat: { agentId: 'heartbeat', choice: { mode: 'list' } },
});

const agents = computed<DefaultAgentOption[]>(() => ds.value?.agents ?? []);
const atDefault = computed(() => !!ds.value && sameModelDefaults(ds.value.defaults, ds.value.recommended));
function pinProviders(key: ModelDefaultKey) {
  return providerOrder(props.state).map(id => props.state.providers.find(p => p.id === id)!).filter(p => p?.connected && (key !== 'heartbeat' || p.id !== 'antigravity'));
}

function clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }
function initials(name: string) { return name.split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase(); }
function agentFor(id: string) { return agents.value.find(a => a.slug === id); }
function current(key: ModelDefaultKey): ModelDefaultValue { return ds.value!.defaults[key]; }
function currentKind(key: ModelDefaultKey): 'agent' | 'model' { return key === 'heartbeat' ? 'agent' : (current(key) as ModelDefaultChoice).kind; }
function choiceOf(key: ModelDefaultKey): AgentModelChoice {
  const d = current(key);
  if (key === 'heartbeat') return (d as HeartbeatDefaultChoice).modelChoice;
  const chat = d as ModelDefaultChoice;
  return chat.kind === 'model' ? chat.choice : remembered[key].choice;
}
function agentIdOf(key: ModelDefaultKey): string {
  const d = current(key);
  if (key === 'heartbeat') return (d as HeartbeatDefaultChoice).agentId;
  const chat = d as ModelDefaultChoice;
  return chat.kind === 'agent' ? chat.agentId : remembered[key].agentId;
}
/** A saved agent that is now off or deleted: Sulla stands in (and the row says so). */
function missingAgent(key: ModelDefaultKey): string | null {
  const d = current(key);
  if (key === 'heartbeat') return !agentFor((d as HeartbeatDefaultChoice).agentId) ? (d as HeartbeatDefaultChoice).agentId : null;
  const chat = d as ModelDefaultChoice;
  return chat.kind === 'agent' && !agentFor(chat.agentId) ? chat.agentId : null;
}
function shownAgent(key: ModelDefaultKey): DefaultAgentOption | undefined {
  return agentFor(agentIdOf(key)) ?? agentFor(key === 'heartbeat' ? 'heartbeat' : 'sulla');
}

function remember(next: ModelDefaultsState) {
  for (const { key } of ROWS) {
    const d = next.defaults[key];
    if (key === 'heartbeat') {
      const heartbeat = d as HeartbeatDefaultChoice;
      remembered[key].agentId = heartbeat.agentId;
      remembered[key].choice = clone(heartbeat.modelChoice);
    } else {
      const chat = d as ModelDefaultChoice;
      if (chat.kind === 'agent') remembered[key].agentId = chat.agentId;
      else remembered[key].choice = clone(chat.choice);
    }
  }
}
function adopt(next: ModelDefaultsState) { ds.value = next; snapshot = JSON.stringify(next); remember(next); }

async function load() {
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.get);
    for (const { key } of ROWS) {
      const r = next.recommended[key];
      if (key === 'heartbeat') {
        const heartbeat = r as HeartbeatDefaultChoice;
        remembered[key].agentId = heartbeat.agentId;
        remembered[key].choice = clone(heartbeat.modelChoice);
      } else if ((r as ModelDefaultChoice).kind === 'agent') remembered[key].agentId = (r as Extract<ModelDefaultChoice, { kind: 'agent' }>).agentId;
    }
    adopt(next);
  } catch {
    ds.value = null; // An older backend without Defaults: the card stays hidden.
  }
}

/** Changes show at once; the main process validates them, and a rejected save puts the last saved value back. */
async function save(key: ModelDefaultKey, value: ModelDefaultValue) {
  if (!ds.value) return;
  if (key === 'heartbeat') {
    ds.value.defaults.heartbeat = clone(value as HeartbeatDefaultChoice);
    remembered[key].agentId = (value as HeartbeatDefaultChoice).agentId;
    remembered[key].choice = clone((value as HeartbeatDefaultChoice).modelChoice);
  } else {
    const chat = value as ModelDefaultChoice;
    ds.value.defaults.chat = clone(chat);
    if (chat.kind === 'agent') remembered[key].agentId = chat.agentId;
    else remembered[key].choice = clone(chat.choice);
  }
  const ticket = ++saving;
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.set, { [key]: clone(value) });
    if (ticket === saving) adopt(next); else snapshot = JSON.stringify(next);
    emit('saved');
  } catch (e) {
    if (ticket === saving) { ds.value = JSON.parse(snapshot); remember(ds.value!); }
    emit('error', e instanceof Error ? e.message : String(e));
  }
}

function setKind(key: ModelDefaultKey, kind: 'agent' | 'model') {
  if (!ds.value || key === 'heartbeat' || currentKind(key) === kind) return;
  closeMenu();
  void save(key, kind === 'agent' ? { kind, agentId: remembered[key].agentId } : { kind, choice: clone(remembered[key].choice) });
}
function onSegKey(e: KeyboardEvent, key: ModelDefaultKey) {
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  e.preventDefault();
  const kind = currentKind(key) === 'agent' ? 'model' : 'agent';
  setKind(key, kind);
  void nextTick(() => root.value?.querySelector<HTMLElement>(`[data-def="${ key }"] [data-kind="${ kind }"]`)?.focus());
}

function choiceValue(choice: AgentModelChoice) { return choice.mode === 'class' ? `class:${ choice.class }` : choice.mode; }
function pinUnavailableReason(key: ModelDefaultKey, provider: string) {
  const info = props.state.providers.find(p => p.id === provider);
  return info?.connected && key === 'heartbeat' && provider === 'antigravity' ? 'not available for Heartbeat' : 'not connected';
}
function setChoice(key: ModelDefaultKey, raw: string) {
  let choice: AgentModelChoice;
  if (raw === 'list') choice = { mode: 'list' };
  else if (raw.startsWith('class:')) choice = { mode: 'class', class: raw.slice(6) as ModelClass };
  else {
    const prev = remembered[key].choice;
    const providers = pinProviders(key);
    const provider = prev.mode === 'pin' && providers.some(p => p.id === prev.provider) ? prev.provider : providers[0]?.id;
    if (!provider) return;
    choice = { mode: 'pin', provider, model: prev.mode === 'pin' && prev.provider === provider ? prev.model : firstModel(provider) };
  }
  if (key === 'heartbeat') {
    const heartbeat = current(key) as HeartbeatDefaultChoice;
    void save(key, { ...heartbeat, modelChoice: choice });
  } else void save(key, { kind: 'model', choice });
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
  if (key === 'heartbeat') {
    const heartbeat = current(key) as HeartbeatDefaultChoice;
    void save(key, { ...heartbeat, modelChoice: nextChoice });
  } else void save(key, { kind: 'model', choice: nextChoice });
}

function resolution(key: ModelDefaultKey): DefaultResolution {
  const d = current(key);
  if (key === 'chat' && (d as ModelDefaultChoice).kind === 'model') {
    return defaultResolution(props.state, 'Sulla', (d as Extract<ModelDefaultChoice, { kind: 'model' }>).choice, false, props.now);
  }
  const a = shownAgent(key);
  const modelChoice = key === 'heartbeat'
    ? new HeartbeatModelOwnershipPolicy().effectiveChoice(choiceOf(key), a?.modelChoice, a?.hasModelChoice === true)
    : a?.modelChoice ?? { mode: 'list' as const };
  return defaultResolution(props.state, a?.name ?? (key === 'heartbeat' ? 'Heartbeat' : 'Sulla'), modelChoice, true, props.now);
}

async function reset() {
  if (!ds.value) return;
  closeMenu();
  try {
    const next: ModelDefaultsState = await ipcRenderer.invoke(MODEL_DEFAULTS_IPC.reset);
    saving++;
    for (const { key } of ROWS) remembered[key].choice = { mode: 'list' };
    adopt(next);
    emit('saved');
    emit('toast', 'Defaults restored.');
  } catch (e) {
    emit('error', e instanceof Error ? e.message : String(e));
  }
}

// ── Agent dropdown: a listbox, so each agent can show its one-line "when to call" ──
const menuAgents = computed(() => {
  const isHeartbeat = openKey.value === 'heartbeat';
  const firstSlug = isHeartbeat ? 'heartbeat' : 'sulla';
  return {
    first: agents.value.filter(a => a.slug === firstSlug),
    rest: agents.value.filter(a => a.slug !== firstSlug && (isHeartbeat || a.slug !== 'sulla')),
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
  if (key === 'heartbeat') {
    const heartbeat = current(key) as HeartbeatDefaultChoice;
    if (heartbeat.agentId !== slug || missingAgent(key)) void save(key, { ...heartbeat, agentId: slug });
  } else if (currentKind(key) !== 'agent' || agentIdOf(key) !== slug || missingAgent(key)) void save(key, { kind: 'agent', agentId: slug });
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
            <span class="mr-wt">{{ missingAgent(row.key) }} is unavailable. Using {{ row.key === 'heartbeat' ? 'Heartbeat' : 'Sulla' }}.</span>
          </template>
          <span v-if="currentKind(row.key) === 'model'">{{ resolution(row.key).agent }} · </span>{{ resolution(row.key).uses }} ·
          <template v-if="resolution(row.key).model">
            <b>{{ resolution(row.key).model }}</b> ·
          </template>
          <span :class="{ 'mr-wt': resolution(row.key).warn }">{{ resolution(row.key).text }}</span>
        </div>
      </div>
      <div class="c">
        <div class="mr-defctl">
          <div
            v-if="row.key !== 'heartbeat'"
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
            v-if="row.key === 'heartbeat' || currentKind(row.key) === 'agent'"
            type="button"
            class="mr-dd"
            :data-def="row.key"
            aria-haspopup="listbox"
            :aria-expanded="openKey === row.key"
            :aria-label="`${ row.title }: agent, ${ shownAgent(row.key)?.name ?? (row.key === 'heartbeat' ? 'Heartbeat' : 'Sulla') }`"
            @click="openMenu(row.key)"
            @keydown.down.prevent="openMenu(row.key)"
            @keydown.up.prevent="openMenu(row.key)"
          >
            <span
              class="mr-av"
              :class="{ me: shownAgent(row.key)?.slug === 'sulla' }"
              aria-hidden="true"
            >{{ initials(shownAgent(row.key)?.name ?? (row.key === 'heartbeat' ? 'Heartbeat' : 'Sulla')) }}</span>
            <span class="mr-dd-name">{{ shownAgent(row.key)?.name ?? (row.key === 'heartbeat' ? 'Heartbeat' : 'Sulla') }}</span>
            <RoutingIcon name="chev" />
          </button>
          <select
            v-if="row.key === 'heartbeat' || currentKind(row.key) === 'model'"
            class="sel"
            :aria-label="`${ row.title } ${ row.key === 'heartbeat' ? 'default ' : '' }model`"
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
              :disabled="!pinProviders(row.key).length"
            >
              Pin a specific model{{ pinProviders(row.key).length ? '' : ' (connect a provider first)' }}
            </option>
          </select>
        </div>
        <div
          v-if="(row.key === 'heartbeat' || currentKind(row.key) === 'model') && choiceOf(row.key).mode === 'pin'"
          class="mr-defctl"
        >
          <select
            class="sel"
            aria-label="Pinned provider"
            :value="(choiceOf(row.key) as { provider: string }).provider"
            @change="setPin(row.key, 'provider', ($event.target as HTMLSelectElement).value)"
          >
            <option
              v-if="!pinProviders(row.key).some(p => p.id === (choiceOf(row.key) as { provider: string }).provider)"
              :value="(choiceOf(row.key) as { provider: string }).provider"
            >
              {{ providerName(state, (choiceOf(row.key) as { provider: string }).provider) }} ({{ pinUnavailableReason(row.key, (choiceOf(row.key) as { provider: string }).provider) }})
            </option>
            <option
              v-for="p in pinProviders(row.key)"
              :key="p.id"
              :value="p.id"
            >
              {{ providerName(state, p.id) }}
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
