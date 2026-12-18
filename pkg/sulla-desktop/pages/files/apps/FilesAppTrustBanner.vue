<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
-->
<template>
  <section
    v-if="visible"
    class="files-app-banner"
    :class="toneClass"
    role="region"
    :aria-label="bannerAriaLabel"
  >
    <template v-if="inspect.rootFolderRejectedReason">
      <div class="files-app-banner__row">
        <span class="files-app-banner__dot files-app-banner__dot--warning" aria-hidden="true" />
        <p class="files-app-banner__message">
          <strong>Files App needs its own folder.</strong>
          Move this app into its own subfolder to grant Files App access.
        </p>
      </div>
    </template>

    <template v-else-if="inspect.hasManifest && !inspect.valid">
      <div class="files-app-banner__row">
        <span class="files-app-banner__dot files-app-banner__dot--error" aria-hidden="true" />
        <p class="files-app-banner__message">
          <strong>Invalid _sulla-app.yaml:</strong>
          {{ inspect.validationError || 'Manifest validation failed.' }}
        </p>
      </div>
    </template>

    <template v-else-if="inspect.hasManifest && !inspect.pageAllowed">
      <div class="files-app-banner__row">
        <span class="files-app-banner__dot files-app-banner__dot--warning" aria-hidden="true" />
        <p class="files-app-banner__message">
          <strong>{{ appName }}</strong>
          <span>This page ({{ inspect.requestedPage }}) is not listed in _sulla-app.yaml.</span>
        </p>
      </div>
    </template>

    <template v-else-if="inspect.grantStatus === 'granted'">
      <div class="files-app-banner__row files-app-banner__row--compact">
        <div class="files-app-banner__meta">
          <span class="files-app-banner__dot files-app-banner__dot--active" aria-hidden="true" />
          <strong class="files-app-banner__title">{{ appName }}</strong>
          <span v-if="inspect.rootFolder" class="files-app-banner__pill">{{ inspect.rootFolder }}</span>
          <span
            v-if="agentLabel"
            class="files-app-banner__pill"
            :class="{ 'files-app-banner__pill--warning': inspect.agentAvailable === false }"
            :title="inspect.agentAvailable === false ? agentUnavailableMessage : undefined"
          >
            {{ agentLabel }}<template v-if="inspect.agentAvailable === false"> · unavailable</template>
          </span>
        </div>
        <div class="files-app-banner__actions">
          <button
            v-if="chatBusy"
            type="button"
            class="files-app-banner__btn files-app-banner__btn--warning"
            :disabled="busy"
            @click="emit('stop-chat')"
          >
            Stop chat
          </button>
          <button
            v-if="pageUpdated"
            type="button"
            class="files-app-banner__btn files-app-banner__btn--accent-soft"
            :disabled="busy"
            @click="emit('reload-page')"
          >
            Page updated · Reload
          </button>
          <button
            type="button"
            class="files-app-banner__btn"
            :disabled="busy"
            @click="emit('revoke')"
          >
            Revoke
          </button>
        </div>
      </div>
    </template>

    <template v-else-if="needsApproval">
      <div class="files-app-banner__row">
        <div class="files-app-banner__summary">
          <div class="files-app-banner__heading">
            <span class="files-app-banner__dot files-app-banner__dot--accent" aria-hidden="true" />
            <strong class="files-app-banner__title">{{ appName }}</strong>
            <span v-if="inspect.rootFolder" class="files-app-banner__pill">{{ inspect.rootFolder }}</span>
            <span v-if="pageCount > 1" class="files-app-banner__pill">{{ pageCount }} pages</span>
          </div>
          <p v-if="inspect.grantStatus === 'manifest-changed'" class="files-app-banner__notice">
            Permissions in _sulla-app.yaml changed. Review and allow again to reconnect this app.
          </p>
          <p v-else-if="inspect.grantStatus === 'denied'" class="files-app-banner__notice">
            Access was denied. Showing read-only preview until you allow it.
          </p>
          <div v-if="capabilityPills.length" class="files-app-banner__caps">
            <span
              v-for="pill in capabilityPills"
              :key="pill"
              class="files-app-banner__cap"
            >{{ pill }}</span>
          </div>
          <p v-if="inspect.agentAvailable === false" class="files-app-banner__warning" role="status">
            {{ agentUnavailableMessage }}
          </p>
        </div>
        <div class="files-app-banner__actions">
          <button
            type="button"
            class="files-app-banner__btn files-app-banner__btn--primary"
            :disabled="busy"
            @click="emit('allow')"
          >
            Allow
          </button>
          <button
            type="button"
            class="files-app-banner__btn"
            :disabled="busy"
            @click="emit('deny')"
          >
            Deny
          </button>
        </div>
      </div>
    </template>

    <p v-if="error" class="files-app-banner__error" role="alert">
      {{ error }}
    </p>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { FilesAppInspectResult } from '@pkg/shared/filesAppBridge';

const props = defineProps<{
  inspect:      FilesAppInspectResult;
  chatBusy?:    boolean;
  pageUpdated?: boolean;
  busy?:        boolean;
  error?:       string;
}>();

const emit = defineEmits<{
  allow:         [];
  deny:          [];
  revoke:        [];
  'stop-chat':   [];
  'reload-page': [];
}>();

const visible = computed(() => Boolean(props.inspect.hasManifest || props.inspect.rootFolderRejectedReason));
const appName = computed(() => props.inspect.manifest?.name || 'Files App');
const pageCount = computed(() => props.inspect.manifest?.allowedPages?.length ?? 0);
const needsApproval = computed(() => (
  props.inspect.hasManifest
  && props.inspect.valid
  && props.inspect.pageAllowed
  && (
    props.inspect.grantStatus === 'none'
    || props.inspect.grantStatus === 'denied'
    || props.inspect.grantStatus === 'manifest-changed'
  )
));

const agentLabel = computed(() => {
  const chat = props.inspect.manifest?.chat;
  if (!chat?.enabled || !chat.agentId) return '';
  return `Agent: ${ chat.agentId }`;
});

const agentUnavailableMessage = computed(() => (
  props.inspect.agentUnavailableReason || 'The pinned agent for this app is currently unavailable.'
));

const capabilityPills = computed(() => {
  const manifest = props.inspect.manifest;
  if (!manifest) return [];
  const pills: string[] = [];
  if (manifest.files.enabled) {
    if (manifest.files.read.length) {
      pills.push(`Read: ${ manifest.files.read.join(', ') }`);
    }
    if (manifest.files.write.length) {
      pills.push(`Write: ${ manifest.files.write.join(', ') }`);
    }
  }
  if (manifest.chat.enabled && manifest.chat.agentId) {
    pills.push(`Chat: ${ manifest.chat.agentId }`);
  }
  return pills;
});

const toneClass = computed(() => {
  if (props.inspect.rootFolderRejectedReason) return 'files-app-banner--warning';
  if (props.inspect.hasManifest && !props.inspect.valid) return 'files-app-banner--error';
  if (props.inspect.grantStatus === 'granted') return 'files-app-banner--granted';
  if (props.inspect.grantStatus === 'manifest-changed') return 'files-app-banner--warning';
  return 'files-app-banner--prompt';
});

const bannerAriaLabel = computed(() => `Files App permissions for ${ appName.value }`);
</script>

<style scoped>
.files-app-banner {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 12.5px;
  line-height: 1.4;
}

.files-app-banner--warning {
  background: color-mix(in srgb, var(--status-warning) 9%, var(--bg-surface));
  border-bottom-color: color-mix(in srgb, var(--status-warning) 35%, var(--border-default));
}

.files-app-banner--error {
  background: color-mix(in srgb, var(--status-error) 8%, var(--bg-surface));
  border-bottom-color: color-mix(in srgb, var(--status-error) 35%, var(--border-default));
}

.files-app-banner--granted {
  padding: 6px 14px;
  background: var(--bg-surface);
}

.files-app-banner__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
}

.files-app-banner__row--compact {
  flex-wrap: wrap;
}

.files-app-banner__meta,
.files-app-banner__heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}

.files-app-banner__summary {
  display: flex;
  flex: 1 1 240px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.files-app-banner__title {
  font-weight: 600;
  color: var(--text-primary);
}

.files-app-banner__message {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text-primary);
}

.files-app-banner__notice {
  margin: 0;
  color: var(--text-secondary);
}

.files-app-banner__warning {
  margin: 0;
  color: var(--status-warning);
  font-weight: 500;
}

.files-app-banner__error {
  margin: 0;
  color: var(--status-error);
  font-size: 12px;
}

.files-app-banner__dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 999px;
}

.files-app-banner__dot--active {
  background: var(--status-success, #16a34a);
}

.files-app-banner__dot--accent {
  background: var(--accent-primary);
}

.files-app-banner__dot--warning {
  background: var(--status-warning);
}

.files-app-banner__dot--error {
  background: var(--status-error);
}

.files-app-banner__pill,
.files-app-banner__cap {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--border-default);
  border-radius: 999px;
  background: var(--bg-surface-alt, var(--bg-surface));
  color: var(--text-secondary);
  font-size: 11.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.files-app-banner__pill--warning {
  border-color: color-mix(in srgb, var(--status-warning) 45%, var(--border-default));
  color: var(--status-warning);
}

.files-app-banner__caps {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.files-app-banner__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.files-app-banner__btn {
  padding: 4px 10px;
  border: 1px solid var(--border-default);
  border-radius: 7px;
  background: var(--bg-surface);
  color: var(--text-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.files-app-banner__btn:hover:not(:disabled) {
  background: var(--bg-surface-hover, var(--bg-surface-alt, var(--bg-surface)));
}

.files-app-banner__btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.files-app-banner__btn--primary {
  border-color: var(--accent-primary);
  background: var(--accent-primary);
  color: #fff;
}

.files-app-banner__btn--primary:hover:not(:disabled) {
  background: var(--accent-primary-hover, var(--accent-primary));
}

.files-app-banner__btn--accent-soft {
  border-color: color-mix(in srgb, var(--accent-primary) 45%, var(--border-default));
  color: var(--accent-primary);
}

.files-app-banner__btn--warning {
  border-color: color-mix(in srgb, var(--status-warning) 50%, var(--border-default));
  color: var(--status-warning);
}
</style>
