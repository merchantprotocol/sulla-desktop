<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <section class="teams-list" aria-label="Teams">
    <p v-if="!teams.length" class="summary">No teams to show.</p>
    <p v-if="!editsLocked && editUnavailableReason" class="summary edit-unavailable" role="status">
      {{ editUnavailableReason }}
    </p>
    <article
      v-for="team in teams"
      :key="team.leadSlug"
      class="team-card"
      :class="{ editing: editingLead === team.leadSlug, 'lead-off': editor.agent(team.leadSlug)?.enabled === false }"
    >
      <header class="team-head">
        <h3>
          {{ editor.agent(team.leadSlug)?.name || team.leadSlug }}
          <small>{{ team.leadSlug }}</small>
        </h3>
        <span class="status" :class="status(team.leadSlug)">{{ status(team.leadSlug) }}</span>
        <span v-if="editingLead === team.leadSlug" class="editing-label">Editing</span>
        <button
          v-else-if="!editsLocked && editor.editAvailability(team).canEdit"
          type="button"
          :aria-label="'Edit team ' + team.leadSlug"
          @click="setEditing(team.leadSlug)"
        >Edit</button>
      </header>
      <div class="summary">
        <template v-if="editor.isUnrestricted(team)">Unrestricted team · no fixed roster</template>
        <template v-else>
          {{ team.memberSlugs.length }} {{ team.memberSlugs.length === 1 ? 'member' : 'members' }}
          <template v-if="editingLead === team.leadSlug && team.memberSlugs.length > 1">
            · drag or use arrows to set hand-off order
          </template>
        </template>
      </div>
      <ol v-if="!editor.isUnrestricted(team) && team.memberSlugs.length" class="members">
        <li
          v-for="(slug, index) in team.memberSlugs"
          :key="slug"
          class="member"
          :class="{ 'member-off': editor.agent(slug)?.enabled === false, 'drop-target': dropTarget === slug && editingLead === team.leadSlug }"
          @dragover="dragOver($event, team, slug)"
          @drop="dropMember($event, team, slug)"
        >
          <span
            v-if="editingLead === team.leadSlug && team.memberSlugs.length > 1"
            class="drag-handle"
            aria-hidden="true"
            draggable="true"
            @dragstart="startDrag($event, team, slug)"
            @dragend="clearDrag"
          >⋮⋮</span>
          <span class="member-slug">{{ slug }}</span>
          <span class="status" :class="status(slug)">{{ status(slug) }}</span>
          <span v-if="editor.agent(slug)?.costTier" class="cost">{{ editor.agent(slug)?.costTier }}</span>
          <select
            v-if="editingLead === team.leadSlug && editor.agent(slug)?.editVersionId && editor.models(slug).length"
            class="model-picker"
            :aria-label="'Model for ' + slug"
            :value="editor.agent(slug)?.modelId || ''"
            @change="changeModel($event, slug)"
          >
            <option
              v-if="!editor.models(slug).some(option => option.id === editor.agent(slug)?.modelId)"
              :value="editor.agent(slug)?.modelId || ''"
              disabled
            >{{ modelLabel(slug) }}</option>
            <option v-for="option in editor.models(slug)" :key="option.id" :value="option.id">
              {{ option.label }}
            </option>
          </select>
          <span
            v-if="editor.agent(slug) && !(editingLead === team.leadSlug && editor.agent(slug)?.editVersionId && editor.models(slug).length)"
            class="model"
            :class="modelAvailabilityClass(slug)"
            :title="modelTitle(slug)"
          >{{ modelTitle(slug) }}</span>
          <span v-else-if="modelStateText(slug)" class="model-state" :class="modelAvailabilityClass(slug)">
            {{ modelStateText(slug) }}
          </span>
          <div v-if="editingLead === team.leadSlug" class="member-actions">
            <button
              v-if="team.memberSlugs.length > 1"
              type="button"
              :aria-label="'Move ' + slug + ' up'"
              :disabled="index === 0"
              @click="moveMember(team, slug, team.memberSlugs[index - 1])"
            >↑</button>
            <button
              v-if="team.memberSlugs.length > 1"
              type="button"
              :aria-label="'Move ' + slug + ' down'"
              :disabled="index === team.memberSlugs.length - 1"
              @click="moveMember(team, slug, team.memberSlugs[index + 1])"
            >↓</button>
            <button type="button" class="remove" :aria-label="'Remove ' + slug" @click="updateMembers(team, editor.remove(team, slug))">×</button>
          </div>
        </li>
      </ol>
      <p v-else-if="!editsLocked && editor.agent(team.leadSlug)?.editVersionId && !editor.isUnrestricted(team)" class="empty-members">No listed members.</p>
      <footer v-if="editingLead === team.leadSlug && !editor.isUnrestricted(team)" class="team-footer">
        <select
          v-if="addingMember && editor.candidates(team).length"
          ref="addPicker"
          aria-label="Add member"
          value=""
          @change="addMember($event, team)"
          @keydown.esc.stop="addingMember = false"
        >
          <option disabled value="">Choose an agent…</option>
          <option v-for="agent in editor.candidates(team)" :key="agent.slug" :value="agent.slug">
            {{ agent.name }} ({{ agent.slug }}){{ agent.enabled ? '' : ' · Off' }}
          </option>
        </select>
        <button
          v-else
          type="button"
          :disabled="!editor.candidates(team).length"
          @click="addingMember = true; nextTick(() => addPicker?.[0]?.focus())"
        >+ Add member</button>
        <button type="button" class="primary" @click="setEditing(null)">Done</button>
      </footer>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import { TeamsListEditor } from './TeamsListEditor';
import type { TeamsListAgent, TeamsListModel, TeamsListTeam } from './TeamsListEditor';

const props = defineProps<{
  editsLocked?: boolean;
  teams: readonly TeamsListTeam[];
  agents: readonly TeamsListAgent[];
  modelsByAgent: Readonly<Record<string, readonly TeamsListModel[]>>;
}>();

// Parent owns drafts and supplies the resulting props on every edit. "Done" only
// closes the inline editor; it never saves or publishes an agent definition.
const emit = defineEmits<{
  'update-members': [change: { leadSlug: string; memberSlugs: string[] }];
  'update-model': [change: { agentSlug: string; modelId: string }];
}>();

const editor = computed(() => new TeamsListEditor(props.agents, props.modelsByAgent));
const editUnavailableReason = computed(() => editor.value.editUnavailableReason(props.teams));
const editingLead = ref<string | null>(null);
const addingMember = ref(false);
const addPicker = ref<HTMLSelectElement[]>();
const drag = ref<{ leadSlug: string; slug: string } | null>(null);
const dropTarget = ref<string | null>(null);

watch(() => props.editsLocked, locked => { if (locked) setEditing(null); });

function status(slug: string): 'On' | 'Off' | 'Missing' {
  const agent = editor.value.agent(slug);

  return !agent ? 'Missing' : agent.enabled ? 'On' : 'Off';
}

function modelLabel(slug: string): string {
  const agent = editor.value.agent(slug);

  return agent?.modelLabel || agent?.modelId || 'Default';
}

function modelStateText(slug: string): string {
  const agent = editor.value.agent(slug);

  if (agent?.modelPending) return 'Pending (not live)';
  if (agent?.modelAvailability === 'waiting') return 'Waiting';
  if (agent?.modelAvailability === 'unavailable') return 'Unavailable';
  return '';
}

function modelAvailabilityClass(slug: string): 'waiting' | 'unavailable' | undefined {
  const agent = editor.value.agent(slug);

  if (agent?.modelPending) return;
  if (agent?.modelAvailability === 'waiting' || agent?.modelAvailability === 'unavailable') return agent.modelAvailability;
}

function modelTitle(slug: string): string {
  const label = modelLabel(slug);
  const state = modelStateText(slug);

  return state ? `${label} · ${state}` : label;
}

function setEditing(slug: string | null) {
  editingLead.value = slug;
  addingMember.value = false;
  clearDrag();
}

function updateMembers(team: TeamsListTeam, memberSlugs: string[] | undefined) {
  if (memberSlugs) emit('update-members', { leadSlug: team.leadSlug, memberSlugs });
}

function addMember(event: Event, team: TeamsListTeam) {
  updateMembers(team, editor.value.add(team, (event.target as HTMLSelectElement).value));
  addingMember.value = false;
}

function changeModel(event: Event, slug: string) {
  const select = event.target as HTMLSelectElement;
  const modelId = select.value;
  select.value = editor.value.agent(slug)?.modelId ?? '';

  if (editor.value.canSetModel(slug, modelId)) emit('update-model', { agentSlug: slug, modelId });
}

function moveMember(team: TeamsListTeam, slug: string, target: string) {
  updateMembers(team, editor.value.move(team, slug, target));
}

function startDrag(event: DragEvent, team: TeamsListTeam, slug: string) {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', slug);
  drag.value = { leadSlug: team.leadSlug, slug };
}

function dragOver(event: DragEvent, team: TeamsListTeam, slug: string) {
  if (drag.value?.leadSlug !== team.leadSlug || drag.value.slug === slug) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  dropTarget.value = slug;
}

function dropMember(event: DragEvent, team: TeamsListTeam, slug: string) {
  if (drag.value?.leadSlug !== team.leadSlug) return;
  event.preventDefault();
  moveMember(team, drag.value.slug, slug);
  clearDrag();
}

function clearDrag() {
  drag.value = null;
  dropTarget.value = null;
}
</script>

<style scoped>
.teams-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
  gap: 16px;
  min-width: 0;
  align-items: start;
  color: var(--uc-text, var(--text-primary));
}
.team-card {
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--uc-line, var(--border-subtle));
  border-radius: 12px;
  background: var(--uc-card, var(--bg-elevated));
}
.team-card.editing {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 18%, transparent);
}
.team-head, .member, .team-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.team-head {
  padding: 12px 14px;
  border-bottom: 1px solid var(--uc-line, var(--border-subtle));
}
.team-head h3 {
  flex: 1 1 90px;
  min-width: 0;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.team-head small, .member-slug {
  font-family: ui-monospace, Menlo, monospace;
}
.team-head small {
  display: block;
  font-size: 11px;
  font-weight: normal;
  color: var(--uc-muted, var(--text-muted));
}
.lead-off .team-head {
  background: color-mix(in srgb, var(--status-error, currentColor) 8%, transparent);
}
.summary, .empty-members {
  margin: 0;
  padding: 6px 14px;
  background: var(--bg-page);
  color: var(--uc-muted, var(--text-muted));
  font-size: 12px;
}
.members { margin: 0; padding: 0; list-style: none; }
.member {
  padding: 7px 14px;
  font-size: 12px;
  border-top: 1px solid var(--uc-line, var(--border-subtle));
}
.member-slug { flex: 1 1 80px; min-width: 0; overflow-wrap: anywhere; }
.member-off .member-slug { text-decoration: line-through; color: var(--uc-muted, var(--text-muted)); }
.drop-target { box-shadow: inset 0 2px var(--accent); }
.drag-handle { cursor: grab; user-select: none; color: var(--uc-muted, var(--text-muted)); letter-spacing: -2px; }
.cost, .model { color: var(--uc-muted, var(--text-muted)); min-width: 0; overflow-wrap: anywhere; }
.model { flex: 0 1 auto; }
.model.waiting, .model-state.waiting { color: var(--text-muted); background: var(--status-warning-soft); border: 1px solid var(--border-warning); border-radius: 6px; padding: 2px 6px; }
.model.unavailable, .model-state.unavailable { color: var(--status-error); border: 1px solid var(--status-error); border-radius: 6px; padding: 2px 6px; }
.model-state { color: var(--text-muted); font-size: 11px; }
.status, .editing-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  background: color-mix(in srgb, currentColor 9%, transparent);
}
.status::before { content: ''; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.status.On { color: var(--uc-success, var(--status-success, var(--text-primary))); }
.status.Off, .status.Missing { color: var(--uc-danger, var(--status-error, var(--text-primary))); }
.editing-label { color: var(--accent); }
.member-actions { display: flex; gap: 3px; margin-left: auto; }
.team-footer {
  padding: 10px 14px;
  justify-content: space-between;
  border-top: 1px solid var(--uc-line, var(--border-subtle));
}
button, select {
  min-height: 28px;
  min-width: 0;
  max-width: 100%;
  border-radius: 6px;
  border: 1px solid var(--uc-line, var(--border-subtle));
  background: var(--uc-card, var(--bg-elevated));
  color: inherit;
  font: inherit;
  font-size: 12px;
  padding: 0 8px;
}
select { flex: 0 1 190px; text-overflow: ellipsis; }
button { cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
button:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
button.primary { background: var(--accent); color: var(--accent-contrast, white); }
.member-actions button { min-width: 24px; padding: 0 4px; }
.member-actions .remove { color: var(--uc-danger, var(--status-error, var(--text-primary))); }
@media (max-width: 420px) {
  .model-picker { flex: 1 1 100%; }
}
</style>
