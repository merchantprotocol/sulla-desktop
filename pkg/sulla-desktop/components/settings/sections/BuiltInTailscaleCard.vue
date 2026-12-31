<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->

<script setup lang="ts">
import { onBeforeUnmount, onMounted, shallowReactive } from 'vue';

import PrefCard from '../PrefCard.vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { TailscaleCardController } from './TailscaleCardController';

const card = shallowReactive(new TailscaleCardController({
  ipc: ipcRenderer,
  openExternal: url => { window.open(url, '_blank', 'noopener,noreferrer'); },
  writeClipboard: text => navigator.clipboard.writeText(text),
}));

const TAILSCALE_LICENSE_URL = 'https://github.com/tailscale/tailscale/blob/v1.106.8/LICENSE';
const openLicenses = () => { window.open(TAILSCALE_LICENSE_URL, '_blank', 'noopener,noreferrer'); };

onMounted(() => { void card.mount(); });
onBeforeUnmount(() => card.dispose());
</script>

<template>
  <PrefCard title="Tailscale" subtitle="Built into Sulla. You don't need the Tailscale app.">
    <template #actions>
      <span class="ts-pill" :class="card.statusTone" aria-live="polite">{{ card.statusLabel }}</span>
    </template>

    <div class="tailscale-card-body">
      <template v-if="card.phase === 'signed-out'">
        <p class="f6-lead">Sign in to put this Mac on your tailnet. Remote Access and Mac to Mac both use this connection.</p>
        <div class="f6-acts">
          <button type="button" class="ts-btn pri" :disabled="card.busy" @click="card.signIn">Sign in to Tailscale</button>
        </div>
      </template>

      <template v-else-if="card.phase === 'signing-in'">
        <div class="f6-wait"><i class="mk-dot spin" aria-hidden="true" /><span>Waiting for you to finish signing in in your browser…</span></div>
        <p class="f6-lead">Browser didn't open? Copy the link and open it yourself. It stays valid for 10 minutes.</p>
        <div v-if="card.loginUrl" class="f6-other">
          <div v-if="card.loginQrSvg" class="ts-qr" role="img" aria-label="QR code for the Tailscale sign-in link" v-html="card.loginQrSvg" />
          <div class="f6-other-t">
            <span class="mk-small">Signing in on your phone instead? Scan this, or open the link on any device.</span>
            <code class="f6-url" :title="card.loginUrl">{{ card.displayLoginUrl }}</code>
            <div class="f6-acts">
              <button type="button" class="ts-btn" @click="card.copyLoginLink">{{ card.copied ? 'Copied' : 'Copy link' }}</button>
              <button type="button" class="ts-btn" :disabled="card.busy" @click="card.signOut">Cancel</button>
            </div>
            <span v-if="card.copyError" class="copy-error" role="status">{{ card.copyError }}</span>
          </div>
        </div>
        <div v-else class="f6-acts">
          <button type="button" class="ts-btn" disabled>Preparing sign-in link…</button>
          <button type="button" class="ts-btn" :disabled="card.busy" @click="card.signOut">Cancel</button>
        </div>
      </template>

      <template v-else-if="card.phase === 'connected'">
        <dl class="f6-kv">
          <dt>This Mac</dt><dd>{{ card.nodeName }}</dd>
          <dt>Tailnet</dt><dd>{{ card.tailnetName }}</dd>
          <dt>Address</dt><dd class="mk-num">{{ card.nodeAddress }}</dd>
        </dl>
        <div class="f6-src"><i class="mk-dot ok" aria-hidden="true" /><span>{{ card.sourceLabel }}</span></div>
        <div class="f6-acts">
          <button type="button" class="ts-btn" :disabled="card.busy" @click="card.signOut">Sign out</button>
        </div>
      </template>

      <template v-else-if="card.phase === 'off'">
        <div class="f6-wait"><i class="mk-dot off" aria-hidden="true" /><span><b>Signed out.</b> This Mac is off your tailnet and nothing is listening.</span></div>
        <p class="f6-lead">Remote Access and Mac to Mac are paused until you sign in again. Paired phones and Macs stay paired.</p>
        <div class="f6-acts">
          <button type="button" class="ts-btn pri" :disabled="card.busy" @click="card.signIn">Sign in to Tailscale</button>
        </div>
      </template>

      <template v-else>
        <div class="f6-err" role="alert">
          <svg class="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.25" /><path d="M8 4.75v3.75M8 11h.01" /></svg>
          <span><b>Couldn't reach Tailscale.</b> Check that this Mac is online, then try again.</span>
        </div>
        <div class="f6-acts">
          <button type="button" class="ts-btn" :disabled="card.busy" @click="card.signIn">Try again</button>
        </div>
      </template>
    </div>

    <div class="f6-foot">Ships signed with Sulla and updates with it · <button type="button" class="mk-link" @click="openLicenses">Open-source licenses</button></div>
  </PrefCard>
</template>

<style scoped>
.tailscale-card-body { display: grid; gap: 10px; padding: 14px 18px; font-size: 13px; }
.ts-pill { white-space: nowrap; border-radius: 999px; padding: 3px 9px; font-size: 11px; font-weight: 600; }
.ts-pill.ok { background: var(--bg-success); color: var(--text-success); }
.ts-pill.muted { background: rgba(148, 163, 184, .14); color: var(--text-secondary); }
.ts-pill.warn { background: var(--bg-warning); color: var(--text-warning); }
.ts-pill.bad { background: var(--bg-error); color: var(--text-error); }
.f6-lead { margin: 0; color: var(--text-secondary); font-size: 12.5px; line-height: 1.5; }
.f6-wait { display: flex; align-items: center; gap: 10px; }
.f6-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ts-btn { height: 30px; padding: 0 11px; border: 1px solid var(--border-strong); border-radius: 7px; background: var(--bg-page); color: var(--text-primary); font: 500 12.5px var(--font-body); cursor: pointer; transition: transform .12s var(--ease-std), background .12s; }
.ts-btn:hover:not(:disabled) { background: var(--bg-surface); }
.ts-btn:active:not(:disabled) { transform: scale(.97); }
.ts-btn:disabled { opacity: .45; cursor: not-allowed; }
.ts-btn.pri { border-color: var(--accent); background: var(--accent); color: #fff; }
.ts-btn.pri:hover:not(:disabled) { background: var(--accent-primary-hover); }
.f6-other { display: flex; align-items: center; gap: 14px; padding-top: 12px; border-top: 1px solid var(--border-default); }
.ts-qr { width: 88px; height: 88px; padding: 6px; flex: none; overflow: hidden; border-radius: 8px; background: #fff; }
.ts-qr :deep(svg) { display: block; width: 100%; height: 100%; }
.f6-other-t { display: grid; gap: 6px; min-width: 0; }
.f6-url { display: block; max-width: 100%; overflow: hidden; padding: 4px 8px; border-radius: 6px; background: var(--bg-surface-alt); color: var(--text-primary); font: 12px var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
.mk-small { color: var(--text-secondary); font-size: 11.5px; line-height: 1.4; }
.copy-error { color: var(--text-error); font-size: 11.5px; }
.f6-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 16px; margin: 0; font-size: 12.5px; }
.f6-kv dt { color: var(--text-secondary); }
.f6-kv dd { margin: 0; overflow-wrap: anywhere; }
.f6-src { display: flex; align-items: center; gap: 8px; color: var(--text-secondary); font-size: 12px; }
.mk-dot { display: inline-block; width: 8px; height: 8px; flex: none; border-radius: 50%; background: var(--text-muted); }
.mk-dot.spin { border: 2px solid var(--border-default); border-top-color: var(--accent); background: transparent; animation: spin .7s linear infinite; }
.mk-dot.ok { background: var(--status-success); }
.mk-dot.off { background: var(--text-muted); }
.f6-err { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border: 1px solid color-mix(in srgb, var(--status-error) 30%, transparent); border-radius: 8px; background: var(--bg-error); font-size: 12.5px; line-height: 1.45; }
.f6-err b { display: block; font-weight: 600; }
.f6-err svg.ic { width: 16px; height: 16px; flex: none; margin-top: 1px; fill: none; stroke: currentColor; stroke-width: 1.4; color: var(--text-error); }
.f6-foot { padding: 10px 18px; border-top: 1px solid var(--border-default); color: var(--text-muted); font-size: 11.5px; }
.mk-link { padding: 0; border: 0; background: none; color: var(--text-link); font: inherit; cursor: pointer; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (max-width: 520px) {
  .f6-other { align-items: flex-start; }
  .ts-qr { width: 72px; height: 72px; }
}
</style>
