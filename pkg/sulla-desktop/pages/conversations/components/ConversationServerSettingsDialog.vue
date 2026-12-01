<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later

  Server profile editor for owners and admins, opened from the server settings cog. The approved mockup does not
  draw a profile editor, so this mirrors the Create dialog's controls (design question). It sends only the fields
  the owner changed, and says so plainly when the deployed Cloud cannot store profiles.
-->
<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { ConversationServerProfileChanges } from '../../../shared/conversationServerProfileContract';
import { ConversationServerProfileEditor } from '../ConversationServerProfileEditor';
import type { ConversationServer } from '../ConversationServersData';
import type { ConversationServerProfileSupport } from '../ConversationServerProfileController';
import ConversationServerProfileFields from './ConversationServerProfileFields.vue';

const props = withDefaults(defineProps<{
  server: ConversationServer;
  support: ConversationServerProfileSupport;
  /** The owner only; admins see "Who can find it" read-only and never send discovery. */
  canChangeDiscovery?: boolean;
  busy?: boolean;
  error?: string;
}>(), { canChangeDiscovery: false, busy: false, error: '' });

const emit = defineEmits<{
  (event: 'close'): void;
  (event: 'save', changes: ConversationServerProfileChanges): void;
}>();

const editor = reactive(new ConversationServerProfileEditor(props.server, props.canChangeDiscovery));
const submitted = ref(false);
const result = computed(() => editor.validate());
const fieldError = computed(() => (submitted.value && !result.value.valid ? result.value : null));
const locked = computed(() => props.support !== 'supported' || props.busy);

function save(): void {
  submitted.value = true;
  if (locked.value || !result.value.valid) return;
  emit('save', result.value.changes);
}
</script>

<template>
  <div class="scrim" @click.self="emit('close')" @keydown.esc="emit('close')">
    <div class="modal single" role="dialog" aria-modal="true" aria-label="Server profile">
      <div class="mm">
        <div class="mh">
          <h2>Server profile</h2>
          <button type="button" class="btn sm ghost" aria-label="Close" @click="emit('close')">
            <svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        <p v-if="support === 'checking' || support === 'unknown'" class="preview-note">Checking what Sulla Cloud can store…</p>
        <p v-else-if="support === 'unsupported'" class="preview-note" role="status">This Sulla Cloud does not store server profiles yet, so these settings can't be changed here.</p>
        <p v-else-if="support === 'unreachable'" class="preview-note" role="status">Sulla Cloud is unreachable right now, so these settings can't be changed. Close and reopen settings to try again.</p>

        <div class="fld">
          <label for="server-profile-name">Server name</label>
          <input id="server-profile-name" v-model="editor.name" type="text" autocomplete="off" :disabled="locked">
          <span v-if="fieldError?.field === 'name'" class="help err" role="alert">{{ fieldError.message }}</span>
        </div>

        <ConversationServerProfileFields
          id-prefix="server-profile"
          :visibility="server.visibility"
          :description="editor.description"
          :category="editor.category"
          :discoverability="editor.discoverability"
          :agent-posting="editor.agentPosting"
          :a2a-enabled="editor.a2aEnabled"
          :a2a-locked="editor.a2aLocked"
          :discovery-read-only="editor.discoveryReadOnly"
          :disabled="locked"
          :description-error="fieldError?.field === 'description' ? fieldError.message : ''"
          :category-error="fieldError?.field === 'category' ? fieldError.message : ''"
          @update:description="editor.description = $event"
          @update:category="editor.category = $event"
          @update:discoverability="editor.setDiscoverability($event)"
          @update:agent-posting="editor.setAgentPosting($event)"
          @toggle-a2a="editor.toggleA2a()"
        />

        <div class="mfoot">
          <span v-if="error" class="err" role="alert">{{ error }}</span>
          <span v-else-if="fieldError?.field === 'none'" class="err" role="status">{{ fieldError.message }}</span>
          <button type="button" class="btn" @click="emit('close')">Cancel</button>
          <button type="button" class="btn pri" :disabled="locked" @click="save">{{ busy ? 'Saving…' : 'Save changes' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./CreateConversationDialog.css"></style>
<style scoped>
.modal.single{grid-template-columns:1fr;width:min(560px,100%)}
</style>
