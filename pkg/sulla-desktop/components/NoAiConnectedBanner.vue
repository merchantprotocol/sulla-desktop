<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <aside v-if="vaultLocked" class="no-ai vault-locked" role="status">
    <div><strong>Your Password Vault is locked.</strong><span> Sulla can't reach your AI models or saved sign-ins until you unlock it. Your model connections are fine, and paused work continues after you unlock.</span></div>
    <button type="button" @click="openVault">Unlock vault</button>
  </aside>
  <aside v-else-if="visible" class="no-ai" role="status">
    <div><strong>Connect an AI model to start chatting.</strong><span> Sign in to Claude, ChatGPT, or Grok, or add an API key.</span></div>
    <button type="button" @click="openModels">Connect a model</button>
  </aside>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const router = useRouter();
const visible = ref(false);
// A locked vault hides every model account, so it must win over "connect a model".
const vaultLocked = ref(false);
const requestedIntegration = ref<string | null>(null);
// Only "connect a model" moves the chat out of the way. ShellTabRevealGate owns the vault
// overlay (with its launch-blip debounce), so the vault-locked banner must not hide the tab.
watch(visible, isVisible => window.dispatchEvent(new CustomEvent('sulla:no-ai-banner', { detail: isVisible })), { immediate: true });
let openedGuidedConnect = false;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

async function openIntegration(integrationId: string) {
  await router.push(`/Integrations/${ encodeURIComponent(integrationId) }`);
  ipcRenderer.send('first-run:trace' as any, 'main-window', 'opened deferred API connection', { integrationId });
}

/** True only for a set-up vault that is answering and locked; a starting or missing vault is not the user's to fix. */
async function checkVaultLocked(): Promise<boolean> {
  if (await ipcRenderer.invoke('vault:is-unlocked' as any).catch(() => true)) return false;

  return await ipcRenderer.invoke('vault:is-setup' as any).catch(() => false) === true;
}
function openVault() {
  window.dispatchEvent(new CustomEvent('sulla:open-mode', { detail: { mode: 'vault' } }));
}
async function refresh() {
  vaultLocked.value = await checkVaultLocked();
  if (vaultLocked.value) {
    visible.value = false;
    return;
  }
  const status = await ipcRenderer.invoke('first-run-ai:connection-status' as any)
    .catch(() => ({ connected: false, loading: true }));
  if (status.loading) {
    visible.value = false;
    return;
  }

  const firstRun = await ipcRenderer.invoke('first-run-state:get' as any).catch(() => null);
  const choice = firstRun?.choices?.aiApiProvider;
  requestedIntegration.value = typeof choice === 'string' ? choice : null;
  visible.value = !status.connected;

  if (status.connected && requestedIntegration.value) {
    const choices = { ...(firstRun?.choices ?? {}) };
    delete choices.aiApiProvider;
    await ipcRenderer.invoke('first-run-state:set' as any, { choices }).catch(() => undefined);
    requestedIntegration.value = null;
  }

  if (visible.value && requestedIntegration.value && !openedGuidedConnect) {
    openedGuidedConnect = true;
    void openIntegration(requestedIntegration.value);
  }
}

function openModels() {
  if (requestedIntegration.value) void openIntegration(requestedIntegration.value);
  else void router.push('/Integrations');
}
function onModelChanged() { void refresh(); }
function onOpenConnections() { openModels(); }
function onVaultUnlocked() { vaultLocked.value = false; void refresh(); }

onMounted(() => {
  void refresh();
  refreshTimer = setInterval(refresh, 2_000);
  ipcRenderer.on('model-provider:state-changed', onModelChanged);
  ipcRenderer.on('vault:logged-in' as any, onVaultUnlocked);
  window.addEventListener('sulla:open-ai-connections', onOpenConnections);
});
onBeforeUnmount(() => {
  if (refreshTimer) clearInterval(refreshTimer);
  ipcRenderer.removeListener('model-provider:state-changed', onModelChanged);
  ipcRenderer.removeListener('vault:logged-in' as any, onVaultUnlocked);
  window.removeEventListener('sulla:open-ai-connections', onOpenConnections);
  window.dispatchEvent(new CustomEvent('sulla:no-ai-banner', { detail: false }));
});
</script>

<style scoped>
.no-ai{display:flex;align-items:center;justify-content:space-between;gap:18px;margin:10px 20px 0;padding:12px 14px;border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface-alt);color:var(--text-secondary);font-size:13px}.no-ai strong{color:var(--text-primary)}.no-ai button{flex:none;padding:8px 13px;border-radius:9px;background:var(--accent-primary);color:var(--text-on-accent);font-weight:650}@media(max-width:700px){.no-ai{align-items:flex-start;flex-direction:column}}
</style>
