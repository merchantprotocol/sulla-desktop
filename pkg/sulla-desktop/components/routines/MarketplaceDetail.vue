<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="page" :style="{ '--kind-color': kindInfo?.color }">
    <button
      type="button"
      class="back"
      @click="$emit('close')"
    >
      ← Back to results
    </button>

    <div class="hero">
      <div class="left">
        <div class="kicker">
          <span
            class="kind-badge"
            :class="`kind-${row.kind}`"
          >{{ kindLabel }}</span>
          <span
            v-if="filesSummary?.isFilesApp"
            class="chip files-app-chip"
          >Files App</span>
          <span class="chip">v{{ row.version }}</span>
          <span
            v-if="row.featured"
            class="chip featured-chip"
          >★ Featured</span>
        </div>
        <h1>{{ row.name }}</h1>
        <p
          v-if="row.tagline"
          class="tagline"
        >
          {{ row.tagline }}
        </p>
        <span v-if="presentation.price" class="price-badge">{{ presentation.price }}</span>
        <p
          v-if="row.description"
          class="desc"
        >
          {{ row.description }}
        </p>

        <div class="cta-row">
          <button
            v-if="source === 'marketplace' && purchasePolicy.shouldBuy(row)"
            type="button"
            class="btn primary big"
            :disabled="buying"
            @click="emit('buy')"
          >{{ buying ? 'Opening checkout…' : `Buy${presentation.price ? ` · ${presentation.price}` : ''}` }}</button>
          <button
            v-else-if="source === 'marketplace'"
            type="button"
            class="btn primary big"
            :disabled="!purchasePolicy.canInstall(row) || installing || (!!installedInfo && !updateAvailable)"
            @click="requestInstall"
          >
            {{ installButtonLabel }}
          </button>
          <button
            v-else-if="row.kind !== 'routine' && row.kind !== 'agent'"
            type="button"
            class="btn primary big"
            :disabled="forking"
            @click="$emit('fork')"
          >
            {{ forking ? 'Forking…' : `Fork ${kindLabel.toLowerCase()}` }}
          </button>
          <button
            v-else-if="row.kind === 'routine'"
            type="button"
            class="btn primary big"
            :disabled="forking"
            @click="$emit('fork')"
          >
            {{ forking ? 'Instantiating…' : 'Use on canvas' }}
          </button>
        </div>

        <div
          v-if="installError || forkError"
          class="banner err"
        >
          {{ installError || forkError }}
        </div>
        <div
          v-if="installedInfo"
          class="banner ok"
        >
          {{ updateAvailable ? `v${installedInfo.version} installed — v${row.version} is available` : 'Installed' }} → <code>{{ installedInfo.path }}</code>
        </div>
      </div>

      <div
        class="right"
        :class="`kind-${row.kind}`"
      >
        <video v-if="presentation.videoUrl" :src="presentation.videoUrl" :poster="presentation.image" controls preload="none" />
        <img
          v-else-if="presentation.image"
          :src="presentation.image"
          :alt="row.name"
        >
        <div
          v-else
          class="hero-placeholder"
        >
          {{ initials }}
        </div>
      </div>
    </div>

    <MarketplaceListingFacts :row="row" @filter="(key, value) => emit('filter', key, value)" />

    <div class="stats">
      <div class="stat">
        <div class="label">
          Installs
        </div>
        <div class="value">
          {{ row.download_count }}
        </div>
      </div>
      <div class="stat">
        <div class="label">
          Author
        </div>
        <div class="value">
          {{ authorDisplay }}
        </div>
      </div>
      <div class="stat">
        <div class="label">
          Updated
        </div>
        <div class="value">
          {{ relativeUpdated }}
        </div>
      </div>
      <div class="stat">
        <div class="label">
          Size
        </div>
        <div class="value">
          {{ sizeLabel }}
        </div>
      </div>
    </div>

    <div
      v-if="row.tags.length > 0"
      class="tags"
    >
      <span
        v-for="t in row.tags"
        :key="t"
        class="chip"
      >{{ t }}</span>
    </div>

    <nav v-if="row.kind === 'routine'" class="detail-tabs" aria-label="Workflow details">
      <button type="button" :class="{ active: detailTab === 'graph' }" @click="detailTab = 'graph'">Workflow</button>
      <button type="button" :class="{ active: detailTab === 'docs' }" @click="detailTab = 'docs'">Documentation</button>
    </nav>

    <section
      v-if="summaryItems.length > 0"
      class="block"
    >
      <div class="block-head">
        <h3>What you get</h3>
        <button
          v-if="row.kind === 'routine' && source === 'marketplace'"
          type="button"
          class="btn primary"
          :disabled="installing"
          @click="$emit('install-all')"
        >
          {{ installing ? 'Installing…' : 'Install all' }}
        </button>
      </div>
      <ul class="summary">
        <li
          v-for="item in summaryItems"
          :key="`${item.label}-${item.value}`"
        >
          <span class="label">{{ item.label }}</span>
          <span class="value">{{ item.value }}</span>
        </li>
      </ul>
      <div v-if="workflowDependencies.length" class="dependency-links">
        <button
          v-for="dependency in workflowDependencies"
          :key="`${dependency.kind}:${dependency.slug}`"
          type="button"
          class="dependency-link"
          @click="$emit('open-dependency', dependency)"
        >
          {{ dependency.label }} · {{ dependency.slug }}
        </button>
      </div>
    </section>

    <section v-if="row.kind === 'routine' && detailTab === 'graph' && workflowNodes.length" class="section workflow-preview">
      <div class="section-head">
        <span class="section-num">Workflow</span>
        <h2 class="section-title">How it runs</h2>
      </div>
      <div class="workflow-layout">
        <VueFlow
          :nodes="workflowNodes"
          :edges="workflowEdges"
          :nodes-draggable="false"
          :nodes-connectable="false"
          :edges-updatable="false"
          :delete-key-code="null"
          :default-edge-options="{ type: 'routine' }"
          fit-view-on-init
          class="workflow-canvas"
          @node-click="onWorkflowNodeClick"
        >
          <template #node-routine="nodeProps"><RoutineNode v-bind="nodeProps" /></template>
          <template #node-workflow="nodeProps"><RoutineNode v-bind="nodeProps" /></template>
          <template #node-loop-frame="nodeProps"><LoopFrameNode v-bind="nodeProps" /></template>
          <template #node-sticky-note="nodeProps"><StickyNoteNode v-bind="nodeProps" /></template>
          <template #edge-routine="edgeProps"><RoutineEdge v-bind="edgeProps" /></template>
          <Background :variant="BackgroundVariant.Lines" :gap="32" :size="1" pattern-color="var(--border-subtle)" />
        </VueFlow>
        <aside v-if="selectedWorkflowNode" class="node-inspector">
          <div class="node-inspector-head">
            <div>
              <span>{{ selectedWorkflowNode.data?.kicker || selectedWorkflowNode.data?.category || 'Node' }}</span>
              <h3>{{ selectedWorkflowNode.data?.title || selectedWorkflowNode.data?.label || selectedWorkflowNode.id }}</h3>
            </div>
            <button type="button" class="back" @click="selectedWorkflowNode = null">✕</button>
          </div>
          <dl v-if="selectedNodeConfig.length">
            <template v-for="field in selectedNodeConfig" :key="field.label">
              <dt>{{ field.label }}</dt>
              <dd>{{ field.value }}</dd>
            </template>
          </dl>
          <p v-else class="muted">This node has no published configuration.</p>
        </aside>
      </div>
    </section>
    <div v-else-if="row.kind === 'routine' && detailTab === 'graph'" class="block muted">
      This listing doesn't include a workflow graph yet. Its documentation may still be available.
    </div>

    <section v-if="row.kind === 'agent' && agentSummary" class="section agent-detail">
      <div class="section-head">
        <span class="section-num">Agent</span>
        <h2 class="section-title">Agent configuration</h2>
      </div>
      <div class="agent-grid">
        <div><span>Provider</span><strong>{{ agentSummary.provider || '—' }}</strong></div>
        <div><span>Model</span><strong>{{ agentSummary.model || '—' }}</strong></div>
      </div>
      <div v-if="agentSummary.tools?.length" class="agent-list">
        <h3>Tools</h3><span v-for="tool in agentSummary.tools" :key="tool" class="chip">{{ tool }}</span>
      </div>
      <div v-if="agentSummary.skills?.length" class="agent-list">
        <h3>Skills</h3>
        <button v-for="skill in agentSummary.skills" :key="skill" type="button" class="dependency-link" @click="$emit('open-dependency', { kind: 'skill', slug: skill })">{{ skill }}</button>
      </div>
      <div v-if="agentSummary.promptSummary" class="agent-prompt">
        <h3>Prompt summary</h3><p>{{ agentSummary.promptSummary }}</p>
      </div>
    </section>

    <section
      v-if="(row.kind !== 'routine' || detailTab === 'docs') && screenshots.length > 0"
      class="section accent-gallery"
    >
      <div class="section-head">
        <span class="section-num">Gallery</span>
        <h2 class="section-title">
          Screenshots
        </h2>
      </div>
      <div class="shots-grid">
        <figure
          v-for="(s, i) in screenshots"
          :key="i"
          class="shot"
        >
          <img
            :src="s.url"
            :alt="s.caption || ''"
            loading="lazy"
          >
          <figcaption v-if="s.caption">
            {{ s.caption }}
          </figcaption>
        </figure>
      </div>
    </section>

    <section
      v-if="(row.kind !== 'routine' || detailTab === 'docs') && readmeHtml"
      class="section accent-readme"
    >
      <div class="section-head">
        <span class="section-num">Act IV</span>
        <h2 class="section-title">
          Read me
        </h2>
      </div>
      <div
        class="panel"
        data-type="readme"
      >
        <button
          type="button"
          class="panel-head"
          @click="togglePanel('readme')"
        >
          <span class="panel-label">readme.md</span>
          <span
            v-if="readmeUpdatedLabel"
            class="panel-meta"
          >{{ readmeUpdatedLabel }}</span>
          <span
            class="chev"
            :class="{ open: isOpen('readme') }"
          >▾</span>
        </button>
        <div
          v-if="isOpen('readme')"
          class="panel-body"
        >
          <!-- eslint-disable-next-line vue/no-v-html -- sanitized via DOMPurify -->
          <div
            class="md"
            v-html="readmeHtml"
          />
        </div>
      </div>
    </section>

    <section
      v-if="(row.kind !== 'routine' || detailTab === 'docs') && coreDocText"
      class="section accent-code"
    >
      <div class="section-head">
        <span class="section-num">Act V</span>
        <h2 class="section-title">
          Core document
        </h2>
      </div>
      <div
        class="panel"
        data-type="coredoc"
      >
        <button
          type="button"
          class="panel-head"
          @click="togglePanel('coredoc')"
        >
          <span class="panel-label">{{ coreDocLabel }}</span>
          <span class="panel-meta">{{ row.kind }} source</span>
          <span
            class="chev"
            :class="{ open: isOpen('coredoc') }"
          >▾</span>
        </button>
        <div
          v-if="isOpen('coredoc')"
          class="panel-body"
        >
          <pre class="codeblock">{{ coreDocText }}</pre>
        </div>
      </div>
    </section>

    <section
      v-if="(row.kind !== 'routine' || detailTab === 'docs') && changelogHtml"
      class="section accent-changelog"
    >
      <div class="section-head">
        <span class="section-num">History</span>
        <h2 class="section-title">
          Changelog
        </h2>
      </div>
      <div
        class="panel"
        data-type="changelog"
      >
        <button
          type="button"
          class="panel-head"
          @click="togglePanel('changelog')"
        >
          <span class="panel-label">version history</span>
          <span class="panel-meta">markdown</span>
          <span
            class="chev"
            :class="{ open: isOpen('changelog') }"
          >▾</span>
        </button>
        <div
          v-if="isOpen('changelog')"
          class="panel-body"
        >
          <!-- eslint-disable-next-line vue/no-v-html -- sanitized via DOMPurify -->
          <div
            class="md"
            v-html="changelogHtml"
          />
        </div>
      </div>
    </section>

    <section
      v-if="(row.kind !== 'routine' || detailTab === 'docs') && bundleFiles.length > 0"
      class="section accent-tree"
    >
      <div class="section-head">
        <span class="section-num">Act VI</span>
        <h2 class="section-title">
          Bundle contents
        </h2>
      </div>
      <div
        class="panel"
        data-type="tree"
      >
        <button
          type="button"
          class="panel-head"
          @click="togglePanel('tree')"
        >
          <span class="panel-label">{{ bundleFiles.length }} file{{ bundleFiles.length === 1 ? '' : 's' }}</span>
          <span class="panel-meta">{{ bundleTotalLabel }}</span>
          <span
            class="chev"
            :class="{ open: isOpen('tree') }"
          >▾</span>
        </button>
        <div
          v-if="isOpen('tree')"
          class="panel-body"
        >
          <div class="tree">
            <div
              v-for="f in bundleFiles"
              :key="f.path"
              class="tree-row"
            >
              <span
                class="file"
                :class="fileClass(f.path)"
              >{{ f.path }}<span
                v-if="isSeedOnlyFile(f)"
                class="seed-only-badge"
              >seed-only</span></span>
              <span class="size">{{ formatBytes(f.size) }}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
    <div v-if="showConsent" class="permission-scrim" role="presentation">
      <section class="permission-modal" role="dialog" aria-modal="true" :aria-label="`${installedInfo ? 'Update' : 'Install'} ${row.name}?`">
        <header><div><h2>{{installedInfo ? `Update ${row.name}?` : `Install ${row.name}?`}}</h2><p>{{installedInfo ? 'This update asks for new permission.' : 'Review what this extension can do before it is installed.'}}</p></div></header>
        <div class="permission-body">
          <template v-if="seenHooks.length"><h3>It can see</h3><p v-for="hook in seenHooks" :key="hook.name"><b>{{hook.text}}</b><small>{{hook.name}}</small></p></template>
          <template v-if="changeHooks.length"><h3>It can change</h3><p v-for="hook in changeHooks" :key="hook.name"><b>{{hook.text}}</b><small>{{hook.name}}</small></p></template>
          <template v-if="integrationPermissions.length"><h3>It connects to</h3><p><b>{{integrationPermissions.join(', ')}}</b></p></template>
          <template v-if="uiSlots.length"><h3>It adds</h3><p v-for="slot in uiSlots" :key="slot"><b>{{slot==='sidebar_entry' ? 'An item in the left bar' : slot}}</b><small>{{slot}}</small></p></template>
          <h3>Never shared</h3><p><b>Passwords, API keys and tokens.</b></p>
        </div>
        <footer><button type="button" class="btn" @click="showConsent=false">Don’t allow</button><button type="button" class="btn primary" @click="allowInstall">Allow</button></footer>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { Background, BackgroundVariant } from '@vue-flow/background';
import { VueFlow, type Edge, type Node } from '@vue-flow/core';
import { computed, provide, reactive, ref } from 'vue';
import MarketplaceListingFacts from './MarketplaceListingFacts.vue';

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import '@vue-flow/core/dist/style.css';
import '@vue-flow/core/dist/theme-default.css';

import { MarketplaceListingPresenter } from '@pkg/composables/MarketplaceListingPresenter';
import { MarketplacePurchasePolicy } from '@pkg/composables/MarketplacePurchasePolicy';
import { marketplaceKindInfo, marketplaceKindLabel, type MarketplaceKind } from '@pkg/composables/marketplaceKinds';
import LoopFrameNode from '@pkg/pages/routines/LoopFrameNode.vue';
import RoutineEdge from '@pkg/pages/routines/RoutineEdge.vue';
import RoutineNode from '@pkg/pages/routines/RoutineNode.vue';
import StickyNoteNode from '@pkg/pages/routines/StickyNoteNode.vue';
import type { MarketplaceBrowseRow } from '@pkg/typings/electron-ipc';

const props = withDefaults(defineProps<{
  row:            MarketplaceBrowseRow;
  manifest:       Record<string, unknown>;
  source?:        'marketplace' | 'local';
  installing?:    boolean;
  installError?:  string | null;
  installedInfo?: { kind: string; slug: string; path: string; name: string; version?: string } | null;
  updateAvailable?: boolean;
  buying?: boolean;
  forking?:       boolean;
  forkError?:     string | null;
}>(), {
  source:        'marketplace',
  installing:    false,
  installError:  null,
  installedInfo: null,
  updateAvailable: false,
  buying: false,
  forking:       false,
  forkError:     null,
});

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'install'): void;
  (e: 'install-all'): void;
  (e: 'buy'): void;
  (e: 'open-dependency', dependency: { kind: MarketplaceKind; slug: string }): void;
  (e: 'fork'): void;
  (e: 'filter', key: 'topic' | 'type', value: string): void;
}>();

const showConsent=ref(false);
const hookCopy:Record<string,{kind:'see'|'change';text:string}>={on_user_message:{kind:'see',text:'Messages you send to Sulla'},after_model_response:{kind:'see',text:'Sulla’s replies'},after_tool_call:{kind:'see',text:'Tool results after a tool runs'},on_memory_write:{kind:'see',text:'What Sulla saves to memory'},on_workflow_node_start:{kind:'see',text:'Workflow steps as they start'},on_workflow_node_finish:{kind:'see',text:'Workflow steps as they finish'},on_agent_job_start:{kind:'see',text:'When an agent starts a job'},on_agent_job_finish:{kind:'see',text:'When an agent finishes a job'},before_tool_call:{kind:'change',text:'Tool calls before they run. It can change the inputs or stop the call.'},before_model_call:{kind:'change',text:'What Sulla sends to the AI model. It can change it or stop it.'}};
const declaredHooks=computed(()=>{const value=(props.manifest as any)?.hooks;return Array.isArray(value)?value.map((x:any)=>typeof x==='string'?x:x?.name).filter((x:string)=>hookCopy[x]):[]});
const seenHooks=computed(()=>declaredHooks.value.filter((name:string)=>hookCopy[name].kind==='see').map((name:string)=>({name,text:hookCopy[name].text})));
const changeHooks=computed(()=>declaredHooks.value.filter((name:string)=>hookCopy[name].kind==='change').map((name:string)=>({name,text:hookCopy[name].text})));
const uiSlots=computed(()=>{const value=(props.manifest as any)?.ui;return Array.isArray(value)?value.map((x:any)=>x?.slot).filter(Boolean):[]});
const integrationPermissions=computed(()=>{const value=(props.manifest as any)?.permissions;return Array.isArray(value)?value:[]});
const needsConsent=computed(()=>declaredHooks.value.length||uiSlots.value.length||integrationPermissions.value.length);
function requestInstall(){if(needsConsent.value)showConsent.value=true;else emit('install')}
async function allowInstall(){
  const extensionId=`function:${props.row.slug}`;
  await Promise.all(declaredHooks.value.map((hook:string)=>ipcRenderer.invoke('extension-permissions:set-hook',{extensionId,hook,granted:true})));
  const manifest=props.manifest as any;if(integrationPermissions.value.length&&manifest?.id&&manifest?.version)await ipcRenderer.invoke('integration-grants:grant',{id:manifest.id,version:manifest.version,permissions:integrationPermissions.value});
  showConsent.value=false;emit('install');
}
provide('routines-mode', ref<'edit' | 'run'>('run'));
const kindInfo = computed(() => marketplaceKindInfo(props.row.kind));
const kindLabel = computed(() => props.row.kind_label || marketplaceKindLabel(props.row.kind));
const presentation = computed(() => new MarketplaceListingPresenter().present(props.row));
const purchasePolicy = new MarketplacePurchasePolicy();
const detailTab = ref<'graph' | 'docs'>('graph');

const initials = computed(() => {
  const source = props.row.name || props.row.slug || '??';
  const words = source.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '??';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();

  return (words[0][0] + words[1][0]).toUpperCase();
});

const heroUrl = computed(() => {
  if (props.row.hero_media?.url) return props.row.hero_media.url;

  return null;
});

const authorDisplay = computed(() => {
  if (props.row.author_display) return props.row.author_display;
  const suffix = props.row.author_user_id?.slice(-8) ?? '';

  return suffix ? `#${ suffix }` : 'Unknown';
});

const sizeLabel = computed(() => formatBytes(props.row.bundle_size));

const relativeUpdated = computed(() => {
  if (!props.row.updated_at) return '—';
  const t = Date.parse(props.row.updated_at);
  if (!Number.isFinite(t)) return props.row.updated_at;
  const diffSec = Math.floor((Date.now() - t) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${ Math.floor(diffSec / 60) }m ago`;
  if (diffSec < 86400) return `${ Math.floor(diffSec / 3600) }h ago`;
  if (diffSec < 2592000) return `${ Math.floor(diffSec / 86400) }d ago`;

  return new Date(t).toISOString().slice(0, 10);
});

function formatBytes(n: number): string {
  if (!n) return '—';
  if (n < 1024) return `${ n } B`;
  if (n < 1024 * 1024) return `${ (n / 1024).toFixed(1) } KB`;

  return `${ (n / (1024 * 1024)).toFixed(2) } MB`;
}

interface SummaryItem { label: string; value: string }

const routineSummary = computed<any>(() => (props.manifest as any)?.routineSummary ?? null);
const workflowNodes = computed<Node[]>(() => Array.isArray(routineSummary.value?.nodes)
  ? routineSummary.value.nodes.map((node: any) => ({ ...node, data: publicNodeData(node.data), draggable: false, connectable: false, selectable: true }))
  : []);
const workflowEdges = computed<Edge[]>(() => Array.isArray(routineSummary.value?.edges)
  ? routineSummary.value.edges.map((edge: any) => ({ ...edge, type: edge.type || 'routine', updatable: false, selectable: false }))
  : []);
const selectedWorkflowNode = ref<any>(null);
function onWorkflowNodeClick(event: { node: Node }) {
  selectedWorkflowNode.value = event.node;
}

function publicNodeData(raw: unknown): Record<string, unknown> {
  const data = { ...((raw && typeof raw === 'object') ? raw as Record<string, unknown> : {}) };
  for (const key of Object.keys(data)) {
    if (key === 'state' || key === 'outputExcerpt' || key.startsWith('execution') || key.startsWith('lastRun') || key.startsWith('output')) delete data[key];
  }

  return data;
}

const CONFIG_LABELS: Record<string, string> = {
  agentId: 'Agent', agentName: 'Agent name', additionalPrompt: 'Additional prompt', beforePrompt: 'Before prompt',
  successCriteria: 'Success criteria', condition: 'Condition', expression: 'Condition', integration: 'Integration',
  integrationId: 'Integration', operation: 'Call', function: 'Function', functionId: 'Function', triggerType: 'Trigger', schedule: 'Schedule',
};
const selectedNodeConfig = computed(() => {
  const config = selectedWorkflowNode.value?.data?.config;
  if (!config || typeof config !== 'object') return [];

  return Object.entries(config)
    .filter(([key, value]) => value !== undefined && value !== null && value !== '' && !/^(?:state|output|execution|lastRun)/i.test(key))
    .map(([key, value]) => ({
      label: CONFIG_LABELS[key] ?? key.replace(/([A-Z])/g, ' $1').replace(/^./, c => c.toUpperCase()),
      value: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }));
});

function dependencyValues(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry: any) => typeof entry === 'string' ? entry : entry?.slug).filter(Boolean) : [];
}
const workflowDependencies = computed(() => {
  const summary = routineSummary.value;
  if (!summary) return [];
  const groups: { kind: MarketplaceKind; key: string; label: string }[] = [
    { kind: 'agent', key: 'requiredAgents', label: 'Agent' },
    { kind: 'skill', key: 'requiredSkills', label: 'Skill' },
    { kind: 'integration', key: 'requiredIntegrations', label: 'Integration' },
    { kind: 'function', key: 'requiredFunctions', label: 'Function' },
  ];

  return groups.flatMap(group => dependencyValues(summary[group.key]).map(slug => ({ kind: group.kind, slug, label: group.label })));
});

const agentSummary = computed<any>(() => (props.manifest as any)?.agentSummary ?? null);
const filesSummary = computed(() => MarketplaceListingPresenter.extractFilesSummary(props.row, props.manifest));

const summaryItems = computed<SummaryItem[]>(() => {
  const items: SummaryItem[] = [];
  const m = props.manifest as any;

  const addList = (label: string, list: unknown) => {
    if (Array.isArray(list) && list.length > 0) {
      items.push({ label, value: list.map(String).join(', ') });
    }
  };

  if (m?.routineSummary) {
    const s = m.routineSummary;
    if (typeof s.nodeCount === 'number') items.push({ label: 'Nodes', value: String(s.nodeCount) });
    addList('Triggers', s.triggerTypes);
    addList('Integrations', s.requiredIntegrations);
    addList('Functions', s.requiredFunctions);
    addList('Agents', dependencyValues(s.requiredAgents));
    addList('Skills', dependencyValues(s.requiredSkills));
  }
  if (m?.skillSummary) {
    const s = m.skillSummary;
    if (typeof s.category === 'string') items.push({ label: 'Category', value: s.category });
    if (typeof s.condition === 'string') items.push({ label: 'Condition', value: s.condition });
    addList('Integrations', s.requiredIntegrations);
  }
  if (m?.functionSummary) {
    const s = m.functionSummary;
    if (typeof s.runtime === 'string') items.push({ label: 'Runtime', value: s.runtime });
    if (Array.isArray(s.inputs)) items.push({ label: 'Inputs', value: String(s.inputs.length) });
    if (Array.isArray(s.outputs)) items.push({ label: 'Outputs', value: String(s.outputs.length) });
  }
  if (m?.recipeSummary) {
    const s = m.recipeSummary;
    if (typeof s.extension === 'string') items.push({ label: 'Extension', value: s.extension });
    if (typeof s.image === 'string') items.push({ label: 'Image', value: s.image });
  }
  if (filesSummary.value) {
    const s = filesSummary.value;
    if (s.targetPath) {
      const targetDisplay = s.targetPath.endsWith('/') ? s.targetPath : `${ s.targetPath }/`;
      items.push({ label: 'Target folder', value: targetDisplay });
    }
    if (typeof s.fileCount === 'number') {
      items.push({ label: 'Files', value: `${ s.fileCount } ${ s.fileCount === 1 ? 'file' : 'files' }` });
    }
    if (s.isFilesApp && s.appEntry) {
      items.push({ label: 'Files App entry', value: s.appEntry });
    }
    if (s.seedOnly.length > 0) {
      items.push({
        label: 'Seed-only files',
        value: `${ s.seedOnly.length } (preserved on update/uninstall unless data deleted)`,
      });
    }
  }

  return items;
});

const installButtonLabel = computed(() => {
  if (props.installing) return props.updateAvailable ? 'Updating…' : 'Installing…';
  if (props.installedInfo && props.updateAvailable) return `Update to v${ props.row.version }`;
  if (props.installedInfo) return 'Installed ✓';

  return `Install ${ marketplaceKindLabel(props.row.kind).toLowerCase() }`;
});

// ─── Detail sections (screenshots, README, core doc, changelog, file tree)
// Data lives on the manifest. The backend ships whatever it has; missing
// fields collapse each section away via v-if so the page stays clean.

interface Manifest {
  metadata?: { media?: { screenshots?: { url: string; caption?: string }[] }; changelog?: string };
  previews?: { readme?: string; readmeUpdatedAt?: string; coreDoc?: string };
  bundle?:   { files?: { path: string; size: number; seedOnly?: boolean }[]; totalSize?: number };
}

const manifest = computed<Manifest>(() => (props.manifest ?? {}) as Manifest);

const screenshots = computed(() => manifest.value.metadata?.media?.screenshots ?? []);

function renderMarkdown(src: string | undefined): string {
  if (!src) return '';
  const html = marked.parse(src, { async: false });

  return DOMPurify.sanitize(html);
}

const readmeHtml = computed(() => renderMarkdown(manifest.value.previews?.readme));
const changelogHtml = computed(() => renderMarkdown(manifest.value.metadata?.changelog));

const readmeUpdatedLabel = computed(() => {
  const raw = manifest.value.previews?.readmeUpdatedAt;
  if (!raw) return '';
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return '';

  return `updated ${ new Date(t).toISOString().slice(0, 10) }`;
});

const coreDocText = computed(() => manifest.value.previews?.coreDoc ?? '');
const coreDocLabel = computed(() => {
  switch (props.row.kind) {
  case 'skill': return 'SKILL.md';
  case 'function': return 'function.yaml';
  case 'recipe': return 'compose.yaml';
  case 'files': return filesSummary.value?.isFilesApp ? '_sulla-app.yaml' : 'README.md';
  default: return 'routine.yaml';
  }
});

const bundleFiles = computed(() => manifest.value.bundle?.files ?? []);
const bundleSlugPrefixes = computed(() => {
  const targetParts = (filesSummary.value?.targetPath ?? '').split('/').filter(Boolean);
  const candidates = [
    manifest.value.metadata?.slug,
    props.row.slug,
    targetParts.length >= 2 ? targetParts[targetParts.length - 1] : '',
  ];

  return [...new Set(
    candidates
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .map(value => `${ value.trim() }/`),
  )];
});
const seedOnlyPathSet = computed(() => new Set((filesSummary.value?.seedOnly ?? []).map(normalizeBundlePath)));
const bundleTotalLabel = computed(() => {
  const total = manifest.value.bundle?.totalSize ??
    bundleFiles.value.reduce((acc, f) => acc + (f.size || 0), 0);

  return total > 0 ? formatBytes(total) : '—';
});

function normalizeBundlePath(path: string): string {
  let clean = path.replace(/^\.?\//, '');
  for (const prefix of bundleSlugPrefixes.value) {
    if (clean.startsWith(prefix)) {
      clean = clean.slice(prefix.length);
      break;
    }
  }

  return clean;
}

function isSeedOnlyFile(file: { path: string; seedOnly?: boolean }): boolean {
  return file.seedOnly === true || seedOnlyPathSet.value.has(normalizeBundlePath(file.path));
}

function fileClass(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('routine.yaml') || lower.endsWith('skill.md') ||
      lower.endsWith('function.yaml') || lower.endsWith('compose.yaml') ||
      lower.endsWith('_sulla-app.yaml') || lower.endsWith('_sulla-app.yml')) return 'core';
  if (lower.endsWith('readme.md')) return 'readme';

  return '';
}

// Collapsible panels — readme defaults open, the rest closed, mirroring
// the website's panel + panel.collapsed markup.
const panelState = reactive<Record<string, boolean>>({
  readme:    true,
  coredoc:   false,
  changelog: false,
  tree:      false,
});

function togglePanel(key: string) {
  panelState[key] = !panelState[key];
}

function isOpen(key: string): boolean {
  return !!panelState[key];
}
</script>

<style scoped lang="scss">
.page {
  padding: 24px 8px 40px;
  color: var(--steel-100, var(--text-primary));
}

.back {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.15em;
  text-transform: uppercase;
  background: transparent;
  border: 1px solid var(--border-default);
  color: var(--steel-200);
  padding: 7px 14px;
  border-radius: 4px;
  cursor: pointer;
  margin-bottom: 24px;
}
.back:hover { border-color: var(--steel-300); color: var(--accent); }

.hero {
  display: grid;
  grid-template-columns: 1.3fr 1fr;
  gap: 32px;
  align-items: center;
  margin-bottom: 32px;
  padding: 32px;
  background: linear-gradient(135deg, var(--bg-surface), var(--bg-surface));
  border: 1px solid var(--line);
  border-radius: 8px;
}

.kicker {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
h1 {
  font-family: var(--font-display);
  font-style: italic;
  font-size: 46px;
  line-height: 1.05;
  color: var(--text-primary);
  margin: 0 0 12px;
}
.tagline {
  font-family: var(--font-display);
  font-style: italic;
  font-size: 20px;
  color: var(--steel-200);
  line-height: 1.35;
  margin: 0 0 14px;
}
.desc {
  font-family: var(--font-body);
  font-size: 14.5px;
  color: var(--steel-200);
  line-height: 1.65;
  margin: 0 0 24px;
}

.cta-row {
  display: flex;
  gap: 10px;
  margin-top: 8px;
}
.btn {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  padding: 10px 18px;
  border-radius: 4px;
  border: 1px solid transparent;
  cursor: pointer;
  transition: filter 0.15s;
}
.btn.big {
  font-size: 12px;
  padding: 14px 28px;
  letter-spacing: 0.18em;
}
.btn.primary {
  background: linear-gradient(135deg, var(--steel-300), var(--steel-500));
  color: var(--text-primary);
  border-color: var(--steel-400);
}
.btn.primary:hover:not(:disabled) { filter: brightness(1.15); }
.btn.primary:disabled { opacity: 0.55; cursor: not-allowed; }

.right {
  aspect-ratio: 16 / 10;
  border-radius: 6px;
  overflow: hidden;
  display: grid;
  place-items: center;
  border: 1px solid var(--border-default);
}
.right { background: color-mix(in srgb, var(--kind-color) 70%, var(--accent)); }
.right img { width: 100%; height: 100%; object-fit: cover; }
.hero-placeholder {
  font-family: var(--font-mono);
  font-size: 72px;
  font-weight: 700;
  color: var(--text-primary);
  letter-spacing: 0.05em;
}

.stats {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
  margin-bottom: 24px;
}
.stat {
  padding: 14px 16px;
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: 4px;
}
.stat .label {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--steel-400);
  margin-bottom: 4px;
}
.stat .value {
  font-family: var(--font-display);
  font-style: italic;
  font-size: 22px;
  color: var(--text-primary);
}

.tags {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 28px;
}

.block { margin-bottom: 28px; }
.block h3 {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.25em;
  text-transform: uppercase;
  color: var(--steel-300);
  margin: 0 0 12px;
}
.summary { list-style: none; padding: 0; margin: 0; }
.summary li {
  display: grid;
  grid-template-columns: 180px 1fr;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px dashed var(--border-default);
  font-size: 13.5px;
}
.summary .label {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.18em;
  text-transform: uppercase;
  color: var(--steel-300);
  padding-top: 2px;
}
.summary .value { color: var(--accent); word-break: break-word; }

.banner {
  margin-top: 14px;
  padding: 12px 14px;
  border-radius: 4px;
  font-family: var(--font-body);
  font-size: 13px;
}
.banner.err {
  color: var(--text-primary);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
}
.banner.ok {
  color: var(--text-primary);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
}
.banner code { font-family: var(--font-mono); font-size: 12px; color: var(--accent); }

.chip {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  padding: 3px 8px;
  border-radius: 3px;
  border: 1px solid var(--border-default);
  color: var(--steel-200);
  background: var(--bg-surface);
}
.chip.featured-chip {
  border-color: var(--border-default);
  color: var(--text-primary);
}
.kind-badge {
  font-family: var(--font-mono);
  font-size: 9px;
  letter-spacing: 0.22em;
  text-transform: uppercase;
  padding: 3px 8px;
  border-radius: 3px;
  border: 1px solid var(--border-default);
  color: var(--text-primary);
}
.kind-badge { background: color-mix(in srgb, var(--kind-color) 28%, transparent); border-color: var(--kind-color); }

// ─── Detail sections — Gallery / README / Core doc / Changelog / Tree
// Shared section chrome: a numbered kicker + italic title with a coloured
// left accent bar keyed by section type. Ported from the website marketplace
// so the in-app detail view shows the same depth of information.
.section {
  padding: 36px 0 8px;
  margin-top: 12px;
}
.section + .section { padding-top: 18px; }
.section-head {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 20px;
  padding-left: 12px;
  border-left: 3px solid var(--border-default);
}
.section-num {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.3em;
  text-transform: uppercase;
  color: var(--steel-400);
}
.section-title {
  font-family: var(--font-display);
  font-style: italic;
  font-weight: 600;
  font-size: 28px;
  color: var(--text-primary);
  line-height: 1.1;
  margin: 0;
}

.section.accent-gallery   .section-head { border-left-color: var(--accent); }
.section.accent-readme    .section-head { border-left-color: var(--accent); }
.section.accent-code      .section-head { border-left-color: var(--accent); }
.section.accent-changelog .section-head { border-left-color: var(--accent); }
.section.accent-tree      .section-head { border-left-color: var(--accent); }

// Screenshots grid.
.shots-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 14px;
}
.shot {
  margin: 0;
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: 6px;
  overflow: hidden;
  transition: border-color 0.18s, transform 0.18s;
}
.shot:hover { border-color: var(--accent); transform: translateY(-2px); }
.shot img {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 16 / 10;
  object-fit: cover;
}
.shot figcaption {
  padding: 10px 14px;
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.06em;
  color: var(--steel-300);
  border-top: 1px solid var(--line);
}

// Collapsible panel used for README / core doc / changelog / tree.
.panel {
  background: linear-gradient(135deg, var(--bg-surface), var(--bg-surface));
  border: 1px solid var(--border-default);
  border-radius: 8px;
  overflow: hidden;
  margin-bottom: 14px;
  position: relative;
}
.panel::before {
  content: '';
  position: absolute;
  left: 0; top: 0; bottom: 0;
  width: 3px;
  opacity: 0.55;
}
.panel[data-type="readme"]::before    { background: linear-gradient(180deg, #5eead4, #0e7490); }
.panel[data-type="coredoc"]::before   { background: linear-gradient(180deg, #fbbf24, #b45309); }
.panel[data-type="changelog"]::before { background: linear-gradient(180deg, #c4b5fd, #7c3aed); }
.panel[data-type="tree"]::before      { background: linear-gradient(180deg, #a8c0dc, #4a6fa5); }

.panel-head {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 14px 20px 14px 22px;
  background: var(--bg-surface);
  border: none;
  border-bottom: 1px solid var(--border-default);
  cursor: pointer;
  color: inherit;
  text-align: left;
  transition: background 0.15s;
}
.panel-head:hover { background: var(--accent); }
.panel-label {
  font-family: var(--font-mono);
  font-size: 11px;
  letter-spacing: 0.14em;
  color: var(--text-primary);
  flex: 1;
}
.panel-meta {
  font-family: var(--font-mono);
  font-size: 10px;
  letter-spacing: 0.12em;
  color: var(--steel-400);
  text-transform: uppercase;
}
.chev {
  font-size: 14px;
  color: var(--steel-300);
  transition: transform 0.18s;
  transform: rotate(-90deg);
}
.chev.open { transform: rotate(0deg); }
.panel-body { padding: 18px 22px 20px; }

// Code block for the core document.
.codeblock {
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 16px 18px;
  font-family: var(--font-mono);
  font-size: 12px;
  color: var(--steel-100);
  line-height: 1.6;
  max-height: 440px;
  overflow: auto;
  white-space: pre;
  margin: 0;
}

// Bundle file tree.
.tree {
  font-family: var(--font-mono);
  font-size: 12px;
  line-height: 1.85;
  color: var(--steel-200);
}
.tree-row {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 12px;
  padding: 4px 10px;
  border-radius: 3px;
}
.tree-row:hover { background: var(--accent); }
.tree-row .file { color: var(--steel-100); word-break: break-all; }
.tree-row .file.core   { color: var(--accent); }
.tree-row .file.readme { color: var(--accent); }
.seed-only-badge {
  display: inline-block;
  margin-left: 8px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border-default);
  color: var(--steel-400, var(--text-dim));
  background: color-mix(in srgb, var(--bg-surface) 70%, transparent);
  font-family: var(--font-mono);
  font-size: 9.5px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  vertical-align: middle;
}
.tree-row .size {
  color: var(--steel-400);
  font-size: 11px;
  white-space: nowrap;
}

// Rendered markdown inside README / changelog panels.
.md {
  font-family: var(--font-body);
  font-size: 14px;
  line-height: 1.65;
  color: var(--steel-100);
}
.md :deep(h1),
.md :deep(h2),
.md :deep(h3) {
  font-family: var(--font-display);
  font-style: italic;
  color: var(--text-primary);
  margin: 18px 0 10px;
}
.md :deep(h1) { font-size: 22px; }
.md :deep(h2) { font-size: 18px; }
.md :deep(h3) { font-size: 15px; letter-spacing: 0.02em; }
.md :deep(p) { margin: 0 0 12px; }
.md :deep(ul), .md :deep(ol) { margin: 0 0 12px 22px; padding: 0; }
.md :deep(li) { margin: 4px 0; }
.md :deep(code) {
  font-family: var(--font-mono);
  font-size: 12.5px;
  padding: 1px 6px;
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: 3px;
  color: var(--text-primary);
}
.md :deep(pre) {
  background: var(--bg-surface);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 14px 16px;
  overflow-x: auto;
  margin: 0 0 14px;
}
.md :deep(pre) :deep(code) {
  background: none;
  border: none;
  padding: 0;
  color: var(--steel-100);
}
.md :deep(a) { color: var(--accent); }
.md :deep(blockquote) {
  border-left: 2px solid var(--border-default);
  padding: 2px 14px;
  margin: 0 0 12px;
  color: var(--steel-200);
}

.page {
  padding: 28px 32px 52px;
  color: var(--text-secondary);
  background:
    radial-gradient(90% 45% at 100% 0%, color-mix(in srgb, var(--accent) 15%, transparent), transparent 62%),
    color-mix(in srgb, var(--accent) 98.5%, transparent);
  border-radius: 18px;
  border: 1px solid color-mix(in srgb, var(--border-default) 10%, transparent);
  animation: noir-detail-drawer 0.58s linear(0, .0258, .09, .1763, .2732, .3724, .4683, .5573, .6376, .7082, .7689, .8202, .8628, .8976, .9256, .9476, .9648, .9778, .9875, .9945, .9994, 1.0026, 1.0047, 1.0058, 1.0062, 1.0062, 1.0059, 1.0055, 1.0049, 1.0043, 1.0036, 1.0031, 1.0025, 1.002, 1.0016, 1.0013, 1) both;
}

.back {
  position: sticky;
  top: 0;
  z-index: 3;
  min-height: 34px;
  margin-bottom: 18px;
  border-color: color-mix(in srgb, var(--border-default) 12%, transparent);
  border-radius: 17px;
  color: var(--text-muted);
  background: color-mix(in srgb, var(--bg-surface) 74%, transparent);
  backdrop-filter: blur(18px);
}

.hero {
  gap: 24px;
  padding: 24px;
  border-color: color-mix(in srgb, var(--accent-hover) 22%, transparent);
  border-radius: 22px;
  background: linear-gradient(135deg, color-mix(in srgb, var(--accent) 16%, transparent), color-mix(in srgb, var(--accent) 3%, transparent));
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--border-subtle) 3%, transparent);
}

h1 {
  font-family: var(--font-display), Georgia, serif;
  font-size: clamp(38px, 5vw, 56px);
  font-style: normal;
  color: var(--text-primary);
}

.tagline {
  font-family: var(--font-display), Georgia, serif;
  font-style: normal;
  color: var(--text-primary);
}

.desc {
  color: var(--text-muted);
}

.right,
.right[class*="kind-"] {
  border-color: color-mix(in srgb, var(--accent-hover) 24%, transparent);
  border-radius: 18px;
  background: linear-gradient(145deg, color-mix(in srgb, var(--accent-hover) 28%, transparent), color-mix(in srgb, var(--accent) 8%, transparent));
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--border-subtle) 4%, transparent), 0 18px 38px var(--border-subtle);
}

.right.kind-files {
  border-color: color-mix(in srgb, var(--kind-color, #3ea89f) 34%, transparent);
  background: linear-gradient(145deg, color-mix(in srgb, var(--kind-color, #3ea89f) 28%, transparent), color-mix(in srgb, var(--kind-color, #3ea89f) 8%, transparent));
}

.hero-placeholder {
  font-family: var(--font-display), Georgia, serif;
  color: var(--text-primary);
}

.btn {
  border-radius: 18px;
  transition: transform 0.58s linear(0, .0258, .09, .1763, .2732, .3724, .4683, .5573, .6376, .7082, .7689, .8202, .8628, .8976, .9256, .9476, .9648, .9778, .9875, .9945, .9994, 1.0026, 1.0047, 1.0058, 1.0062, 1.0062, 1.0059, 1.0055, 1.0049, 1.0043, 1.0036, 1.0031, 1.0025, 1.002, 1.0016, 1.0013, 1), filter 0.2s, box-shadow 0.2s;
}

.btn:active {
  transform: scale(0.95);
}

.btn.primary {
  border-color: color-mix(in srgb, var(--accent-hover) 48%, transparent);
  background: linear-gradient(180deg, var(--accent-hover), var(--accent));
  box-shadow: 0 0 24px color-mix(in srgb, var(--accent) 30%, transparent);
}

.stats {
  gap: 10px;
}

.stat {
  padding: 16px;
  border-color: var(--border-subtle);
  border-radius: 16px;
  background: color-mix(in srgb, var(--bg-surface) 3.5%, transparent);
}

.stat .value {
  font-family: var(--font-display), Georgia, serif;
  font-style: normal;
  color: var(--text-primary);
}

.kind-badge,
.chip {
  border-color: color-mix(in srgb, var(--border-default) 10%, transparent);
  border-radius: 9px;
  color: var(--text-primary);
  background: color-mix(in srgb, var(--bg-surface) 54%, transparent);
}

.kind-badge[class*="kind-"] {
  border-color: color-mix(in srgb, var(--accent-hover) 24%, transparent);
  color: var(--accent-hover);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.kind-badge.kind-files,
.chip.files-app-chip {
  border-color: color-mix(in srgb, var(--kind-color, #3ea89f) 45%, transparent);
  color: var(--kind-color, #3ea89f);
  background: color-mix(in srgb, var(--kind-color, #3ea89f) 14%, transparent);
}

.panel,
.shot,
.block {
  border-color: var(--border-subtle);
  border-radius: 17px;
  background: color-mix(in srgb, var(--bg-surface) 3.5%, transparent);
}

.section-head {
  border-left-color: var(--accent) !important;
}

.section-title {
  font-family: var(--font-display), Georgia, serif;
  font-style: normal;
  color: var(--text-primary);
}

@keyframes noir-detail-drawer {
  from { opacity: 0; transform: translateX(48px); filter: blur(8px); }
  to { opacity: 1; transform: none; filter: none; }
}

@media (max-width: 760px) {
  .page {
    padding: 20px;
  }

  .hero {
    grid-template-columns: 1fr;
  }

  .stats {
    grid-template-columns: repeat(2, 1fr);
  }
}

/* Noir Light softens dark-only elevation shadows for paper surfaces. */
.right,
.right[class*="kind-"] {
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--border-subtle) 4%, transparent), 0 18px 38px color-mix(in srgb, var(--text-primary) 8%, transparent);
}

.block-head,
.node-inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.detail-tabs {
  display: flex;
  gap: 8px;
  margin: 22px 0;
  border-bottom: 1px solid var(--border-default);
}
.detail-tabs button {
  padding: 10px 14px;
  border: 0;
  border-bottom: 2px solid transparent;
  color: var(--steel-300);
  background: transparent;
  font: 11px/1 var(--font-mono);
  letter-spacing: .1em;
  text-transform: uppercase;
  cursor: pointer;
}
.detail-tabs button.active { color: var(--accent); border-bottom-color: var(--kind-color); }
.block-head h3 { margin: 0; }
.dependency-links,
.agent-list {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-top: 14px;
}
.dependency-link {
  border: 1px solid color-mix(in srgb, var(--kind-color, var(--accent)) 50%, transparent);
  border-radius: 7px;
  padding: 6px 9px;
  color: var(--steel-100);
  background: color-mix(in srgb, var(--kind-color, var(--accent)) 14%, transparent);
  cursor: pointer;
}
.workflow-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 310px;
  min-height: 520px;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  overflow: hidden;
  background: var(--bg-surface);
}
.workflow-canvas { min-height: 520px; }
.node-inspector {
  padding: 20px;
  border-left: 1px solid var(--border-default);
  background: var(--bg-surface);
  overflow: auto;
}
.node-inspector-head span,
.agent-grid span {
  color: var(--steel-300);
  font: 10px/1.3 var(--font-mono);
  letter-spacing: .12em;
  text-transform: uppercase;
}
.node-inspector-head h3 { margin: 4px 0 0; color: var(--accent); }
.node-inspector dl { margin: 22px 0 0; }
.node-inspector dt { margin-top: 16px; color: var(--steel-300); font: 10px/1.3 var(--font-mono); text-transform: uppercase; }
.node-inspector dd { margin: 5px 0 0; color: var(--steel-100); white-space: pre-wrap; overflow-wrap: anywhere; }
.muted { color: var(--steel-300); }
.agent-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.agent-grid > div,
.agent-prompt {
  padding: 16px;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  background: var(--bg-surface);
}
.agent-grid strong { display: block; margin-top: 5px; color: var(--accent); }
.agent-prompt { margin-top: 14px; }
.agent-prompt h3 { margin-top: 0; }
.agent-prompt p { margin-bottom: 0; color: var(--steel-100); line-height: 1.6; white-space: pre-wrap; }

@media (max-width: 980px) {
  .workflow-layout { grid-template-columns: 1fr; }
  .node-inspector { border-left: 0; border-top: 1px solid var(--accent); }
}
</style>
<style scoped>
.permission-scrim{position:fixed;inset:0;z-index:10000;background:var(--bg-overlay);display:grid;place-items:center}.permission-modal{width:min(560px,calc(100vw - 40px));max-height:calc(100vh - 60px);overflow:auto;background:var(--bg-surface);border:1px solid var(--border-default);border-radius:14px;box-shadow:var(--elev-float)}.permission-modal header,.permission-modal footer{padding:18px 22px;border-bottom:1px solid var(--border-default)}.permission-modal footer{border:0;border-top:1px solid var(--border-default);display:flex;justify-content:flex-end;gap:9px}.permission-body{padding:8px 22px 18px}.permission-body h3{margin:18px 0 7px;color:var(--text-primary);font-size:11px;text-transform:uppercase;letter-spacing:.12em}.permission-body p{margin:0;padding:8px 0;display:flex;flex-direction:column;gap:3px}.permission-body small{color:var(--text-primary);font-family:var(--font-mono)}
</style>
