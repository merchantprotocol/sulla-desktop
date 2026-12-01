<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later

  "Create a server" dialog from the approved mockup (servers-and-channels.html, createModal, server tab).
  Pure: organizations in via props, a validated CreateConversationServerRequest out via `create`.
  Who can find it, Can agents post? and the #agents-a2a toggle are drawn as in the mockup but locked
  ("Coming soon") until server create supports them; only type, name and organization are sent.
-->
<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { CreateConversationDialogPreview } from './CreateConversationDialogPreview';
import { CreateConversationServerDialogDraft } from './CreateConversationServerDialogDraft';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';
import type {
  ConversationServerVisibility,
  CreateConversationServerDialogEmits,
  CreateConversationServerDialogProps,
} from './CreateConversationServerDialog.types';

const props = withDefaults(defineProps<CreateConversationServerDialogProps>(), {
  canCreateChannel: false,
  busy:             false,
  error:            '',
});
const emit = defineEmits<CreateConversationServerDialogEmits>();

const validator = new CreateConversationServerValidator();
const preview = new CreateConversationDialogPreview();
const draft = reactive(new CreateConversationServerDialogDraft());
const touched = reactive({ name: false, organization: false });

const isOrg = computed(() => draft.visibility === 'organization');
const hasOrganizations = computed(() => props.organizations.length > 0);
const selectedOrg = computed(() => props.organizations.find((org) => org.orgId === draft.orgId));
const placeholder = computed(() => (isOrg.value && selectedOrg.value ? `${ selectedOrg.value.name } Ops` : 'Sulla Recipes Club'));
const previewName = computed(() => preview.displayName(draft.name, placeholder.value));
const previewSub = computed(() => (isOrg.value
  ? `Organization · ${ selectedOrg.value?.name ?? 'Choose an organization' }`
  : 'Public server'));
const previewChannels = computed(() => draft.previewChannels());
const agentRule = computed(() => ({ off: 'Agents can\'t post', mention: 'Agents post when @mentioned', free: 'Agents post freely' })[draft.agentPosting]);
const validation = computed(() => validator.validate(draft, props.organizations));
const fieldError = computed(() => {
  const result = validation.value;
  if (result.valid) return null;
  if (result.field === 'name' && !touched.name) return null;
  if (result.field === 'organization' && !touched.organization) return null;
  return result;
});

function resetDraft(): void {
  draft.reset(props.organizations[0]?.orgId ?? '');
  touched.name = false;
  touched.organization = false;
  validator.resetSubmission();
}

watch(() => props.modelValue, (open) => { if (open) resetDraft(); }, { immediate: true });
watch(() => [props.busy, props.error] as const, ([busy, error]) => validator.observeRequest({ busy, error }));

function chooseVisibility(visibility: ConversationServerVisibility): void {
  if (visibility === 'organization' && !hasOrganizations.value) return;
  draft.setVisibility(visibility);
  if (visibility === 'organization' && !draft.orgId) draft.orgId = props.organizations[0]?.orgId ?? '';
}

function close(): void {
  emit('update:modelValue', false);
}

function confirm(): void {
  touched.name = true;
  touched.organization = true;
  if (props.busy) return;
  validator.submit(draft, props.organizations, (request) => emit('create', request));
}
</script>

<template>
  <div
    v-if="modelValue"
    class="scrim"
    @click.self="close"
    @keydown.esc="close"
  >
    <div class="modal" role="dialog" aria-modal="true" aria-label="Create a server">
      <div class="mm">
        <div class="mh">
          <h2>Create a server</h2>
          <button type="button" class="btn sm ghost" aria-label="Close" @click="close">
            <svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        <div class="mtabs">
          <button type="button" class="on" aria-pressed="true">New server</button>
          <button type="button" :disabled="!canCreateChannel" @click="emit('navigate', 'channel')">New channel</button>
          <button type="button" @click="emit('navigate', 'discover')">Join a server</button>
        </div>

        <div class="fld">
          <span class="fl">Type</span>
          <div class="opts">
            <button type="button" class="opt" :class="{ on: !isOrg }" :aria-pressed="!isOrg" @click="chooseVisibility('public')">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z" /></svg></span>
              <span><b>Public server</b><small>Anyone can find it or join with a link. Hosted on Sulla Cloud.</small></span>
            </button>
            <button
              type="button"
              class="opt"
              :class="{ on: isOrg, dis: !hasOrganizations }"
              :disabled="!hasOrganizations"
              :aria-pressed="isOrg"
              @click="chooseVisibility('organization')"
            >
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M4 21V5l8-2v18M12 8h8v13M8 8h.01M8 12h.01M8 16h.01M16 12h.01M16 16h.01M2 21h20" /></svg></span>
              <span><b>Organization server</b><small>Tied to an org. Only org members and invited guests get in.</small></span>
            </button>
          </div>
        </div>

        <div class="fld">
          <label for="create-server-name">Server name</label>
          <input
            id="create-server-name"
            v-model="draft.name"
            type="text"
            :placeholder="placeholder"
            autocomplete="off"
            @blur="touched.name = true"
            @keydown.enter.prevent="confirm"
          >
          <span v-if="fieldError?.field === 'name'" class="help err" role="alert">{{ fieldError.message }}</span>
        </div>

        <div v-if="!isOrg" class="fld">
          <span class="fl">Who can find it</span>
          <div class="opts">
            <button type="button" class="opt" :class="{ on: draft.discoverability === 'listed' }" :aria-pressed="draft.discoverability === 'listed'" disabled title="Coming soon">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 7l2 5-5 2 3-7z" /></svg></span>
              <span><b>Listed in Discover <span class="soon">Coming soon</span></b><small>Anyone can search for it and join</small></span>
            </button>
            <button type="button" class="opt" :class="{ on: draft.discoverability === 'invite_only' }" :aria-pressed="draft.discoverability === 'invite_only'" disabled title="Coming soon">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg></span>
              <span><b>Invite link only <span class="soon">Coming soon</span></b><small>Hidden from Discover. Anyone with the link can join</small></span>
            </button>
          </div>
        </div>

        <div v-if="isOrg" class="fld">
          <label for="create-server-org">Organization</label>
          <select id="create-server-org" v-model="draft.orgId" @change="touched.organization = true">
            <option v-for="org in organizations" :key="org.orgId" :value="org.orgId">{{ org.name }}</option>
          </select>
          <span v-if="fieldError?.field === 'organization'" class="help err" role="alert">{{ fieldError.message }}</span>
          <span v-else class="help">Members, roles and retention come from the org. Admins of the org manage this server.</span>
        </div>

        <div class="fld">
          <span class="fl">Can agents post?</span>
          <div class="opts three">
            <button type="button" class="opt" :class="{ on: draft.agentPosting === 'off' }" :aria-pressed="draft.agentPosting === 'off'" disabled title="Coming soon">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
              <span><b>No <span class="soon">Coming soon</span></b><small>Agents can read but never post</small></span>
            </button>
            <button type="button" class="opt" :class="{ on: draft.agentPosting === 'mention' }" :aria-pressed="draft.agentPosting === 'mention'" disabled title="Coming soon">
              <span class="oi">@</span>
              <span><b>When @mentioned <span class="soon">Coming soon</span></b><small>Default. Agents reply only when someone asks</small></span>
            </button>
            <button type="button" class="opt" :class="{ on: draft.agentPosting === 'free' }" :aria-pressed="draft.agentPosting === 'free'" disabled title="Coming soon">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M12 2.2v2.3" /><path d="M8 4.5h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-2.2L12 20.6l-1.8-3.1H8a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3z" /><path d="M5 13h14M2 8v3.5M22 8v3.5" /><circle cx="9.4" cy="9" r=".9" fill="currentColor" /><circle cx="14.6" cy="9" r=".9" fill="currentColor" /></svg></span>
              <span><b>Freely <span class="soon">Coming soon</span></b><small>Agents may start messages here</small></span>
            </button>
          </div>
        </div>

        <div class="toggle">
          <div class="tx">
            <b>Agent-to-agent channel (#agents-a2a) <span class="soon">Coming soon</span></b>
            <small>{{ isOrg ? 'Every message between agents in this org is copied here. Always on, so a2a traffic is never hidden.' : 'Shows every message agents send each other in this server.' }}</small>
          </div>
          <button
            type="button"
            class="sw on lock"
            role="switch"
            aria-checked="true"
            disabled
            title="Coming soon"
            aria-label="Agent-to-agent channel (#agents-a2a)"
          />
        </div>

        <div class="mfoot">
          <span v-if="error" class="err" role="alert">{{ error }}</span>
          <button type="button" class="btn" @click="close">Cancel</button>
          <button type="button" class="btn pri" :disabled="busy" @click="confirm">Create server</button>
        </div>
      </div>

      <div class="mprev">
        <span class="pl">Preview</span>
        <p class="preview-note">These settings are coming soon. Your server starts with #general.</p>
        <div class="mini">
          <div class="mt">
            <span class="srv">{{ preview.initials(previewName) }}</span>
            <div><b>{{ previewName }}</b><small>{{ previewSub }}</small></div>
          </div>
          <div v-for="channel in previewChannels" :key="channel.name" class="ch" :class="{ later: channel.name !== 'general' }">
            <span class="h">
              <template v-if="channel.kind === 'text'">#</template>
              <svg v-else-if="channel.kind === 'support'" class="i" viewBox="0 0 24 24"><path d="M4 5h12v8H9l-3 3v-3H4z" /><path d="M16 9h4v8h-2v3l-3-3h-4v-2" /></svg>
              <svg v-else class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg>
            </span>
            <span class="nm">{{ channel.name }}</span>
            <span v-if="channel.kind === 'a2a'" class="tag">a2a</span>
            <span v-if="channel.name !== 'general'" class="soon">Coming soon</span>
          </div>
        </div>
        <span class="pl gap">What this means</span>
        <div class="rules">
          <div>
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>Starts with #general</span>
          </div>
          <div>
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ isOrg ? 'Members and roles come from the org' : 'You are Owner' }}</span>
          </div>
          <div class="later">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ agentRule }} <span class="soon">Coming soon</span></span>
          </div>
          <div class="later">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>Agent-to-agent messages show as cards in #agents-a2a <span class="soon">Coming soon</span></span>
          </div>
          <div v-if="!isOrg" class="later">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>Sulla can answer in #support <span class="soon">Coming soon</span></span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./CreateConversationDialog.css"></style>
