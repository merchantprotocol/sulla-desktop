<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <section class="teams-page" aria-label="Teams" @keydown.esc="selectedId = null">
    <StudioTopbar
      :crumbs="['Teams']"
      v-model:search="search"
      search-placeholder="Search agents or models…"
    />
    <div class="teams-content">
      <header class="team-title">
        <div>
          <h1>Teams</h1>
          <p>See who each agent can hand work to.</p>
        </div>
        <div class="segment" role="group" aria-label="Teams view">
          <button type="button" :aria-pressed="view === 'graph'" @click="view = 'graph'">Graph</button>
          <button type="button" :aria-pressed="view === 'list'" @click="view = 'list'">List</button>
        </div>
      </header>

      <div v-if="error" class="notice" role="alert">
        {{ error }}
        <button type="button" @click="load">Try again</button>
      </div>
      <p v-if="!snapshot && loading" role="status">Loading teams…</p>
      <template v-if="snapshot">
        <section v-if="index.attention.size" class="notice attention" aria-label="Needs attention">
          <strong>Needs attention</strong>
          <span>These team members are off or missing.</span>
          <button v-for="slug in index.attention" :key="slug" type="button" @click="focusAgent(slug)">
            {{ index.bySlug.get(slug)?.name ?? slug }} · {{ index.missing.has(slug) ? 'Missing' : 'Off' }}
          </button>
        </section>
        <div class="filters">
          <div class="segment" role="group" aria-label="Filter teams">
            <button v-for="item in filters" :key="item.id" type="button" :aria-pressed="filter === item.id" @click="filter = item.id">
              {{ item.label }}
            </button>
          </div>
          <select v-model="modelFilter" aria-label="Filter by model">
            <option value="">All models</option>
            <option v-for="label in index.modelLabels" :key="label" :value="label">{{ label }}</option>
          </select>
        </div>

        <p v-if="notice" class="notice" role="status">{{ notice }}</p>
        <p v-if="!index.agents.length">No agents in the published directory.</p>
        <div v-else class="team-layout" :class="{ 'has-drawer': view === 'graph' && selectedId }">
          <TeamsGraph
            v-if="view === 'graph'"
            :agents="index.graphAgents"
            :memberships="index.memberships"
            :visible-ids="visibleIds"
            :selected-id="selectedId"
            :focus-request="focusRequest"
            @select="selectedId = $event"
          />
          <TeamsList
            v-else
            :teams="visibleTeams"
            :agents="index.agents"
            :models-by-agent="snapshot.modelsByAgent"
            @update-members="editMembers"
            @update-model="editModel"
          />
          <TeamsAgentDrawer
            v-if="view === 'graph' && selectedId"
            :slug="selectedId"
            :index="index"
            :models="snapshot.modelsByAgent[selectedId] ?? []"
            @close="selectedId = null"
            @focus="focusAgent"
            @edit-model="editModel"
            @enable="sendEdit({ kind: 'enabled', agentSlug: $event, enabled: true })"
            @open-agent="emit('open-agent', $event)"
          />
        </div>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue';

import { MODEL_ROUTING_IPC } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { useDatabaseAvailableReload } from '@pkg/composables/useDatabaseAvailableReload';

import StudioTopbar from './StudioTopbar.vue';
import TeamsAgentDrawer from './teams/TeamsAgentDrawer.vue';
import TeamsGraph from './teams/TeamsGraph.vue';
import type { TeamsGraphFocusRequest } from './teams/TeamsGraphLayout';
import TeamsList from './teams/TeamsList.vue';
import { TeamsPageDirectory, type TeamsDirectoryReader, type TeamsPageSnapshot } from './teams/TeamsPageDirectory';
import { TeamsPageIndex, type TeamsEditIntent, type TeamsFilter } from './teams/TeamsPageIndex';

const props = defineProps<{ directory?: TeamsDirectoryReader; editsAvailable?: boolean }>();
const emit = defineEmits<{ 'edit-intent': [intent: TeamsEditIntent]; 'open-agent': [slug: string] }>();
const defaultDirectory = new TeamsPageDirectory(
  options => ipcRenderer.invoke('agent-definitions:list', options),
  () => ipcRenderer.invoke(MODEL_ROUTING_IPC.get),
);
const snapshot = shallowRef<TeamsPageSnapshot>();
const index = computed(() => new TeamsPageIndex(snapshot.value?.agents ?? []));
const view = ref<'graph' | 'list'>('graph');
const filters: { id: TeamsFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'leads', label: 'Only leads' },
  { id: 'problems', label: 'Show problems' },
];
const filter = ref<TeamsFilter>('all');
const search = ref('');
const modelFilter = ref('');
const visibleIds = computed(() => index.value.visibleIds(search.value, filter.value, modelFilter.value));
const visibleTeams = computed(() => {
  if (!visibleIds.value) return index.value.teams;
  const visible = new Set(visibleIds.value);

  if (filter.value === 'leads') return index.value.teams.filter(team => visible.has(team.leadSlug));
  return index.value.teams.filter(team => visible.has(team.leadSlug) || team.memberSlugs.some(slug => visible.has(slug)));
});
const selectedId = ref<string | null>(null);
const focusRequest = ref<TeamsGraphFocusRequest | null>(null);
const error = ref('');
const notice = ref('');
const loading = ref(false);
let readVersion = 0;

async function load() {
  const ticket = ++readVersion;

  loading.value = true;
  error.value = '';
  try {
    const fresh = await (props.directory ?? defaultDirectory).read();
    if (ticket === readVersion) snapshot.value = fresh;
  } catch {
    if (ticket === readVersion) error.value = snapshot.value
      ? 'Could not refresh Teams. Showing the last loaded directory.'
      : 'Could not load the published Teams directory.';
  } finally {
    if (ticket === readVersion) loading.value = false;
  }
}

function focusAgent(id: string) {
  if (visibleIds.value && !visibleIds.value.includes(id)) {
    search.value = '';
    filter.value = 'all';
    modelFilter.value = '';
  }
  view.value = 'graph';
  selectedId.value = id;
  focusRequest.value = { id, token: (focusRequest.value?.token ?? 0) + 1 };
}

function sendEdit(intent: TeamsEditIntent) {
  notice.value = props.editsAvailable ? '' : 'No live team changes were made. Team edits require the draft and publish flow.';
  emit('edit-intent', intent);
}

function editMembers(change: { leadSlug: string; memberSlugs: string[] }) {
  const intent = index.value.memberEdit(change.leadSlug, change.memberSlugs);

  if (intent) sendEdit(intent);
  else if (!change.memberSlugs.length) notice.value = 'Keep at least one listed member. Removing the last one would open this team to all agents.';
}

function editModel(change: { agentSlug: string; modelId: string }) {
  const options = snapshot.value?.modelsByAgent[change.agentSlug] ?? [];
  const intent = index.value.modelEdit(change.agentSlug, change.modelId, options);

  if (intent) sendEdit(intent);
}

watch(visibleIds, ids => {
  const id = selectedId.value;
  if (id && (ids ? !ids.includes(id) : !index.value.bySlug.has(id) && !index.value.missing.has(id))) selectedId.value = null;
});
onMounted(load);
useDatabaseAvailableReload(load, 'StudioTeamsPage');
onScopeDispose(() => { readVersion++; });
</script>

<style scoped src="./teams/StudioTeamsPage.css" />
