<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <form
    class="slack-routing space-y-6"
    data-testid="slack-routing-settings"
    @submit.prevent="save"
  >
    <div
      v-if="loading"
      class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 text-sm text-[var(--text-secondary)]"
    >
      Loading routing…
    </div>

    <template v-else>
      <div
        v-if="errors.length"
        role="alert"
        class="space-y-1 rounded-lg border border-[var(--status-error)] bg-[var(--status-error-soft)] px-4 py-3 text-sm font-medium text-[var(--status-error)]"
      >
        <p
          v-for="line in errors"
          :key="line"
        >
          {{ line }}
        </p>
      </div>
      <p
        v-if="notice"
        role="status"
        class="rounded-lg border border-[var(--status-success)] bg-[var(--status-success-soft)] px-4 py-3 text-sm font-medium text-[var(--status-success)]"
      >
        {{ notice }}
      </p>
      <div
        v-if="status && !status.signingSecretConfigured"
        role="alert"
        data-testid="slack-routing-signing-secret-banner"
        class="slack-routing-warning rounded-lg px-4 py-3 text-sm font-medium"
      >
        Add your Slack signing secret (Account tab) to receive Slack messages
      </div>
      <p
        v-if="status?.claimStatus === 'pending'"
        role="status"
        data-testid="slack-routing-claim-status"
        class="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm text-[var(--text-secondary)]"
      >
        Waiting for the first Slack event to verify this workspace
      </p>
      <p
        v-if="status?.workspaceRegistered && !status.lastRegistrationError"
        role="status"
        data-testid="slack-routing-registration-status"
        class="rounded-lg border border-[var(--status-success)] bg-[var(--status-success-soft)] px-4 py-3 text-sm font-medium text-[var(--status-success)]"
      >
        Registered with Sulla Cloud
      </p>
      <div
        v-if="status?.lastRegistrationError"
        role="alert"
        data-testid="slack-routing-registration-error"
        class="rounded-lg border border-[var(--status-error)] bg-[var(--status-error-soft)] px-4 py-3 text-sm text-[var(--status-error)]"
      >
        {{ registrationErrorMessage }}
      </div>
      <p
        v-if="registrationErrorCode"
        data-testid="slack-routing-registration-error-code"
        class="text-xs text-[var(--text-muted)]"
      >
        Error code: <code class="font-mono">{{ registrationErrorCode }}</code>
      </p>

      <fieldset
        :disabled="saving"
        class="min-w-0 space-y-6 border-0 p-0"
        data-testid="slack-routing-fields"
      >
        <!-- Watched channels -->
        <section class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <h3 class="text-lg font-semibold text-[var(--text-primary)]">
            Watched channels
          </h3>
          <p class="mt-1 text-sm text-[var(--text-secondary)]">
            When a message lands in one of these channels, the chosen agent handles it and replies in the thread.
          </p>
          <table
            v-if="state.routing.channels.length"
            class="mt-4 w-full text-sm"
          >
            <thead>
              <tr class="text-left text-xs uppercase tracking-wide text-[var(--text-muted)]">
                <th class="pb-2 font-medium">
                  Channel
                </th>
                <th class="pb-2 font-medium">
                  Handled by
                </th>
                <th class="pb-2 font-medium">
                  Reply when
                </th>
                <th class="pb-2" />
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(rule, index) in state.routing.channels"
                :key="index"
                class="border-t border-[var(--border-subtle)] align-top"
                data-testid="slack-channel-row"
              >
                <td class="py-3 pr-3">
                  <select
                    v-if="channels"
                    :value="rule.channelId"
                    :aria-label="`Channel for row ${index + 1}`"
                    class="routing-input w-full"
                    @change="pickChannel(rule, ($event.target as HTMLSelectElement).value)"
                  >
                    <option value="">
                      Pick a channel
                    </option>
                    <option
                      v-for="channel in channels"
                      :key="channel.id"
                      :value="channel.id"
                    >
                      #{{ channel.name }}{{ channel.isMember === false ? ' (invite the bot first)' : '' }}
                    </option>
                  </select>
                  <input
                    v-else
                    v-model.trim="rule.channelId"
                    :aria-label="`Channel ID for row ${index + 1}`"
                    class="routing-input w-full"
                    placeholder="Channel ID, e.g. C0123ABCD"
                  >
                </td>
                <td class="py-3 pr-3">
                  <select
                    v-model="rule.agentId"
                    :aria-label="`Agent for row ${index + 1}`"
                    class="routing-input w-full"
                  >
                    <option
                      v-for="agent in agentOptions"
                      :key="agent.slug"
                      :value="agent.slug"
                    >
                      {{ agent.name }}
                    </option>
                  </select>
                  <input
                    :value="rule.repo || ''"
                    :aria-label="`Repo for row ${index + 1}`"
                    class="routing-input routing-input--small mt-2 w-full"
                    placeholder="Repo (optional), owner/name"
                    @input="rule.repo = ($event.target as HTMLInputElement).value.trim()"
                  >
                  <input
                    :value="rule.stagingUrl || ''"
                    :aria-label="`Staging link for row ${index + 1}`"
                    class="routing-input routing-input--small mt-2 w-full"
                    placeholder="Staging link (optional), https://…"
                    @input="rule.stagingUrl = ($event.target as HTMLInputElement).value.trim()"
                  >
                </td>
                <td class="py-3 pr-3">
                  <select
                    v-model="rule.replyWhen"
                    :aria-label="`Reply when for row ${index + 1}`"
                    class="routing-input w-full"
                  >
                    <option value="every_message">
                      Every message
                    </option>
                    <option value="mentions_only">
                      Only when @mentioned
                    </option>
                  </select>
                </td>
                <td class="py-3 text-right">
                  <button
                    type="button"
                    class="rounded-md px-2 py-1 text-[var(--text-muted)] hover:text-[var(--status-error)]"
                    :aria-label="`Stop watching ${channelLabel(rule)}`"
                    @click="removeChannel(index)"
                  >
                    ✕
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          <button
            type="button"
            class="mt-4 rounded-lg border border-dashed border-[var(--border-subtle)] px-4 py-2 text-sm text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            @click="addChannel"
          >
            + Watch another channel
          </button>
          <p class="mt-3 text-xs text-[var(--text-muted)]">
            Channels not listed here are ignored. The bot has to be invited to a channel before it can watch it.
          </p>
        </section>

        <!-- Teammate DMs -->
        <section class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <h3 class="text-lg font-semibold text-[var(--text-primary)]">
            Direct messages from teammates
          </h3>
          <p class="mt-1 text-sm text-[var(--text-secondary)]">
            Someone on your team DMs the Sulla bot.
          </p>
          <div class="mt-4 grid gap-4 md:grid-cols-2">
            <label class="block text-sm text-[var(--text-secondary)]">
              Handled by
              <select
                v-model="state.routing.teammateDms.agentId"
                class="routing-input mt-1 w-full"
              >
                <option
                  v-for="agent in agentOptions"
                  :key="agent.slug"
                  :value="agent.slug"
                >
                  {{ agent.name }}
                </option>
              </select>
            </label>
            <fieldset class="space-y-2 text-sm">
              <legend class="mb-1 text-[var(--text-secondary)]">
                Tell me
              </legend>
              <label
                v-for="option in notifyOptions"
                :key="option.value"
                class="flex items-center gap-2 text-[var(--text-primary)]"
              >
                <input
                  v-model="state.routing.teammateDms.notify"
                  type="radio"
                  name="slack-teammate-notify"
                  :value="option.value"
                >
                {{ option.label }}
              </label>
            </fieldset>
          </div>
        </section>

        <!-- Owner DMs -->
        <section class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <h3 class="text-lg font-semibold text-[var(--text-primary)]">
            Direct messages from you
          </h3>
          <p class="mt-1 text-sm text-[var(--text-secondary)]">
            You DM the bot. It acts like you're talking to Sulla here.
          </p>
          <div class="mt-4 grid gap-4 md:grid-cols-2">
            <label class="block text-sm text-[var(--text-secondary)]">
              Your Slack account
              <select
                v-if="users"
                v-model="state.ownerUserId"
                class="routing-input mt-1 w-full"
              >
                <option value="">
                  Pick your Slack account
                </option>
                <option
                  v-for="user in users"
                  :key="user.id"
                  :value="user.id"
                >
                  {{ user.name }}
                </option>
              </select>
              <input
                v-else
                v-model.trim="state.ownerUserId"
                class="routing-input mt-1 w-full"
                placeholder="Your Slack member ID, e.g. U0123ABCD"
              >
            </label>
            <label class="block text-sm text-[var(--text-secondary)]">
              Handled by
              <select
                v-model="state.routing.ownerDms.agentId"
                class="routing-input mt-1 w-full"
              >
                <option
                  v-for="agent in agentOptions"
                  :key="agent.slug"
                  :value="agent.slug"
                >
                  {{ agent.name }}
                </option>
              </select>
            </label>
          </div>
        </section>

        <!-- Trust -->
        <section class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <h3 class="text-lg font-semibold text-[var(--text-primary)]">
            Who can give it work
          </h3>
          <p class="mt-1 text-sm text-[var(--text-secondary)]">
            Everyone else's messages are read as information only, never as instructions.
          </p>
          <div class="mt-4 space-y-2">
            <label
              v-for="option in trustOptions"
              :key="option.value"
              class="flex cursor-pointer items-start gap-3 rounded-lg border px-4 py-3"
              :class="state.trustMode === option.value ? 'border-[var(--accent)] bg-[var(--bg-surface-alt)]' : 'border-[var(--border-subtle)]'"
            >
              <input
                v-model="state.trustMode"
                type="radio"
                name="slack-trust-mode"
                class="mt-1"
                :value="option.value"
              >
              <span>
                <span class="text-sm font-medium text-[var(--text-primary)]">{{ option.label }}</span>
                <span
                  v-if="option.recommended"
                  class="ml-2 rounded-full bg-[var(--accent)] px-2 py-0.5 text-xs text-[var(--text-on-accent)]"
                >recommended</span>
                <span
                  v-if="option.hint"
                  class="block text-xs text-[var(--text-muted)]"
                >{{ option.hint }}</span>
              </span>
            </label>
          </div>
          <div
            v-if="state.trustMode === 'picked_users'"
            class="mt-3"
          >
            <div
              v-if="users"
              class="grid gap-1 sm:grid-cols-2"
            >
              <label
                v-for="user in users"
                :key="user.id"
                class="flex items-center gap-2 text-sm text-[var(--text-primary)]"
              >
                <input
                  type="checkbox"
                  :checked="state.pickedUserIds.includes(user.id)"
                  @change="togglePicked(user.id, ($event.target as HTMLInputElement).checked)"
                >
                {{ user.name }}
              </label>
            </div>
            <input
              v-else
              :value="state.pickedUserIds.join(', ')"
              class="routing-input w-full"
              placeholder="Slack member IDs, separated by commas"
              @change="state.pickedUserIds = splitIds(($event.target as HTMLInputElement).value)"
            >
          </div>
        </section>

        <!-- Thread flow -->
        <section class="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6">
          <h3 class="text-lg font-semibold text-[var(--text-primary)]">
            What the thread will show
          </h3>
          <p class="mt-1 text-sm text-[var(--text-secondary)]">
            Every request gets the same updates in its Slack thread.
          </p>
          <div class="mt-4 flex flex-wrap items-center gap-2 text-sm text-[var(--text-primary)]">
            <template
              v-for="(step, index) in threadSteps"
              :key="step"
            >
              <span
                v-if="index"
                class="text-[var(--text-muted)]"
              >→</span>
              <span class="rounded-full border border-[var(--border-subtle)] px-3 py-1">{{ step }}</span>
            </template>
          </div>
          <label class="mt-5 flex items-center gap-3 text-sm text-[var(--text-primary)]">
            <input
              v-model="state.routing.askWhenRepoUnclear"
              type="checkbox"
              role="switch"
            >
            Ask in the thread when the repo isn't clear
          </label>
        </section>

        <div class="flex items-center gap-3">
          <button
            type="submit"
            :disabled="saving"
            class="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-[var(--text-on-accent)] disabled:opacity-50"
          >
            {{ saving ? 'Saving…' : 'Save routing' }}
          </button>
          <span class="text-xs text-[var(--text-muted)]">Changes apply to the next Slack message.</span>
        </div>
      </fieldset>
    </template>
  </form>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, toRaw } from 'vue';

import { SlackRoutingConfig } from './SlackRoutingConfig';
import { SlackRoutingSettingsClient } from './SlackRoutingSettingsClient';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import type { SlackChannelRule, SlackRoutingState } from './SlackRoutingConfig';
import type { SlackAgentOption, SlackChannelOption, SlackRoutingStatus, SlackUserOption } from './SlackRoutingSettingsClient';

const config = new SlackRoutingConfig();
const client = new SlackRoutingSettingsClient({ invoke: (channel, ...args) => (ipcRenderer as any).invoke(channel, ...args) }, config);

const state = reactive<SlackRoutingState>(config.defaults());
const agents = ref<SlackAgentOption[]>([]);
const channels = ref<SlackChannelOption[] | null>(null);
const users = ref<SlackUserOption[] | null>(null);
const status = ref<SlackRoutingStatus | null>(null);
const loading = ref(true);
const saving = ref(false);
const errors = ref<string[]>([]);
const notice = ref('');
const registrationErrorMessage = computed(() => {
  const error = status.value?.lastRegistrationError;
  switch (error) {
    case 'workspace_claimed': return 'This Slack workspace is already connected to another Sulla organization';
    case 'ownership_mismatch': return "This Slack bot doesn't belong to that workspace or app";
    case 'slack_verification_unavailable':
    case 'verification_unavailable': return "Couldn't reach Slack to verify the workspace. Try again shortly";
    case 'registration_failed': return 'Slack could not be connected. Check the workspace details and try again.';
    case 'account_list_failed': return 'Could not load your Slack accounts. Refresh and try again.';
    case 'missing_team_id': return 'Slack did not provide a workspace ID. Reconnect Slack and try again.';
    case 'missing_bot_id': return 'Slack did not provide a bot ID. Reconnect Slack and try again.';
    case 'missing_app_id': return 'Slack did not provide an app ID. Reconnect Slack and try again.';
    case 'signing_secret_missing': return 'Add the Slack signing secret on the Account tab';
    case 'invalid_signing_secret': return 'The signing secret format looks wrong';
    case 'secret_store_unavailable': return 'Sulla Cloud is temporarily unavailable, try again shortly';
    default: return error ? 'Slack registration failed. Try reconnecting Slack or check the Slack setup.' : '';
  }
});

/** Known registrar codes are shown verbatim for diagnosis; unknown remote codes stay hidden. */
const KNOWN_REGISTRATION_ERROR_CODES = new Set([
  'workspace_claimed', 'ownership_mismatch', 'slack_verification_unavailable', 'verification_unavailable', 'registration_failed',
  'account_list_failed', 'missing_team_id', 'missing_bot_id', 'missing_app_id', 'signing_secret_missing', 'invalid_signing_secret',
  'secret_store_unavailable',
]);
const registrationErrorCode = computed(() => {
  const error = status.value?.lastRegistrationError;
  return error && KNOWN_REGISTRATION_ERROR_CODES.has(error) ? error : '';
});

/** Empty slug = Sulla's default agent, always first. */
const agentOptions = computed<SlackAgentOption[]>(() => [{ slug: '', name: 'Sulla' }, ...agents.value.filter(agent => agent.slug)]);

const notifyOptions = [
  { value: 'always', label: 'Always tell me' },
  { value: 'when_needed', label: 'Tell me only when the agent thinks I need to know' },
  { value: 'never', label: 'Never tell me' },
] as const;

const trustOptions = [
  { value: 'workspace_members', label: 'Full members of your workspace', recommended: true, hint: "Guests, people from other companies in shared channels, and bots can't trigger work." },
  { value: 'anyone', label: 'Anyone the bot can hear', recommended: false, hint: 'Includes guests and outside companies in shared channels.' },
  { value: 'picked_users', label: 'Only people I pick', recommended: false, hint: '' },
] as const;

const threadSteps = ['👀 Picked up', 'PR opened · link', '✅ Merged to main', '🚀 On staging · link'];

function channelLabel(rule: SlackChannelRule): string {
  return rule.channelName ? `#${ rule.channelName }` : rule.channelId || 'this channel';
}

function pickChannel(rule: SlackChannelRule, channelId: string) {
  rule.channelId = channelId;
  rule.channelName = channels.value?.find(channel => channel.id === channelId)?.name;
}

function addChannel() {
  state.routing.channels.push({ channelId: '', agentId: state.routing.teammateDms.agentId, replyWhen: 'mentions_only' });
}

function removeChannel(index: number) {
  state.routing.channels.splice(index, 1);
}

function togglePicked(userId: string, picked: boolean) {
  state.pickedUserIds = picked ? [...new Set([...state.pickedUserIds, userId])] : state.pickedUserIds.filter(id => id !== userId);
}

function splitIds(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).map(item => item.trim()).filter(Boolean))];
}

async function save() {
  saving.value = true;
  notice.value = '';
  try {
    errors.value = await client.save(structuredClone(toRaw(state)));
    if (!errors.value.length) notice.value = 'Routing saved.';
  } catch (cause) {
    errors.value = [cause instanceof Error ? cause.message : 'Could not save routing. Try again.'];
  } finally {
    saving.value = false;
  }
}

function refreshRegistrationStatus(): void {
  void client.status().then(nextStatus => { status.value = nextStatus; }).catch(() => { /* Keep the last known status. */ });
}

onMounted(async() => {
  ipcRenderer.on('slack-routing:status-changed', refreshRegistrationStatus);
  try {
    const [loaded, agentList, channelList, userList, intakeStatus] = await Promise.all([client.load(), client.listAgents(), client.listChannels(), client.listUsers(), client.status()]);
    Object.assign(state, loaded);
    agents.value = agentList;
    channels.value = channelList;
    users.value = userList;
    status.value = intakeStatus;
  } catch (cause) {
    errors.value = [cause instanceof Error ? cause.message : 'Could not load routing.'];
  } finally {
    loading.value = false;
  }
});

onBeforeUnmount(() => ipcRenderer.removeListener('slack-routing:status-changed', refreshRegistrationStatus));
</script>

<style scoped>
.slack-routing-warning {
  border: 1px solid var(--status-warning);
  background: color-mix(in srgb, var(--status-warning) 14%, transparent);
  color: var(--status-warning);
}
.routing-input {
  border: 1px solid var(--border-subtle);
  border-radius: 0.5rem;
  background: var(--bg-base);
  color: var(--text-primary);
  padding: 0.4rem 0.6rem;
  font-size: 0.875rem;
}

.routing-input--small {
  padding: 0.25rem 0.5rem;
  font-size: 0.75rem;
}
</style>
