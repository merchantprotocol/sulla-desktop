<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later

  "Create a server" dialog from the approved mockup (servers-and-channels.html, createModal, server tab).
  Pure: organizations in via props, a validated CreateConversationServerRequest out via `create`.
  Public servers send every profile choice; main sends them only when Cloud advertises server profiles and
  reports whether Cloud confirmed them. Organization servers send only name and org (their profile is edited in
  Server settings). Description and Category are not drawn in the mockup; they follow Server name (design note).
  The preview lists only channels Cloud creates (#general); agent settings read as stored settings, since Cloud
  does not yet create #agents-a2a or deliver public A2A (CLOUD-2).
-->
<script setup lang="ts">
import { computed, reactive, watch } from 'vue';
import { CreateConversationDialogPreview } from './CreateConversationDialogPreview';
import { CreateConversationServerDialogDraft } from './CreateConversationServerDialogDraft';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';
import ConversationServerProfileFields from './ConversationServerProfileFields.vue';
import { CONVERSATION_SERVER_CATEGORY_LABELS } from '../../../shared/conversationServerProfileContract';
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
const touched = reactive({ name: false, organization: false, profile: false });

const isOrg = computed(() => draft.visibility === 'organization');
const hasOrganizations = computed(() => props.organizations.length > 0);
const selectedOrg = computed(() => props.organizations.find((org) => org.orgId === draft.orgId));
const placeholder = computed(() => (isOrg.value && selectedOrg.value ? `${ selectedOrg.value.name } Ops` : 'Sulla Recipes Club'));
const previewName = computed(() => preview.displayName(draft.name, placeholder.value));
const previewSub = computed(() => (isOrg.value
  ? `Organization · ${ selectedOrg.value?.name ?? 'Choose an organization' }`
  : draft.discoverability === 'listed' ? 'Public · listed in Discover' : 'Public · invite link only'));
const previewCategory = computed(() => (!isOrg.value && draft.category ? CONVERSATION_SERVER_CATEGORY_LABELS[draft.category] : ''));
const previewChannels = computed(() => draft.previewChannels());
// Stored settings, not promises: Cloud does not yet create #agents-a2a or deliver public A2A (CLOUD-2).
const agentRule = computed(() => `Agent rule: ${ ({ off: 'agents can\'t post', mention: 'when @mentioned', free: 'agents post freely' })[draft.agentPosting] } (saved)`);
const a2aRule = computed(() => {
  if (isOrg.value) return '#agents-a2a is always on for organization servers';
  return draft.a2aChannel ? '#agents-a2a will be enabled for this server' : '#agents-a2a will be off for this server';
});
const validation = computed(() => validator.validate(draft, props.organizations));
const fieldError = computed(() => {
  const result = validation.value;
  if (result.valid) return null;
  if (result.field === 'name' && !touched.name) return null;
  if (result.field === 'organization' && !touched.organization) return null;
  if ((result.field === 'description' || result.field === 'category') && !touched.profile) return null;
  return result;
});

function resetDraft(): void {
  draft.reset(props.organizations[0]?.orgId ?? '');
  touched.name = false;
  touched.organization = false;
  touched.profile = false;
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
  touched.profile = true;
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

        <div v-if="isOrg" class="fld">
          <label for="create-server-org">Organization</label>
          <select id="create-server-org" v-model="draft.orgId" @change="touched.organization = true">
            <option v-for="org in organizations" :key="org.orgId" :value="org.orgId">{{ org.name }}</option>
          </select>
          <span v-if="fieldError?.field === 'organization'" class="help err" role="alert">{{ fieldError.message }}</span>
          <span v-else class="help">Members, roles and retention come from the org. Admins of the org manage this server.</span>
        </div>

        <ConversationServerProfileFields
          id-prefix="create-server"
          :visibility="draft.visibility"
          :description="draft.description"
          :category="draft.category"
          :discoverability="draft.discoverability"
          :agent-posting="draft.agentPosting"
          :a2a-enabled="draft.a2aChannel"
          :a2a-locked="draft.a2aLocked"
          :show-agent-policy="!isOrg"
          :show-description="!isOrg"
          :description-error="fieldError?.field === 'description' ? fieldError.message : ''"
          :category-error="fieldError?.field === 'category' ? fieldError.message : ''"
          @update:description="draft.description = $event"
          @update:category="draft.category = $event"
          @update:discoverability="draft.setDiscoverability($event)"
          @update:agent-posting="draft.setAgentPosting($event)"
          @toggle-a2a="draft.toggleA2aChannel()"
          @blur-description="touched.profile = true"
        />

        <div class="mfoot">
          <span v-if="error" class="err" role="alert">{{ error }}</span>
          <button type="button" class="btn" @click="close">Cancel</button>
          <button type="button" class="btn pri" :disabled="busy" @click="confirm">Create server</button>
        </div>
      </div>

      <div class="mprev">
        <span class="pl">Preview</span>
        <div class="mini">
          <div class="mt">
            <span class="srv">{{ preview.initials(previewName) }}</span>
            <div><b>{{ previewName }}</b><small>{{ previewSub }}</small></div>
          </div>
          <p v-if="!isOrg && draft.description.trim()" class="preview-note">{{ draft.description.trim() }}</p>
          <div v-for="channel in previewChannels" :key="channel.name" class="ch">
            <span class="h">#</span>
            <span class="nm">{{ channel.name }}</span>
          </div>
        </div>
        <span class="pl gap">What this means</span>
        <div class="rules">
          <div v-if="!isOrg">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ agentRule }}</span>
          </div>
          <div :class="{ later: !draft.a2aChannel }">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ a2aRule }}</span>
          </div>
          <div>
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ isOrg ? 'Members and roles come from the org' : 'You are Owner; you can add moderators' }}</span>
          </div>
          <div v-if="previewCategory && draft.discoverability === 'listed'">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>Listed in Discover under {{ previewCategory }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./CreateConversationDialog.css"></style>
