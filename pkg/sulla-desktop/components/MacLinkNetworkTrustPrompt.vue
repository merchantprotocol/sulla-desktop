<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { MacLinkNetworkTrustClient } from '@pkg/pages/chat/services/MacLinkNetworkTrustClient';
import type { NetworkTrustDecision, NetworkTrustQuestion } from '@pkg/shared/macLinkNetworkTrust';

const client = new MacLinkNetworkTrustClient(ipcRenderer as unknown as ConstructorParameters<typeof MacLinkNetworkTrustClient>[0]);
const question = ref<NetworkTrustQuestion | null>(null);
const busy = ref(false);
const errorText = ref('');
const networkLabel = computed(() => question.value?.displayName?.trim() || question.value?.subnet || 'Unknown network');
let unsubscribe: (() => void) | undefined;

async function answer(decision: NetworkTrustDecision): Promise<void> {
  const current = question.value;
  if (!current || busy.value) return;
  busy.value = true;
  errorText.value = '';
  try {
    const result = await client.answer(current.key, decision);
    if (!result.ok) errorText.value = 'This network changed before the answer was saved.';
    question.value = null;
  } catch (error) {
    errorText.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  unsubscribe = client.subscribeQuestion(next => {
    question.value = next;
    errorText.value = '';
  });
});

onBeforeUnmount(() => unsubscribe?.());
</script>

<template>
  <section v-if="question" class="mac-network-question" role="alertdialog" aria-labelledby="mac-network-question-title" aria-describedby="mac-network-question-description">
    <div class="mac-network-question-main">
      <span class="mac-network-question-icon" aria-hidden="true">⌁</span>
      <div class="mac-network-question-copy">
        <strong id="mac-network-question-title">New network: {{ networkLabel }}. Trust this network?</strong>
        <span id="mac-network-question-description">On trusted networks, your Macs can find each other and link directly. Until you answer, this Mac stays hidden and nothing listens on the LAN.</span>
      </div>
    </div>
    <p v-if="errorText" class="mac-network-question-error" role="alert">{{ errorText }}</p>
    <div class="mac-network-question-actions">
      <button type="button" :disabled="busy" @click="answer('public')">This is public</button>
      <button type="button" :disabled="busy" @click="answer('not-now')">Not now</button>
      <button type="button" class="primary" :disabled="busy" @click="answer('trusted')">{{ busy ? 'Saving…' : 'Trust' }}</button>
    </div>
  </section>
</template>

<style scoped>
.mac-network-question { position: fixed; right: 20px; bottom: 54px; z-index: 10000; display: grid; gap: 12px; width: min(390px, calc(100vw - 40px)); padding: 14px; border: 1px solid var(--border-default); border-radius: 10px; background: var(--bg-page); color: var(--text-primary); box-shadow: var(--shadow-md); }
.mac-network-question-main { display: flex; align-items: flex-start; gap: 10px; }
.mac-network-question-icon { display: grid; width: 28px; height: 28px; flex: none; place-items: center; border-radius: 8px; background: var(--bg-surface-alt); color: var(--accent); font-size: 18px; }
.mac-network-question-copy { display: grid; gap: 3px; min-width: 0; }
.mac-network-question-copy strong { font-size: 13px; line-height: 1.35; }
.mac-network-question-copy span { color: var(--text-secondary); font-size: 12px; line-height: 1.45; }
.mac-network-question-actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 6px; }
.mac-network-question-actions button { min-height: 30px; padding: 0 10px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 12px var(--font-body); cursor: pointer; }
.mac-network-question-actions button.primary { border-color: var(--accent); background: var(--accent); color: var(--text-on-accent); }
.mac-network-question-actions button:disabled { opacity: .5; cursor: not-allowed; }
.mac-network-question-error { margin: 0; color: var(--text-error); font-size: 12px; }
</style>
