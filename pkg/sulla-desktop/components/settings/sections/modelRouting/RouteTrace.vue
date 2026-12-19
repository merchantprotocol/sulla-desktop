<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2025-2026 Merchant Protocol LLC.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<script setup lang="ts">
/** How a request is routed: the rule, plus a live trace computed from the role lanes and provider status. */
import { computed, ref } from 'vue';

import { effortLabel } from './laneLogic';
import RoutingIcon from './RoutingIcon.vue';
import {
  CLASS_LABELS, fallbackChain, findProvider, formatClock, modelName, orderedClassModels, providerLetter, providerName, traceClass, type ClassStep,
} from './routingLogic';
import type { ClassModel, ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';

type TraceRole = 'standard' | 'subconscious';

const props = defineProps<{ state: ModelRoutingState; now: number }>();
const role = ref<TraceRole>('standard');

const WHO: Record<TraceRole, [string, string]> = {
  standard:     ['Code Reviewer', 'reviewing a pull request'],
  subconscious: ['Memory curator', 'organizing this conversation'],
};
const roleName = computed(() => CLASS_LABELS[role.value]);
const otherRole = computed<TraceRole>(() => role.value === 'standard' ? 'subconscious' : 'standard');
const trace = computed(() => traceClass(props.state, role.value, props.now));
const fallbackText = computed(() => fallbackChain(role.value).slice(1).map(c => CLASS_LABELS[c]).join(' → '));
/** Changes whenever the walk changes, so the steps replay their entrance. */
const signature = computed(() => `${ role.value }|${ trace.value.via ?? '' }|${ trace.value.empty.join(',') }|${ trace.value.steps.map(s => `${ s.modelClass ?? '' }:${ s.kind }:${ s.model.provider }/${ s.model.model }`).join(',') }|${ trace.value.next ? `${ trace.value.next.provider }/${ trace.value.next.model }` : '' }`);

function name(id: string) { return providerName(props.state, id); }
function title(m: ClassModel) { return modelName(props.state, m.provider, m.model); }
function stepClass(s: ClassStep) { return s.kind === 'use' ? 'use' : `pass ${ s.kind === 'cool' ? 'cool' : s.kind === 'err' ? 'err' : 'off' }`; }
function stepRoleLabel(s: ClassStep) { return CLASS_LABELS[s.modelClass ?? role.value]; }
function stepDetail(s: ClassStep) {
  const base = `${ name(s.model.provider) } · ${ stepRoleLabel(s) }`;
  if (s.kind === 'use') return `${ base } · ${ s.model.model }${ s.model.effort ? ` · ${ effortLabel(s.model.effort) }` : '' }`;
  return `${ base } · ${ s.why }`;
}
function until(provider: string) { return formatClock(findProvider(props.state, provider)?.coolingUntil); }
const both = computed(() => !!trace.value.chosen && orderedClassModels(props.state, otherRole.value).some(m => m.provider === trace.value.chosen!.provider));
const startEmpty = computed(() => trace.value.empty.includes(role.value));
const fallbackNotice = computed(() => {
  if (!trace.value.via) return '';
  const target = CLASS_LABELS[trace.value.via];
  return startEmpty.value
    ? `${ roleName.value } is empty, so Sulla falls back to ${ target }.`
    : `Nothing in ${ roleName.value } can run, so Sulla falls back to ${ target }.`;
});
function showFallbackDivider(index: number): boolean {
  if (!trace.value.via || startEmpty.value) return false;
  const cur = trace.value.steps[index]?.modelClass;
  const prev = index > 0 ? trace.value.steps[index - 1]?.modelClass : undefined;
  return cur === trace.value.via && prev !== trace.value.via && index > 0;
}
</script>

<template>
  <section
    class="card mr-card"
    aria-label="How a request is routed"
  >
    <div class="card-h">
      <div>
        <h2>How a request is routed</h2>
        <p>Live, from your role lists and the status of each provider right now.</p>
      </div>
    </div>
    <div class="mr-route">
      <p class="mr-rule">
        A request walks its role top to bottom: <b>Standard</b> for default agents (falls back to <b>Frontier</b>),
        <b>Subconscious</b> for memory and background tasks (falls back to <b>Fast → Standard → Frontier</b>). Sulla skips models
        whose provider is disconnected, cooling down, erroring, unlisted, or on your never-use list, and <b>uses the first
        ready model</b>. If that provider hits a usage limit, it cools down across roles and Sulla moves to the next provider.
        Once the limit resets, it starts from the top again.
      </p>
      <div class="mr-ask">
        <div
          class="seg mr-seg"
          role="tablist"
          aria-label="Example to trace"
        >
          <button
            type="button"
            role="tab"
            :aria-selected="role === 'standard'"
            :class="{ on: role === 'standard' }"
            @click="role = 'standard'"
          >
            Standard
          </button>
          <button
            type="button"
            role="tab"
            :aria-selected="role === 'subconscious'"
            :class="{ on: role === 'subconscious' }"
            @click="role = 'subconscious'"
          >
            Subconscious
          </button>
        </div>
        <span class="mr-who-line"><b>{{ WHO[role][0] }}</b> is {{ WHO[role][1] }} and walks the <b>{{ roleName }}</b> role</span>
      </div>
      <ol
        :key="signature"
        class="mr-path"
        aria-live="polite"
      >
        <li
          v-if="startEmpty"
          class="mr-step empty"
        >
          <div class="mr-sbox">
            <RoutingIcon name="info" />
            <span>
              <b>{{ roleName }} is empty</b>
              <small v-if="trace.via">Falls back to {{ CLASS_LABELS[trace.via] }}</small>
              <small v-else>No fallback role ({{ fallbackText }}) has a runnable model</small>
            </span>
          </div>
        </li>
        <template
          v-for="(s, n) in trace.steps"
          :key="`${ s.modelClass ?? role }:${ n }:${ s.model.provider }/${ s.model.model }`"
        >
          <li
            v-if="showFallbackDivider(n)"
            class="mr-step empty"
            :style="{ animationDelay: `${ n * 50 }ms` }"
          >
            <div class="mr-sbox">
              <RoutingIcon name="info" />
              <span>
                <b>Falls back to {{ CLASS_LABELS[trace.via!] }}</b>
                <small>No model in {{ roleName }} can run right now</small>
              </span>
            </div>
          </li>
          <li
            class="mr-step"
            :class="stepClass(s)"
            :style="{ animationDelay: `${ (n + (startEmpty ? 1 : 0)) * 50 }ms` }"
          >
            <div class="mr-sbox">
              <span
                class="mr-logo"
                aria-hidden="true"
              >{{ providerLetter(state, s.model.provider) }}</span>
              <span>
                <b>{{ title(s.model) }}</b>
                <small>{{ stepDetail(s) }}</small>
              </span>
              <RoutingIcon
                v-if="s.kind === 'use'"
                name="check"
                class="mr-ok-i"
              />
            </div>
          </li>
        </template>
        <li
          v-if="trace.chosen && trace.next"
          class="mr-step next"
          :style="{ animationDelay: `${ (trace.steps.length + (startEmpty ? 1 : 0)) * 50 }ms` }"
        >
          <div class="mr-sbox">
            <span
              class="mr-logo"
              aria-hidden="true"
            >{{ providerLetter(state, trace.next.provider) }}</span>
            <span>
              <b>Then {{ title(trace.next) }}</b>
              <small>{{ name(trace.next.provider) }} · if {{ name(trace.chosen.provider) }} hits a limit</small>
            </span>
          </div>
        </li>
        <li
          v-if="!trace.chosen && trace.waits.length"
          class="mr-step wait"
          :style="{ animationDelay: `${ (trace.steps.length + (startEmpty ? 1 : 0)) * 50 }ms` }"
        >
          <div class="mr-sbox">
            <RoutingIcon name="clock" /><span><b>Waits</b><small>Retries {{ name(trace.waits[0].provider) }} at {{ until(trace.waits[0].provider) }}</small></span>
          </div>
        </li>
      </ol>
      <div class="mr-after">
        <template v-if="trace.chosen && trace.waits.length">
          <RoutingIcon name="clock" />
          <span>
            <template v-if="fallbackNotice">{{ fallbackNotice }} </template>Uses {{ title(trace.chosen) }} until {{ name(trace.waits[0].provider) }}’s limit resets at {{ until(trace.waits[0].provider) }}, then starts from the top of {{ CLASS_LABELS[trace.via ?? role] }} again.
          </span>
        </template>
        <template v-else-if="trace.chosen">
          <RoutingIcon name="check" />
          <span>
            <template v-if="fallbackNotice">{{ fallbackNotice }} </template>{{ trace.steps.length > 1 ? 'Entries above it are passed over only while they can’t run.' : `The top of ${ CLASS_LABELS[trace.via ?? role] } is ready.` }}
            On a usage limit, {{ name(trace.chosen.provider) }} cools down{{ both ? ' across roles' : '' }} and Sulla moves to the next provider.
          </span>
        </template>
        <template v-else-if="trace.waits.length">
          <RoutingIcon name="info" />
          <span>
            <template v-if="fallbackNotice">{{ fallbackNotice }} </template>Every model in {{ CLASS_LABELS[trace.via ?? role] }} is cooling down right now. Add another provider so this doesn’t wait.
          </span>
        </template>
        <template v-else>
          <RoutingIcon name="info" />
          <span>Nothing in {{ roleName }} or its fallback roles ({{ fallbackText }}) can run. Add a provider, allow a blocked model, or connect a provider in Integrations.</span>
        </template>
      </div>
    </div>
  </section>
</template>
