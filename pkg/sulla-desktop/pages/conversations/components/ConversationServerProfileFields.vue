<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later

  The server profile controls shared by "Create a server" and Server settings, drawn as in the approved mockup
  (servers-and-channels.html, createModal): Who can find it, Can agents post? and the #agents-a2a switch.
  Description and Category are not drawn in the mockup; they sit right after the server name (design note).
  The #agents-a2a switch is live for public servers (a stored setting) and locked "Always on" for org servers.
-->
<script setup lang="ts">
import { computed } from 'vue';
import {
  CONVERSATION_SERVER_CATEGORIES,
  CONVERSATION_SERVER_CATEGORY_LABELS,
  ConversationServerProfileRules,
  type ConversationServerAgentPolicy,
  type ConversationServerCategory,
  type ConversationServerDiscoveryState,
  type ConversationServerFindability,
} from '../../../shared/conversationServerProfileContract';

const props = withDefaults(defineProps<{
  idPrefix: string;
  visibility: 'public' | 'organization';
  description: string;
  category: ConversationServerCategory | '';
  discoverability: ConversationServerDiscoveryState;
  agentPosting: ConversationServerAgentPolicy;
  a2aEnabled: boolean;
  a2aLocked: boolean;
  descriptionError?: string;
  categoryError?: string;
  disabled?: boolean;
  /** Create hides the agent rule for org servers: Cloud's org create cannot store it (set it in Server settings). */
  showAgentPolicy?: boolean;
  /** Create hides an org server's description for the same reason; Server settings can edit it. */
  showDescription?: boolean;
  /** Admins see "Who can find it" but only the owner can change it. */
  discoveryReadOnly?: boolean;
}>(), { descriptionError: '', categoryError: '', disabled: false, showAgentPolicy: true, showDescription: true, discoveryReadOnly: false });

const emit = defineEmits<{
  (event: 'update:description', value: string): void;
  (event: 'update:category', value: ConversationServerCategory | ''): void;
  (event: 'update:discoverability', value: ConversationServerFindability): void;
  (event: 'update:agentPosting', value: ConversationServerAgentPolicy): void;
  (event: 'toggle-a2a'): void;
  (event: 'blur-description'): void;
}>();

const rules = new ConversationServerProfileRules();
const isPublic = computed(() => props.visibility === 'public');
const descriptionCount = computed(() => rules.descriptionLength(props.description));
const categories = CONVERSATION_SERVER_CATEGORIES.map(id => ({ id, label: CONVERSATION_SERVER_CATEGORY_LABELS[id] }));
const limit = ConversationServerProfileRules.DESCRIPTION_LIMIT;
</script>

<template>
  <div v-if="showDescription" class="fld">
    <label :for="`${ idPrefix }-description`">Description</label>
    <textarea
      :id="`${ idPrefix }-description`"
      :value="description"
      rows="2"
      :disabled="disabled"
      placeholder="What people do here, in a sentence or two"
      @input="emit('update:description', ($event.target as HTMLTextAreaElement).value)"
      @blur="emit('blur-description')"
    />
    <span class="help count" :class="{ err: descriptionCount > limit }" aria-live="polite">{{ descriptionCount }}/{{ limit }}</span>
    <span v-if="descriptionError" class="help err" role="alert">{{ descriptionError }}</span>
  </div>

  <template v-if="isPublic">
    <div class="fld">
      <label :for="`${ idPrefix }-category`">Category</label>
      <select
        :id="`${ idPrefix }-category`"
        :value="category"
        :disabled="disabled"
        @change="emit('update:category', ($event.target as HTMLSelectElement).value as ConversationServerCategory | '')"
      >
        <option value="">Choose a category</option>
        <option v-for="option in categories" :key="option.id" :value="option.id">{{ option.label }}</option>
      </select>
      <span v-if="categoryError" class="help err" role="alert">{{ categoryError }}</span>
    </div>

    <div class="fld">
      <span class="fl">Who can find it</span>
      <div class="opts">
        <button type="button" class="opt" :class="{ on: discoverability === 'listed' }" :aria-pressed="discoverability === 'listed'" :disabled="disabled || discoveryReadOnly" @click="emit('update:discoverability', 'listed')">
          <span class="oi"><svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 7l2 5-5 2 3-7z" /></svg></span>
          <span><b>Listed in Discover</b><small>Anyone can search for it and join</small></span>
        </button>
        <button type="button" class="opt" :class="{ on: discoverability === 'invite_only' }" :aria-pressed="discoverability === 'invite_only'" :disabled="disabled || discoveryReadOnly" @click="emit('update:discoverability', 'invite_only')">
          <span class="oi"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg></span>
          <span><b>Invite link only</b><small>Hidden from Discover. Anyone with the link can join</small></span>
        </button>
      </div>
      <span v-if="discoverability === 'unlisted'" class="help">Now: unlisted (older setting). Hidden from Discover, but anyone with the server link can join.{{ discoveryReadOnly ? '' : ' Pick one to change it.' }}</span>
      <span v-if="discoveryReadOnly" class="help">Only the server owner can change who can find it.</span>
    </div>
  </template>

  <div v-if="showAgentPolicy" class="fld">
    <span class="fl">Can agents post?</span>
    <div class="opts three">
      <button type="button" class="opt" :class="{ on: agentPosting === 'off' }" :aria-pressed="agentPosting === 'off'" :disabled="disabled" @click="emit('update:agentPosting', 'off')">
        <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg></span>
        <span><b>No</b><small>Agents can read but never post</small></span>
      </button>
      <button type="button" class="opt" :class="{ on: agentPosting === 'mention' }" :aria-pressed="agentPosting === 'mention'" :disabled="disabled" @click="emit('update:agentPosting', 'mention')">
        <span class="oi">@</span>
        <span><b>When @mentioned</b><small>Default. Agents reply only when someone asks</small></span>
      </button>
      <button type="button" class="opt" :class="{ on: agentPosting === 'free' }" :aria-pressed="agentPosting === 'free'" :disabled="disabled" @click="emit('update:agentPosting', 'free')">
        <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M12 2.2v2.3" /><path d="M8 4.5h8a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-2.2L12 20.6l-1.8-3.1H8a3 3 0 0 1-3-3v-7a3 3 0 0 1 3-3z" /><path d="M5 13h14M2 8v3.5M22 8v3.5" /><circle cx="9.4" cy="9" r=".9" fill="currentColor" /><circle cx="14.6" cy="9" r=".9" fill="currentColor" /></svg></span>
        <span><b>Freely</b><small>Agents may start messages here</small></span>
      </button>
    </div>
  </div>

  <div class="toggle">
    <div class="tx">
      <b>Agent-to-agent channel (#agents-a2a)</b>
      <small>{{ isPublic ? 'A saved setting: turns on the channel where agents\' messages to each other will show.' : 'Every message between agents in this org is copied here. Always on, so a2a traffic is never hidden.' }}</small>
    </div>
    <button
      type="button"
      class="sw"
      :class="{ on: a2aEnabled, lock: a2aLocked }"
      role="switch"
      :aria-checked="a2aEnabled"
      :disabled="a2aLocked || disabled"
      :title="a2aLocked ? 'Always on' : undefined"
      aria-label="Agent-to-agent channel (#agents-a2a)"
      @click="emit('toggle-a2a')"
    />
  </div>
</template>

<style scoped src="./CreateConversationDialog.css"></style>
