<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    ref="host"
    class="vault-host"
    :class="{ popup: props.surface === 'popup' }"
    aria-label="Password Manager"
  >
    <ConfigurationLoadState
      v-if="loading || starting || error"
      class="vault-state"
      :label="starting ? 'Waiting for Password Vault…' : 'Opening Password Vault…'"
      :error="error"
      @retry="retryOpen"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type WatchStopHandle } from 'vue';

import ConfigurationLoadState from '@pkg/components/settings/ConfigurationLoadState.vue';
import { ConfigurationLoadPolicy } from '@pkg/composables/useConfigurationLoad';
import { useTheme } from '@pkg/composables/useTheme';
import type { VaultViewStatus } from '@pkg/pages/VaultPopupPageGate';
import { readVaultTheme } from '@pkg/shared/vaultTheme';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const host = ref<HTMLElement | null>(null);
const { currentTheme } = useTheme();
const props = withDefaults(defineProps<{
  integrationId?: string;
  accountId?: string;
  surface?: 'page' | 'popup';
  siteUrl?: string;
  tabId?: string;
  active?: boolean;
  modal?: boolean;
  restoreFiles?: boolean;
  /** Public integration form (labels, hints, setup notes) for the guided Connect screen. */
  connect?: Record<string, unknown>;
}>(), { surface: 'page', siteUrl: '', active: true, modal: false });
const emit = defineEmits<{ status: [status: VaultViewStatus] }>();
const loading = ref(true);
const error = ref('');
const starting = ref(false);
// Hosts (the browser popup) need to know when this page shows its own state instead of the native vault view.
watch((): VaultViewStatus => error.value ? 'error' : starting.value ? 'starting' : loading.value ? 'opening' : 'opened',
  status => emit('status', status), { immediate: true });
const loadPolicy = new ConfigurationLoadPolicy();
let opening = false;
const ownerId = crypto.randomUUID();
let observer: ResizeObserver | null = null;
let stopActiveWatch: WatchStopHandle | null = null;
let lifecycleGeneration = 0;
const claimant: Claimant = { ownerId, modal: props.modal, reopen: () => { void open() } };

interface VaultOpenTimerDriver {
  now(): number;
  set(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clear(timer: ReturnType<typeof setTimeout>): void;
}
type VaultOpenExitReason =
  | 'duplicate renderer open ignored'
  | 'renderer generation superseded before IPC'
  | 'tab is not visible or does not own the view'
  | 'renderer generation superseded while IPC was pending'
  | 'main process cancelled the open request'
  | 'renderer generation superseded after IPC failure'
  | 'transient vault open failure'
  | 'vault open failed'
  | 'renderer hid the vault view';
type VaultOpenRetryReason =
  | 'the prior attempt was cancelled'
  | 'the vault tab is still preparing'
  | 'the open request was cancelled'
  | 'the vault service may still be starting';

/** Vault view IPC calls the page fires and forgets; a missing or non-promise reply never throws. */
class VaultViewChannel {
  constructor(private readonly ownerId: string) {}

  async hide(): Promise<void> {
    try {
      await ipcRenderer.invoke('vault:view-hide', this.ownerId);
    } catch {
      // Hiding is best effort; the next open reserves the view again.
    }
  }

  async owned(): Promise<boolean> {
    try {
      return (await ipcRenderer.invoke('vault:view-owned', this.ownerId)) === true;
    } catch {
      return false;
    }
  }
}

/** Keeps the loading state bounded even when no open IPC promise ever settles. */
class VaultOpenRecovery {
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private startedAt: number | null = null;
  private timedOut = false;
  private reason = '';
  /** Bumped by every reset, so a watchdog armed for an earlier open can never act later. */
  private generation = 0;

  constructor(
    private readonly timers: VaultOpenTimerDriver,
    private readonly onTimeout: (reason: string, isCurrent: () => boolean) => void,
    private readonly logger: Pick<Console, 'info'>,
    private readonly timeoutMs = 10_000,
  ) {}

  begin(): void {
    if (this.watchdogTimer !== null || this.timedOut) return;
    this.startedAt = this.timers.now();
    const generation = this.generation;
    this.watchdogTimer = this.timers.set(() => {
      if (generation !== this.generation) return;
      this.watchdogTimer = null;
      this.timedOut = true;
      this.clearRetry();
      const elapsedMs = this.elapsedMs();
      this.logger.info(`[VaultView] renderer open cancelled reason=10s watchdog expired elapsedMs=${ elapsedMs }`);
      this.onTimeout(this.reason, () => generation === this.generation);
    }, this.timeoutMs);
  }

  noteReason(reason: VaultOpenRetryReason): void { this.reason = reason }

  retry(callback: () => void, delayMs = 2_000): void {
    if (this.timedOut || this.retryTimer !== null) return;
    this.retryTimer = this.timers.set(() => {
      this.retryTimer = null;
      callback();
    }, delayMs);
  }

  clearRetry(): void {
    if (this.retryTimer !== null) this.timers.clear(this.retryTimer);
    this.retryTimer = null;
  }

  hasPendingWork(): boolean {
    return this.retryTimer !== null || this.watchdogTimer !== null;
  }

  reset(): void {
    this.generation += 1;
    this.clearRetry();
    if (this.watchdogTimer !== null) this.timers.clear(this.watchdogTimer);
    this.watchdogTimer = null;
    this.startedAt = null;
    this.timedOut = false;
    this.reason = '';
  }

  elapsedMs(startedAt: number | null = this.startedAt): number {
    return startedAt === null ? 0 : Math.max(0, Math.round(this.timers.now() - startedAt));
  }

  /** Defaults to the start of the current open, so a hide reports how long that open ran. */
  logExit(reason: VaultOpenExitReason, startedAt: number | null = this.startedAt): void {
    this.logger.info(`[VaultView] renderer open cancelled reason=${ reason } elapsedMs=${ this.elapsedMs(startedAt) }`);
  }
}

const viewChannel = new VaultViewChannel(ownerId);
const recovery = new VaultOpenRecovery(
  {
    now: () => performance.now(),
    set: (callback, delayMs) => setTimeout(callback, delayMs),
    clear: timer => clearTimeout(timer),
  },
  async(reason, isCurrent) => {
    if (!props.active || viewHolder() !== claimant || document.hidden || !(loading.value || starting.value)) return;
    // Main may have attached the view just before its reply reached this page.
    const shown = await viewChannel.owned();
    if (!isCurrent() || !(loading.value || starting.value)) return;
    if (shown) {
      showOpened();
      return;
    }
    loading.value = false;
    starting.value = false;
    error.value = `The vault didn't load${ reason ? `: ${ reason }` : ''}. Try again.`;
  },
  console,
);

/** The native vault view is attached: drop the watchdog and any fallback it already showed. */
function showOpened(): void {
  recovery.reset();
  loading.value = false;
  starting.value = false;
  error.value = '';
}

function canOpen(): boolean {
  return props.active && viewHolder() === claimant && !document.hidden;
}

function retryWhenVisible(): void {
  starting.value = true;
  if (!canOpen()) return;
  recovery.retry(() => { void open({ automatic: true }) });
}

async function onVisibilityChange(): Promise<void> {
  if (!canOpen()) return;
  if (opening) {
    recovery.reset();
    recovery.begin();
    return;
  }
  if (error.value) return;
  if (loading.value || starting.value) {
    await open();
    return;
  }
  // Another Vault tab may have replaced the window's protected view while
  // this tab was hidden. Keep the existing session when it still owns it.
  const generation = lifecycleGeneration;
  const owned = await ipcRenderer.invoke('vault:view-owned', ownerId).catch(() => false);
  if (!owned && generation === lifecycleGeneration && canOpen() && !opening) await open();
}

function bounds(): { x: number; y: number; width: number; height: number } | null {
  const rect = host.value?.getBoundingClientRect();
  if (!rect || rect.width < 1 || rect.height < 1) return null;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

interface VaultOpenOptions { retry?: boolean; automatic?: boolean }

async function open(options: VaultOpenOptions = {}): Promise<void> {
  const startedAt = performance.now();
  if (opening && !options.retry) {
    recovery.logExit('duplicate renderer open ignored', startedAt);
    return;
  }
  if (!options.automatic) recovery.reset();
  const generation = ++lifecycleGeneration;
  opening = true;
  loading.value = true;
  starting.value = false;
  error.value = '';
  recovery.begin();
  try {
    if (options.retry) {
      recovery.noteReason('the prior attempt was cancelled');
      await viewChannel.hide();
    }
    await nextTick();
    if (!canOpen() || generation !== lifecycleGeneration) {
      recovery.logExit(generation !== lifecycleGeneration ? 'renderer generation superseded before IPC' : 'tab is not visible or does not own the view', startedAt);
      return;
    }
    const rect = bounds();
    // A restored tab can mount before the shell gives its native host a size.
    if (!rect) {
      recovery.noteReason('the vault tab is still preparing');
      retryWhenVisible();
      return;
    }
    try {
      const result = await ipcRenderer.invoke('vault:view-open', rect, {
        integrationId: props.integrationId,
        accountId:     props.accountId,
        surface:       props.surface,
        siteUrl:       props.siteUrl,
        tabId:         props.tabId,
        ownerId,
        retry:         options.retry,
        theme:         readVaultTheme(document),
        restoreFiles:  props.restoreFiles,
        connect:       props.connect ? JSON.parse(JSON.stringify(props.connect)) : undefined,
      });
      if (generation !== lifecycleGeneration) {
        recovery.logExit('renderer generation superseded while IPC was pending', startedAt);
        return;
      }
      if (result?.state === 'opened') {
        showOpened();
        return;
      }
      if (result?.state === 'cancelled') {
        recovery.noteReason('the open request was cancelled');
        recovery.logExit('main process cancelled the open request', startedAt);
        retryWhenVisible();
        return;
      }
      throw new Error('Vault open returned no view');
    } catch (cause) {
      if (generation !== lifecycleGeneration) {
        recovery.logExit('renderer generation superseded after IPC failure', startedAt);
        return;
      }
      if (loadPolicy.isTransient(cause)) {
        recovery.noteReason('the vault service may still be starting');
        recovery.logExit('transient vault open failure', startedAt);
        retryWhenVisible();
        return;
      }
      recovery.logExit('vault open failed', startedAt);
      recovery.reset();
      loading.value = false;
      starting.value = false;
      error.value = 'The vault could not be opened. Retry to try again.';
    }
  } finally {
    if (generation === lifecycleGeneration) opening = false;
  }
}

function retryOpen(): void { void open({ retry: true }) }

watch(currentTheme, async() => {
  await nextTick();
  if (props.active && viewHolder() === claimant) {
    await ipcRenderer.invoke('vault:view-theme', ownerId, readVaultTheme(document));
  }
});

function hide(): void {
  if (opening || recovery.hasPendingWork()) recovery.logExit('renderer hid the vault view');
  lifecycleGeneration += 1;
  opening = false;
  recovery.reset();
  void viewChannel.hide();
}

function activate(): void {
  release(claimant);
  claimants.push(claimant);
  if (viewHolder() === claimant) void open();
}

function deactivate(): void {
  const wasHolder = viewHolder() === claimant;
  release(claimant);
  hide();
  // Hand the single native view back to whoever it was taken from (e.g. the vault tab after unlock).
  if (wasHolder) viewHolder()?.reopen();
}

onMounted(() => {
  if (props.active) recovery.begin();
  document.addEventListener('visibilitychange', onVisibilityChange);
  observer = new ResizeObserver(() => {
    const rect = bounds();
    if (rect && canOpen()) void ipcRenderer.invoke('vault:view-bounds', ownerId, rect);
  });
  if (host.value) observer.observe(host.value);
  stopActiveWatch = watch(() => props.active, (active) => {
    if (active) activate();
    else deactivate();
  }, { immediate: true });
});

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibilityChange);
  stopActiveWatch?.();
  stopActiveWatch = null;
  observer?.disconnect();
  observer = null;
  deactivate();
});
</script>

<script lang="ts">
// The window has one native vault view. Every mounted, active VaultPage claims it;
// the modal unlock screen wins, otherwise the most recently activated one does.
interface Claimant { ownerId: string; modal: boolean; reopen: () => void }
const claimants: Claimant[] = [];

function viewHolder(): Claimant | undefined {
  return claimants.findLast(c => c.modal) ?? claimants.at(-1);
}

function release(claimant: Claimant): void {
  const index = claimants.indexOf(claimant);
  if (index >= 0) claimants.splice(index, 1);
}
</script>

<style scoped>
.vault-host { position: relative; width: 100%; height: 100%; min-height: 420px; background: var(--bg-page); }
.vault-host.popup { min-height: 100%; background: var(--bg-page); }
.vault-state { position: absolute; inset: 0; }
</style>
