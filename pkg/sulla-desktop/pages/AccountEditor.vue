<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="account-editor">
    <!-- Header bar -->
    <div class="editor-header">
      <button
        type="button"
        class="editor-back-btn"
        @click="$emit('back')"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          class="h-4 w-4"
        >
          <path d="M15 18l-6-6 6-6" />
        </svg>
        Back to Vault
      </button>
    </div>

    <!-- Scrollable content -->
    <div class="editor-scroll">
      <div class="editor-noir-copy">
        <p>Vault entry</p>
        <h1>{{ isEditing ? 'The details behind this connection.' : 'Add a key to your vault.' }}</h1>
        <span>Secrets stay masked until you choose to reveal them.</span>
      </div>
      <!-- Loading -->
      <div
        v-if="loading"
        class="editor-loading"
      >
        <div class="editor-loading-spinner" />
        <span>Loading account...</span>
      </div>

      <template v-else-if="integration">
        <!-- Hero card: integration identity + status -->
        <div class="editor-hero">
          <div class="editor-hero-icon">
            <img
              v-if="integrationIcon"
              :src="integrationIcon"
              :alt="integration.name"
              class="h-full w-full object-contain"
            >
            <span
              v-else
              class="editor-hero-icon-fallback"
            >{{ integration.name.slice(0, 2).toUpperCase() }}</span>
          </div>
          <div class="editor-hero-info">
            <h1 class="editor-hero-title">
              {{ isEditing ? accountLabel : integration.name }}
            </h1>
            <p class="editor-hero-subtitle">
              {{ isEditing ? integration.name : integration.description }}
            </p>
            <div
              v-if="isEditing"
              class="editor-hero-badges"
            >
              <span class="editor-badge editor-badge-connected">Connected</span>
              <span class="editor-badge editor-badge-type">{{ integration.category }}</span>
            </div>
          </div>
        </div>

        <!-- OAuth section -->
        <div
          v-if="integration.authType === 'oauth' || integration.oauth"
          class="editor-card"
        >
          <button
            type="button"
            class="editor-oauth-btn"
            :disabled="saving"
            @click="handleOAuthConnect"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              class="h-4 w-4"
            >
              <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
              <polyline points="10 17 15 12 10 7" />
              <line
                x1="15"
                y1="12"
                x2="3"
                y2="12"
              />
            </svg>
            {{ isEditing ? 'Reconnect' : 'Sign in with' }} {{ integration.name }}
          </button>
          <p
            v-if="oauthError"
            class="editor-error-text mt-3"
          >
            {{ oauthError }}
          </p>
          <div
            v-if="integration.properties && integration.properties.length > 0"
            class="editor-divider"
          >
            <span>or enter credentials manually</span>
          </div>
        </div>

        <!-- Credentials card -->
        <div class="editor-card">
          <div class="editor-card-header">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              class="editor-card-header-icon"
            >
              <rect
                x="3"
                y="11"
                width="18"
                height="11"
                rx="2"
                ry="2"
              />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
            <h2 class="editor-card-title">
              {{ isEditing ? 'Credentials' : 'New Connection' }}
            </h2>
          </div>

          <!-- Account label (always editable) -->
          <div class="editor-field">
            <label class="editor-label">
              Account Name <span
                v-if="!isEditing"
                class="editor-required"
              >*</span>
            </label>
            <input
              v-model="accountLabel"
              type="text"
              placeholder="e.g. Work Account, Personal"
              class="editor-input"
              :class="{ 'editor-input-error': errors.__account_label }"
            >
            <p class="editor-hint">
              A friendly name to identify this connection in your vault
            </p>
            <p
              v-if="errors.__account_label"
              class="editor-error-text"
            >
              {{ errors.__account_label }}
            </p>
          </div>

          <!-- Property fields -->
          <div
            v-for="property in visibleProperties"
            :key="property.key"
            class="editor-field"
          >
            <label
              :for="'field-' + property.key"
              class="editor-label"
            >
              {{ property.title }}
              <span
                v-if="property.required"
                class="editor-required"
              >*</span>
            </label>

            <!-- Select field -->
            <div
              v-if="property.type === 'select'"
              class="editor-select-wrap"
            >
              <select
                :id="'field-' + property.key"
                v-model="formData[property.key]"
                class="editor-select"
                :class="{ 'editor-input-error': errors[property.key] }"
                :disabled="selectOptionsLoading[property.key]"
                @change="markPropertyTouched(property.key)"
              >
                <option
                  value=""
                  disabled
                >
                  {{ selectOptionsLoading[property.key] ? 'Loading options...' : (property.placeholder || 'Choose...') }}
                </option>
                <option
                  v-for="opt in selectOptions[property.key]"
                  :key="opt.value"
                  :value="opt.value"
                >
                  {{ opt.label }}{{ opt.description ? ` — ${opt.description}` : '' }}
                </option>
              </select>
              <button
                type="button"
                class="editor-select-refresh"
                title="Refresh options"
                @click="fetchSelectOptions(property)"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class="h-3.5 w-3.5"
                >
                  <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                  <path d="M3 3v5h5" />
                </svg>
              </button>
            </div>

            <!-- Password field with eye toggle + generate button -->
            <div
              v-else-if="property.type === 'password'"
              class="editor-password-wrap"
            >
              <input
                :id="'field-' + property.key"
                v-model="formData[property.key]"
                :type="passwordVisible[property.key] ? 'text' : 'password'"
                :placeholder="property.placeholder || '••••••••'"
                class="editor-input editor-input-password"
                :class="{ 'editor-input-error': errors[property.key] }"
                @blur="onDependencyFieldBlur(property.key)"
                @input="markPropertyTouched(property.key)"
              >
              <button
                type="button"
                class="editor-gen-btn"
                title="Generate password"
                @click="$emit('open-generator', property.key)"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class="h-3.5 w-3.5"
                >
                  <rect
                    x="2"
                    y="4"
                    width="20"
                    height="16"
                    rx="2"
                  />
                  <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M6 16h8" />
                </svg>
              </button>
              <button
                type="button"
                class="editor-eye-btn"
                :title="passwordVisible[property.key] ? 'Hide' : 'Show'"
                @click="passwordVisible[property.key] = !passwordVisible[property.key]"
              >
                <svg
                  v-if="!passwordVisible[property.key]"
                  xmlns="http://www.w3.org/2000/svg"
                  class="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
                <svg
                  v-else
                  xmlns="http://www.w3.org/2000/svg"
                  class="h-4 w-4"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  stroke-width="2"
                >
                  <path d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                </svg>
              </button>
            </div>

            <!-- Notes field as textarea -->
            <textarea
              v-else-if="property.key === 'notes'"
              :id="'field-' + property.key"
              v-model="formData[property.key]"
              :placeholder="property.placeholder"
              rows="3"
              class="editor-input editor-textarea"
              :class="{ 'editor-input-error': errors[property.key] }"
              @input="markPropertyTouched(property.key)"
            />

            <!-- Standard input -->
            <input
              v-else
              :id="'field-' + property.key"
              v-model="formData[property.key]"
              :type="property.type"
              :placeholder="property.placeholder"
              class="editor-input"
              :class="{ 'editor-input-error': errors[property.key] }"
              @blur="onDependencyFieldBlur(property.key)"
              @input="markPropertyTouched(property.key)"
            >

            <p
              v-if="property.hint"
              class="editor-hint"
            >
              {{ property.hint }}
            </p>
            <p
              v-if="errors[property.key]"
              class="editor-error-text"
            >
              {{ errors[property.key] }}
            </p>
          </div>
        </div>

        <!-- Extra URLs card -->
        <div class="editor-card">
          <div class="editor-card-header">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              class="editor-card-header-icon"
            >
              <path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71" />
              <path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71" />
            </svg>
            <h2 class="editor-card-title">
              Additional URLs
            </h2>
          </div>
          <p class="editor-hint mb-3">
            Add alternate login pages or related URLs for this account.
          </p>
          <div
            v-for="(url, idx) in extraUrls"
            :key="'url-' + idx"
            class="editor-field"
          >
            <div class="editor-inline-row">
              <input
                v-model="extraUrls[idx].value"
                type="url"
                placeholder="https://example.com/alternate-login"
                class="editor-input"
              >
              <button
                type="button"
                class="editor-inline-remove"
                title="Remove"
                @click="extraUrls.splice(idx, 1)"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class="h-4 w-4"
                >
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>
          <button
            type="button"
            class="editor-add-btn"
            @click="extraUrls.push({ value: '' })"
          >
            + Add URL
          </button>
        </div>

        <!-- Custom Properties card -->
        <div class="editor-card">
          <div class="editor-card-header">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.5"
              class="editor-card-header-icon"
            >
              <path d="M12 3v18M3 12h18" />
            </svg>
            <h2 class="editor-card-title">
              Custom Fields
            </h2>
          </div>
          <p class="editor-hint mb-3">
            Add additional information like security questions, PINs, or recovery codes.
          </p>
          <div
            v-for="(cp, idx) in customProperties"
            :key="'cp-' + idx"
            class="editor-field"
          >
            <div class="editor-inline-row editor-custom-row">
              <input
                v-model="customProperties[idx].key"
                type="text"
                placeholder="Field name"
                class="editor-input editor-custom-key"
              >
              <input
                v-model="customProperties[idx].value"
                type="text"
                placeholder="Value"
                class="editor-input editor-custom-value"
              >
              <button
                type="button"
                class="editor-inline-remove"
                title="Remove"
                @click="customProperties.splice(idx, 1)"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  class="h-4 w-4"
                >
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>
          <button
            type="button"
            class="editor-add-btn"
            @click="customProperties.push({ key: '', value: '' })"
          >
            + Add Field
          </button>
        </div>

        <div
          v-if="saveFeedback"
          class="editor-save-feedback"
        >
          <p
            :class="saveFeedback.error ? 'editor-error-text' : 'editor-success-text'"
            :role="saveFeedback.error ? 'alert' : 'status'"
          >
            {{ saveFeedback.message }}
          </p>
          <button
            v-if="saveFeedback.openVault"
            type="button"
            class="editor-btn-secondary"
            @click="openOwnerVaultEditor"
          >
            Open in Password Vault
          </button>
        </div>

        <!-- Actions card -->
        <div class="editor-actions">
          <button
            type="button"
            class="editor-btn-primary"
            :disabled="saving"
            @click="handleSave"
          >
            <svg
              v-if="saving && !saveFeedback"
              class="animate-spin h-4 w-4"
              fill="none"
              viewBox="0 0 24 24"
            >
              <circle
                class="opacity-25"
                cx="12"
                cy="12"
                r="10"
                stroke="currentColor"
                stroke-width="4"
              />
              <path
                class="opacity-75"
                fill="currentColor"
                d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
              />
            </svg>
            {{ saveFeedback && !saveFeedback.error && saveFeedback.message === 'Saved.' ? 'Saved' : (saving ? 'Saving...' : (isEditing ? 'Save Changes' : 'Connect Account')) }}
          </button>
          <button
            type="button"
            class="editor-btn-secondary"
            @click="$emit('back')"
          >
            Cancel
          </button>
        </div>

        <!-- Danger zone (edit mode only) -->
        <div
          v-if="isEditing"
          class="editor-danger"
        >
          <div class="editor-danger-inner">
            <div>
              <h3 class="editor-danger-title">
                Remove Connection
              </h3>
              <p class="editor-danger-desc">
                This will permanently delete this account and all its saved credentials.
              </p>
            </div>
            <button
              type="button"
              class="editor-btn-danger"
              :disabled="saving"
              @click="handleDelete"
            >
              Delete Account
            </button>
          </div>
        </div>

        <!-- Installation guide (collapsible) -->
        <details
          v-if="integration.installationGuide"
          class="editor-guide"
        >
          <summary class="editor-guide-summary">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              class="h-4 w-4"
            >
              <circle
                cx="12"
                cy="12"
                r="10"
              />
              <path d="M12 16v-4" />
              <path d="M12 8h.01" />
            </svg>
            Setup Guide
          </summary>
          <div class="editor-guide-content">
            <p
              v-if="integration.installationGuide.description"
              class="editor-guide-desc"
            >
              {{ integration.installationGuide.description }}
            </p>
            <div
              v-for="(step, i) in integration.installationGuide.steps"
              :key="i"
              class="editor-guide-step"
            >
              <div class="editor-guide-step-num">
                {{ i + 1 }}
              </div>
              <div class="editor-guide-step-body">
                <h4 class="editor-guide-step-title">
                  {{ step.title }}
                </h4>
                <pre class="editor-guide-step-content">{{ step.content }}</pre>
              </div>
            </div>
          </div>
        </details>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onBeforeUnmount, onMounted, watch } from 'vue';

import { integrations as baseCatalog } from '@pkg/agent/integrations/catalog';
import type { Integration } from '@pkg/agent/integrations/types';
import { getExtensionService } from '@pkg/agent/services/ExtensionService';
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';
import type { ClaudeReconnectRequiredEvent } from '@pkg/agent/languagemodels/credentials/ClaudeAuthFailureCoordinator';
import { useOAuthConnection } from '@pkg/composables/useOAuthConnection';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { usesContainerVaultAuthority } from '@pkg/vault-broker';

const props = defineProps<{
  integrationId:    string;
  accountId?:       string;
  embedded?:        boolean;
  prefillPassword?: string;
}>();

const emit = defineEmits<{
  back:             [];
  saved:            [accountId: string];
  deleted:          [];
  'open-generator': [fieldKey: string];
}>();

const integrationService = getIntegrationService();
const integration = ref<Integration | null>(null);
const oauthConnection = useOAuthConnection(
  () => integration.value?.id || props.integrationId,
  () => integration.value?.name || 'The provider',
);
const loading = ref(true);
const saving = ref(false);

const isEditing = computed(() => !!props.accountId);

// Form state
const accountLabel = ref('');
const originalAccountLabel = ref('');
const formData = ref<Record<string, string>>({});
const originalFormData = ref<Record<string, string>>({});
const touchedProperties = ref(new Set<string>());
const errors = ref<Record<string, string>>({});
const saveFeedback = ref<{ message: string; error: boolean; openVault?: boolean } | null>(null);
const accountRevision = ref<number | null>(null);
const accountRevisionError = ref('');
let accountLoadGeneration = 0;
let accountRevisionPromise: Promise<number | null> | null = null;
const passwordVisible = ref<Record<string, boolean>>({});
const oauthError = ref('');

// Select state
const selectOptions = ref<Record<string, { value: string; label: string; description?: string }[]>>({});
const selectOptionsLoading = ref<Record<string, boolean>>({});

// Extra URLs (beyond the primary website_url)
const extraUrls = ref<{ property?: string; value: string }[]>([]);
const originalExtraUrls = ref<Record<string, string>>({});

// Custom properties (user-defined key-value pairs)
const customProperties = ref<{ property?: string; originalKey?: string; key: string; value: string }[]>([]);
const originalCustomProperties = ref<Record<string, string>>({});

const visibleProperties = computed(() => {
  if (!integration.value?.properties) return [];
  return integration.value.properties;
});

const integrationIcon = computed(() => {
  if (!integration.value?.icon) return null;
  try {
    return require(`@pkg/assets/images/${ integration.value.icon }`);
  } catch {
    return null;
  }
});

async function loadIntegration() {
  const generation = ++accountLoadGeneration;
  accountRevision.value = null;
  accountRevisionError.value = '';
  accountRevisionPromise = null;
  loading.value = true;
  try {
    await integrationService.initialize();
    const extensionService = getExtensionService();
    await extensionService.initialize();
    if (generation !== accountLoadGeneration) return;
    const catalog: Record<string, Integration> = { ...baseCatalog };
    for (const ext of extensionService.getExtensionIntegrations()) {
      catalog[ext.id] = ext;
    }

    integration.value = catalog[props.integrationId] || null;

    if (integration.value?.properties) {
      const hasLlmAccess = integration.value.properties.some(p => p.key === 'llm_access');
      if (!hasLlmAccess) {
        integration.value = {
          ...integration.value,
          properties: [
            ...integration.value.properties,
            {
              key:         'llm_access',
              title:       'AI Access Level',
              hint:        'Controls what the AI agent can see and do with this credential',
              type:        'select' as const,
              required:    false,
              placeholder: 'autofill',
              selectBoxId: 'vault_llm_access',
            },
          ],
        };
      }
    }

    if (props.accountId && integration.value) {
      if (usesContainerVaultAuthority()) {
        accountRevisionPromise = ipcRenderer.invoke('vault:integration-account-revision', {
          integrationId: props.integrationId,
          accountId:     props.accountId,
        }).then(result => {
          if (!Number.isSafeInteger(result?.revision) || result.revision < 1) {
            throw new Error('The Vault could not confirm this account revision.');
          }
          if (generation === accountLoadGeneration) accountRevision.value = result.revision;
          return result.revision;
        }).catch(error => {
          if (generation === accountLoadGeneration) {
            accountRevisionError.value = error instanceof Error
              ? error.message
              : 'Could not verify this account before saving.';
          }
          return null;
        });
        // Capture the revision before form values are loaded. A later write conflicts
        // rather than replaying a stale field over a newer owner edit.
        await accountRevisionPromise;
      }
      if (generation !== accountLoadGeneration) return;
      const formValues = await integrationService.getFormValues(props.integrationId, props.accountId);
      if (generation !== accountLoadGeneration) return;
      const data: Record<string, string> = {};
      const loadedExtraUrls: { property: string; value: string }[] = [];
      const loadedCustomProps: { property: string; originalKey: string; key: string; value: string }[] = [];

      for (const fv of formValues) {
        // Extra URLs (website_url_2, website_url_3, ...)
        if (fv.property.startsWith('website_url_')) {
          loadedExtraUrls.push({ property: fv.property, value: fv.value });
        // Custom properties (custom_*)
        } else if (fv.property.startsWith('custom_')) {
          const key = fv.property.replace('custom_', '').replace(/_/g, ' ');
          loadedCustomProps.push({
            property:    fv.property,
            originalKey: key,
            key,
            value:       fv.value,
          });
        } else {
          data[fv.property] = fv.value;
        }
      }

      formData.value = data;
      originalFormData.value = { ...data };
      loadedExtraUrls.sort((left, right) => left.property.localeCompare(right.property, undefined, { numeric: true }));
      extraUrls.value = loadedExtraUrls;
      originalExtraUrls.value = Object.fromEntries(loadedExtraUrls.map(({ property, value }) => [property, value]));
      customProperties.value = loadedCustomProps;
      originalCustomProperties.value = Object.fromEntries(loadedCustomProps.map(({ property, value }) => [property, value]));
      const label = await integrationService.getAccountLabel(props.integrationId, props.accountId);
      if (generation !== accountLoadGeneration) return;
      accountLabel.value = label;
      originalAccountLabel.value = label;
    }

    fetchAllSelectOptions();
  } catch (err) {
    if (generation === accountLoadGeneration) console.error('[AccountEditor] Failed to load:', err);
  } finally {
    if (generation === accountLoadGeneration) loading.value = false;
  }
}

async function fetchSelectOptions(property: { key: string; selectBoxId?: string; selectDependsOn?: string[] }) {
  if (!integration.value || !property.selectBoxId) return;
  selectOptionsLoading.value[property.key] = true;
  try {
    const depValues: Record<string, string> = {};
    for (const depKey of (property.selectDependsOn ?? [])) {
      if (formData.value[depKey]) depValues[depKey] = formData.value[depKey];
    }
    const options = await integrationService.getSelectOptions(
      property.selectBoxId, props.integrationId, props.accountId || 'default', depValues,
    );
    selectOptions.value[property.key] = options;
  } catch {
    selectOptions.value[property.key] = [];
  } finally {
    selectOptionsLoading.value[property.key] = false;
  }
}

function fetchAllSelectOptions() {
  if (!integration.value?.properties) return;
  for (const prop of integration.value.properties) {
    if (prop.type === 'select' && prop.selectBoxId) fetchSelectOptions(prop);
  }
}

function onDependencyFieldBlur(changedKey: string) {
  if (!integration.value?.properties) return;
  for (const prop of integration.value.properties) {
    if (prop.type === 'select' && prop.selectDependsOn?.includes(changedKey)) {
      fetchSelectOptions(prop);
    }
  }
}

function markPropertyTouched(propertyKey: string) {
  touchedProperties.value.add(propertyKey);
}

function validateForm(): boolean {
  errors.value = {};
  let valid = true;
  if (!isEditing.value) {
    if (!accountLabel.value.trim()) {
      errors.value.__account_label = 'Account label is required';
      valid = false;
    }
  }
  if (integration.value?.properties) {
    for (const prop of integration.value.properties) {
      const val = formData.value[prop.key] || '';
      if (prop.required && !val.trim()) {
        errors.value[prop.key] = `${ prop.title } is required`;
        valid = false;
      }
      if (val && prop.validation) {
        if (prop.validation.pattern && !new RegExp(prop.validation.pattern).test(val)) {
          errors.value[prop.key] = `${ prop.title } format is invalid`;
          valid = false;
        }
        if (prop.validation.minLength && val.length < prop.validation.minLength) {
          errors.value[prop.key] = `${ prop.title } must be at least ${ prop.validation.minLength } characters`;
          valid = false;
        }
        if (prop.validation.maxLength && val.length > prop.validation.maxLength) {
          errors.value[prop.key] = `${ prop.title } must be no more than ${ prop.validation.maxLength } characters`;
          valid = false;
        }
      }
    }
  }
  return valid;
}

async function handleSave() {
  saveFeedback.value = null;
  if (!integration.value) return;
  if (usesContainerVaultAuthority() && !isEditing.value) {
    saveFeedback.value = {
      message: 'This form cannot create credentials while the isolated Vault owns them. Use the guided Integrations connect flow instead.',
      error:   true,
    };
    return;
  }
  if (!validateForm()) return;
  saving.value = true;
  try {
    const targetAccountId = isEditing.value
      ? props.accountId!
      : accountLabel.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    const inputs: { integration_id: string; account_id: string; property: string; value: string }[] = [];
    const visiblePropertyKeys = new Set(visibleProperties.value.map(property => property.key));
    for (const [key, value] of Object.entries(formData.value)) {
      if (isEditing.value) {
        if (!visiblePropertyKeys.has(key) || value === originalFormData.value[key]) continue;
        // Some legacy form readers return a display mask instead of a secret.
        // A mask is never an edit unless the user actually typed it.
        if (/^[•●∙*]{4,}$/u.test(value) && !touchedProperties.value.has(key)) continue;
      }
      inputs.push({
        integration_id: props.integrationId,
        account_id:     targetAccountId,
        property:       key,
        value,
      });
    }

    const propertiesToDelete = new Set<string>();
    if (isEditing.value) {
      const currentCustomProperties = new Set(customProperties.value.map(property => property.property).filter((property): property is string => !!property));
      for (const customProperty of customProperties.value) {
        const key = customProperty.key.trim();
        const property = customProperty.property && key === customProperty.originalKey
          ? customProperty.property
          : key ? `custom_${ key.toLowerCase().replace(/[^a-z0-9]+/g, '_') }` : '';
        const originalValue = customProperty.property ? originalCustomProperties.value[customProperty.property] : undefined;

        if (!key) {
          if (customProperty.property && originalValue !== undefined) propertiesToDelete.add(customProperty.property);
          continue;
        }
        if (!customProperty.value.trim()) {
          if (customProperty.property && originalValue !== undefined && (property !== customProperty.property || customProperty.value !== originalValue)) {
            propertiesToDelete.add(customProperty.property);
          }
          continue;
        }

        if (!customProperty.property || property !== customProperty.property) {
          inputs.push({ integration_id: props.integrationId, account_id: targetAccountId, property, value: customProperty.value });
          if (customProperty.property) propertiesToDelete.add(customProperty.property);
        } else if (customProperty.value !== originalValue) {
          inputs.push({ integration_id: props.integrationId, account_id: targetAccountId, property, value: customProperty.value });
        }
      }
      for (const property of Object.keys(originalCustomProperties.value)) {
        if (!currentCustomProperties.has(property)) propertiesToDelete.add(property);
      }
    } else {
      for (const customProperty of customProperties.value) {
        if (!customProperty.key.trim() || !customProperty.value.trim()) continue;
        inputs.push({
          integration_id: props.integrationId,
          account_id:     targetAccountId,
          property:       `custom_${ customProperty.key.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_') }`,
          value:          customProperty.value,
        });
      }
    }

    let nextUrlIndex = 2;
    const usedUrlProperties = new Set([
      ...Object.keys(originalExtraUrls.value),
      ...extraUrls.value.map(url => url.property).filter((property): property is string => !!property),
    ]);
    const nextUrlProperty = () => {
      while (usedUrlProperties.has(`website_url_${ nextUrlIndex }`)) nextUrlIndex++;
      const property = `website_url_${ nextUrlIndex++ }`;
      usedUrlProperties.add(property);
      return property;
    };

    if (isEditing.value) {
      const currentUrlProperties = new Set(extraUrls.value.map(url => url.property).filter((property): property is string => !!property));
      for (const url of extraUrls.value) {
        if (!url.value.trim()) {
          if (url.property && originalExtraUrls.value[url.property] !== undefined && originalExtraUrls.value[url.property] !== url.value) {
            propertiesToDelete.add(url.property);
          }
          continue;
        }
        if (!url.property) {
          const property = nextUrlProperty();
          inputs.push({ integration_id: props.integrationId, account_id: targetAccountId, property, value: url.value });
        } else if (url.value !== originalExtraUrls.value[url.property]) {
          inputs.push({ integration_id: props.integrationId, account_id: targetAccountId, property: url.property, value: url.value });
        }
      }
      for (const property of Object.keys(originalExtraUrls.value)) {
        if (!currentUrlProperties.has(property)) propertiesToDelete.add(property);
      }
    } else {
      for (const url of extraUrls.value) {
        if (!url.value.trim()) continue;
        inputs.push({
          integration_id: props.integrationId,
          account_id:     targetAccountId,
          property:       `website_url_${ nextUrlIndex++ }`,
          value:          url.value,
        });
      }
    }

    const label = accountLabel.value.trim();
    const labelChanged = !!label && (!isEditing.value || label !== originalAccountLabel.value);

    if (isEditing.value) {
      const hasChanges = inputs.length > 0 || propertiesToDelete.size > 0 || labelChanged;
      if (!hasChanges) {
        saveFeedback.value = { message: 'No changes to save.', error: false };
        return;
      }
      if (usesContainerVaultAuthority()) {
        const expectedRevision = accountRevision.value;
        if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
          throw new Error(accountRevisionError.value || 'Could not verify this account before saving. Reopen the account and try again.');
        }
        const saved = await ipcRenderer.invoke('vault:save-integration-account', {
          integrationId:     props.integrationId,
          accountId:         targetAccountId,
          expectedRevision,
          values:            Object.fromEntries(inputs.map(input => [input.property, input.value])),
          deletedProperties: [...propertiesToDelete],
          ...(labelChanged ? { accountLabel: label } : {}),
        });
        if (!Number.isSafeInteger(saved?.revision) || saved.revision <= expectedRevision) {
          throw new Error('The Vault did not confirm the account save.');
        }
        accountRevision.value = saved.revision;
      } else {
        if (inputs.length > 0) await integrationService.setFormValues(inputs);
        for (const property of propertiesToDelete) {
          await integrationService.deleteIntegrationValue(props.integrationId, property, targetAccountId);
        }
        if (labelChanged) await integrationService.setAccountLabel(props.integrationId, targetAccountId, label);
      }
    } else {
      if (inputs.length > 0) await integrationService.setFormValues(inputs);
      for (const property of propertiesToDelete) {
        await integrationService.deleteIntegrationValue(props.integrationId, property, targetAccountId);
      }
      if (labelChanged) await integrationService.setAccountLabel(props.integrationId, targetAccountId, label);
      await integrationService.setConnectionStatus(props.integrationId, true, targetAccountId);
      const accounts = await integrationService.getAccounts(props.integrationId);
      if (accounts.length <= 1) {
        await integrationService.setActiveAccount(props.integrationId, targetAccountId);
      }
    }
    saveFeedback.value = { message: 'Saved.', error: false };
    // The current parent navigates away on `saved`; leave the status visible in
    // this editor long enough to be read before emitting the navigation event.
    await nextTick();
    await new Promise<void>(resolve => window.setTimeout(resolve, 1_000));
    const feedbackEvent = new CustomEvent('sulla:account-save-feedback', {
      detail:    { message: 'Saved.' },
      cancelable: true,
    });
    window.dispatchEvent(feedbackEvent);
    if (feedbackEvent.defaultPrevented) saveFeedback.value = null;
    emit('saved', targetAccountId);
  } catch (err) {
    console.error('[AccountEditor] Save failed.');
    saveFeedback.value = {
      message: err instanceof Error ? err.message : 'Could not save account. Please try again.',
      error:   true,
      openVault: usesContainerVaultAuthority() && isEditing.value,
    };
  } finally {
    saving.value = false;
  }
}

function openOwnerVaultEditor() {
  if (!props.accountId) return;
  window.dispatchEvent(new CustomEvent('sulla:open-secure-vault', {
    detail: { integrationId: props.integrationId, accountId: props.accountId },
  }));
}

async function handleOAuthConnect() {
  if (!integration.value) return;
  oauthError.value = '';
  saving.value = true;

  // Claude uses the dedicated setup-token IPC behind the shared presenter.
  if (integration.value.id === 'claude-code') {
    try {
      const connected = await oauthConnection.start();
      if (!connected) {
        oauthError.value = oauthConnection.state.errorMessage;
        return;
      }
      emit('saved', 'oauth');
    } finally {
      saving.value = false;
    }
    return;
  }

  try {
    // Reconnecting refreshes the account being edited; a new sign-in uses the default one.
    const targetAccountId = props.accountId || 'oauth';
    let clientId = '';
    let clientSecret = '';
    if (integration.value.authType === 'oauth') {
      clientId = formData.value['client_id'] || '';
      clientSecret = formData.value['client_secret'] || '';
      if (!clientId || !clientSecret) {
        oauthError.value = 'Client ID and Client Secret are required.';
        saving.value = false;
        return;
      }
    }
    if (!isEditing.value) {
      await integrationService.setAccountLabel(props.integrationId, targetAccountId, integration.value.name + ' OAuth');
    }
    // Run the OAuth flow in the MAIN process so embedded-window providers
    // (Codex, Grok) can construct a BrowserWindow — undefined in the renderer.
    const connected = await oauthConnection.start({
      integrationId: props.integrationId,
      oauthProviderId: integration.value.oauthProviderId!,
      clientId,
      clientSecret,
      accountId: targetAccountId,
      extraScopes: integration.value.oauthScopes ? [...integration.value.oauthScopes] : undefined,
    });
    if (!connected) {
      oauthError.value = oauthConnection.state.errorMessage;
      return;
    }
    await integrationService.setActiveAccount(props.integrationId, targetAccountId);
    emit('saved', targetAccountId);
  } catch (err: any) {
    oauthError.value = err?.message || 'OAuth failed. Please try again.';
  } finally {
    saving.value = false;
  }
}

async function handleDelete() {
  if (!integration.value || !props.accountId) return;
  saving.value = true;
  try {
    if (integration.value.authType === 'oauth' || integration.value.oauth) {
      try { await integrationService.revokeOAuthTokens(props.integrationId, props.accountId) } catch { /* ok */ }
    }
    await integrationService.deleteAccount(props.integrationId, props.accountId);
    emit('deleted');
  } catch (err) {
    console.error('[AccountEditor] Delete failed:', err);
  } finally {
    saving.value = false;
  }
}

function onReconnectRequired(_event: unknown, payload: ClaudeReconnectRequiredEvent) {
  if (payload?.providerId !== 'claude-code' || props.integrationId !== 'claude-code') return;
  oauthError.value = payload.message;
}

onMounted(() => {
  ipcRenderer.on('provider-auth:reconnect-required' as any, onReconnectRequired);
  void loadIntegration();
});
onBeforeUnmount(() => ipcRenderer.removeListener('provider-auth:reconnect-required' as any, onReconnectRequired));

// Prefill password when returning from the generator
watch(() => props.prefillPassword, (pw) => {
  if (pw) {
    // Find the first password property and fill it
    const pwProp = integration.value?.properties?.find(p => p.type === 'password');
    if (pwProp) {
      formData.value[pwProp.key] = pw;
      markPropertyTouched(pwProp.key);
    }
  }
});

watch(() => [props.integrationId, props.accountId], () => {
  formData.value = {};
  originalFormData.value = {};
  touchedProperties.value = new Set();
  errors.value = {};
  saveFeedback.value = null;
  accountLabel.value = '';
  originalAccountLabel.value = '';
  accountRevision.value = null;
  accountRevisionError.value = '';
  accountRevisionPromise = null;
  extraUrls.value = [];
  originalExtraUrls.value = {};
  customProperties.value = [];
  originalCustomProperties.value = {};
  loadIntegration();
});
</script>

<style scoped>
.account-editor {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg-surface);
  color: var(--text-primary);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
}

/* ── Header ── */
.editor-header {
  display: flex;
  align-items: center;
  padding: 12px 20px;
  border-bottom: 1px solid var(--border-default);
  background: var(--bg-surface-alt);
}

.editor-back-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-secondary);
  background: none;
  border: none;
  cursor: pointer;
  padding: 4px 8px;
  border-radius: 6px;
  transition: color 0.15s, background 0.15s;
}

.editor-back-btn:hover {
  color: var(--text-primary);
  background: var(--bg-surface-hover);
}

/* ── Scroll area ── */
.editor-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 24px 20px 40px;
}

.editor-scroll > * + * {
  margin-top: 20px;
}

/* ── Loading ── */
.editor-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  padding: 60px 0;
  color: var(--text-muted);
  font-size: 13px;
}

.editor-loading-spinner {
  width: 24px;
  height: 24px;
  border: 2px solid var(--border-default);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.6s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* ── Hero card ── */
.editor-hero {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 20px;
  background: var(--bg-surface-alt);
  border: 1px solid var(--border-default);
  border-radius: 12px;
}

.editor-hero-icon {
  flex-shrink: 0;
  width: 48px;
  height: 48px;
  border-radius: 12px;
  overflow: hidden;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  display: flex;
  align-items: center;
  justify-content: center;
}

.editor-hero-icon-fallback {
  font-size: 16px;
  font-weight: 700;
  color: var(--accent);
  letter-spacing: 0.05em;
}

.editor-hero-info {
  flex: 1;
  min-width: 0;
}

.editor-hero-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
  margin: 0 0 4px;
  line-height: 1.3;
}

.editor-hero-subtitle {
  font-size: 13px;
  color: var(--text-secondary);
  margin: 0;
  line-height: 1.5;
}

.editor-hero-badges {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

.editor-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 20px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.editor-badge-connected {
  background: color-mix(in srgb, var(--accent) 12%, transparent);
  color: var(--accent);
}

.editor-badge-type {
  background: var(--bg-surface);
  color: var(--text-secondary);
  border: 1px solid var(--border-default);
}

/* ── Cards ── */
.editor-card {
  padding: 20px;
  background: var(--bg-surface-alt);
  border: 1px solid var(--border-default);
  border-radius: 12px;
}

.editor-card-header {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 20px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border-default);
}

.editor-card-header-icon {
  width: 20px;
  height: 20px;
  color: var(--accent);
}

.editor-card-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

/* ── Fields ── */
.editor-field {
  margin-bottom: 16px;
}

.editor-field:last-child {
  margin-bottom: 0;
}

.editor-label {
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 6px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.editor-required {
  color: var(--status-error);
}

.editor-input {
  width: 100%;
  padding: 10px 14px;
  font-size: 14px;
  background: var(--bg-surface);
  color: var(--text-primary);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  outline: none;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.editor-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 15%, transparent);
}

.editor-input-error {
  border-color: var(--status-error) !important;
}

.editor-input::placeholder {
  color: var(--text-muted);
}

.editor-hint {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 4px;
  line-height: 1.4;
}

.editor-error-text {
  font-size: 12px;
  color: var(--status-error);
  margin-top: 4px;
}

.editor-success-text {
  font-size: 12px;
  color: var(--status-success);
  margin-top: 4px;
}

/* ── Textarea ── */
.editor-textarea {
  resize: vertical;
  min-height: 72px;
  font-family: inherit;
  line-height: 1.5;
}

/* ── Inline rows (URLs, custom fields) ── */
.editor-inline-row {
  display: flex;
  gap: 8px;
  align-items: center;
}

.editor-inline-remove {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}

.editor-inline-remove:hover {
  color: var(--status-error);
  background: color-mix(in srgb, var(--status-error) 10%, transparent);
}

.editor-custom-row {
  gap: 8px;
}

.editor-custom-key {
  flex: 0 0 35%;
}

.editor-custom-value {
  flex: 1;
}

.editor-add-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
  background: none;
  border: 1px dashed var(--border-default);
  border-radius: 6px;
  cursor: pointer;
  transition: border-color 0.15s, background 0.15s;
  margin-top: 8px;
}

.editor-add-btn:hover {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 6%, transparent);
}

.mb-3 {
  margin-bottom: 12px;
}

/* ── Password field ── */
.editor-password-wrap {
  position: relative;
}

.editor-input-password {
  padding-right: 76px;
  font-family: 'SF Mono', Monaco, 'Cascadia Code', monospace;
  letter-spacing: 0.1em;
}

.editor-gen-btn {
  position: absolute;
  right: 36px;
  top: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  padding: 0 6px;
  color: var(--accent);
  background: none;
  border: none;
  cursor: pointer;
  transition: color 0.15s;
  opacity: 0.7;
}

.editor-gen-btn:hover {
  opacity: 1;
}

.editor-eye-btn {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  padding: 0 12px;
  color: var(--text-muted);
  background: none;
  border: none;
  cursor: pointer;
  transition: color 0.15s;
}

.editor-eye-btn:hover {
  color: var(--text-primary);
}

/* ── Select field ── */
.editor-select-wrap {
  display: flex;
  gap: 8px;
}

.editor-select {
  flex: 1;
  padding: 10px 14px;
  font-size: 14px;
  background: var(--bg-surface);
  color: var(--text-primary);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  outline: none;
  transition: border-color 0.15s;
}

.editor-select:focus {
  border-color: var(--accent);
}

.editor-select-refresh {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}

.editor-select-refresh:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}

/* ── OAuth ── */
.editor-oauth-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  padding: 12px;
  font-size: 14px;
  font-weight: 600;
  background: var(--accent);
  color: var(--text-on-accent);
  border: none;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s;
}

.editor-oauth-btn:hover:not(:disabled) {
  background: var(--accent-hover);
}

.editor-oauth-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.editor-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 16px;
  font-size: 12px;
  color: var(--text-muted);
}

.editor-divider::before,
.editor-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--bg-surface-hover);
}

/* ── Action buttons ── */
.editor-actions {
  display: flex;
  gap: 12px;
}

.editor-btn-primary {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px 20px;
  font-size: 14px;
  font-weight: 600;
  background: var(--accent);
  color: var(--text-on-accent);
  border: none;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s;
}

.editor-btn-primary:hover:not(:disabled) {
  background: var(--accent-hover);
}

.editor-btn-primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.editor-btn-secondary {
  padding: 12px 20px;
  font-size: 14px;
  font-weight: 500;
  background: transparent;
  color: var(--text-secondary);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}

.editor-btn-secondary:hover {
  color: var(--text-primary);
  border-color: var(--border-strong);
}

/* ── Danger zone ── */
.editor-danger {
  padding: 16px 20px;
  background: color-mix(in srgb, var(--status-error) 6%, transparent);
  border: 1px solid color-mix(in srgb, var(--status-error) 20%, transparent);
  border-radius: 12px;
}

.editor-danger-inner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.editor-danger-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--status-error);
  margin: 0 0 2px;
}

.editor-danger-desc {
  font-size: 12px;
  color: var(--text-muted);
  margin: 0;
}

.editor-btn-danger {
  flex-shrink: 0;
  padding: 8px 16px;
  font-size: 12px;
  font-weight: 600;
  background: transparent;
  color: var(--status-error);
  border: 1px solid color-mix(in srgb, var(--status-error) 30%, transparent);
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}

.editor-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--status-error) 12%, transparent);
  border-color: var(--status-error);
}

.editor-btn-danger:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.editor-noir-copy {
  display: none;
}

.account-editor {
  background: var(--bg-surface);
  color: var(--text-primary);
}

.editor-header {
  min-height: 56px;
  padding: 0 30px;
  border-bottom-color: var(--border-default);
  background: color-mix(in srgb, var(--bg-surface-alt) 62%, transparent);
  backdrop-filter: blur(14px);
}

.editor-back-btn {
  height: 34px;
  padding: 0 14px;
  border-radius: 17px;
  color: var(--text-secondary);
}

.editor-back-btn:hover {
  color: var(--text-primary);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.editor-scroll {
  max-width: 920px;
  width: 100%;
  margin: 0 auto;
  padding: 30px 34px 48px;
}

.editor-noir-copy {
  display: block;
  margin-bottom: 22px;
  animation: vault-editor-in 0.35s ease both;
}

.editor-noir-copy p {
  margin: 0 0 7px;
  color: var(--accent-hover);
  font-family: ui-monospace, 'SF Mono', monospace;
  font-size: 10.5px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.editor-noir-copy h1 {
  margin: 0;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 30px;
  font-weight: 600;
  letter-spacing: -0.02em;
  line-height: 1.18;
}

.editor-noir-copy span {
  display: block;
  margin-top: 7px;
  color: var(--text-secondary);
  font-size: 14px;
}

.editor-hero {
  padding: 20px;
  border-color: color-mix(in srgb, var(--accent-hover) 25%, transparent);
  border-radius: 20px;
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 16%, transparent), color-mix(in srgb, var(--accent) 3%, transparent));
}

.editor-hero-icon {
  border-color: color-mix(in srgb, var(--accent-hover) 10%, transparent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--bg-surface-alt) 62%, transparent);
}

.editor-hero-title {
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 23px;
  font-weight: 600;
}

.editor-hero-subtitle {
  color: var(--text-secondary);
}

.editor-badge-connected::before {
  width: 6px;
  height: 6px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--status-success);
  box-shadow: 0 0 8px color-mix(in srgb, var(--status-success) 70%, transparent);
  content: '';
}

.editor-card,
.editor-guide {
  border-color: var(--border-default);
  border-radius: 18px;
  background: color-mix(in srgb, var(--accent-hover) 3.5%, transparent);
  box-shadow: inset 0 1px 0 rgba(0, 0, 0, 0.015);
}

.editor-card-header {
  border-bottom-color: var(--border-default);
}

.editor-card-title {
  color: var(--text-primary);
}

.editor-label {
  color: var(--text-muted);
  font-family: ui-monospace, 'SF Mono', monospace;
  font-size: 10px;
  letter-spacing: 0.12em;
}

.editor-input,
.editor-select,
.editor-select-refresh {
  min-height: 40px;
  border: 0;
  border-radius: 12px;
  background: color-mix(in srgb, var(--bg-surface-alt) 66%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-hover) 12%, transparent);
  color: var(--text-primary);
}

.editor-input:focus,
.editor-select:focus {
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--accent-hover) 62%, transparent), 0 0 0 3px color-mix(in srgb, var(--accent) 10%, transparent);
}

.editor-input-password {
  letter-spacing: 0.14em;
}

.editor-gen-btn,
.editor-eye-btn,
.editor-select-refresh {
  transition: transform 0.58s linear(0,.0258,.09,.1763,.2732,.3724,.4683,.5573,.6376,.7082,.7689,.8202,.8628,.8976,.9256,.9476,.9648,.9778,.9875,.9945,.9994,1.0026,1.0047,1.0058,1.0062,1.0062,1.0059,1.0055,1.0049,1.0043,1.0036,1.0031,1.0025,1.002,1.0016,1.0013,1), color 0.18s;
}

.editor-gen-btn:active,
.editor-eye-btn:active,
.editor-select-refresh:active {
  transform: scale(0.86);
}

.editor-btn-primary,
.editor-oauth-btn {
  border-radius: 20px;
  background: linear-gradient(180deg, var(--accent-hover), var(--accent));
  color: var(--text-on-accent);
  box-shadow: 0 0 18px color-mix(in srgb, var(--accent) 28%, transparent);
}

.editor-btn-secondary,
.editor-add-btn {
  border-color: var(--border-strong);
  border-radius: 20px;
  color: var(--text-primary);
}

.editor-guide-summary,
.editor-guide-content {
  border-color: var(--border-default);
  background: transparent;
}

@keyframes vault-editor-in {
  from { opacity: 0; filter: blur(8px); transform: translateY(8px); }
  to { opacity: 1; filter: blur(0); transform: translateY(0); }
}

@media (prefers-reduced-motion: reduce) {
  .editor-noir-copy {
    animation: none;
  }

  .editor-gen-btn,
  .editor-eye-btn,
  .editor-select-refresh {
    transition-duration: 0.01ms;
  }
}

/* ── Installation guide ── */
.editor-guide {
  border: 1px solid var(--border-default);
  border-radius: 12px;
  overflow: hidden;
}

.editor-guide-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 20px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--bg-surface-alt);
  cursor: pointer;
  list-style: none;
  transition: color 0.15s;
}

.editor-guide-summary::-webkit-details-marker {
  display: none;
}

.editor-guide-summary:hover {
  color: var(--text-primary);
}

.editor-guide-content {
  padding: 16px 20px 20px;
  background: var(--bg-surface-alt);
  border-top: 1px solid var(--border-default);
}

.editor-guide-desc {
  font-size: 13px;
  color: var(--text-secondary);
  margin: 0 0 16px;
  line-height: 1.5;
}

.editor-guide-step {
  display: flex;
  gap: 12px;
  margin-top: 12px;
}

.editor-guide-step-num {
  flex-shrink: 0;
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
}

.editor-guide-step-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 4px;
}

.editor-guide-step-content {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: pre-wrap;
  margin: 0;
  font-family: inherit;
  line-height: 1.5;
}
</style>
