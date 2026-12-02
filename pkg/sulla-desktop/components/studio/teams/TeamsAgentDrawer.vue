<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <aside ref="drawer" class="agent-drawer" :aria-label="'Agent details: ' + slug">
    <header>
      <div>
        <h2>{{ agent?.name ?? 'Missing agent' }}</h2>
        <small>{{ slug }}</small>
      </div>
      <button type="button" aria-label="Close agent details" @click="emit('close')">×</button>
    </header>
    <template v-if="agent">
      <section>
        <strong>Delegation</strong>
        <div class="row">
          <span :class="agent.enabled ? 'on' : 'off'">{{ agent.enabled ? 'On' : 'Off' }}</span>
          <button v-if="!agent.enabled && !enablePending && !editsLocked" type="button" @click="emit('enable', slug)">Turn on</button>
          <small v-if="enablePending">Turn-on pending</small>
        </div>
      </section>
      <section>
        <label for="teams-agent-model">Default model</label>
        <select
          v-if="options.length && !editsLocked"
          id="teams-agent-model"
          :value="agent.modelId || ''"
          @change="changeModel"
        >
          <option v-if="!options.some(option => option.id === agent?.modelId)" :value="agent.modelId || ''" disabled>
            {{ agent.modelLabel ?? 'Default' }}
          </option>
          <option v-for="option in options" :key="option.id" :value="option.id">{{ option.label }}</option>
        </select>
        <span v-else id="teams-agent-model">{{ agent.modelLabel ?? 'Default' }}</span>
        <small v-if="agent.modelPending" class="model-status">Pending model change · not live</small>
        <small v-else-if="agent.modelId && agent.modelStatus && agent.modelStatus !== 'ready'" class="model-status">Routing {{ agent.modelStatus }}</small>
      </section>
      <section>
        <strong>Cost tier</strong>
        <span>{{ agent.costTier ?? 'Not set' }}</span>
      </section>
      <section>
        <strong>When to call</strong>
        <p>{{ agent.whenToCall || 'Not set' }}</p>
      </section>
      <section>
        <strong>Leads</strong>
        <p v-if="roster.includes('*')">Unrestricted team · no fixed roster</p>
        <p v-else-if="!roster.length">No listed members · default unrestricted team</p>
        <template v-else>
          <p v-if="roster.every(member => index.bySlug.get(member)?.enabled !== true)" class="off">No listed members are available.</p>
          <div class="row">
            <button v-for="member in roster" :key="member" type="button" @click="emit('focus', member)">
              {{ index.bySlug.get(member)?.name ?? member }}{{ statusSuffix(member) }}
            </button>
          </div>
        </template>
      </section>
    </template>
    <p v-else>This member is listed in a team but no longer appears in the published directory.</p>
    <section>
      <strong>Works for</strong>
      <p v-if="!managers.length">No listed leads.</p>
      <div v-else class="row">
        <button v-for="lead in managers" :key="lead" type="button" @click="emit('focus', lead)">
          {{ index.bySlug.get(lead)?.name ?? lead }}{{ statusSuffix(lead) }}
        </button>
      </div>
    </section>
    <button v-if="agent" type="button" class="open" :disabled="!agent.enabled" @click="emit('open-agent', slug)">Open agent ↗</button>
    <small v-if="agent && !agent.enabled">Turn on this agent before starting a chat.</small>
  </aside>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import { TeamsListEditor, type TeamsListModel } from './TeamsListEditor';
import type { TeamsPageIndex } from './TeamsPageIndex';

const props = defineProps<{ slug: string; index: TeamsPageIndex; models: readonly TeamsListModel[]; editsLocked?: boolean; enablePending?: boolean }>();
const emit = defineEmits<{
  close: [];
  focus: [slug: string];
  enable: [slug: string];
  'edit-model': [change: { agentSlug: string; modelId: string }];
  'open-agent': [slug: string];
}>();

const drawer = ref<HTMLElement>();
const agent = computed(() => props.index.bySlug.get(props.slug));
const roster = computed(() => props.index.roster(props.slug));
const managers = computed(() => props.index.worksFor(props.slug));
const options = computed(() => new TeamsListEditor(agent.value ? [agent.value] : [], { [props.slug]: props.models }).models(props.slug));

function statusSuffix(slug: string): string {
  const target = props.index.bySlug.get(slug);

  return !target ? ' · Missing' : target.enabled ? '' : ' · Off';
}

function changeModel(event: Event) {
  const select = event.target as HTMLSelectElement;

  emit('edit-model', { agentSlug: props.slug, modelId: select.value });
  // A native select changes before Vue gets a new snapshot. Do not present the edit as live.
  select.value = agent.value?.modelId ?? '';
}

watch([drawer, () => props.slug], () => {
  if (drawer.value && matchMedia('(max-width: 1000px)').matches) {
    void nextTick(() => drawer.value?.scrollIntoView({ block: 'nearest' }));
  }
});
</script>

<style scoped>
.agent-drawer {
  min-width: 0;
  box-sizing: border-box;
  align-self: start;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background: var(--bg-elevated);
  padding: 16px;
  overflow-wrap: anywhere;
}
header, .row { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; }
header { justify-content: space-between; }
header > div { flex: 1; min-width: 0; }
h2 { margin: 0; font-size: 18px; }
small, p { color: var(--text-muted); }
p { margin: 0 0 4px; }
section { border-top: 1px solid var(--border-subtle); margin-top: 12px; padding-top: 10px; }
strong, label { display: block; font-size: 12px; margin-bottom: 5px; }
button, select {
  font: inherit;
  color: var(--text-primary);
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  border-radius: 8px;
  min-height: 30px;
  max-width: 100%;
}
button { padding: 3px 8px; cursor: pointer; }
button:disabled { cursor: not-allowed; opacity: .6; }
select { width: 100%; }
.model-status { display: block; margin-top: 5px; }
.on, .off { font-weight: 600; }
.on { color: var(--status-success); }
.off { color: var(--status-error); }
.open { display: block; margin: 14px 0 4px; color: var(--accent); }
</style>
