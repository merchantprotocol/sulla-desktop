// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
/// <reference path="../../../../typings/shims-vue.d.ts" />

// Unit and break-it tests for the simplified AI Models Preferences UI, Subconscious
// role ledger (including Antigravity), collapsed Advanced disclosure, RouteTrace
// parity, Agent picker support, and null-safe legacy-fixture resilience.

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

const f = vi.hoisted(() => ({
  invoke:   vi.fn(),
  settings: new Map<string, unknown>(),
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         f.invoke,
    on:             vi.fn(),
    send:           vi.fn(),
    removeListener: vi.fn(),
  },
}));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(key: string, fallback: unknown) => (f.settings.has(key) ? structuredClone(f.settings.get(key)) : fallback)),
    set: vi.fn(async(key: string, value: unknown) => { f.settings.set(key, structuredClone(value)) }),
  },
}));

import { MODEL_DEFAULTS_IPC } from '@pkg/agent/languagemodels/modelDefaultsTypes';
import { MODEL_ROUTING_IPC, type ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import ModelsSection from '@pkg/components/settings/sections/ModelsSection.vue';
import RoleLedger from '@pkg/components/settings/sections/modelRouting/RoleLedger.vue';
import RouteTrace from '@pkg/components/settings/sections/modelRouting/RouteTrace.vue';
import { addableProviders, usedBy, visibleRoles } from '@pkg/components/settings/sections/modelRouting/laneLogic';
import { LedgerDrafts } from '@pkg/components/settings/sections/modelRouting/ledgerDraft';
import {
  classOptions, defaultResolution, modelsForProvider, orderedClassModels, providerOrder, resolveChoice, traceClass,
} from '@pkg/components/settings/sections/modelRouting/routingLogic';
import AgentModelControls from '@pkg/components/studio/AgentModelControls.vue';

function buildState(overrides: Partial<ModelRoutingState> = {}): ModelRoutingState {
  const empty = { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] };
  return {
    agentsList:          [{ provider: 'claude-code', class: 'standard', enabled: true }, { provider: 'codex', class: 'standard', enabled: true }],
    subconsciousList:    [],
    classes:             {
      ...empty,
      frontier:     [{ provider: 'claude-code', model: 'claude-opus-5-5', chosen: true }],
      standard:     [{ provider: 'claude-code', model: 'claude-sonnet-5-5', chosen: true }, { provider: 'codex', model: 'gpt-6-sol', chosen: true }],
      fast:         [{ provider: 'codex', model: 'gpt-6-luna', chosen: true }],
      coding:       [{ provider: 'codex', model: 'gpt-6-sol', chosen: true }],
      subconscious: [],
    },
    followProviderOrder: { frontier: true, standard: false, fast: true, coding: true, subconscious: false, local: true },
    neverUse:            [],
    providers:           [
      {
        id: 'claude-code', name: 'Claude Code', connected: true, local: false, subscription: true,
        status: 'ready', coolingUntil: null, lastError: null,
        models: [
          { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
          { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
        ],
      },
      {
        id: 'codex', name: 'OpenAI Codex', connected: true, local: false, subscription: true,
        status: 'ready', coolingUntil: null, lastError: null,
        models: [
          { id: 'gpt-6-sol', label: 'GPT-6 Sol', efforts: [{ id: 'low' }, { id: 'high' }] },
          { id: 'gpt-6-luna', label: 'GPT-6 Luna', efforts: [{ id: 'low' }, { id: 'high' }] },
        ],
      },
      {
        id: 'antigravity', name: 'Google Antigravity', connected: true, accessMethod: 'subscription-cli',
        accessLabel: 'Subscription · CLI', local: false, subscription: true,
        status: 'ready', coolingUntil: null, lastError: null,
        models: [
          { id: 'antigravity', label: 'Auto (Antigravity default)' },
          { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: [{ id: 'medium' }, { id: 'high' }] },
        ],
      },
    ],
    recommended: { agentsList: [], subconsciousList: [], classes: empty, followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true }, neverUse: [] },
    catalog:     { checkedAt: null, added: [], removed: [], moved: [] },
    classUsers:  {},
    ...overrides,
  };
}

beforeEach(() => {
  f.invoke.mockReset();
  f.settings.clear();
  LedgerDrafts.shared.clear();
});
afterEach(() => {
  document.body.innerHTML = '';
  LedgerDrafts.shared.clear();
});

describe('AC-1 & AC-2: Subconscious role in Models for each role and Antigravity eligibility', () => {
  // Story: Jonathon sees Subconscious after Coding (before Local) with all four built-in consumers visible and Default for agents on Standard
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-1)
  // Catches: wrong role ordering, truncating Subconscious Used by at 2 labels, or missing Default for agents on Standard
  it('places Subconscious after Coding before Local and displays all 4 built-in Subconscious labels without truncation', () => {
    const state = buildState();
    expect(visibleRoles(state)).toEqual(['frontier', 'standard', 'fast', 'coding', 'subconscious']);

    const withLocal = buildState({
      providers: [
        ...state.providers,
        { id: 'ollama', name: 'Ollama', connected: true, local: true, subscription: false, status: 'ready', coolingUntil: null, lastError: null, models: [{ id: 'qwen3', label: 'Qwen3' }] },
      ],
    });
    expect(visibleRoles(withLocal)).toEqual(['frontier', 'standard', 'fast', 'coding', 'subconscious', 'local']);

    const wrapper = mount(RoleLedger, { props: { state, now: Date.now() }, attachTo: document.body });
    const roleHeaders = wrapper.findAll('.ld-role');
    expect(roleHeaders.map(row => row.get('b').text())).toEqual(['Frontier', 'Standard', 'Fast', 'Coding', 'Subconscious']);

    const standardHeader = roleHeaders.find(row => row.get('b').text() === 'Standard')!;
    expect(standardHeader.text()).toContain('Used by Default for agents');

    const subHeader = roleHeaders.find(row => row.get('b').text() === 'Subconscious')!;
    expect(subHeader.text()).toContain('Used by Memory curators, Observers, Background watchers, The Brain');
    expect(subHeader.text()).not.toContain('+2');
    wrapper.unmount();
  });

  // Story: Jonathon can add Google Antigravity to Subconscious, pick a model and effort, and save or discard cleanly
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-1, AC-2)
  // Catches: Antigravity blocked from Subconscious, effort not persisting, or Discard failing to restore the saved Subconscious lane
  it('allows adding Google Antigravity to Subconscious with model and effort selection, supports Discard, and saves cleanly', async() => {
    const state = buildState();
    expect(addableProviders(state, 'subconscious', [])).toContain('antigravity');

    const wrapper = mount(RoleLedger, { props: { state, now: Date.now() }, attachTo: document.body });

    await wrapper.get('[aria-label="Add provider to Subconscious"]').trigger('click');
    const addAntigravity = wrapper.findAll('button').find(btn => btn.text() === 'Add Google Antigravity')!;
    await addAntigravity.trigger('click');
    await nextTick();

    // Open model menu on the newly added Antigravity line in Subconscious and pick Gemini 4 Neon.
    await wrapper.get('[aria-label^="Google Antigravity model for Subconscious:"]').trigger('click');
    await nextTick();
    const pickNeon = wrapper.findAll('.ld-menu button').find(btn => btn.text().includes('Gemini 4 Neon'))!;
    await pickNeon.trigger('click');
    await nextTick();

    // Select High effort.
    const highEffort = wrapper.get('[aria-label="Google Antigravity effort for Subconscious"]').findAll('button').find(btn => btn.text().includes('High'))!;
    await highEffort.trigger('click');
    await nextTick();

    // Verify Discard resets cleanly.
    const discardBtn = document.body.querySelector<HTMLButtonElement>('.ld-bar button:not(.ld-btn-pri)')!;
    expect(discardBtn).toBeTruthy();
    discardBtn.click();
    await nextTick();
    expect(wrapper.find('[aria-label^="Google Antigravity model for Subconscious:"]').exists()).toBe(false);

    // Add again, select Gemini 4 Neon + High effort, and Save.
    await wrapper.get('[aria-label="Add provider to Subconscious"]').trigger('click');
    await wrapper.findAll('button').find(btn => btn.text() === 'Add Google Antigravity')!.trigger('click');
    await wrapper.get('[aria-label^="Google Antigravity model for Subconscious:"]').trigger('click');
    await nextTick();
    await wrapper.findAll('.ld-menu button').find(btn => btn.text().includes('Gemini 4 Neon'))!.trigger('click');
    await nextTick();
    await wrapper.get('[aria-label="Google Antigravity effort for Subconscious"]').findAll('button').find(btn => btn.text().includes('High'))!.trigger('click');
    await nextTick();

    document.body.querySelector<HTMLButtonElement>('.ld-bar .ld-btn-pri')!.click();
    await nextTick();

    const emitted = wrapper.emitted('save')!;
    expect(emitted).toHaveLength(1);
    const [patch] = emitted[0] as [Pick<ModelRoutingState, 'classes' | 'followProviderOrder' | 'neverUse'>];
    expect(patch.classes.subconscious).toEqual([
      { provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', chosen: true },
    ]);
    expect(patch.followProviderOrder.subconscious).toBe(false);
    wrapper.unmount();
  });
});

describe('AC-3: Simplified AI Models page and collapsed Advanced disclosure', () => {
  // Story: Jonathon sees only Defaults and Models for each role on AI Models, with CLI versions, Request settings, and Route Trace tucked inside collapsed Advanced
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-3)
  // Catches: standalone Agents/Subconscious routing list cards reappearing or Advanced panels rendering expanded by default
  it('renders Defaults and RoleLedger without standalone routing list cards, and reveals CLI versions, Request settings, and RouteTrace only when Advanced is expanded', async() => {
    const state = buildState();
    const defaultsState = {
      defaults:    { chat: { kind: 'agent', agentId: 'sulla' }, heartbeat: { agentId: 'heartbeat', modelChoice: { mode: 'list' } } },
      recommended: { chat: { kind: 'agent', agentId: 'sulla' }, heartbeat: { agentId: 'heartbeat', modelChoice: { mode: 'list' } } },
      agents:      [
        { slug: 'sulla', name: 'Sulla', whenToCall: '', modelChoice: { mode: 'list' } },
        { slug: 'heartbeat', name: 'Heartbeat', whenToCall: '', modelChoice: { mode: 'list' } },
      ],
    };
    f.invoke.mockImplementation(async(channel: string) => {
      if (channel === MODEL_ROUTING_IPC.get) return structuredClone(state);
      if (channel === MODEL_ROUTING_IPC.cliCheck) return [];
      if (channel === MODEL_DEFAULTS_IPC.get) return structuredClone(defaultsState);
      return [];
    });

    const wrapper = mount(ModelsSection, { attachTo: document.body });
    await flushPromises();

    expect(wrapper.find('[aria-labelledby="mr-def-h"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Models for each role"]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('Agents routing list');
    expect(wrapper.text()).not.toContain('Subconscious routing list');

    // Advanced starts collapsed: CLI versions, Request settings, and Route Trace are hidden.
    const advButton = wrapper.findAll('button.more').find(btn => btn.text().includes('Advanced'))!;
    expect(advButton.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[aria-label="Provider CLI versions"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="Request settings"]').exists()).toBe(false);
    expect(wrapper.find('[aria-label="How a request is routed"]').exists()).toBe(false);

    // Expanding Advanced reveals all three sections.
    await advButton.trigger('click');
    await nextTick();
    expect(advButton.attributes('aria-expanded')).toBe('true');
    expect(wrapper.find('[aria-label="Provider CLI versions"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="Request settings"]').exists()).toBe(true);
    expect(wrapper.find('[aria-label="How a request is routed"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

describe('AC-6 & AC-7: Route Trace runtime parity, Agent pickers, and break-it resilience', () => {
  // Story: Route Trace mirrors runtime per-class fallback and never-use skipping for Standard and Subconscious roles
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-6, AC-7)
  // Catches: traceClass showing a never-use or disconnected candidate as chosen, missing the "On your never-use list" reason, or failing to fall back to Fast
  it('traces never-use skipping, unlisted models, and per-class fallback in traceClass and RouteTrace.vue', async() => {
    const state = buildState();
    state.classes.subconscious = [
      { provider: 'codex', model: 'gpt-6-sol' },
      { provider: 'antigravity', model: 'gemini-4-neon' },
    ];
    state.neverUse = [{ provider: 'codex', model: 'gpt-6-sol', effort: 'any' }];

    // Never-use #1 skips cleanly to #2.
    const skippedFirst = traceClass(state, 'subconscious');
    expect(skippedFirst.steps[0]).toMatchObject({ kind: 'off', why: 'On your never-use list', modelClass: 'subconscious' });
    expect(skippedFirst.chosen).toEqual({ provider: 'antigravity', model: 'gemini-4-neon' });
    expect(skippedFirst.via).toBeUndefined();

    // All candidates in Subconscious blocked by never-use -> falls back to Fast preserving earlier skipped step.
    const allBlocked = buildState({
      classes:  { ...state.classes, subconscious: [{ provider: 'codex', model: 'gpt-6-sol' }] },
      neverUse: [{ provider: 'codex', model: 'gpt-6-sol', effort: 'any' }],
    });
    const fellBack = traceClass(allBlocked, 'subconscious');
    expect(fellBack.via).toBe('fast');
    expect(fellBack.steps[0]).toMatchObject({ kind: 'off', why: 'On your never-use list', modelClass: 'subconscious' });
    expect(fellBack.chosen).toEqual({ provider: 'codex', model: 'gpt-6-luna', chosen: true });

    // Empty Subconscious and empty Fast -> falls back through Fast to Standard.
    const emptySubAndFast = buildState({
      classes: { ...state.classes, subconscious: [], fast: [] },
    });
    const deepFallback = traceClass(emptySubAndFast, 'subconscious');
    expect(deepFallback.empty).toEqual(['subconscious', 'fast']);
    expect(deepFallback.via).toBe('standard');
    expect(deepFallback.chosen).toEqual({ provider: 'claude-code', model: 'claude-sonnet-5-5', chosen: true });

    // RouteTrace.vue renders Standard & Subconscious tabs and displays Subconscious fallback trace.
    const wrapper = mount(RouteTrace, { props: { state: allBlocked, now: Date.now() } });
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs.map(t => t.text())).toEqual(['Standard', 'Subconscious']);
    expect(tabs[0].attributes('aria-selected')).toBe('true');

    await tabs[1].trigger('click');
    await nextTick();
    expect(tabs[1].attributes('aria-selected')).toBe('true');
    expect(wrapper.text()).toContain('On your never-use list');
    expect(wrapper.text()).toContain('Falls back to Fast');
    expect(wrapper.text()).toContain('GPT-6 Luna');
    wrapper.unmount();
  });

  // Story: Agent model pickers label default routing as Standard (default) and allow choosing Class: Subconscious
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-6)
  // Catches: stale Agents list copy or missing Subconscious option in AgentModelControls
  it('offers Standard (default) and Class: Subconscious in AgentModelControls', async() => {
    const state = buildState();
    const wrapper = mount(AgentModelControls, {
      props: { modelValue: { mode: 'list' }, baseChoice: { mode: 'list' }, fallbacks: [], state },
    });
    const select = wrapper.get('[aria-label="Model class"]');
    expect(select.find('option[value="list"]').text()).toBe('Standard (default)');
    expect(select.find('option[value="subconscious"]').text()).toBe('Class: Subconscious');

    await select.setValue('subconscious');
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([{ mode: 'class', class: 'subconscious' }]);
    wrapper.unmount();
  });

  // Story: Legacy routing fixtures missing classes.subconscious never crash renderer helpers, and editing Standard never silently reorders other followProviderOrder=true lanes
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-7)
  // Catches: TypeErrors on undefined classes.subconscious or unexpected cross-lane reordering when Standard order changes
  it('handles legacy fixtures lacking classes.subconscious safely and keeps followProviderOrder lanes stable when Standard is reordered', () => {
    const legacyFixture = buildState() as any;
    delete legacyFixture.classes.subconscious;
    delete legacyFixture.followProviderOrder.subconscious;
    delete legacyFixture.neverUse;

    expect(() => orderedClassModels(legacyFixture, 'subconscious')).not.toThrow();
    expect(orderedClassModels(legacyFixture, 'subconscious')).toEqual([]);
    expect(() => modelsForProvider(legacyFixture, legacyFixture.providers[0])).not.toThrow();
    expect(() => classOptions(legacyFixture, [], { provider: 'codex', class: 'subconscious', enabled: true })).not.toThrow();
    expect(() => traceClass(legacyFixture, 'subconscious')).not.toThrow();
    expect(traceClass(legacyFixture, 'subconscious').via).toBe('fast');
    expect(resolveChoice(legacyFixture, { mode: 'class', class: 'subconscious' }).availability).toBe('ready');
    expect(defaultResolution(legacyFixture, 'Sulla', { mode: 'list' }, false).uses).toBe('Standard (default)');
    expect(usedBy(legacyFixture, 'subconscious')).toEqual(['Memory curators', 'Observers', 'Background watchers', 'The Brain']);

    // Editing classes.standard order must NOT reorder followProviderOrder=true lanes (like frontier).
    const state = buildState();
    state.classes.frontier = [
      { provider: 'codex', model: 'gpt-6-sol' },
      { provider: 'claude-code', model: 'claude-opus-5-5' },
    ];
    state.followProviderOrder.frontier = true;
    const orderBefore = providerOrder(state);
    const frontierBefore = orderedClassModels(state, 'frontier');

    const afterEditingStandard = buildState({
      ...state,
      classes: {
        ...state.classes,
        standard: [
          { provider: 'codex', model: 'gpt-6-sol', chosen: true },
          { provider: 'claude-code', model: 'claude-sonnet-5-5', chosen: true },
        ],
      },
    });
    expect(providerOrder(afterEditingStandard)).toEqual(orderBefore);
    expect(orderedClassModels(afterEditingStandard, 'frontier')).toEqual(frontierBefore);
  });
});
