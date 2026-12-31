<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div
    class="h-full text-sm font-sans page-root overflow-y-auto"
    :class="{ dark: isDark }"
  >
    <div class="flex min-h-full flex-col">
      <AgentHeader
        v-if="!embedded"
        :is-dark="isDark"
        :toggle-theme="toggleTheme"
      />

      <div class="flex-1 overflow-auto integration-detail-scroll">
        <div class="mx-auto max-w-6xl px-4 py-8 integration-detail-frame">
          <!-- Navigation -->
          <div class="mb-6 flex items-center gap-4 integration-detail-nav">
            <button
              class="flex items-center gap-2 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]  "
              @click="embedded ? $emit('back') : $router.push('/Integrations')"
            >
              <svg
                class="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M15 19l-7-7 7-7"
                />
              </svg>
              Back to Integrations
            </button>
            <button
              v-if="embedded"
              class="flex items-center gap-2 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]  "
              @click="$emit('back-to-vault')"
            >
              <svg
                class="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <rect
                  x="3"
                  y="11"
                  width="18"
                  height="11"
                  rx="2"
                  stroke-width="2"
                />
                <path
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  stroke-width="2"
                  d="M7 11V7a5 5 0 0110 0v4"
                />
              </svg>
              Back to Vault
            </button>
            <div
              class="integration-detail-nav-copy"
              aria-hidden="true"
            >
              <p>INTEGRATION</p>
              <h2>{{ integration?.name || 'Connection' }}</h2>
              <span>Configure access without changing how credentials are stored.</span>
              <div class="integration-detail-nav-item integration-detail-nav-current">
                <b>01</b>Overview
              </div>
              <div class="integration-detail-nav-item">
                <b>02</b>Connection
              </div>
              <div class="integration-detail-nav-item">
                <b>03</b>Setup guide
              </div>
              <div v-if="!configurationLoading && !configurationError && integration"
                class="integration-detail-nav-state">
                <i :class="integration?.connected ? 'integration-detail-state-on' : ''" />
                {{ vaultLocked ? 'Password Vault locked' : integration?.connected ? 'Connected' : 'Not connected' }}
              </div>
            </div>
          </div>

          <ConfigurationLoadState
            v-if="configurationLoading || configurationError"
            label="Loading integration settings…"
            :error="configurationError ? 'Couldn’t load integration settings.' : ''"
            @retry="loadConfiguration"
          />
          <div
            v-else-if="integration"
            class="grid grid-cols-1 gap-8 lg:grid-cols-2 integration-detail-main"
          >
            <!-- Main Content -->
            <div class="lg:col-span-2 space-y-8">
              <!-- Media -->
              <div
                v-if="integration.media && integration.media.length > 0"
                class="space-y-4"
              >
                <div class="relative">
                  <!-- Carousel Container -->
                  <div class="overflow-hidden rounded-lg border border-[var(--border-subtle)] ">
                    <div class="relative">
                      <!-- Main Media -->
                      <div class="aspect-video">
                        <!-- YouTube Video -->
                        <YouTubePlayer
                          v-if="integration.media[currentImageIndex].type === 'youtube'"
                          :video-id="integration.media[currentImageIndex].url"
                          :title="integration.media[currentImageIndex].alt"
                          :alt="integration.media[currentImageIndex].alt"
                        />
                        <!-- Image -->
                        <img
                          v-else-if="resolveMediaSrc(integration.media[currentImageIndex].url)"
                          :src="resolveMediaSrc(integration.media[currentImageIndex].url)"
                          :alt="integration.media[currentImageIndex].alt"
                          class="h-full w-full object-cover"
                        >
                        <div
                          v-else
                          class="flex h-full w-full items-center justify-center bg-[var(--bg-surface-hover)] "
                        >
                          <span class="text-sm text-[var(--text-dim)]">Image unavailable</span>
                        </div>
                        <div
                          v-if="integration.media[currentImageIndex].caption"
                          class="absolute bottom-0 left-0 right-0 bg-gradient-to-t [--tw-gradient-from:color-mix(in_srgb,var(--bg-overlay)_60%,transparent)] to-transparent p-4"
                        >
                          <p class="text-sm text-[var(--text-on-accent)]">
                            {{ integration.media[currentImageIndex].caption }}
                          </p>
                        </div>
                      </div>

                      <!-- Navigation Arrows -->
                      <button
                        v-if="integration.media.length > 1"
                        class="absolute left-4 top-1/2 -translate-y-1/2 rounded-full bg-[var(--bg-overlay)] p-2 text-[var(--text-on-accent)] hover:bg-[color-mix(in_srgb,var(--bg-overlay)_70%,transparent)] transition-colors"
                        @click="previousImage"
                      >
                        <svg
                          class="h-4 w-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M15 19l-7-7 7-7"
                          />
                        </svg>
                      </button>
                      <button
                        v-if="integration.media.length > 1"
                        class="absolute right-4 top-1/2 -translate-y-1/2 rounded-full bg-[var(--bg-overlay)] p-2 text-[var(--text-on-accent)] hover:bg-[color-mix(in_srgb,var(--bg-overlay)_70%,transparent)] transition-colors"
                        @click="nextImage"
                      >
                        <svg
                          class="h-4 w-4"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M9 5l7 7-7 7"
                          />
                        </svg>
                      </button>
                    </div>
                  </div>

                  <!-- Thumbnail Navigation -->
                  <div
                    v-if="integration.media.length > 1"
                    class="mt-4 flex gap-2 overflow-x-auto justify-end"
                  >
                    <button
                      v-for="(image, index) in integration.media"
                      :key="index"
                      class="flex-shrink-0 overflow-hidden rounded-lg border-2 transition-all"
                      :class="currentImageIndex === index ? 'border-[var(--accent)]' : 'border-[var(--border-subtle)] '"
                      @click="currentImageIndex = index"
                    >
                      <img
                        :src="image.type === 'youtube' ? `https://img.youtube.com/vi/${image.url}/hqdefault.jpg` : (resolveMediaSrc(image.url) || '')"
                        :alt="image.alt"
                        class="h-16 w-24 object-cover"
                      >
                    </button>
                  </div>
                </div>
              </div>

              <!-- Header -->
              <div class="flex items-start gap-6">
                <div class="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-surface-hover)] ">
                  <img
                    v-if="isImageIcon(integration.icon) && safeIconSrc(integration.icon!)"
                    :src="safeIconSrc(integration.icon!)"
                    :alt="integration.name"
                    class="h-12 w-12 object-contain"
                  >
                  <span
                    v-else
                    class="text-3xl"
                  >{{ isImageIcon(integration.icon) ? '🔌' : integration.icon }}</span>
                </div>
                <div class="flex-1">
                  <h1 class="text-3xl font-bold text-[var(--text-primary)]  mb-2">
                    {{ integration.name }}
                  </h1>
                  <p class="text-lg text-[var(--text-secondary)]  mb-4">
                    {{ integration.description }}
                  </p>
                  <div class="flex items-center gap-4">
                    <span class="inline-flex items-center rounded-full bg-[var(--bg-surface-hover)] px-3 py-1 text-sm font-medium text-[var(--text-primary)]  ">
                      {{ integration.category }}
                    </span>
                    <div class="flex items-center gap-2">
                      <div
                        class="h-2 w-2 rounded-full integration-detail-status-dot"
                        :class="integration.connected ? 'bg-[var(--status-success)] integration-detail-status-on' : 'bg-[var(--bg-surface-hover)]'"
                      />
                      <span class="text-xs text-[var(--text-muted)] ">
                        {{ vaultLocked ? 'Password Vault locked' : integration.connected
                          ? (connectedAccounts.length > 1
                            ? `${connectedAccounts.length} accounts connected`
                            : (connectedAccounts.length === 1 ? `Connected to ${connectedAccounts[0].label}` : 'Connected'))
                          : 'Disconnected' }}
                      </span>
                      <!-- Beta/Coming Soon Badges -->
                      <div class="flex gap-1 ml-2">
                        <span
                          v-if="integration.beta"
                          class="inline-flex items-center rounded-full bg-blue-500 text-[var(--text-on-accent)] text-xs px-2 py-0.5 font-medium"
                        >
                          BETA
                        </span>
                        <span
                          v-if="integration.comingSoon"
                          class="inline-flex items-center rounded-full bg-orange-500 text-[var(--text-on-accent)] text-xs px-2 py-0.5 font-medium"
                        >
                          COMING SOON
                        </span>
                      </div>
                    </div>
                  </div>
                  <div class="flex items-center gap-1 text-sm text-[var(--text-muted)] ">
                    <svg
                      class="h-4 w-4"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                      />
                    </svg>
                    <span>Updated {{ formatFuzzyTime(integration.lastUpdated) }}</span>
                  </div>
                </div>
              </div>

              <!-- Panel tabs: only when the integration has extra panels (Account always first). -->
              <div
                v-if="panelLayout.tabs.length"
                class="integration-panel-tabs flex gap-1 border-b border-[var(--border-subtle)]"
                role="tablist"
                data-testid="integration-panel-tabs"
              >
                <button
                  v-for="tab in panelTabs"
                  :key="tab.id"
                  type="button"
                  role="tab"
                  :aria-selected="activeTab === tab.id"
                  class="-mb-px border-b-2 px-4 py-2 text-sm font-medium"
                  :class="activeTab === tab.id ? 'border-[var(--accent)] text-[var(--text-primary)]' : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'"
                  @click="activeTab = tab.id"
                >
                  {{ tab.title }}
                </button>
              </div>

              <template v-if="activePanel">
                <component
                  :is="activeBuiltInComponent"
                  v-if="activeBuiltInComponent"
                  :integration-id="integration.id"
                />
                <PluginIntegrationPanelFrame
                  v-else-if="activePluginSource"
                  :extension-id="activePluginSource.extensionId"
                  :panel-id="activePluginSource.panelId"
                  :title="activePanel.title"
                  :integration-id="integration.id"
                />
              </template>
              <template v-else>

              <!-- Features -->
              <!-- <div class="space-y-4">
                <h2 class="text-xl font-semibold text-[var(--text-primary)] ">Features</h2>
                <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div
                    v-for="feature in integration.features"
                    :key="feature.title"
                    class="flex gap-3 rounded-lg border border-[var(--border-subtle)] p-4 "
                  >
                    <div class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-100 text-blue-600  ">
                      <svg class="h-4 w-4" fill="currentColor" viewBox="0 0 20 20">
                        <path fill-rule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clip-rule="evenodd" />
                      </svg>
                    </div>
                    <div>
                      <h3 class="font-medium text-[var(--text-primary)] ">{{ feature.title }}</h3>
                      <p class="text-sm text-[var(--text-secondary)] ">{{ feature.description }}</p>
                    </div>
                  </div>
                </div>
              </div> -->

              <div
                v-if="integration.id === 'antigravity'"
                class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 space-y-3"
              >
                <h3 class="text-lg font-semibold text-[var(--text-primary)]">Google Antigravity</h3>
                <template v-if="antigravityAwaitingCode">
                  <form class="space-y-3" @submit.prevent="finishAntigravityConnection">
                    <label class="block text-sm text-[var(--text-secondary)]" for="antigravity-code">Paste the authorization code shown by Google.</label>
                    <input
                      id="antigravity-code"
                      v-model.trim="antigravityCode"
                      type="password"
                      autocomplete="off"
                      class="w-full rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-base)] px-3 py-2"
                    >
                    <button type="submit" :disabled="antigravityBusy || !antigravityCode" class="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-[var(--text-on-accent)] disabled:opacity-50">Finish connecting</button>
                    <button type="button" class="ml-3 text-sm text-[var(--text-secondary)]" @click="cancelAntigravityConnection">Start over</button>
                  </form>
                </template>
                <button
                  v-else-if="!integration.connected"
                  type="button"
                  :disabled="antigravityBusy"
                  class="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-[var(--text-on-accent)] disabled:opacity-50"
                  @click="startAntigravityConnection"
                >{{ antigravityBusy ? 'Preparing Google sign-in…' : 'Connect Google Antigravity' }}</button>
                <template v-else>
                  <p class="text-sm text-[var(--text-secondary)]">Connected using the Google account signed in to the Antigravity CLI. Sulla uses one Antigravity account at a time.</p>
                  <div class="flex flex-wrap gap-3">
                    <button type="button" :disabled="antigravityBusy" class="rounded-lg border border-[var(--border-subtle)] px-4 py-2 text-sm disabled:opacity-50" @click="disconnectAntigravity(true)">Switch Google account</button>
                    <button type="button" :disabled="antigravityBusy" class="rounded-lg px-4 py-2 text-sm text-[var(--status-error)] disabled:opacity-50" @click="disconnectAntigravity(false)">Disconnect</button>
                  </div>
                </template>
                <p v-if="antigravityError" class="text-sm text-[var(--status-error)]" role="alert">{{ antigravityError }}</p>
              </div>
              <component
                :is="accountPanelComponent"
                v-if="accountPanelComponent"
                @changed="accountPanelConnectionChanged"
              />

              <!-- Connect Card — always shows as a fresh create form -->
              <div
                v-else-if="showConnectionForm"
                class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  "
              >
                <div class="flex items-center justify-between mb-4">
                  <h3 class="text-lg font-semibold text-[var(--text-primary)] ">
                    Create New Connection
                  </h3>
                  <button
                    v-if="false"
                    class="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]   font-medium"
                    @click="cancelAddAccount"
                  >
                    Cancel
                  </button>
                </div>

                <!-- Form Guide -->
                <div
                  v-if="integration.formGuide"
                  class="mb-6"
                >
                  <p class="text-sm text-[var(--text-secondary)] ">
                    <span class="font-medium">Where to find this information:</span> {{ integration.formGuide }}
                  </p>
                </div>

                <!-- OAuth sign-in section (completely independent of credentials form) -->
                <div
                  v-if="(integration.authType === 'oauth' || integration.oauth) && !isEditingAccount"
                  class="space-y-2 mb-6"
                >
                  <div
                    v-if="integration.id !== 'claude-code' && !integration.sullaManagedOAuth"
                    class="space-y-1.5 mb-3"
                  >
                    <label
                      for="__oauth_account_label"
                      class="block text-sm font-medium text-[var(--text-primary)]"
                    >
                      Organization / Account Label
                      <span class="text-xs font-normal text-[var(--text-muted)]">(optional)</span>
                    </label>
                    <input
                      id="__oauth_account_label"
                      v-model="oauthAccountLabel"
                      type="text"
                      maxlength="120"
                      :placeholder="`e.g. ${integration.name} US, Client A`"
                      class="w-full rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:[--tw-ring-color:var(--accent)]"
                    >
                    <p class="text-xs text-[var(--text-muted)]">
                      Add a label to distinguish multiple organizations or accounts.
                    </p>
                  </div>
                  <button
                    :disabled="isLoading || accountBusy"
                    class="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--text-on-accent)] transition-colors hover:bg-[var(--accent-hover)] disabled:opacity-50 flex items-center justify-center"
                    @click="handleOAuthConnect()"
                  >
                    <svg
                      v-if="isLoading"
                      class="animate-spin h-4 w-4 mr-2"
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
                        d="M4 12a8 8 0 018-8v4a8 8 0 01-16 0v4a8 8 0 0016 0z"
                      />
                    </svg>
                    {{ isLoading ? 'Authorizing...' : `Sign in with ${integration.name}` }}
                  </button>
                  <p class="text-xs text-[var(--text-muted)] ">
                    Your browser will open to sign in and authorize access.
                  </p>
                  <p
                    v-if="oauthError"
                    class="text-xs text-[var(--status-error)]"
                  >
                    {{ oauthError }}
                  </p>
                  <div
                    v-if="oauthSuccess"
                    class="flex items-center gap-2 rounded-md bg-[var(--status-info-soft)] px-3 py-2 text-xs text-[var(--status-info)]  "
                  >
                    <svg
                      class="h-4 w-4 flex-shrink-0"
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path
                        stroke-linecap="round"
                        stroke-linejoin="round"
                        stroke-width="2"
                        d="M5 13l4 4L19 7"
                      />
                    </svg>
                    {{ oauthSuccess }}
                  </div>
                </div>

                <!-- Divider when both OAuth and credentials are available -->
                <div
                  v-if="integration.oauth && integration.authType !== 'oauth' && !isEditingAccount && integration.properties?.some(p => p.key !== 'llm_access')"
                  class="flex items-center gap-3 mb-6"
                >
                  <div class="flex-1 border-t border-[var(--border-subtle)] " />
                  <span class="text-xs text-[var(--text-dim)]  uppercase">or connect with credentials</span>
                  <div class="flex-1 border-t border-[var(--border-subtle)] " />
                </div>

                <!-- Credentials section (account label + properties + connect button) -->
                <div v-if="integration.authType !== 'oauth' || isEditingAccount">
                  <!-- Account Label -->
                  <div
                    class="space-y-2 mb-4"
                  >
                    <label
                      for="__account_label"
                      class="block text-sm font-medium text-[var(--text-primary)] "
                    >
                      Account Label
                      <span class="text-[var(--status-error)]">*</span>
                    </label>
                    <input
                      id="__account_label"
                      v-model="newAccountLabel"
                      type="text"
                      placeholder="e.g. Work Gmail, Personal Gmail, Team Slack"
                      class="w-full rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:[--tw-ring-color:var(--accent)]   "
                      :class="{ 'border-[var(--status-error)]': errors.__account_label }"
                    >
                    <p class="text-xs text-[var(--text-muted)] ">
                      A friendly name to identify this account (e.g. your email address or team name)
                    </p>
                    <p
                      v-if="errors.__account_label"
                      class="text-xs text-[var(--status-error)]"
                    >
                      {{ errors.__account_label }}
                    </p>
                  </div>

                  <!-- Configuration Form (credential fields) -->
                  <div
                    v-if="visibleProperties.length > 0"
                    class="space-y-4 mb-6"
                  >
                    <div
                      v-for="property in visibleProperties"
                      :key="property.key"
                      class="space-y-2"
                    >
                      <label
                        :for="property.key"
                        class="block text-sm font-medium text-[var(--text-primary)] "
                      >
                        {{ property.title }}
                        <span
                          v-if="property.required"
                          class="text-[var(--status-error)]"
                        >*</span>
                      </label>

                      <!-- Select field -->
                      <div
                        v-if="property.type === 'select'"
                        class="relative"
                      >
                        <select
                          :id="property.key"
                          v-model="formData[property.key]"
                          :required="property.required"
                          class="w-full appearance-none rounded-lg border border-[var(--border-subtle)] px-3 py-2 pr-8 text-sm focus:border-[var(--accent)] focus:[--tw-ring-color:var(--accent)]   "
                          :class="{ 'border-[var(--status-error)]': errors[property.key] }"
                        >
                          <option
                            value=""
                            disabled
                          >
                            {{ selectOptionsLoading[property.key] ? 'Loading...' : property.placeholder || 'Select...' }}
                          </option>
                          <option
                            v-for="opt in (selectOptions[property.key] || [])"
                            :key="opt.value"
                            :value="opt.value"
                          >
                            {{ opt.label }}{{ opt.description ? ` — ${opt.description}` : '' }}
                          </option>
                        </select>
                        <div class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2">
                          <svg
                            class="h-4 w-4 text-[var(--text-dim)]"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              stroke-width="2"
                              d="M19 9l-7 7-7-7"
                            />
                          </svg>
                        </div>
                        <button
                          v-if="property.selectBoxId && !selectOptionsLoading[property.key]"
                          type="button"
                          class="absolute right-7 top-1/2 -translate-y-1/2 text-[var(--text-dim)] hover:text-[var(--text-secondary)] "
                          title="Refresh options"
                          @click="fetchSelectOptions(property)"
                        >
                          <svg
                            class="h-3.5 w-3.5"
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path
                              stroke-linecap="round"
                              stroke-linejoin="round"
                              stroke-width="2"
                              d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"
                            />
                          </svg>
                        </button>
                      </div>

                      <!-- Password field with visibility toggle -->
                      <div
                        v-else-if="property.type === 'password'"
                        class="relative"
                      >
                        <input
                          :id="property.key"
                          v-model="formData[property.key]"
                          :type="passwordVisible[property.key] ? 'text' : 'password'"
                          :placeholder="property.placeholder"
                          :required="property.required"
                          class="w-full rounded-lg border border-[var(--border-subtle)] px-3 py-2 pr-10 text-sm focus:border-[var(--accent)] focus:[--tw-ring-color:var(--accent)]   "
                          :class="{ 'border-[var(--status-error)]': errors[property.key] }"
                          @blur="onDependencyFieldBlur(property.key)"
                        >
                        <button
                          type="button"
                          class="absolute inset-y-0 right-0 flex items-center pr-3 text-[var(--text-dim)] hover:text-[var(--text-secondary)] "
                          :title="passwordVisible[property.key] ? 'Hide password' : 'Show password'"
                          @click="passwordVisible[property.key] = !passwordVisible[property.key]"
                        >
                          <!-- Eye open icon (password hidden) -->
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
                          <!-- Eye closed icon (password visible) -->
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

                      <!-- Standard input field (text, url, etc.) -->
                      <input
                        v-else
                        :id="property.key"
                        v-model="formData[property.key]"
                        :type="property.type"
                        :placeholder="property.placeholder"
                        :required="property.required"
                        class="w-full rounded-lg border border-[var(--border-subtle)] px-3 py-2 text-sm focus:border-[var(--accent)] focus:[--tw-ring-color:var(--accent)]   "
                        :class="{ 'border-[var(--status-error)]': errors[property.key] }"
                        @blur="onDependencyFieldBlur(property.key)"
                      >
                      <p
                        v-if="property.hint"
                        class="text-xs text-[var(--text-muted)] "
                      >
                        {{ property.hint }}
                      </p>
                      <p
                        v-if="errors[property.key]"
                        class="text-xs text-[var(--status-error)]"
                      >
                        {{ errors[property.key] }}
                      </p>
                    </div>
                  </div>

                  <div class="space-y-2">
                    <button
                      :disabled="isLoading"
                      class="w-full rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--text-on-accent)] transition-colors hover:bg-[var(--accent-hover)] flex items-center justify-center"
                      @click="handleConnect()"
                    >
                      <svg
                        v-if="isLoading"
                        class="animate-spin h-4 w-4 mr-2"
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
                          d="M4 12a8 8 0 018-8v4a8 8 0 01-16 0v4a8 8 0 0016 0z"
                        />
                      </svg>
                      {{ isLoading
                        ? (isEditingAccount ? 'Saving...' : 'Connecting...')
                        : (isEditingAccount ? 'Save Changes' : 'Connect Now') }}
                    </button>
                    <p class="text-xs text-[var(--text-muted)] ">
                      {{ isEditingAccount
                        ? 'Update and save credentials for this connected account'
                        : 'Connect your account to start using this integration' }}
                    </p>
                    <p
                      v-if="connectMessage"
                      class="text-sm text-[var(--text-secondary)] "
                    >
                      {{ connectMessage }}
                    </p>
                  </div>
                </div>
              </div>

              <!-- Existing accounts: pick the active one, or edit/remove it in the vault. -->
              <div
                v-if="!panelLayout.accountPanel?.hidesAccounts && (accounts.length || accountError)"
                class="mt-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6"
              >
                <h3 class="mb-4 text-lg font-semibold text-[var(--text-primary)]">
                  Your accounts
                </h3>
                <ul class="space-y-2">
                  <li
                    v-for="account in accounts"
                    :key="account.account_id"
                    class="flex items-center gap-3 rounded-lg border border-[var(--border-subtle)] px-3 py-2"
                  >
                    <div class="min-w-0 flex-1">
                      <div class="truncate text-sm font-medium text-[var(--text-primary)]">
                        {{ account.label || account.account_id }}
                      </div>
                      <div class="text-xs text-[var(--text-muted)]">
                        {{ account.account_id === activeAccountId ? 'Active · ' : '' }}{{ account.connected ? 'Connected' : 'Not connected' }}
                      </div>
                    </div>
                    <button
                      v-if="supportsOAuthReconnect && !account.connected"
                      type="button"
                      :disabled="accountBusy || isLoading"
                      class="rounded-md border border-[var(--accent)] px-2.5 py-1 text-xs text-[var(--accent)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                      @click="handleOAuthConnect({ accountId: account.account_id, label: account.label || account.account_id })"
                    >
                      Reconnect
                    </button>
                    <button
                      v-if="account.account_id !== activeAccountId && (!isOAuthIntegration || account.connected)"
                      type="button"
                      :disabled="accountBusy || isLoading"
                      class="rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                      @click="setAccountActive(account.account_id)"
                    >
                      Make active
                    </button>
                    <button
                      v-if="supportsOAuthRevoke && account.connected"
                      type="button"
                      :disabled="accountBusy || isLoading"
                      class="rounded-md border border-[var(--status-error)] px-2.5 py-1 text-xs text-[var(--status-error)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                      @click="disconnectOAuthAccount(account.account_id)"
                    >
                      Disconnect
                    </button>
                    <button
                      type="button"
                      :disabled="accountBusy || isLoading"
                      class="rounded-md border border-[var(--border-subtle)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-50"
                      @click="openSecureVault(account.account_id)"
                    >
                      Edit or remove
                    </button>
                  </li>
                </ul>
                <p
                  v-if="accountError"
                  role="alert"
                  class="mt-3 text-xs text-[var(--status-error)]"
                >
                  {{ accountError }}
                </p>
              </div>

              <!-- Guide Links -->
              <!-- <div v-if="integration.guideLinks && integration.guideLinks.length > 0" class="space-y-4">
                <h2 class="text-xl font-semibold text-[var(--text-primary)] ">Guides & Documentation</h2>
                <div class="space-y-3">
                  <a
                    v-for="link in integration.guideLinks"
                    :key="link.url"
                    :href="link.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] p-4 border-[var(--border-subtle)]  "
                  >
                    <div class="flex items-center gap-3">
                      <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-hover)] ">
                        <svg class="h-4 w-4 text-[var(--text-secondary)] " fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                        </svg>
                      </div>
                      <div>
                        <h3 class="font-medium text-[var(--text-primary)] ">{{ link.title }}</h3>
                        <p class="text-sm text-[var(--text-secondary)] ">{{ link.description }}</p>
                      </div>
                    </div>
                    <svg class="h-4 w-4 text-[var(--text-dim)]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                    </svg>
                  </a>
                </div>
              </div> -->

              <!-- Claude Code usage panel — only rendered for the claude-code
                   integration, and only when recent turns have been recorded. -->
              <div
                v-if="integration.id === 'claude-code' && !claudeUsageLoading && claudeUsageSummary.totalTurns > 0"
                class="mt-6 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  "
              >
                <h2 class="mb-1 text-xl font-semibold text-[var(--text-primary)] ">
                  Recent usage
                </h2>
                <p class="mb-4 text-sm text-[var(--text-secondary)] ">
                  Rolling 24-hour window, captured from Claude Code's stream-json
                  result events. Max/Pro quota limits are enforced server-side by
                  Anthropic and aren't shown here.
                </p>
                <div class="grid grid-cols-2 gap-4 md:grid-cols-3">
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Turns
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      {{ claudeUsageSummary.totalTurns.toLocaleString() }}
                    </div>
                  </div>
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Input tokens
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      {{ claudeUsageSummary.totalInputTokens.toLocaleString() }}
                    </div>
                  </div>
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Output tokens
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      {{ claudeUsageSummary.totalOutputTokens.toLocaleString() }}
                    </div>
                  </div>
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Cache read
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      {{ claudeUsageSummary.totalCacheReadTokens.toLocaleString() }}
                    </div>
                  </div>
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Est. cost
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      ${{ claudeUsageSummary.totalCostUsd.toFixed(4) }}
                    </div>
                  </div>
                  <div class="rounded-lg border-[var(--border-subtle)] p-3 ">
                    <div class="text-xs uppercase tracking-wide text-[var(--text-muted)] ">
                      Last turn
                    </div>
                    <div class="text-lg font-semibold text-[var(--text-primary)] ">
                      {{ claudeUsageSummary.lastTurnRelative }}
                    </div>
                  </div>
                </div>
              </div>
              </template>
            </div>

            <!-- Sidebar -->
            <div class="lg:col-span-2 space-y-8">
              <!-- Installation Guide and Resources Row -->
              <div class="grid grid-cols-1 lg:grid-cols-12 gap-8">
                <!-- Installation Guide - 70% width (8 columns) -->
                <div class="lg:col-span-8">
                  <div
                    v-if="integration.installationGuide"
                    class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  "
                  >
                    <h3 class="text-lg font-semibold text-[var(--text-primary)]  mb-4">
                      {{ integration.installationGuide.title }}
                    </h3>
                    <p class="text-sm text-[var(--text-secondary)]  mb-6">
                      {{ integration.installationGuide.description }}
                    </p>

                    <div class="space-y-6">
                      <div
                        v-for="(step, index) in integration.installationGuide.steps"
                        :key="index"
                        class="border-l-2 border-[var(--accent-border)]  pl-4"
                      >
                        <div class="flex items-center gap-2 mb-2">
                          <div class="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--text-on-accent)] text-xs font-medium">
                            {{ index + 1 }}
                          </div>
                          <h4 class="font-medium text-[var(--text-primary)] ">
                            {{ step.title }}
                          </h4>
                        </div>
                        <div class="prose prose-sm max-w-none dark:prose-invert">
                          <div class="whitespace-pre-wrap text-sm text-[var(--text-secondary)]  leading-relaxed">
                            {{ step.content }}
                          </div>
                        </div>
                      </div>
                    </div>

                    <div
                      v-if="integration.installationGuide.importantNotes && integration.installationGuide.importantNotes.length > 0"
                      class="mt-6 p-4 bg-[var(--status-warning-soft)] rounded-lg border border-[var(--status-warning)]"
                    >
                      <h5 class="font-medium text-[var(--status-warning)] mb-2">
                        Important Notes
                      </h5>
                      <ul class="space-y-1 text-sm text-[var(--status-warning)]">
                        <li
                          v-for="(note, index) in integration.installationGuide.importantNotes"
                          :key="index"
                          class="flex items-start gap-2"
                        >
                          <svg
                            class="h-4 w-4 mt-0.5 flex-shrink-0"
                            fill="currentColor"
                            viewBox="0 0 20 20"
                          >
                            <path
                              fill-rule="evenodd"
                              d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z"
                              clip-rule="evenodd"
                            />
                          </svg>
                          {{ note }}
                        </li>
                      </ul>
                    </div>
                  </div>
                </div>

                <!-- Right Column - 30% width (4 columns) -->
                <div class="lg:col-span-4 space-y-8">
                  <!-- Additional Resources -->
                  <div
                    v-if="integration.guideLinks && integration.guideLinks.length > 0"
                    class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  "
                  >
                    <h3 class="text-lg font-semibold text-[var(--text-primary)]  mb-4">
                      Additional Resources
                    </h3>
                    <div class="space-y-3">
                      <a
                        v-for="link in integration.guideLinks"
                        :key="link.url"
                        :href="link.url"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="flex items-center justify-between rounded-lg border border-[var(--border-subtle)] p-4 border-[var(--border-subtle)]  "
                      >
                        <div class="flex items-center gap-3">
                          <div class="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--bg-surface-hover)] ">
                            <svg
                              class="h-4 w-4 text-[var(--text-secondary)] "
                              fill="none"
                              stroke="currentColor"
                              viewBox="0 0 24 24"
                            >
                              <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                stroke-width="2"
                                d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                              />
                            </svg>
                          </div>
                          <div>
                            <h4 class="font-medium text-[var(--text-primary)]  text-sm">{{ link.title }}</h4>
                            <p class="text-xs text-[var(--text-secondary)] ">{{ link.description }}</p>
                          </div>
                        </div>
                        <svg
                          class="h-4 w-4 text-[var(--text-dim)] flex-shrink-0"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            stroke-width="2"
                            d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"
                          />
                        </svg>
                      </a>
                    </div>
                  </div>

                  <!-- Quick Info -->
                  <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  ">
                    <h3 class="text-lg font-semibold text-[var(--text-primary)]  mb-4">
                      Quick Info
                    </h3>
                    <div class="space-y-3">
                      <div>
                        <p class="text-xs font-medium text-[var(--text-muted)] ">
                          Category
                        </p>
                        <p class="text-sm text-[var(--text-primary)] ">
                          {{ integration.category }}
                        </p>
                      </div>
                      <div>
                        <p class="text-xs font-medium text-[var(--text-muted)] ">
                          Version
                        </p>
                        <p class="text-sm text-[var(--text-primary)] ">
                          {{ integration.version || '1.0.0' }}
                        </p>
                      </div>
                      <div>
                        <p class="text-xs font-medium text-[var(--text-muted)] ">
                          Last Updated
                        </p>
                        <p class="text-sm text-[var(--text-primary)]  capitalize">
                          {{ formatFuzzyTime(integration.lastUpdated) }}
                        </p>
                      </div>
                      <div>
                        <p class="text-xs font-medium text-[var(--text-muted)] ">
                          Developer
                        </p>
                        <p class="text-sm text-[var(--text-primary)] ">
                          {{ integration.developer }}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <!-- Support -->
              <!-- <div class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6  ">
                <h3 class="text-lg font-semibold text-[var(--text-primary)]  mb-4">Need Help?</h3>
                <div class="space-y-3">
                  <a
                    href="#"
                    class="flex items-center gap-3 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]  "
                  >
                    <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Help Center
                  </a>
                  <a
                    href="#"
                    class="flex items-center gap-3 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]  "
                  >
                    <svg class="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                    </svg>
                    Contact Support
                  </a>
                </div>
              </div> -->
            </div>
          </div>

          <!-- Loading State -->
          <div
            v-else
            class="flex h-64 items-center justify-center"
          >
            <div class="text-center">
              <div class="mx-auto mb-4 h-8 w-8 animate-spin rounded-full border-2 border-[var(--border-subtle)] border-t-blue-600" />
              <p class="text-sm text-[var(--text-secondary)] ">
                Loading integration details...
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, computed, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import AgentHeader from './agent/AgentHeader.vue';
import { BuiltInIntegrationPanels } from './integrations/panels/BuiltInIntegrationPanels';
import PluginIntegrationPanelFrame from './integrations/panels/PluginIntegrationPanelFrame.vue';

import ConfigurationLoadState from '@pkg/components/settings/ConfigurationLoadState.vue';

import { integrations, type Integration } from '@pkg/agent/integrations/catalog';
import { getExtensionService } from '@pkg/agent/services/ExtensionService';
import { getIntegrationService, type IntegrationAccount } from '@pkg/agent/services/IntegrationService';
import type { ClaudeReconnectRequiredEvent } from '@pkg/agent/languagemodels/credentials/ClaudeAuthFailureCoordinator';
import { ConfigurationLoadPolicy, useConfigurationLoad } from '@pkg/composables/useConfigurationLoad';
import { useOAuthConnection } from '@pkg/composables/useOAuthConnection';
import YouTubePlayer from '@pkg/components/YouTubePlayer.vue';
import { useTheme } from '@pkg/composables/useTheme';
import { formatFuzzyTime } from '@pkg/utils/dateFormat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { OAuthAccountTargetResolver } from '@pkg/utils/OAuthAccountTargetResolver';
import { usesContainerVaultAuthority } from '@pkg/vault-broker';

const pageProps = defineProps<{
  /** When provided, use this instead of route.params.id */
  integrationId?: string;
  embedded?:      boolean;
}>();

const emit = defineEmits<{
  back:  [];
  saved: [accountId: string];
}>();

const { isDark, toggleTheme, currentTheme, setTheme, availableThemes, themeGroups } = useTheme();
const route = useRoute();
const router = useRouter();
const integrationService = getIntegrationService();
const oauthConnection = useOAuthConnection(
  () => integration.value?.id || '',
  () => integration.value?.name || 'The provider',
);

/** Safely resolve an integration icon/media path — returns null if the asset doesn't exist */
function safeIconSrc(path: string): string | null {
  try {
    return require(`@pkg/assets/images/${ path }`);
  } catch {
    return null;
  }
}

function isImageIcon(icon?: string): boolean {
  if (!icon) return false;
  return /\.(svg|png|avif|jpg|jpeg|webp)$/i.test(icon);
}

function resolveMediaSrc(url: string): string | null {
  if (url.startsWith('http')) return url;
  return safeIconSrc(url);
}

const integration = ref<Integration | null>(null);
const mergedIntegrations = ref<Record<string, Integration>>({});
const currentImageIndex = ref(0);
const formData = ref<Record<string, string>>({});
const errors = ref<Record<string, string>>({});
const passwordVisible = ref<Record<string, boolean>>({});
const isLoading = ref(false);

// Select box state
const selectOptions = ref<Record<string, { value: string; label: string; description?: string }[]>>({});
const selectOptionsLoading = ref<Record<string, boolean>>({});

// Multi-account state
const accounts = ref<IntegrationAccount[]>([]);
const selectedAccountId = ref('default');
const activeAccountId = ref('default');
const isAddingAccount = ref(false);
const isEditingAccount = ref(false);
const editingAccountId = ref<string | null>(null);
const newAccountLabel = ref('');
const oauthAccountLabel = ref('');
const oauthError = ref('');
const oauthSuccess = ref('');
const connectMessage = ref('');
const accountError = ref('');
const vaultLocked = ref(false);
const loadPolicy = new ConfigurationLoadPolicy();
const accountBusy = ref(false);
const visibleProperties = computed(() => integration.value?.properties?.filter(property => property.key !== 'llm_access') ?? []);

/** Only accounts that are connected */
const connectedAccounts = computed(() => accounts.value.filter(a => a.connected));

const REVOCABLE_OAUTH_PROVIDER_IDS = new Set(['birch', 'google', 'cloudflare', 'grok', 'intuit']);
const oauthTargetResolver = new OAuthAccountTargetResolver();
const isOAuthIntegration = computed(() => {
  const current = integration.value;
  return Boolean(current && (current.authType === 'oauth' || current.oauth));
});
const supportsOAuthReconnect = computed(() => {
  const current = integration.value;
  if (!current) return false;
  if (current.id === 'claude-code' || current.sullaManagedOAuth) return false;
  return (current.authType === 'oauth' || Boolean(current.oauth)) && Boolean(current.oauthProviderId);
});
const supportsOAuthRevoke = computed(() => {
  const current = integration.value;
  if (!current) return false;
  if (current.id === 'claude-code' || current.sullaManagedOAuth) return false;
  if (!(current.authType === 'oauth' || current.oauth)) return false;
  return Boolean(current.oauthProviderId && REVOCABLE_OAUTH_PROVIDER_IDS.has(current.oauthProviderId));
});

// ── Claude Code usage hook ────────────────────────────────────────────
//
// ClaudeCodeService writes per-turn usage to SullaSettingsModel.claudeCodeUsage
// as a rolling 24h array. We don't duplicate it into integration_values — we
// just tap into the existing setting and render a summary when the user
// opens the claude-code integration page. When the array is empty (or for
// any non-claude-code integration) the panel stays hidden.
interface ClaudeUsageRecord {
  ts:                          string;
  duration_ms?:                number;
  input_tokens?:               number;
  output_tokens?:              number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?:    number;
  cost_usd?:                   number;
  model?:                      string;
}
const claudeUsage = ref<ClaudeUsageRecord[]>([]);
const claudeUsageLoading = ref(false);

const claudeUsageSummary = computed(() => {
  const records = claudeUsage.value;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCostUsd = 0;
  let latestTs = 0;

  for (const r of records) {
    if (typeof r.input_tokens === 'number') totalInputTokens += r.input_tokens;
    if (typeof r.output_tokens === 'number') totalOutputTokens += r.output_tokens;
    if (typeof r.cache_read_input_tokens === 'number') totalCacheReadTokens += r.cache_read_input_tokens;
    if (typeof r.cost_usd === 'number') totalCostUsd += r.cost_usd;
    const t = Date.parse(r.ts);
    if (Number.isFinite(t) && t > latestTs) latestTs = t;
  }

  const relative = (ts: number) => {
    if (!ts) return 'never';
    const deltaMs = Date.now() - ts;
    if (deltaMs < 60_000) return 'just now';
    if (deltaMs < 3_600_000) return `${ Math.floor(deltaMs / 60_000) }m ago`;
    if (deltaMs < 86_400_000) return `${ Math.floor(deltaMs / 3_600_000) }h ago`;
    return `${ Math.floor(deltaMs / 86_400_000) }d ago`;
  };

  return {
    totalTurns:           records.length,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCostUsd,
    lastTurnRelative:     relative(latestTs),
  };
});

async function loadClaudeUsage() {
  claudeUsageLoading.value = true;
  try {
    const raw = await ipcRenderer.invoke('sulla-settings-get', 'claudeCodeUsage', '[]');
    const parsed = JSON.parse(typeof raw === 'string' ? raw : '[]');
    claudeUsage.value = Array.isArray(parsed) ? parsed : [];
  } catch {
    claudeUsage.value = [];
  } finally {
    claudeUsageLoading.value = false;
  }
}

/** Label for the account currently being edited */
const editingAccountLabel = computed(() => {
  if (!editingAccountId.value) return '';

  return accounts.value.find(a => a.account_id === editingAccountId.value)?.label ?? editingAccountId.value;
});

/** Show the connection form when: no accounts connected yet, OR user clicked "Add Another Account" */
const showConnectionForm = computed(() => integration.value?.id !== 'antigravity');

const antigravityBusy = ref(false);
const antigravityAwaitingCode = ref(false);
const antigravityCode = ref('');
const antigravityError = ref('');
let antigravityAttempt = 0;

async function startAntigravityConnection() {
  const attempt = ++antigravityAttempt;
  antigravityBusy.value = true;
  antigravityError.value = '';
  try {
    const result = await ipcRenderer.invoke('antigravity-login:start');
    if (attempt !== antigravityAttempt || integration.value?.id !== 'antigravity') return;
    integration.value.connected = result.connected;
    antigravityAwaitingCode.value = !result.connected;
  } catch (error) {
    if (attempt === antigravityAttempt) antigravityError.value = error instanceof Error ? error.message : 'Could not start Google sign-in.';
  } finally {
    if (attempt === antigravityAttempt) antigravityBusy.value = false;
  }
}

async function disconnectAntigravity(reconnect: boolean) {
  const attempt = ++antigravityAttempt;
  antigravityBusy.value = true;
  antigravityError.value = '';
  try {
    await ipcRenderer.invoke('antigravity-login:disconnect');
    if (attempt !== antigravityAttempt || integration.value?.id !== 'antigravity') return;
    integration.value.connected = false;
    if (reconnect) await startAntigravityConnection();
  } catch (error) {
    if (attempt === antigravityAttempt) antigravityError.value = error instanceof Error ? error.message : 'Could not disconnect Antigravity.';
  } finally {
    if (attempt === antigravityAttempt) antigravityBusy.value = false;
  }
}

async function finishAntigravityConnection() {
  const attempt = antigravityAttempt;
  const code = antigravityCode.value;
  antigravityCode.value = '';
  antigravityBusy.value = true;
  antigravityError.value = '';
  try {
    await ipcRenderer.invoke('antigravity-login:finish', code);
    if (attempt !== antigravityAttempt || integration.value?.id !== 'antigravity') return;
    integration.value.connected = true;
    antigravityAwaitingCode.value = false;
  } catch (error) {
    if (attempt === antigravityAttempt) antigravityError.value = error instanceof Error ? error.message : 'Could not finish Google sign-in.';
  } finally {
    if (attempt === antigravityAttempt) antigravityBusy.value = false;
  }
}

async function cancelAntigravityConnection() {
  const attempt = ++antigravityAttempt;
  antigravityAwaitingCode.value = false;
  antigravityCode.value = '';
  antigravityError.value = '';
  antigravityBusy.value = true;
  try {
    await ipcRenderer.invoke('antigravity-login:cancel');
  } catch (error) {
    if (attempt === antigravityAttempt) antigravityError.value = error instanceof Error ? error.message : 'Could not cancel Google sign-in.';
  } finally {
    if (attempt === antigravityAttempt) antigravityBusy.value = false;
  }
}

// Carousel functions
const nextImage = () => {
  if (integration.value?.media) {
    currentImageIndex.value = (currentImageIndex.value + 1) % integration.value.media.length;
  }
};

const previousImage = () => {
  if (integration.value?.media) {
    currentImageIndex.value = currentImageIndex.value === 0
      ? integration.value.media.length - 1
      : currentImageIndex.value - 1;
  }
};

const refreshAccounts = async(strict = false) => {
  if (!integration.value) return;
  accounts.value = await integrationService.getAccounts(integration.value.id, { strict });
  // With no accounts there is no active one (the vault-backed lookup throws).
  activeAccountId.value = accounts.value.length
    ? await integrationService.getActiveAccountId(integration.value.id)
    : '';
};

const startAddAccount = () => {
  // New connections always use this screen's own form; never the vault editor.
  isAddingAccount.value = true;
  isEditingAccount.value = false;
  editingAccountId.value = null;
  newAccountLabel.value = '';
  formData.value = {};
  errors.value = {};
};

const cancelAddAccount = () => {
  isAddingAccount.value = false;
  isEditingAccount.value = false;
  editingAccountId.value = null;
  newAccountLabel.value = '';
  formData.value = {};
  errors.value = {};
};

const loadFormDataForAccount = async(integrationId: string, accountId: string) => {
  const result = await ipcRenderer.invoke('vault:read-account', { integrationId, accountId });
  if (!result.success) {
    throw new Error(`${ result.error?.code || 'VAULT_READ_FAILED' }: ${ result.error?.message || 'Unable to read vault credential.' }`);
  }
  const formValues = result.values || [];
  const formDataObj: Record<string, string> = {};

  formValues.forEach(value => {
    formDataObj[value.property] = value.value;
  });

  selectedAccountId.value = accountId;
  formData.value = formDataObj;
  fetchAllSelectOptions();
};

const startEditAccount = async(accountId: string) => {
  if (!integration.value) return;

  if (integration.value.properties?.length) {
    openSecureVault(accountId);
    return;
  }

  isLoading.value = true;
  try {
    isAddingAccount.value = false;
    isEditingAccount.value = true;
    editingAccountId.value = accountId;
    newAccountLabel.value = '';
    errors.value = {};

    await loadFormDataForAccount(integration.value.id, accountId);
  } catch (error) {
    console.error('Failed to load account credentials for editing:', error);
  } finally {
    isLoading.value = false;
  }
};

const openSecureVault = async(accountId?: string) => {
  if (!integration.value) return;
  const { name, description, formGuide, installationGuide, properties } = integration.value;
  // A new account opens the vault's guided Connect screen with this integration's own
  // field labels and setup notes. Only the layout crosses over; values stay in the vault.
  const fields = accountId ? [] : await Promise.all((properties ?? []).filter(p => p.key !== 'llm_access').map(async(p) => {
    const options = p.type === 'select' && p.selectBoxId
      ? await integrationService.getSelectOptions(p.selectBoxId, integration.value!.id, 'default', {}).catch(() => [])
      : [];
    return {
      key: p.key, title: p.title, hint: p.hint, type: p.type,
      required: p.type === 'select' && !options.length ? false : p.required,
      placeholder: p.placeholder, options,
    };
  }));
  const connect = accountId ? undefined : {
    name,
    description,
    formGuide,
    fields,
    guide: installationGuide ? {
      title:       installationGuide.title,
      description: installationGuide.description,
      steps:       installationGuide.steps,
      notes:       installationGuide.importantNotes ?? [],
    } : undefined,
  };
  window.dispatchEvent(new CustomEvent('sulla:open-secure-vault', {
    detail: { integrationId: integration.value.id, accountId, connect },
  }));
};

/** Set a specific account as the active one */
const setAccountActive = async(accountId: string) => {
  if (!integration.value) return;
  const targetAccount = accounts.value.find(account => account.account_id === accountId);
  if (isOAuthIntegration.value && !targetAccount?.connected) {
    accountError.value = 'Reconnect this account before making it active.';
    return;
  }
  accountBusy.value = true;
  accountError.value = '';
  try {
    await integrationService.setActiveAccount(integration.value.id, accountId);
    await refreshAccounts();
  } catch (error) {
    accountError.value = `Couldn't switch the active account: ${ error instanceof Error ? error.message : String(error) }`;
  } finally {
    accountBusy.value = false;
  }
};

/** Revoke OAuth tokens for a connected OAuth account via main-process IPC and refresh state */
const disconnectOAuthAccount = async(accountId: string) => {
  if (!integration.value) return;
  accountBusy.value = true;
  accountError.value = '';
  oauthSuccess.value = '';
  try {
    const result = await ipcRenderer.invoke('integration-oauth:revoke', {
      integrationId: integration.value.id,
      accountId,
    });
    if (!result?.success) {
      accountError.value = result?.error || `Couldn't disconnect ${ integration.value.name }.`;
      return;
    }
    await refreshAccounts();
    integration.value.connected = accounts.value.some(account => account.connected);
    if (mergedIntegrations.value[integration.value.id]) {
      mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
    }
  } catch (error) {
    accountError.value = `Couldn't disconnect this account: ${ error instanceof Error ? error.message : String(error) }`;
  } finally {
    accountBusy.value = false;
  }
};

/** Disconnect (and delete) a specific account */
const disconnectAccount = async(accountId: string) => {
  if (!integration.value) return;
  isLoading.value = true;
  try {
    // For OAuth integrations, revoke tokens first
    if (integration.value.authType === 'oauth' || integration.value.oauth) {
      try {
        await integrationService.revokeOAuthTokens(integration.value.id, accountId);
      } catch (err) {
        console.warn('OAuth token revocation failed (continuing with disconnect):', err);
      }
    }
    await integrationService.deleteAccount(integration.value.id, accountId);
    await refreshAccounts();
    integration.value.connected = await integrationService.isAnyAccountConnected(integration.value.id);
    mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
  } catch (error) {
    console.error('Failed to disconnect account:', error);
  } finally {
    isLoading.value = false;
  }
};

// ─── Select box helpers ─────────────────────────────────────────

/** Fetch options for a single select property from IntegrationService */
const fetchSelectOptions = async(property: { key: string; selectBoxId?: string; selectDependsOn?: string[] }) => {
  if (!integration.value || !property.selectBoxId) return;

  selectOptionsLoading.value[property.key] = true;
  delete errors.value[property.key];
  try {
    const depValues: Record<string, string> = {};
    for (const depKey of (property.selectDependsOn ?? [])) {
      if (formData.value[depKey]) {
        depValues[depKey] = formData.value[depKey];
      }
    }

    const options = await integrationService.getSelectOptions(
      property.selectBoxId,
      integration.value.id,
      selectedAccountId.value,
      depValues,
    );
    selectOptions.value[property.key] = options;
  } catch (err) {
    console.error(`Failed to fetch select options for ${ property.key }:`, err);
    selectOptions.value[property.key] = [];
    // Say why the list is empty instead of leaving a silent blank dropdown.
    errors.value[property.key] = `Couldn't load the options: ${ err instanceof Error ? err.message : String(err) }`;
  } finally {
    selectOptionsLoading.value[property.key] = false;
  }
};

/** When a dependency field loses focus, refresh any select properties that depend on it */
const onDependencyFieldBlur = (changedKey: string) => {
  if (!integration.value?.properties) return;

  for (const prop of integration.value.properties) {
    if (prop.type === 'select' && prop.selectDependsOn?.includes(changedKey)) {
      fetchSelectOptions(prop);
    }
  }
};

/** Auto-fetch options for all select properties on mount */
const fetchAllSelectOptions = () => {
  if (!integration.value?.properties) return;

  for (const prop of integration.value.properties) {
    if (prop.type === 'select' && prop.selectBoxId) {
      fetchSelectOptions(prop);
    }
  }
};

// Validation functions
const validateField = (property: any, value: string): string | null => {
  if (property.required && (!value || value.trim() === '')) {
    return `${ property.title } is required`;
  }

  if (!value) return null;

  if (property.validation) {
    const { pattern, minLength, maxLength, min, max } = property.validation;

    if (pattern && !new RegExp(pattern).test(value)) {
      return `${ property.title } format is invalid`;
    }

    if (minLength && value.length < minLength) {
      return `${ property.title } must be at least ${ minLength } characters`;
    }

    if (maxLength && value.length > maxLength) {
      return `${ property.title } must be no more than ${ maxLength } characters`;
    }

    if (property.type === 'number') {
      const numValue = Number(value);
      if (min !== undefined && numValue < min) {
        return `${ property.title } must be at least ${ min }`;
      }
      if (max !== undefined && numValue > max) {
        return `${ property.title } must be no more than ${ max }`;
      }
    }
  }

  return null;
};

const validateForm = (): boolean => {
  errors.value = {};
  let isValid = true;

  // Validate Account Label field
  const label = newAccountLabel.value.trim();
  if (!label) {
    errors.value['__account_label'] = 'Account label is required';
    isValid = false;
  }

  // Validate credential fields (if any exist)
  if (integration.value?.properties) {
    for (const property of visibleProperties.value) {
      // A model list that could not load must not block connecting; Sulla picks a default.
      if (property.type === 'select' && !(selectOptions.value[property.key]?.length)) continue;
      const error = validateField(property, formData.value[property.key] || '');
      if (error) {
        errors.value[property.key] = error;
        isValid = false;
      }
    }
  }

  return isValid;
};

const handleOAuthConnect = async(target?: { accountId: string; label?: string }) => {
  if (!integration.value) return;

  const isRowReconnect = Boolean(target?.accountId);

  errors.value = {};
  oauthError.value = '';
  oauthSuccess.value = '';
  accountError.value = '';

  const { accountId: targetAccountId, label: targetLabel } = oauthTargetResolver.resolve({
    integrationId:     integration.value.id,
    integrationName:   integration.value.name,
    explicitAccountId: target?.accountId,
    accountLabel:      isRowReconnect ? (target?.label ?? '') : oauthAccountLabel.value,
    existingAccounts:  accounts.value,
  });

  // Claude uses the dedicated setup-token IPC behind the shared presenter.
  if (integration.value.id === 'claude-code') {
    isLoading.value = true;
    try {
      const connected = await oauthConnection.start();
      if (!connected) {
        oauthError.value = oauthConnection.state.errorMessage;
        return;
      }
      await refreshAccounts();
      integration.value.connected = await integrationService.isAnyAccountConnected(integration.value.id);
      mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
      oauthSuccess.value = 'Successfully signed in — Claude Code is ready to use.';
    } finally {
      isLoading.value = false;
    }
    return;
  }

  // Sulla-managed OAuth (Apple Sign In, future Google sign-in, etc.) runs
  // through sulla-workers using Sulla's shared OAuth app credentials —
  // no user-supplied client_id/client_secret. The main-process IPC handler
  // persists the result to the vault + pairs the desktop relay room.
  if (integration.value.sullaManagedOAuth && integration.value.id === 'apple_signin') {
    isLoading.value = true;
    try {
      const result = await ipcRenderer.invoke('sulla-cloud:apple-sign-in-browser');
      if (!result?.ok) {
        oauthError.value = result?.error || 'Apple sign-in failed.';
        return;
      }
      await refreshAccounts();
      integration.value.connected = await integrationService.isAnyAccountConnected(integration.value.id);
      mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
    } catch (error: any) {
      console.error('Apple sign-in failed:', error);
      oauthError.value = error?.message || 'Apple sign-in failed. Please try again.';
    } finally {
      isLoading.value = false;
    }
    return;
  }

  // Only check for client_id/client_secret when the integration is
  // authType 'oauth' (OAuth-only with user-supplied credentials like Google).
  // When reconnecting an existing Vault account, client_id/client_secret live
  // in Vault metadata and do not need to be re-entered in the form.
  let clientId = '';
  let clientSecret = '';
  const targetingExistingVaultAccount = usesContainerVaultAuthority()
    && accounts.value.some(account => account.account_id.toLowerCase() === targetAccountId.toLowerCase());

  if (integration.value.authType === 'oauth') {
    const props = integration.value.properties ?? [];
    const hasClientIdProp = props.some(p => p.key === 'client_id');
    const hasClientSecretProp = props.some(p => p.key === 'client_secret');

    if (hasClientIdProp && hasClientSecretProp) {
      clientId = formData.value['client_id'] || '';
      clientSecret = formData.value['client_secret'] || '';

      if ((!clientId || !clientSecret) && !targetingExistingVaultAccount) {
        const message = 'Client ID and Client Secret are required for OAuth connection.';
        oauthError.value = message;
        if (isRowReconnect) accountError.value = message;
        return;
      }
    }
  }

  isLoading.value = true;
  try {
    // Start the OAuth flow in the MAIN process — it opens the (possibly
    // embedded) auth window and waits for the callback. Must run in main:
    // embedded-window providers (Codex, Grok) construct a BrowserWindow, which
    // is undefined in the renderer ("BrowserWindow is not a constructor").
    const connected = await oauthConnection.start({
      integrationId:   integration.value.id,
      oauthProviderId: integration.value.oauthProviderId!,
      clientId,
      clientSecret,
      accountId:       targetAccountId,
      accountLabel:    targetLabel,
      extraScopes:     integration.value.oauthScopes ? [...integration.value.oauthScopes] : undefined,
    });
    if (!connected) {
      oauthError.value = oauthConnection.state.errorMessage;
      if (isRowReconnect) accountError.value = oauthConnection.state.errorMessage;
      return;
    }

    // Set the OAuth account as active
    await integrationService.setActiveAccount(integration.value.id, targetAccountId);

    if (!isRowReconnect) oauthAccountLabel.value = '';
    await refreshAccounts();
    integration.value.connected = await integrationService.isAnyAccountConnected(integration.value.id);
    mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
    // Say so: the connect form stays on screen, so without this a successful
    // sign-in looked like nothing happened.
    oauthSuccess.value = `Connected ${ targetLabel }.`;
  } catch (error: any) {
    console.error('OAuth connection failed:', error);
    const message = error?.message || 'OAuth authorization failed. Please try again.';
    oauthError.value = message;
    if (isRowReconnect) accountError.value = message;
  } finally {
    isLoading.value = false;
  }
};

const handleConnect = async() => {
  if (!integration.value) return;

  errors.value = {};

  // Validate all fields (including account label) through validateForm
  if (!validateForm()) return;

  // This page is always for creating new connections
  const label = newAccountLabel.value.trim();
  const targetAccountId = label.toLowerCase().replace(/[^a-z0-9]+/g, '_');

  isLoading.value = true;
  try {
    const result = await ipcRenderer.invoke('integration:connect-form', {
      integrationId: integration.value.id,
      accountId: targetAccountId,
      label,
      values: { ...formData.value, llm_access: formData.value.llm_access || 'autofill' },
    });
    if (!result.success) throw new Error(result.error || `Could not connect ${ integration.value.name }.`);

    // When embedded in vault flow, return to vault list after save
    if (pageProps.embedded) {
      emit('saved', targetAccountId);
      return;
    }

    // Reset form for another creation
    newAccountLabel.value = 'Default';
    formData.value = { llm_access: 'autofill' };
    connectMessage.value = `Connected ${ integration.value.name } successfully.`;

    await refreshAccounts();
    integration.value.connected = await integrationService.isAnyAccountConnected(integration.value.id);
    mergedIntegrations.value[integration.value.id].connected = integration.value.connected;
  } catch (error) {
    console.error('Failed to save integration configuration:', error);
    connectMessage.value = error instanceof Error ? error.message : 'Could not connect this integration. Try again.';
  } finally {
    isLoading.value = false;
  }
};

/** An Account-tab panel (Clerk's own form) reports that its connection changed. */
function accountPanelConnectionChanged(connected: boolean) {
  const id = integration.value?.id;
  if (!id || !panelLayout.value.accountPanel) return;
  integration.value!.connected = connected;
  if (mergedIntegrations.value[id]) mergedIntegrations.value[id].connected = connected;
}

// Integration panels: built-ins from code, plugin `integration_panel` contributions from installed manifests.
const panelRegistry = new BuiltInIntegrationPanels().createRegistry();
const pluginPanelsRevision = ref(0);
const activeTab = ref('account');
const panelLayout = computed(() => {
  void pluginPanelsRevision.value;
  return integration.value ? panelRegistry.layoutFor(integration.value.id) : { accountPanel: null, tabs: [] };
});
const panelTabs = computed(() => [{ id: 'account', title: 'Account' }, ...panelLayout.value.tabs.map(tab => ({ id: tab.id, title: tab.title }))]);
const activePanel = computed(() => panelLayout.value.tabs.find(tab => tab.id === activeTab.value) ?? null);
const activeBuiltInComponent = computed(() => activePanel.value?.source.kind === 'builtin' ? activePanel.value.source.component : null);
const activePluginSource = computed(() => activePanel.value?.source.kind === 'plugin' ? activePanel.value.source : null);
const accountPanelComponent = computed(() => panelLayout.value.accountPanel?.source.kind === 'builtin' ? panelLayout.value.accountPanel.source.component : null);
watch(() => integration.value?.id, () => { activeTab.value = 'account' });

async function loadPluginIntegrationPanels() {
  try {
    const items = await ipcRenderer.invoke('extensions-ui:list', 'integration_panel');
    panelRegistry.setPluginContributions(Array.isArray(items) ? items : []);
    pluginPanelsRevision.value += 1;
  } catch {
    // No plugin panels while the extension registry is unavailable; built-in panels still show.
  }
}

function onReconnectRequired(_event: unknown, payload: ClaudeReconnectRequiredEvent) {
  if (payload?.providerId !== 'claude-code' || integration.value?.id !== 'claude-code') return;
  integration.value.connected = false;
  if (mergedIntegrations.value['claude-code']) mergedIntegrations.value['claude-code'].connected = false;
  oauthSuccess.value = '';
  oauthError.value = payload.message;
}

const { loading: configurationLoading, error: configurationError, start: loadConfiguration } = useConfigurationLoad(async() => {
  // Initialize integration service
  await integrationService.initialize();

  const extensionService = getExtensionService();
  await extensionService.initialize();

  const extensionIntegrations = extensionService.getExtensionIntegrations();
  mergedIntegrations.value = { ...integrations };
  for (const extInt of extensionIntegrations) {
    mergedIntegrations.value[extInt.id] = extInt;
  }

  // Load integration data — prefer prop over route param for embedded use
  const integrationId = pageProps.integrationId || (route.params.id as string);
  integration.value = mergedIntegrations.value[integrationId] || null;

  // Inject llm_access property into all integrations so users can control AI access per account
  // OAuth-only cards (Codex) have no fields; giving them one would hide their sign-in.
  if (integration.value?.properties?.length) {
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

  // If integration not found, go back
  if (!integration.value) {
    if (pageProps.embedded) {
      emit('back');
    } else {
      router.push('/Integrations');
    }
    return;
  }

  if (integrationId === 'antigravity') {
    accounts.value = [];
    activeAccountId.value = '';
    vaultLocked.value = false;
    const providers = await ipcRenderer.invoke('model-provider:get-providers');
    if (integration.value?.id === integrationId) {
      integration.value.connected = providers.some(provider => provider.id === integrationId && provider.connected);
    }
    return;
  }

  if (!panelRegistry.layoutFor(integration.value.id).accountPanel?.hidesAccounts) {
    try {
      await refreshAccounts(true);
      integration.value.connected = accounts.value.some(account => account.connected);
      vaultLocked.value = false;
    } catch (cause) {
      if (!loadPolicy.isVaultLocked(cause)) throw cause;
      vaultLocked.value = true;
      accountError.value = 'Unlock Password Vault to see saved accounts.';
    }
  }

  // Start with a blank form for new account creation
  // Fetch select options for any select fields
  try {
    formData.value = { llm_access: 'autofill' };
    newAccountLabel.value = 'Default';
    fetchAllSelectOptions();
  } catch (error) {
    console.error('Failed to initialize form:', error);
  }

  // Fire the claude-code usage hook. Silent on non-claude integrations and
  // on empty usage — the template hides the panel in both cases.
  if (integration.value?.id === 'claude-code') {
    loadClaudeUsage().catch(() => { /* ignore */ });
  }

});
onMounted(() => {
  ipcRenderer.on('provider-auth:reconnect-required' as any, onReconnectRequired);
  void loadConfiguration();
  void loadPluginIntegrationPanels();
});
onBeforeUnmount(() => {
  ipcRenderer.removeListener('provider-auth:reconnect-required' as any, onReconnectRequired);
  if (integration.value?.id === 'antigravity' && (antigravityBusy.value || antigravityAwaitingCode.value)) {
    void cancelAntigravityConnection();
  }
});
</script>

<style scoped>
.page-root {
  background: var(--bg-page);
  color: var(--text-primary);
}

/* Custom styles for integration detail page */
.aspect-video {
  aspect-ratio: 16 / 9;
}

/* Theme-aware scrollbar styling for overflow containers */
.overflow-auto::-webkit-scrollbar,
.overflow-y-auto::-webkit-scrollbar {
  width: 10px;
  height: 10px;
}

.overflow-auto::-webkit-scrollbar-track,
.overflow-y-auto::-webkit-scrollbar-track {
  background: var(--bg-surface);
  border-radius: 4px;
}

.overflow-auto::-webkit-scrollbar-thumb,
.overflow-y-auto::-webkit-scrollbar-thumb {
  background: var(--bg-surface-hover);
  border-radius: 4px;
  transition: background-color 150ms;
}

.overflow-auto::-webkit-scrollbar-thumb:hover,
.overflow-y-auto::-webkit-scrollbar-thumb:hover {
  background: var(--bg-surface-hover);
}

.overflow-auto::-webkit-scrollbar-corner,
.overflow-y-auto::-webkit-scrollbar-corner {
  background: var(--bg-surface);
}

.integration-detail-nav-copy {
  display: none;
}

.page-root {
  background:
    radial-gradient(circle at 75% -10%, color-mix(in srgb, var(--accent) 9%, transparent), transparent 34%),
    var(--bg-surface);
  color: var(--text-primary);
}

.integration-detail-scroll {
  padding: 20px;
}

.integration-detail-frame {
  display: grid;
  width: min(100%, 1220px);
  max-width: none;
  min-height: calc(100% - 4px);
  grid-template-columns: 230px minmax(0, 1fr);
  align-items: start;
  padding: 0;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--border-strong) 56.25%, transparent);
  border-radius: 24px;
  background: color-mix(in srgb, var(--bg-surface) 68%, transparent);
  box-shadow: 0 28px 80px rgba(0, 0, 0, 0.333333), inset 0 1px 0 rgba(255, 255, 255, 0.025);
}

.integration-detail-nav {
  position: sticky;
  top: 0;
  display: flex;
  min-height: calc(100vh - 120px);
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  margin: 0;
  padding: 26px 18px;
  border-right: 1px solid var(--border-default);
  background: color-mix(in srgb, var(--bg-surface-alt) 56%, transparent);
}

.integration-detail-nav > button {
  justify-content: flex-start;
  padding: 8px 10px;
  border-radius: 10px;
  color: var(--text-muted);
  font-size: 0.7rem;
}

.integration-detail-nav > button:hover {
  background: color-mix(in srgb, var(--accent) 7%, transparent);
  color: var(--text-primary);
}

.integration-detail-nav-copy {
  display: flex;
  min-height: 430px;
  flex: 1;
  flex-direction: column;
}

.integration-detail-nav-copy > p {
  margin: 20px 10px 4px;
  color: var(--accent-hover);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.62rem;
  letter-spacing: 0.14em;
}

.integration-detail-nav-copy > h2 {
  margin: 0 10px 5px;
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 1.3rem;
  font-weight: 600;
}

.integration-detail-nav-copy > span {
  margin: 0 10px 25px;
  color: var(--text-muted);
  font-size: 0.69rem;
  line-height: 1.5;
}

.integration-detail-nav-item {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 40px;
  margin-bottom: 4px;
  padding: 0 14px;
  border-radius: 20px;
  color: var(--text-muted);
  font-size: 0.8rem;
}

.integration-detail-nav-item b {
  color: var(--text-dim);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.6rem;
  font-weight: 500;
}

.integration-detail-nav-current {
  position: relative;
  border: 1px solid color-mix(in srgb, var(--accent-hover) 22%, transparent);
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 18%, transparent), color-mix(in srgb, var(--accent) 5%, transparent));
  color: var(--text-primary);
}

.integration-detail-nav-current::before {
  position: absolute;
  left: -5px;
  width: 3px;
  height: 22px;
  border-radius: 3px;
  background: var(--accent-hover);
  box-shadow: 0 0 10px color-mix(in srgb, var(--accent-hover) 62%, transparent);
  content: '';
}

.integration-detail-nav-state {
  margin-top: auto;
  padding: 12px;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.64rem;
}

.integration-detail-nav-state i {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 6px;
  border-radius: 50%;
  background: var(--bg-surface-hover);
}

.integration-detail-nav-state .integration-detail-state-on {
  background: var(--status-success);
  box-shadow: 0 0 9px color-mix(in srgb, var(--status-success) 62%, transparent);
}

.integration-detail-main {
  grid-column: 2;
  padding: 30px 34px 46px;
  animation: integration-detail-in 360ms ease both;
}

.integration-detail-main h1 {
  color: var(--text-primary);
  font-family: var(--font-display);
  font-size: 2.25rem;
  font-weight: 500;
  letter-spacing: -0.035em;
}

.integration-detail-main h2,
.integration-detail-main h3,
.integration-detail-main h4 {
  color: var(--text-primary);
}

.integration-detail-main > div > div.flex.items-start.gap-6 > div:first-child {
  border: 1px solid color-mix(in srgb, var(--accent-hover) 20%, transparent);
  background: linear-gradient(145deg, color-mix(in srgb, var(--accent-hover) 17%, transparent), color-mix(in srgb, var(--accent) 3.5%, transparent));
}

.integration-detail-main .rounded-xl.border,
.integration-detail-main .rounded-lg.border {
  border-color: var(--border-default);
  background: var(--bg-surface-hover);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.025);
}

.integration-detail-main input,
.integration-detail-main select,
.integration-detail-main textarea {
  min-height: 40px;
  border-color: color-mix(in srgb, var(--border-strong) 62.5%, transparent);
  border-radius: 12px;
  background: color-mix(in srgb, var(--bg-surface-alt) 68%, transparent);
  color: var(--text-primary);
}

.integration-detail-main input:focus,
.integration-detail-main select:focus,
.integration-detail-main textarea:focus {
  border-color: color-mix(in srgb, var(--accent-hover) 42%, transparent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 9%, transparent);
  outline: none;
}

.integration-detail-main button.bg-\[var\(--accent\)\] {
  border: 1px solid color-mix(in srgb, var(--accent-hover) 30%, transparent);
  background: linear-gradient(135deg, var(--accent), var(--accent-hover));
  box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 16%, transparent);
  color: var(--text-on-accent);
}

.integration-detail-status-on {
  background: var(--status-success);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--status-success) 9%, transparent), 0 0 10px color-mix(in srgb, var(--status-success) 55%, transparent);
}

@keyframes integration-detail-in {
  from { opacity: 0; filter: blur(8px); transform: translateY(8px); }
  to { opacity: 1; filter: blur(0); transform: translateY(0); }
}

@media (max-width: 900px) {
  .integration-detail-frame {
    grid-template-columns: 1fr;
  }

  .integration-detail-nav {
    position: static;
    min-height: auto;
    border-right: 0;
    border-bottom: 1px solid var(--border-default);
  }

  .integration-detail-nav-copy {
    display: none;
  }

  .integration-detail-main {
    grid-column: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .integration-detail-main {
    animation: none;
  }
}
</style>
