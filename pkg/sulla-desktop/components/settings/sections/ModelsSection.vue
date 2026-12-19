<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
/**
 * Preferences → AI models. Approved mockup: Projects/sulla-desktop/mockups/model-routing.
 * Defaults → Models for each role (ledger) → Advanced (Provider CLI versions, Request settings, Route Trace).
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';

import PrefMore from '../PrefMore.vue';
import PrefRow from '../PrefRow.vue';
import DefaultsCard from './modelRouting/DefaultsCard.vue';
import RoleLedger from './modelRouting/RoleLedger.vue';
import RouteTrace from './modelRouting/RouteTrace.vue';
import RoutingIcon from './modelRouting/RoutingIcon.vue';
import { providerName } from './modelRouting/routingLogic';
import { MODEL_ROUTING_IPC, type ModelRoutingState, type RoutingProviderInfo } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { ProviderCliVersion } from '@pkg/backend/providerCliUpdates';
import { useSullaSetting } from '@pkg/composables/preferences/useSullaSetting';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

type Patch = Partial<Pick<ModelRoutingState, 'classes' | 'followProviderOrder' | 'neverUse'>>;

const state = ref<ModelRoutingState | null>(null);
const unavailable = ref(false);
const error = ref('');
const errorTitle = ref('Couldn’t save model routing');
const errorRecovery = ref('Your last saved settings are back on screen.');
const saved = ref(false);
const toastText = ref('');
const toastOn = ref(false);
const now = ref(Date.now());

const retries = useSullaSetting('remoteRetryCount', 3, 'number');
const timeout = useSullaSetting('remoteTimeoutSeconds', 60, 'number');

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let savedTimer: ReturnType<typeof setTimeout> | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let clock: ReturnType<typeof setInterval> | undefined;
let pending: Patch = {};
let snapshot = '';

function clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)); }
function flashSaved() { saved.value = true; clearTimeout(savedTimer); savedTimer = setTimeout(() => { saved.value = false; }, 1600); }
function toast(message: string) { toastText.value = message; toastOn.value = true; clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastOn.value = false; }, 2800); }
function showError(message: string, title = 'Couldn’t save model routing', recovery = 'Your last saved settings are back on screen.') {
  error.value = message;
  errorTitle.value = title;
  errorRecovery.value = recovery;
}
function clearError() { error.value = ''; }

async function load() {
  try {
    state.value = await ipcRenderer.invoke(MODEL_ROUTING_IPC.get);
    snapshot = JSON.stringify(state.value);
  } catch {
    unavailable.value = true;
  }
}

/** Changes apply instantly on screen; saves are batched (300 ms) and rolled back if the main process rejects them. */
function save(patch: Patch) {
  if (!state.value) return;
  error.value = '';
  pending = { ...pending, ...clone(patch) };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async() => {
    const body = pending; pending = {};
    try {
      const next = await ipcRenderer.invoke(MODEL_ROUTING_IPC.set, body);
      if (!Object.keys(pending).length) state.value = next;
      snapshot = JSON.stringify(next);
      flashSaved();
    } catch (e) {
      state.value = JSON.parse(snapshot);
      showError(e instanceof Error ? e.message : String(e));
    }
  }, 300);
}

function saveLanes(patch: Pick<ModelRoutingState, 'classes' | 'followProviderOrder' | 'neverUse'>) {
  if (!state.value) return;
  Object.assign(state.value, clone(patch));
  save(patch);
}
const cliVersions = ref<ProviderCliVersion[]>([]);
const cliVersionsLoading = ref(true);
const updatingCli = ref('');
async function checkCliVersions() {
  cliVersionsLoading.value = true;
  try {
    const rows = await ipcRenderer.invoke(MODEL_ROUTING_IPC.cliCheck);
    cliVersions.value = Array.isArray(rows) ? rows : [];
  } finally {
    cliVersionsLoading.value = false;
  }
}
function cliStatusLabel(row: ProviderCliVersion): string {
  if (!row.updateSupported) return 'VM-managed';
  return row.latest ? 'Up to date' : 'Status unavailable';
}
async function updateCli(row: ProviderCliVersion) {
  if (!row.updateAvailable || !row.updateSupported || !row.latest || updatingCli.value) return;
  updatingCli.value = row.provider;
  error.value = '';
  try {
    const [updated] = await ipcRenderer.invoke(MODEL_ROUTING_IPC.cliUpdate, { provider: row.provider, version: row.latest });
    if (updated) cliVersions.value = cliVersions.value.map(current => current.provider === row.provider ? updated : current);
    if (updated?.installedVersion === row.latest) toast(`${ providerName(state.value, row.provider) } is selected for new workers at ${ row.latest }.`);
  } catch (e) {
    showError(e instanceof Error ? e.message : String(e), 'Couldn’t update provider CLI', 'The current CLI selection was preserved.');
  } finally {
    updatingCli.value = '';
  }
}
function onStatus(_: unknown, providers: RoutingProviderInfo[]) {
  if (state.value) {
    const before = state.value.providers.filter(provider => provider.connected).map(provider => provider.id).sort().join('|');
    const after = providers.filter(provider => provider.connected).map(provider => provider.id).sort().join('|');
    state.value.providers = providers;
    if (before !== after) void checkCliVersions().catch(e => { showError(e instanceof Error ? e.message : String(e)); });
  }
  now.value = Date.now();
}

async function saveNumber(setting: typeof retries, event: Event, min: number, max: number) {
  const input = event.target as HTMLInputElement;
  const n = Math.round(Number(input.value));
  if (Number.isFinite(n) && n >= min && n <= max) {
    await setting.save(n);
    if (!setting.error.value) flashSaved();
    return;
  }
  await setting.reload();
  input.value = String(setting.value.value);
  setting.error.value = `Enter a whole number from ${ min } to ${ max }.`;
}

/**
 * Right after Sulla starts, providers may not have reported their connection yet, and no status push
 * follows when they do. Re-read provider status (only that, so unsaved edits stay) until one connects.
 */
let connectTimer: ReturnType<typeof setInterval> | undefined;
function watchConnections() {
  let tries = 0;
  connectTimer = setInterval(async() => {
    if (!state.value || state.value.providers.some(p => p.connected) || ++tries > 24) { clearInterval(connectTimer); return }
    try {
      const next: ModelRoutingState = await ipcRenderer.invoke(MODEL_ROUTING_IPC.get);
      if (state.value) {
        const before = state.value.providers.filter(provider => provider.connected).map(provider => provider.id).sort().join('|');
        const after = next.providers.filter(provider => provider.connected).map(provider => provider.id).sort().join('|');
        state.value.providers = next.providers; state.value.catalog = next.catalog;
        if (before !== after) void checkCliVersions().catch(e => { showError(e instanceof Error ? e.message : String(e)); });
      }
    } catch { /* try again on the next tick */ }
  }, 5_000);
}

onMounted(() => {
  load().then(async() => {
    if (!state.value) return;
    watchConnections();
    await checkCliVersions();
  }).catch(() => undefined);
  ipcRenderer.on(MODEL_ROUTING_IPC.status, onStatus);
  clock = setInterval(() => { now.value = Date.now() }, 30_000);
});
onBeforeUnmount(() => {
  clearTimeout(saveTimer); clearTimeout(savedTimer); clearTimeout(toastTimer); clearInterval(clock); clearInterval(connectTimer);
  ipcRenderer.removeListener(MODEL_ROUTING_IPC.status, onStatus);
});
</script>

<template>
  <div class="mr-page">
    <div class="ph">
      <div>
        <h1>AI models</h1>
      </div>
      <span
        class="mr-saved"
        :class="{ show: saved }"
        role="status"
      ><RoutingIcon name="check" />Saved</span>
    </div>

    <div
      v-if="error"
      class="alert"
      role="alert"
    >
      <RoutingIcon name="alert" />
      <div class="x">
        <b>{{ errorTitle }}</b>
        <span>{{ error }} {{ errorRecovery }}</span>
      </div>
      <div class="r">
        <button
          type="button"
          class="btn sm"
          @click="clearError"
        >
          Dismiss
        </button>
      </div>
    </div>

    <div
      v-if="unavailable"
      class="alert info"
    >
      <RoutingIcon name="info" />
      <div class="x">
        <b>Update Sulla to manage model routing.</b>
      </div>
    </div>
    <div
      v-else-if="!state"
      class="loading"
    >
      Loading models…
    </div>
    <template v-else>
      <DefaultsCard
        :state="state"
        :now="now"
        @saved="flashSaved"
        @error="showError($event)"
        @toast="toast"
      />
      <RoleLedger
        :state="state"
        :now="now"
        @save="saveLanes"
      />
      <div class="mr-adv">
        <PrefMore label="Advanced">
          <section
            class="card mr-card mr-cli"
            aria-label="Provider CLI versions"
          >
            <div class="card-h">
              <div>
                <h2>Provider CLI versions</h2>
                <p>CLI runtimes used by worker containers and the VM.</p>
              </div>
            </div>
            <div
              v-if="cliVersionsLoading && !cliVersions.length"
              class="set"
            >
              <div class="l">
                <small>Checking provider CLI versions…</small>
              </div>
            </div>
            <div
              v-else-if="!cliVersions.length"
              class="set"
            >
              <div class="l">
                <small>No provider CLIs detected.</small>
              </div>
            </div>
            <template v-else>
              <div
                v-for="row in cliVersions"
                :key="row.provider"
                class="set"
              >
                <div class="l">
                  <b>{{ providerName(state, row.provider) }}</b>
                  <small>Worker image: {{ row.imageInstalled || 'Not installed in worker image' }}</small>
                  <small>Selected for new workers: {{ row.installed || 'Image default' }}<template v-if="row.latest"> · Latest {{ row.latest }}</template></small>
                  <small v-if="row.vmInstalled">VM CLI: {{ row.vmInstalled }}</small>
                  <small
                    v-if="row.error"
                    class="mr-er"
                  >{{ row.error }}</small>
                </div>
                <div class="c">
                  <button
                    v-if="row.updateAvailable && row.updateSupported"
                    type="button"
                    class="btn sm"
                    :disabled="!!updatingCli"
                    @click="updateCli(row)"
                  >
                    {{ updatingCli === row.provider ? 'Updating…' : `Review update to ${ row.latest }` }}
                  </button>
                  <span
                    v-else
                    class="mr-chip off"
                  ><i aria-hidden="true" />{{ cliStatusLabel(row) }}</span>
                </div>
              </div>
            </template>
          </section>
          <section
            class="card mr-card"
            aria-label="Request settings"
          >
            <div class="card-h">
              <div>
                <h2>Request settings</h2>
                <p>Retry and timeout limits applied before trying the next provider.</p>
              </div>
            </div>
            <PrefRow
              title="Retries per provider"
              subtitle="Before trying the next provider."
            >
              <input
                class="inp sm mr-num"
                type="number"
                min="0"
                max="10"
                aria-label="Retries per provider"
                :value="retries.value.value"
                @change="saveNumber(retries, $event, 0, 10)"
              >
            </PrefRow>
            <PrefRow
              title="Request timeout"
              subtitle="Wait time before trying the next provider."
            >
              <input
                class="inp sm mr-num"
                type="number"
                min="5"
                max="600"
                aria-label="Request timeout in seconds"
                :value="timeout.value.value"
                @change="saveNumber(timeout, $event, 5, 600)"
              >
              <span class="dimc">sec</span>
            </PrefRow>
            <p
              v-if="retries.error.value || timeout.error.value"
              class="note badc"
            >
              {{ retries.error.value || timeout.error.value }}
            </p>
          </section>
          <RouteTrace
            :state="state"
            :now="now"
          />
        </PrefMore>
      </div>
    </template>

    <div
      class="mr-toast"
      :class="{ show: toastOn }"
      role="status"
    >
      {{ toastText }}
    </div>
  </div>
</template>

<style lang="scss">
/*
 * Model routing styles, ported from the approved mockup onto the Preferences
 * tokens (sulla-window.scss). Not scoped because the four routing components
 * share them; every class is mr- prefixed and nested under .mr-page.
 */
.mr-page {
  --ease-enter: cubic-bezier(.16, 1, .3, 1);
  --ease-std: cubic-bezier(.22, 1, .36, 1);
  --ease-exit: cubic-bezier(.7, 0, .84, 0);
  --t-instant: 120ms;
  --t-fast: 160ms;
  --t-std: 240ms;
  --t-move: 480ms;
  --ink-03: color-mix(in srgb, var(--text-primary) 3%, transparent);
  --warn-ink: color-mix(in srgb, var(--status-warning) 70%, var(--text-primary));

  button { cursor: pointer; }
  button:focus-visible, select:focus-visible, input:focus-visible {
    outline: 0;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent-primary) 28%, transparent);
  }
  .mr-i { display: inline-grid; place-items: center; width: 16px; height: 16px; flex: none; }
  .mr-i svg { display: block; width: 100%; height: 100%; }
  .btn .mr-i { width: 13px; height: 13px; }
  .alert > .mr-i { width: 18px; height: 18px; color: var(--status-error); margin-top: 1px; }
  .alert.info > .mr-i { color: var(--text-link); }

  /* Saved pill */
  .mr-saved {
    margin-left: auto; display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px;
    background: var(--status-success-soft); color: var(--status-success); font-size: 12px; font-weight: 600; opacity: 0; transform: translateY(4px);
    transition: opacity var(--t-fast) var(--ease-exit), transform var(--t-fast) var(--ease-exit);
  }
  .mr-saved.show { opacity: 1; transform: none; transition: opacity var(--t-std) var(--ease-enter), transform var(--t-std) var(--ease-enter); }
  .mr-saved .mr-i { width: 12px; height: 12px; }

  .mr-card { position: relative; }
  /* Cards are stacking contexts (backdrop-filter): lift the one with an open picker above the cards after it. */
  .mr-card.picking { z-index: 30; }
  .mr-link { font-size: 12.5px; }
  .mr-link[disabled] { color: var(--text-dim); text-decoration: none; cursor: default; }

  /* Status chip */
  .mr-chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 2px 9px 2px 8px; border-radius: 999px; font-size: 11.5px;
    font-weight: 600; white-space: nowrap; background: var(--status-success-soft); color: color-mix(in srgb, var(--status-success) 80%, var(--text-primary));
    transition: background var(--t-std) var(--ease-std), color var(--t-std) var(--ease-std);
  }
  .mr-chip i { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
  .mr-chip.cool { background: var(--status-warning-soft); color: var(--warn-ink); }
  .mr-chip.err { background: var(--status-error-soft); color: var(--status-error); }
  .mr-chip.off { background: var(--bg-surface-alt); color: var(--text-muted); }

  /* Shared row parts */
  .mr-logo {
    width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: var(--bg-surface);
    box-shadow: inset 0 0 0 1px var(--border-default); font-weight: 650; font-size: 12px; color: var(--text-primary); flex: none;
  }
  .mr-er { color: var(--status-error); }
  .mr-seg button { transition: background var(--t-fast) var(--ease-std), color var(--t-fast) var(--ease-std); }

  /* Defaults (new chats, heartbeat) */
  .mr-def .set { align-items: flex-start; padding: 15px 18px; }
  .mr-def .set .l b { display: flex; align-items: center; gap: 7px; }
  .mr-def .set .l b .mr-i { color: var(--dim); }
  .mr-resolve { margin-top: 6px; font-size: 12px; line-height: 1.5; color: var(--dim); }
  .mr-def .set .l .mr-resolve b { display: inline; font-size: 12px; color: var(--text); font-weight: 600; }
  .mr-wt { color: var(--warn-ink); }
  .mr-def .set .c { flex-direction: column; align-items: flex-end; gap: 8px; max-width: 100%; }
  .mr-defctl { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; justify-content: flex-end; max-width: 100%; }
  .mr-defctl .sel { max-width: 100%; }
  .mr-dd {
    display: inline-flex; align-items: center; gap: 8px; height: 30px; width: 220px; max-width: 100%; padding: 0 9px 0 5px;
    border: 1px solid var(--line-2); border-radius: 8px; background: var(--card-solid); font-size: 12.5px; color: var(--text); text-align: left;
    transition: border-color var(--t-instant) var(--ease-std), transform var(--t-instant) var(--ease-std);
  }
  .mr-dd:hover { border-color: var(--accent-line); }
  .mr-dd:active { transform: scale(.97); }
  .mr-dd[aria-expanded="true"] { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .mr-dd-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
  .mr-dd > .mr-i { width: 14px; height: 14px; color: var(--dim); transform: rotate(90deg); transition: transform var(--t-std) var(--ease-std); }
  .mr-dd[aria-expanded="true"] > .mr-i { transform: rotate(-90deg); }
  .mr-av {
    width: 20px; height: 20px; flex: none; border-radius: 6px; display: grid; place-items: center; background: var(--ink-05);
    color: var(--muted); font-size: 10px; font-weight: 650;
  }
  .mr-av.me { background: var(--accent-soft); color: var(--accent-2); }
  .mr-ddp {
    position: absolute; z-index: 40; width: 360px; max-width: calc(100vw - 24px); border-radius: 12px; background: var(--card-solid);
    box-shadow: var(--shadow-lg), 0 0 0 1px var(--line); overflow-y: auto; padding: 4px 0; outline: 0;
    animation: mr-pop var(--t-std) var(--ease-enter);
  }
  .mr-ddh { padding: 8px 14px 3px; color: var(--dim); font-size: 10.5px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; }
  .mr-ddi { display: flex; width: 100%; align-items: flex-start; gap: 10px; padding: 7px 14px; border: 0; background: none; text-align: left; font-size: 12.5px; color: var(--text); }
  .mr-ddi .mr-av { margin-top: 1px; }
  .mr-ddi > span:not(.mr-av):not(.mr-i) { flex: 1; min-width: 0; }
  .mr-ddi b { display: block; font-weight: 600; }
  .mr-ddi small { display: block; color: var(--dim); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
  .mr-ddi > .mr-i { width: 14px; height: 14px; margin-top: 3px; color: var(--accent-2); visibility: hidden; }
  .mr-ddi[aria-selected="true"] > .mr-i { visibility: inherit; }
  .mr-ddi:hover, .mr-ddi:focus-visible { outline: 0; box-shadow: none; background: var(--accent-soft); }
  .mr-ddi:hover b, .mr-ddi:focus-visible b { color: var(--accent-2); }
  .mr-ddsep { height: 1px; margin: 4px 0; background: var(--line); }

  /* How a request is routed */
  .mr-route { padding: 14px 18px 16px; }
  .mr-rule { color: var(--text-muted); max-width: 640px; }
  .mr-rule b { color: var(--text-primary); font-weight: 600; }
  .mr-ask { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
  .mr-who-line { color: var(--text-muted); font-size: 12.5px; }
  .mr-who-line b { color: var(--text-primary); font-weight: 600; }
  .mr-path { list-style: none; margin: 14px 0 0; padding: 0; display: flex; flex-direction: column; align-items: flex-start; }
  .mr-step { display: flex; flex-direction: column; align-items: stretch; max-width: 100%; opacity: 0; transform: translateY(6px); animation: mr-in var(--t-move) var(--ease-enter) forwards; }
  .mr-step + .mr-step::before { content: ""; width: 1px; height: 10px; background: var(--border-default); margin: 0 0 0 20px; flex: none; }
  .mr-sbox { display: flex; gap: 9px; align-items: center; padding: 8px 12px 8px 9px; border-radius: 10px; border: 1px solid var(--border-subtle); background: var(--bg-surface); min-width: 0; }
  .mr-sbox .mr-logo { width: 22px; height: 22px; border-radius: 6px; font-size: 10.5px; }
  .mr-sbox b { display: block; font-weight: 600; font-size: 12.5px; white-space: nowrap; }
  .mr-sbox small { display: block; font-size: 11.5px; color: var(--text-dim); white-space: nowrap; }
  .mr-ok-i { color: var(--text-link); }
  .mr-step.pass .mr-sbox { background: transparent; border-style: dashed; }
  .mr-step.pass .mr-sbox b { color: var(--text-muted); font-weight: 500; text-decoration: line-through; text-decoration-color: var(--border-default); }
  .mr-step.pass.cool small { color: var(--warn-ink); }
  .mr-step.pass.err small { color: var(--status-error); }
  .mr-step.use .mr-sbox { border-color: var(--accent-border); box-shadow: 0 0 0 3px var(--accent-dim); }
  .mr-step.use small { color: var(--text-link); font-family: var(--font-mono); font-size: 11px; }
  .mr-step.next { opacity: .6; animation-name: mr-in-next; }
  .mr-step.next .mr-sbox { background: transparent; border-style: dashed; }
  .mr-step.empty .mr-sbox { background: var(--bg-surface-alt); border-color: transparent; }
  .mr-step.empty .mr-sbox .mr-i { color: var(--text-muted); }
  .mr-step.wait .mr-sbox { border-color: color-mix(in srgb, var(--status-warning) 40%, transparent); background: var(--status-warning-soft); }
  .mr-step.wait small { color: var(--warn-ink); }
  .mr-after { margin-top: 12px; color: var(--text-dim); font-size: 12px; display: flex; gap: 6px; align-items: flex-start; }
  .mr-after .mr-i { width: 13px; height: 13px; margin-top: 2px; }
  .mr-after > span:not(.mr-i) { flex: 1; min-width: 0; }

  /* Bottom Advanced disclosure & Request settings */
  .mr-adv {
    margin-top: 4px;
    > .more {
      border: 1px solid var(--line);
      border-radius: var(--r);
      background: var(--card);
      box-shadow: var(--shadow);
      margin-bottom: 16px;
      transition: border-color var(--t-instant) var(--ease-std), background var(--t-instant) var(--ease-std);
    }
    > .more:hover {
      border-color: var(--line-2);
      background: var(--bg-surface-hover);
    }
    > .adv {
      background: transparent;
      border-top: 0;
    }
    .card .set { padding-left: 18px; }
  }
  .mr-cli .set { align-items: flex-start; flex-wrap: wrap; gap: 10px 18px; }
  .mr-cli .set .l small.mr-er { color: var(--status-error); }
  .mr-num { width: 76px; text-align: right; font-variant-numeric: tabular-nums; }

  /* Toast */
  .mr-toast {
    position: fixed; left: 50%; bottom: 22px; z-index: 60; max-width: calc(100vw - 32px); padding: 9px 14px; border-radius: 10px;
    background: var(--bg-surface); box-shadow: var(--elev-float), 0 0 0 1px var(--border-subtle); font-size: 12.5px; color: var(--text-primary);
    opacity: 0; pointer-events: none; transform: translate(-50%, 12px);
    transition: opacity var(--t-fast) var(--ease-exit), transform var(--t-fast) var(--ease-exit);
  }
  .mr-toast.show { opacity: 1; transform: translate(-50%, 0); transition: opacity var(--t-std) var(--ease-enter), transform var(--t-std) var(--ease-enter); }

  /* Responsive adjustments */
  @media (max-width: 1000px) {
    .mr-def .set { flex-direction: column; align-items: stretch; gap: 10px; }
    .mr-def .set .c { align-items: flex-start; }
    .mr-defctl { justify-content: flex-start; }
  }
  @media (max-width: 720px) {
    .mr-sbox b, .mr-sbox small { white-space: normal; }
    .card-h { flex-wrap: wrap; }
    .card-h .r { margin-left: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 1ms !important; transition-property: opacity !important; transition-duration: 120ms !important; }
    .mr-step { transform: none !important; }
  }
}

@keyframes mr-in { to { opacity: 1; transform: none; } }
@keyframes mr-pop { from { opacity: 0; transform: translateY(-4px) scale(.985); } }
@keyframes mr-in-next { to { opacity: .6; transform: none; } }
</style>
