<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <aside
    v-if="props.root || controller.allActiveCount > 0"
    :ref="controller.host"
    class="worker-chart"
    :class="{ 'worker-chart--narrow': controller.isNarrow, 'worker-chart--rail': controller.isRail, 'worker-chart--hidden': controller.hidden }"
    aria-label="Worker chart"
  >
    <button
      v-if="controller.isNarrow"
      :ref="controller.railTrigger"
      class="worker-chart__rail-trigger"
      type="button"
      aria-label="Open worker chart"
      :aria-expanded="controller.overlayOpen"
      @click="controller.toggleOverlay()"
    >
      <span class="worker-chart__rail-dots" aria-hidden="true">
        <WorkerChartMarker
          v-for="row in controller.chart.rows"
          :key="row.key"
          class="worker-chart__rail-dot"
          :state="row.agent.state"
          :initials="row.agent.initials"
          :role="row.agent.role ?? (row.depth === 0 ? 'main' : 'wrk')"
          :pulse-sequence="controller.pulseSequence(row)"
          :style="{ top: `${row.y}px`, left: '7.5px' }"
        />
      </span>
    </button>

    <button
      v-if="controller.hasActiveElsewhere && controller.isNarrow"
      class="worker-chart__elsewhere-pill"
      :data-count="controller.allActiveCount"
      type="button"
      :aria-label="`${controller.allActiveCount} active elsewhere`"
      title="Show all active agents"
      @click="controller.showAllActive()"
    >
      <span class="worker-chart__elsewhere-count" aria-hidden="true">{{ controller.allActiveCount }}</span>
      <span class="worker-chart__elsewhere-label">{{ controller.allActiveCount }} active elsewhere</span>
    </button>

    <Teleport :disabled="!controller.isNarrow || !controller.overlayOpen" to="body">
      <section
        v-if="!controller.isNarrow || controller.overlayOpen"
        :ref="controller.chartSurface"
        class="worker-chart__surface"
        :class="{ 'worker-chart__surface--overlay': controller.isNarrow, 'worker-chart__surface--hidden': controller.hidden }"
        :style="controller.isNarrow ? controller.overlayPosition : undefined"
        :role="controller.isNarrow ? 'dialog' : undefined"
        :aria-modal="controller.isNarrow ? 'false' : undefined"
        :aria-label="controller.isNarrow ? 'Worker chart' : undefined"
        :tabindex="controller.isNarrow ? -1 : undefined"
        @click.self="controller.isNarrow && controller.closeChartOverlay(true)"
      >
        <div
          v-if="controller.hasScopeToggle"
          class="worker-chart__scope"
          role="group"
          aria-label="Agent activity scope"
        >
          <button
            class="worker-chart__scope-chat"
            type="button"
            :aria-pressed="!controller.showingAllActiveScope"
            @click="controller.showThisChat()"
          >This chat</button>
          <button
            class="worker-chart__scope-all"
            type="button"
            :aria-pressed="controller.showingAllActiveScope"
            @click="controller.showAllActive()"
          >All active ({{ controller.allActiveCount }})</button>
        </div>
        <button
          v-if="controller.hasActiveElsewhere && !controller.isNarrow"
          class="worker-chart__elsewhere-pill"
          :data-count="controller.allActiveCount"
          type="button"
          :aria-label="`${controller.allActiveCount} active elsewhere`"
          title="Show all active agents"
          @click="controller.showAllActive()"
        >
          <span class="worker-chart__elsewhere-count" aria-hidden="true">{{ controller.allActiveCount }}</span>
          <span class="worker-chart__elsewhere-label">{{ controller.allActiveCount }} active elsewhere</span>
        </button>
        <div
          :ref="controller.tree"
          class="worker-chart__tree"
          :class="{ 'worker-chart__tree--overlay': controller.isNarrow }"
          @scroll="controller.repositionPopover()"
        >
          <WorkerChartLinks :links="controller.links" :content-height="controller.chart.contentHeight" />
          <button
            v-if="controller.completedCount > 0"
            class="worker-chart__completed-toggle"
            :data-count="controller.completedCount"
            type="button"
            :style="{ top: `${controller.completedSectionTop}px` }"
            :aria-expanded="controller.completedIsExpanded"
            @click="controller.toggleCompleted()"
          >Completed ({{ controller.completedCount }})</button>
          <TransitionGroup
            name="worker-chart-row"
            tag="ul"
            class="worker-chart__rows"
            role="list"
            aria-label="Agents"
            :style="{ height: `${controller.chart.contentHeight}px` }"
            @before-enter="element => controller.beforeRowEnter(element)"
            @before-leave="element => controller.beforeRowLeave(element)"
          >
            <WorkerChartNode
              v-for="row in controller.chart.rows"
              :key="row.key"
              :row="row"
              :style="controller.rowStyle(row)"
              :popover-id="controller.popoverId"
              :selected="controller.selectedId === row.agent.id"
              :hovered="controller.hoveredKey === row.key"
              :pulse-sequence="controller.pulseSequence(row)"
              @activate="row => controller.activate(row)"
              @enter="row => controller.onNodeEnter(row)"
              @leave="row => controller.onNodeLeave(row)"
              @focus="row => controller.onNodeFocus(row)"
              @blur="event => controller.onNodeBlur(event)"
              @register-button="(key, element) => controller.registerButton(key, element)"
            />
          </TransitionGroup>
        </div>
      </section>
    </Teleport>

    <Teleport to="body">
      <WorkerChartPopover
        v-if="controller.isPopoverOpen"
        :id="controller.popoverId"
        :agent="controller.activePopoverAgent"
        :usage-thread-id="controller.activePopoverAgent?.usageThreadId"
        :selected="controller.selected"
        :ready="controller.ready"
        :page-hidden="controller.hidden"
        :style="controller.popoverPosition"
        :now="controller.currentNow"
        @enter="controller.cancelTooltipClose()"
        @leave="controller.scheduleTooltipClose()"
        @open="agentId => controller.openAgent(agentId)"
        @open-browser="identity => emit('open-browser', identity)"
        @register-element="element => controller.registerPopover(element)"
      />
    </Teleport>
  </aside>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, useId } from 'vue';

import './workerChart.css';
import WorkerChartLinks from './WorkerChartLinks.vue';
import WorkerChartMarker from './WorkerChartMarker.vue';
import WorkerChartNode from './WorkerChartNode.vue';
import WorkerChartPopover from './WorkerChartPopover.vue';
import { WorkerChartActivityBuckets, WorkerChartGeometry, WorkerChartLayout } from './workerChartModel';
import { WorkerChartController } from './WorkerChartController';
import { WorkerChartOverlayController } from './WorkerChartOverlayController';
import { WorkerChartTimeFormatter } from './WorkerChartTimeFormatter';
import type { WorkerChartAgent } from './workerChartModel';
import type { WorkerChartControllerSources, WorkerChartSnippetTick } from './WorkerChartController';

const props = defineProps<{
  /** Current chat's real agent tree, mapped by the caller from its live presenter. */
  root: WorkerChartAgent | null;
  /** Grouped live activity across every chat. */
  allActiveRoot?: WorkerChartAgent | null;
  /** Stable identity of the chat whose tree is shown in This chat scope. */
  threadId?: string;
  /** Key-deduplicated live/actionable count across Sulla. */
  allActiveCount?: number;
  /** Measured width of the chat column; below 900 px the chart becomes a compact rail. */
  chatColumnWidth: number;
  snippetTick?: WorkerChartSnippetTick | null;
  /** One sequence per worker, incremented once for each real action-count delta. */
  actionBlips?: ReadonlyMap<string, number>;
  /** Stable accessor for the thread's shared one-second activity clock. */
  now?: () => number;
}>();

const emit = defineEmits<{
  'open-agent': [payload: { agentId: string }];
  'open-browser': [identity: { jobId: string; taskIndex: number }];
}>();
const sources: WorkerChartControllerSources = {
  root: computed(() => props.root),
  threadId: computed(() => props.threadId),
  allActiveRoot: computed(() => props.allActiveRoot),
  allActiveCount: computed(() => props.allActiveCount),
  scopeInfoProvided: computed(() => props.allActiveCount !== undefined || props.allActiveRoot !== undefined),
  chatColumnWidth: computed(() => props.chatColumnWidth),
  snippetTick: computed(() => props.snippetTick),
  actionBlips: computed(() => props.actionBlips ?? new Map()),
  now: props.now ?? Date.now,
  instanceId: useId(),
  openAgent: payload => emit('open-agent', payload),
};
const interaction = new WorkerChartOverlayController(sources);
const controller = new WorkerChartController(
  sources,
  new WorkerChartLayout(),
  new WorkerChartGeometry(),
  new WorkerChartActivityBuckets(),
  new WorkerChartTimeFormatter(),
  interaction,
);

onMounted(() => controller.mount());
onBeforeUnmount(() => controller.unmount());
</script>
