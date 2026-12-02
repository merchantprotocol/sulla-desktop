<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<template>
  <section
    ref="stage"
    class="teams-graph"
    :class="{ dragging }"
    aria-label="Team organization graph"
    tabindex="0"
    @wheel.prevent="onWheel"
    @pointerdown="startPan"
    @pointermove="movePan"
    @pointerup="endPan"
    @pointercancel="endPan"
    @lostpointercapture="endPan"
    @keydown.self="onStageKey"
  >
    <svg class="canvas" role="group" aria-label="Agents and team memberships">
      <defs>
        <marker :id="`${uid}-arrow`" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path class="arrow" d="M0 0L8 4L0 8Z" />
        </marker>
        <marker :id="`${uid}-problem`" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path class="arrow problem" d="M0 0L8 4L0 8Z" />
        </marker>
        <marker :id="`${uid}-active`" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
          <path class="arrow active" d="M0 0L8 4L0 8Z" />
        </marker>
        <clipPath :id="`${uid}-name`"><rect x="12" width="200" height="39" /></clipPath>
        <clipPath :id="`${uid}-model`"><rect x="18" y="42" width="132" height="17" /></clipPath>
      </defs>
      <g :transform="`translate(${viewport.x} ${viewport.y}) scale(${viewport.scale})`">
        <g aria-hidden="true">
          <path
            v-for="edge in layout.edges"
            :key="edge.key"
            class="edge"
            :class="{ problem: edge.problem, active: highlight.edges.has(edge.key), dim: isHighlighting && !highlight.edges.has(edge.key) }"
            :d="edge.path"
            :marker-end="`url(#${uid}-${edge.problem ? 'problem' : highlight.edges.has(edge.key) ? 'active' : 'arrow'})`"
          />
        </g>
        <g
          v-for="node in layout.nodes"
          :key="node.id"
          class="node"
          :class="{ lead: node.lead, off: !node.enabled, selected: selectedId === node.id, dim: isHighlighting && !highlight.nodes.has(node.id) }"
          :transform="`translate(${node.x} ${node.y})`"
          tabindex="0"
          role="button"
          :aria-pressed="selectedId === node.id"
          :aria-label="[node.name, node.missing ? 'missing' : node.enabled ? 'on' : 'off', node.modelLabel || (node.missing ? 'missing agent' : 'Default'), layout.modelAvailabilityText(node)].filter(Boolean).join(', ')"
          @pointerenter="hoveredId = node.id"
          @pointerleave="hoveredId = null"
          @focus="focusedId = node.id; reveal(node)"
          @blur="focusedId = null"
          @click="emit('select', node.id)"
          @keydown.enter.prevent="emit('select', node.id)"
          @keydown.space.prevent="emit('select', node.id)"
        >
          <title>{{ node.name }} ({{ node.id }}) · {{ node.modelLabel || (node.missing ? 'Missing agent' : 'Default') }}{{ layout.modelAvailabilityText(node) ? ` · ${layout.modelAvailabilityText(node)}` : '' }}</title>
          <rect class="card" :width="NODE_WIDTH" :height="NODE_HEIGHT" rx="10" />
          <g :clip-path="`url(#${uid}-name)`">
            <text class="name" x="12" y="22">{{ node.name }}</text>
            <text v-if="node.id !== node.name" class="slug" x="12" y="36">{{ node.id }}</text>
          </g>
          <rect
            class="model-chip"
            :class="{ placeholder: !node.modelLabel, waiting: !node.modelPending && node.modelAvailability === 'waiting', unavailable: !node.modelPending && node.modelAvailability === 'unavailable', pending: node.modelPending }"
            x="12" y="42" width="144" height="17" rx="8"
          />
          <g :clip-path="`url(#${uid}-model)`">
            <title>{{ node.modelLabel || node.modelChipLabel || (node.missing ? 'Missing agent' : 'Default model') }}{{ layout.modelAvailabilityText(node) ? ` · ${layout.modelAvailabilityText(node)}` : '' }}</title>
            <text
              class="model-label"
              :class="{ waiting: !node.modelPending && node.modelAvailability === 'waiting', unavailable: !node.modelPending && node.modelAvailability === 'unavailable' }"
              x="18" y="54"
            >{{ layout.modelChipText(node) }}</text>
          </g>
          <text class="status" x="212" y="54" text-anchor="end">{{ node.missing ? '● Missing' : node.enabled ? '● On' : '● Off' }}</text>
        </g>
      </g>
    </svg>
    <p v-if="!layout.nodes.length" class="empty">{{ agents.length || memberships.length ? 'No matching agents.' : 'No agents to show.' }}</p>
    <div class="zoom" role="group" aria-label="Graph zoom">
      <button type="button" aria-label="Zoom in" @click="zoomBy(1.25)">+</button>
      <button type="button" aria-label="Zoom out" @click="zoomBy(0.8)">−</button>
      <button type="button" class="fit" aria-label="Fit graph to view" @click="resetView(false)">Fit</button>
      <span>{{ Math.round(viewport.scale * 100) }}%</span>
    </div>
    <div class="legend" aria-label="Graph legend">
      <span><i /> can hand work to</span>
      <span><i class="problem" /> into an off or missing agent</span>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, useId, watch } from 'vue';

import { NODE_HEIGHT, NODE_WIDTH, TeamsGraphLayout } from './TeamsGraphLayout';
import type { GraphNode, TeamsGraphAgent, TeamsGraphFocusRequest, TeamsGraphMembership } from './TeamsGraphLayout';
import { TeamsGraphViewport } from './TeamsGraphViewport';

const props = defineProps<{
  agents: readonly TeamsGraphAgent[];
  memberships: readonly TeamsGraphMembership[];
  visibleIds?: readonly string[];
  selectedId?: string | null;
  focusRequest?: TeamsGraphFocusRequest | null;
}>();
const emit = defineEmits<{ select: [id: string] }>();

const uid = `teams-graph-${ useId() }`;
const stage = ref<HTMLElement | null>(null);
const viewport = shallowRef(new TeamsGraphViewport());
const hoveredId = ref<string | null>(null);
const focusedId = ref<string | null>(null);
const dragging = ref(false);
const layout = computed(() => new TeamsGraphLayout(props.agents, props.memberships, props.visibleIds));
const highlight = computed(() => layout.value.neighborhood(hoveredId.value ?? focusedId.value ?? props.selectedId ?? null));
const isHighlighting = computed(() => highlight.value.nodes.size > 0);

let observer: ResizeObserver | undefined;
let drag: { id: number; x: number; y: number } | undefined;
let hasView = false;
let lastSize = { width: 0, height: 0 };

function stageSize() {
  return { width: stage.value?.clientWidth ?? 0, height: stage.value?.clientHeight ?? 0 };
}

function resetView(initial: boolean) {
  const size = stageSize();
  const first = layout.value.nodes[0];
  if (!size.width || !size.height || !first) return;
  const initialPoint = initial ? { x: first.x + NODE_WIDTH / 2, y: first.y } : undefined;
  viewport.value = viewport.value.fit(layout.value, size, initialPoint);
  hasView = true;
}

function focusRequestedNode() {
  const request = props.focusRequest;
  const node = request && layout.value.byId.get(request.id);
  const size = stageSize();
  if (!node || !size.width || !size.height) return;
  viewport.value = viewport.value.center(
    { x: node.x + NODE_WIDTH / 2, y: node.y + NODE_HEIGHT / 2 }, size, Math.max(0.85, viewport.value.scale),
  );
  hasView = true;
}

function reveal(node: GraphNode) {
  const view = viewport.value;
  const { width, height } = stageSize();
  const x = view.x + node.x * view.scale;
  const y = view.y + node.y * view.scale;
  if (x < 0 || y < 44 || x + NODE_WIDTH * view.scale > width || y + NODE_HEIGHT * view.scale > height - 44) {
    viewport.value = view.center({ x: node.x + NODE_WIDTH / 2, y: node.y + NODE_HEIGHT / 2 }, { width, height });
  }
}

function zoomBy(factor: number) {
  const { width, height } = stageSize();
  viewport.value = viewport.value.zoomAt(factor, { x: width / 2, y: height / 2 });
}

function onWheel(event: WheelEvent) {
  const bounds = stage.value?.getBoundingClientRect();
  if (!bounds) return;
  const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? bounds.height : 1;
  const delta = Math.max(-250, Math.min(250, event.deltaY * unit));
  viewport.value = viewport.value.zoomAt(Math.exp(-delta * 0.002), {
    x: event.clientX - bounds.left - (stage.value?.clientLeft ?? 0),
    y: event.clientY - bounds.top - (stage.value?.clientTop ?? 0),
  });
}

function startPan(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0 || (event.target instanceof Element && event.target.closest('.node, .zoom'))) return;
  drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  stage.value?.setPointerCapture(event.pointerId);
  dragging.value = true;
}

function movePan(event: PointerEvent) {
  if (!drag || drag.id !== event.pointerId) return;
  viewport.value = viewport.value.pan(event.clientX - drag.x, event.clientY - drag.y);
  drag.x = event.clientX;
  drag.y = event.clientY;
}

function endPan(event: PointerEvent) {
  if (drag?.id !== event.pointerId) return;
  drag = undefined;
  dragging.value = false;
}

function onStageKey(event: KeyboardEvent) {
  switch (event.key) {
  case 'ArrowLeft': viewport.value = viewport.value.pan(40, 0); break;
  case 'ArrowRight': viewport.value = viewport.value.pan(-40, 0); break;
  case 'ArrowUp': viewport.value = viewport.value.pan(0, 40); break;
  case 'ArrowDown': viewport.value = viewport.value.pan(0, -40); break;
  case '+':
  case '=': zoomBy(1.25); break;
  case '-': zoomBy(0.8); break;
  case 'Home': resetView(false); break;
  default: return;
  }
  event.preventDefault();
}

watch(layout, () => {
  hoveredId.value = null;
  if (focusedId.value && !layout.value.byId.has(focusedId.value)) focusedId.value = null;
  resetView(true);
}, { flush: 'post' });
watch(() => [props.focusRequest?.id, props.focusRequest?.token], focusRequestedNode, { flush: 'post' });

onMounted(() => {
  resetView(true);
  focusRequestedNode();
  lastSize = stageSize();
  observer = new ResizeObserver(() => {
    const size = stageSize();
    if (!size.width || !size.height) return;
    if (!hasView) {
      resetView(true);
      focusRequestedNode();
    } else if (lastSize.width && lastSize.height) {
      viewport.value = viewport.value.pan((size.width - lastSize.width) / 2, (size.height - lastSize.height) / 2);
    }
    lastSize = size;
  });
  if (stage.value) observer.observe(stage.value);
});
onUnmounted(() => observer?.disconnect());
</script>

<style scoped>
.teams-graph {
  position: relative;
  width: 100%;
  min-width: 0;
  height: clamp(340px, calc(100vh - 300px), 760px);
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
  background-color: color-mix(in srgb, var(--bg-page) 96%, var(--text-primary));
  background-image: radial-gradient(var(--border-strong) 1px, transparent 1px);
  background-size: 20px 20px;
  cursor: grab;
  touch-action: none;
}
.teams-graph.dragging { cursor: grabbing; }
.canvas { display: block; width: 100%; height: 100%; user-select: none; }
.node { cursor: pointer; }
.card { fill: var(--bg-elevated); stroke: var(--border-subtle); }
.lead .card { stroke: var(--border-strong); }
.off .card { fill: var(--bg-surface-alt); stroke: var(--status-error); stroke-dasharray: 5 4; }
.node:hover .card, .node:focus-visible .card, .selected .card { stroke: var(--accent); stroke-width: 2; }
.name { fill: var(--text-primary); font-size: 13px; font-weight: 600; }
.slug { fill: var(--text-muted); font: 10px monospace; }
.model-chip { fill: var(--bg-hover); stroke: var(--border-subtle); }
.model-chip.placeholder { stroke-dasharray: 2 2; }
.model-chip.waiting { fill: var(--status-warning-soft); stroke: var(--border-warning); }
.model-chip.unavailable { fill: color-mix(in srgb, var(--status-error) 8%, transparent); stroke: var(--status-error); }
.model-chip.pending { stroke: var(--border-warning); stroke-dasharray: 3 2; }
.model-label { fill: var(--text-secondary); font-size: 10.5px; }
.model-label.waiting { fill: var(--text-muted); }
.model-label.unavailable { fill: var(--status-error); }
.status { fill: var(--status-success); font-size: 11px; }
.off .status { fill: var(--status-error); }
.edge { fill: none; stroke: var(--text-muted); stroke-width: 1.25; opacity: .65; }
.edge.active { stroke: var(--accent); stroke-width: 2; opacity: 1; }
.edge.problem { stroke: var(--status-error); stroke-dasharray: 5 4; opacity: .9; }
.edge.dim { opacity: .12; }
.node.dim { opacity: .3; }
.arrow { fill: var(--text-muted); }
.arrow.active { fill: var(--accent); }
.arrow.problem { fill: var(--status-error); }
.zoom, .legend {
  position: absolute;
  display: flex;
  align-items: center;
  border: 1px solid var(--border-subtle);
  border-radius: 9px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
}
.zoom { top: 12px; right: 12px; gap: 2px; padding: 3px; cursor: default; }
.zoom button { min-width: 28px; height: 28px; padding: 0; border: 0; border-radius: 6px; background: none; color: inherit; cursor: pointer; }
.zoom button:hover { background: var(--bg-hover); }
.zoom .fit { padding: 0 8px; }
.zoom span { min-width: 38px; text-align: center; font-variant-numeric: tabular-nums; }
.legend { bottom: 10px; left: 10px; right: 10px; width: fit-content; max-width: calc(100% - 20px); box-sizing: border-box; flex-wrap: wrap; gap: 4px 12px; padding: 6px 8px; pointer-events: none; }
.legend span { display: inline-flex; align-items: center; gap: 5px; }
.legend i { width: 18px; border-top: 2px solid var(--text-muted); }
.legend i.problem { border-top: 2px dashed var(--status-error); }
.empty { position: absolute; top: 50%; left: 0; right: 0; margin: 0; text-align: center; color: var(--text-secondary); pointer-events: none; }
</style>
