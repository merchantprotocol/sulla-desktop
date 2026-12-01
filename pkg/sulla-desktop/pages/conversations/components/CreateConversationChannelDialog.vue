<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later

  "Create a channel" dialog from the approved mockup (servers-and-channels.html, createModal, channel tab).
  Pure: server and its members in via props, a validated CreateConversationChannelRequest out via `create`.
  Only fields conversation-servers:create-channel can persist are shown (type, name, private, members).
-->
<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { CreateConversationDialogPreview } from './CreateConversationDialogPreview';
import { CreateConversationChannelValidator } from './CreateConversationChannelValidator';
import type {
  ConversationChannelMemberOption,
  CreateConversationChannelDialogEmits,
  CreateConversationChannelDialogProps,
  CreateConversationChannelKind,
} from './CreateConversationChannelDialog.types';

const props = withDefaults(defineProps<CreateConversationChannelDialogProps>(), {
  busy:  false,
  error: '',
});
const emit = defineEmits<CreateConversationChannelDialogEmits>();

const validator = new CreateConversationChannelValidator();
const preview = new CreateConversationDialogPreview();
const draft = reactive({
  name:          '',
  kind:          'text' as CreateConversationChannelKind,
  private:       false,
  memberUserIds: [] as string[],
});
const touchedName = ref(false);
const pickerOpen = ref(false);

const placeholder = computed(() => (draft.kind === 'a2a' ? 'support-a2a' : 'release-planning'));
const previewName = computed(() => preview.displayName(draft.name, placeholder.value));
const selectedMembers = computed(() => draft.memberUserIds
  .map((userId) => props.members.find((member) => member.userId === userId))
  .filter((member): member is ConversationChannelMemberOption => !!member));
const availableMembers = computed(() => props.members.filter((member) => !draft.memberUserIds.includes(member.userId)));
const validation = computed(() => validator.validate({ ...draft, serverId: props.server.id }, props.members));
const fieldError = computed(() => {
  const result = validation.value;
  if (result.valid) return null;
  if (result.field === 'name' && !touchedName.value) return null;
  return result;
});

function resetDraft(): void {
  draft.name = '';
  draft.kind = 'text';
  draft.private = false;
  draft.memberUserIds = [];
  touchedName.value = false;
  pickerOpen.value = false;
  validator.resetSubmission();
}

watch(() => props.modelValue, (open) => { if (open) resetDraft(); }, { immediate: true });
watch(() => props.server.id, () => { if (props.modelValue) resetDraft(); });
watch(() => [props.busy, props.error] as const, ([busy, error]) => validator.observeRequest({ busy, error }));

function togglePrivate(): void {
  draft.private = !draft.private;
  if (!draft.private) {
    draft.memberUserIds = [];
    pickerOpen.value = false;
  }
}

function addMember(userId: string): void {
  if (!draft.memberUserIds.includes(userId)) draft.memberUserIds = [...draft.memberUserIds, userId];
  pickerOpen.value = false;
}

function removeMember(userId: string): void {
  draft.memberUserIds = draft.memberUserIds.filter((id) => id !== userId);
}

function close(): void {
  emit('update:modelValue', false);
}

function confirm(): void {
  touchedName.value = true;
  if (props.busy) return;
  validator.submit({ ...draft, serverId: props.server.id }, props.members, (request) => emit('create', request));
}
</script>

<template>
  <div
    v-if="modelValue"
    class="scrim"
    @click.self="close"
    @keydown.esc="close"
  >
    <div class="modal" role="dialog" aria-modal="true" aria-label="Create a channel">
      <div class="mm">
        <div class="mh">
          <h2>Create a channel</h2>
          <button type="button" class="btn sm ghost" aria-label="Close" @click="close">
            <svg class="i" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        <div class="mtabs">
          <button type="button" @click="emit('navigate', 'server')">New server</button>
          <button type="button" class="on" aria-pressed="true">New channel</button>
          <button type="button" @click="emit('navigate', 'discover')">Join a server</button>
        </div>

        <div class="fld">
          <span class="fl">Channel type</span>
          <div class="opts three">
            <button type="button" class="opt" :class="{ on: draft.kind === 'text' }" :aria-pressed="draft.kind === 'text'" @click="draft.kind = 'text'">
              <span class="oi">#</span>
              <span><b>Text</b><small>People chat</small></span>
            </button>
            <button type="button" class="opt" :class="{ on: draft.kind === 'a2a' }" :aria-pressed="draft.kind === 'a2a'" @click="draft.kind = 'a2a'">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg></span>
              <span><b>Agent-to-agent</b><small>Shows a2a cards; people can read and reply</small></span>
            </button>
            <button type="button" class="opt" :class="{ on: draft.kind === 'announcement' }" :aria-pressed="draft.kind === 'announcement'" @click="draft.kind = 'announcement'">
              <span class="oi"><svg class="i" viewBox="0 0 24 24"><path d="M4 10v4h3l7 4V6L7 10z" /><path d="M17.5 9a4 4 0 0 1 0 6" /></svg></span>
              <span><b>Announcements</b><small>Only admins post; everyone reads</small></span>
            </button>
          </div>
        </div>

        <div class="fld">
          <label for="create-channel-name">Channel name</label>
          <input
            id="create-channel-name"
            v-model="draft.name"
            type="text"
            :placeholder="placeholder"
            autocomplete="off"
            @blur="touchedName = true"
            @keydown.enter.prevent="confirm"
          >
          <span v-if="fieldError?.field === 'name'" class="help err" role="alert">{{ fieldError.message }}</span>
          <span v-else class="help">In {{ server.name }}</span>
        </div>

        <div class="toggle">
          <div class="tx">
            <b><svg class="i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg> Private channel</b>
            <small>{{ draft.private ? 'Only you and people you add can see it.' : `Everyone in ${ server.name } can see it.` }}</small>
          </div>
          <button
            type="button"
            class="sw"
            :class="{ on: draft.private }"
            role="switch"
            :aria-checked="draft.private"
            aria-label="Private channel"
            @click="togglePrivate"
          />
        </div>

        <div v-if="draft.private" class="fld">
          <span class="fl">Who can see it</span>
          <div class="who">
            <span v-for="member in selectedMembers" :key="member.userId" class="pill idle">
              <span class="avatar sm">{{ preview.initials(member.name) }}</span>{{ member.name }}
              <button type="button" class="rm" :aria-label="`Remove ${ member.name }`" @click="removeMember(member.userId)">×</button>
            </span>
            <button
              v-if="availableMembers.length > 0"
              type="button"
              class="btn sm"
              aria-haspopup="listbox"
              :aria-expanded="pickerOpen"
              @click="pickerOpen = !pickerOpen"
            >
              <svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>Add people
            </button>
            <div v-if="pickerOpen" class="picker" role="listbox" aria-label="Server members">
              <button
                v-for="member in availableMembers"
                :key="member.userId"
                type="button"
                role="option"
                aria-selected="false"
                @click="addMember(member.userId)"
              >
                <span class="avatar sm">{{ preview.initials(member.name) }}</span>{{ member.name }}<small v-if="member.role">{{ member.role }}</small>
              </button>
            </div>
          </div>
          <span v-if="fieldError?.field === 'members'" class="help err" role="alert">{{ fieldError.message }}</span>
        </div>

        <div class="mfoot">
          <span v-if="error" class="err" role="alert">{{ error }}</span>
          <button type="button" class="btn" @click="close">Cancel</button>
          <button type="button" class="btn pri" :disabled="busy" @click="confirm">Create channel</button>
        </div>
      </div>

      <div class="mprev">
        <span class="pl">Preview</span>
        <div class="mini">
          <div class="ch on">
            <span class="h">
              <svg v-if="draft.kind === 'a2a'" class="i" viewBox="0 0 24 24"><rect x="3" y="8" width="7" height="8" rx="2" /><rect x="14" y="8" width="7" height="8" rx="2" /><path d="M10 12h4" /></svg>
              <svg v-else-if="draft.kind === 'announcement'" class="i" viewBox="0 0 24 24"><path d="M4 10v4h3l7 4V6L7 10z" /><path d="M17.5 9a4 4 0 0 1 0 6" /></svg>
              <template v-else>#</template>
            </span>
            <span class="nm">{{ previewName }}</span>
            <span v-if="draft.private" class="lk"><svg class="i" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg></span>
            <span v-if="draft.kind === 'a2a'" class="tag">a2a</span>
          </div>
        </div>
        <span class="pl gap">What this means</span>
        <div class="rules">
          <div v-if="draft.kind === 'a2a'">
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>Agent-to-agent messages show as cards here</span>
          </div>
          <div>
            <svg class="i" viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
            <span>{{ draft.private ? `Hidden from the rest of ${ server.name }` : `Visible to everyone in ${ server.name }` }}</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped src="./CreateConversationDialog.css"></style>
