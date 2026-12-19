// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Unit and characterization tests for the Subconscious model role, legacy routing
// migration, per-class runtime fallback, and IPC/editor contracts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  store:    new Map<string, unknown>(),
  ready:    true,
  versions: {} as Record<string, string | Error>,
}));

vi.mock('electron', () => ({}));
vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get ready() { return f.ready },
    get: vi.fn(async(key: string, fallback: unknown) => (f.store.has(key) ? structuredClone(f.store.get(key)) : fallback)),
    set: vi.fn(async(key: string, value: unknown) => { f.store.set(key, structuredClone(value)) }),
  },
}));
vi.mock('../../../languagemodels/index', () => ({
  PROVIDER_FACTORIES: { 'claude-code': {}, codex: {}, antigravity: {}, grok: {}, ollama: {} },
}));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: async() => ({ required: false, installed: true }) }));
vi.mock('@pkg/backend/providerCliUpdates', () => ({
  getWorkerImageCliVersion: async(provider: string) => {
    const version = f.versions[provider];
    if (version instanceof Error) throw version;
    return version;
  },
}));

import { LegacyRoutingMigrator } from '../../../languagemodels/LegacyRoutingMigrator';
import { classFallbackChain, ModelRouter, recommendedState, type EditableState } from '../../../languagemodels/modelRouter';
import { MODEL_ROUTING_IPC, type EditableRoutingState } from '../../../languagemodels/modelRoutingTypes';
import { ModelCliQuotaGateService } from '../../../languagemodels/quota/ModelCliQuotaGateService';
import type { QuotaGateDecision } from '../../../languagemodels/quota/QuotaGateTypes';
import { validateAgentEditorCreateInput, validateAgentEditorPatch } from '../../../../main/agentEditorContract';
import { ModelRoutingIpcController } from '../../../../main/modelRoutingIpc';

const CATALOG: Record<string, { id: string; name: string; efforts?: { id: string }[] }[]> = {
  'claude-code': [{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }, { id: 'claude-haiku-5-5', name: 'Haiku 5.5' }],
  codex:         [{ id: 'gpt-6-sol', name: 'GPT-6 Sol', efforts: [{ id: 'low' }, { id: 'high' }] }, { id: 'gpt-6-luna', name: 'GPT-6 Luna' }],
  antigravity:   [{ id: 'antigravity', name: 'Auto (Antigravity default)' }, { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [{ id: 'medium' }, { id: 'high' }] }],
  grok:          [{ id: 'grok-4.6', name: 'Grok 4.6' }, { id: 'grok-4.1-fast', name: 'Grok 4.1 Fast' }],
  ollama:        [{ id: 'qwen3-coder', name: 'Qwen3 Coder' }],
};

function makeRouter(connected: string[] = ['claude-code', 'codex', 'antigravity', 'grok', 'ollama']): ModelRouter {
  return new ModelRouter(() => ({
    getAvailableProviders: async() => connected.map(id => ({ id, connected: true, accessMethod: 'subscription' })),
    getModelsForProvider:  async(id: string) => CATALOG[id] ?? [],
  }));
}

function emptyEditable(): EditableState {
  return {
    agentsList:          [],
    subconsciousList:    [],
    classes:             { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
    followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true },
    neverUse:            [],
  };
}

class FakeIpc {
  readonly handlers = new Map<string, (...args: any[]) => any>();
  handle(channel: string, fn: (...args: any[]) => any) { this.handlers.set(channel, fn) }
  on(_channel: string, _fn: (...args: any[]) => any) { return this }
  removeHandler(channel: string) { this.handlers.delete(channel) }
  invoke(channel: string, ...args: any[]) {
    const fn = this.handlers.get(channel);
    if (!fn) throw new Error(`missing handler ${ channel }`);
    return fn({}, ...args);
  }
}

beforeEach(() => {
  f.store.clear();
  f.ready = true;
  f.versions = {};
});
afterEach(() => { vi.restoreAllMocks() });

describe('AC-4: LegacyRoutingMigrator read-time migration and legacy settings', () => {
  // Story: Existing users upgrading to the Subconscious role keep their legacy subconscious and agent routing choices without losing rules, effort, or local models
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-4)
  // Catches: dropping legacy subconsciousList/agentsList entries, mutating saved objects by reference, duplicating providers, or re-sorting seeded lanes by provider order
  it('seeds absent classes.subconscious and empty classes.standard in raw provider-deduped order with deep clones and followProviderOrder=false', () => {
    const migrator = new LegacyRoutingMigrator();
    const fastGrok = { provider: 'grok', model: 'grok-4.1-fast', rule: { kind: 'contains' as const, text: 'fast' }, effort: 'low', chosen: true };
    const localOllama = { provider: 'ollama', model: 'qwen3-coder', chosen: true };
    const frontierClaude = { provider: 'claude-code', model: 'claude-opus-5-5', effort: 'high', chosen: true };
    const codingCodex = { provider: 'codex', model: 'gpt-6-sol', chosen: true };
    const saved: Partial<EditableRoutingState> = {
      agentsList: [
        { provider: 'codex', class: 'coding', enabled: true },
        { provider: 'claude-code', class: 'frontier', enabled: true },
        { provider: 'codex', class: 'frontier', enabled: true }, // duplicate provider must be deduped
        { provider: 'grok', class: 'fast', enabled: false }, // disabled row must be skipped
      ],
      subconsciousList: [
        { provider: 'ollama', class: 'local', enabled: true },
        { provider: 'grok', class: 'fast', enabled: true },
        { provider: 'grok', class: 'standard', enabled: true }, // duplicate provider must be deduped
        { provider: 'codex', class: 'coding', enabled: false }, // disabled row must be skipped
      ],
      classes: {
        frontier: [frontierClaude, { provider: 'codex', model: 'gpt-6-luna' }],
        standard: [],
        fast:     [fastGrok],
        coding:   [codingCodex],
        local:    [localOllama],
      } as any,
      followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, local: true } as any,
      workerBindings:      { builder: { agentId: 'b1', revision: 2, candidates: [{ provider: 'codex', model: 'gpt-6-sol' }] } },
      neverUse:            [],
    };
    const normalized: EditableRoutingState = {
      ...emptyEditable(),
      agentsList:          saved.agentsList!,
      subconsciousList:    saved.subconsciousList!,
      classes:             { ...emptyEditable().classes, ...(saved.classes as any), subconscious: [] },
      followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true },
      workerBindings:      saved.workerBindings,
    };

    const migrated = migrator.migrate(saved, normalized);

    expect(migrated.classes.subconscious).toEqual([localOllama, fastGrok]);
    expect(migrated.followProviderOrder.subconscious).toBe(false);
    expect(migrated.classes.standard).toEqual([codingCodex, frontierClaude]);
    expect(migrated.followProviderOrder.standard).toBe(false);
    // Cloned entries must not share references with saved lanes.
    expect(migrated.classes.subconscious[1]).not.toBe(fastGrok);
    expect(migrated.classes.subconscious[1].rule).not.toBe(fastGrok.rule);
    // Unrelated lanes, worker bindings, and legacy lists stay untouched.
    expect(migrated.classes.frontier).toEqual(normalized.classes.frontier);
    expect(migrated.classes.fast).toEqual([fastGrok]);
    expect(migrated.classes.coding).toEqual([codingCodex]);
    expect(migrated.classes.local).toEqual([localOllama]);
    expect(migrated.workerBindings).toEqual(saved.workerBindings);
    expect(migrated.agentsList).toEqual(saved.agentsList);
    expect(migrated.subconsciousList).toEqual(saved.subconsciousList);
  });

  // Story: A user who intentionally clears the Subconscious role keeps it empty so it falls back to Fast at runtime
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-4)
  // Catches: re-seeding an explicitly empty classes.subconscious: [] from legacy subconsciousList on reload
  it('never re-seeds an explicitly empty classes.subconscious array and preserves non-empty classes.standard', async() => {
    const legacyRows = [{ provider: 'grok', class: 'fast' as const, enabled: true }];
    f.store.set('modelRouting', {
      agentsList:          [{ provider: 'claude-code', class: 'frontier', enabled: true }],
      subconsciousList:    legacyRows,
      classes:             {
        frontier:     [{ provider: 'claude-code', model: 'claude-opus-5-5' }],
        standard:     [{ provider: 'codex', model: 'gpt-6-sol' }],
        fast:         [{ provider: 'grok', model: 'grok-4.1-fast' }],
        coding:       [],
        subconscious: [],
        local:        [],
      },
      followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: false, local: true },
      neverUse:            [],
    });

    const state = await makeRouter().getEditableState();
    expect(state.classes.subconscious).toEqual([]);
    expect(state.classes.standard).toEqual([{ provider: 'codex', model: 'gpt-6-sol' }]);
  });

  // Story: Upgrading a config where classes.standard is already configured does not overwrite it from legacy agentsList
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-4)
  // Catches: clobbering existing classes.standard entries when read-time migration seeds absent classes.subconscious
  it('leaves non-empty classes.standard untouched while still seeding absent classes.subconscious', async() => {
    f.store.set('modelRouting', {
      agentsList:       [{ provider: 'claude-code', class: 'frontier', enabled: true }],
      subconsciousList: [{ provider: 'grok', class: 'fast', enabled: true }],
      classes:          {
        frontier: [{ provider: 'claude-code', model: 'claude-opus-5-5' }],
        standard: [{ provider: 'codex', model: 'gpt-6-sol', chosen: true }],
        fast:     [{ provider: 'grok', model: 'grok-4.1-fast', chosen: true }],
        coding:   [],
        local:    [],
      },
      followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, local: true },
      neverUse:            [],
    });

    const state = await makeRouter().getEditableState();
    expect(state.classes.subconscious).toEqual([{ provider: 'grok', model: 'grok-4.1-fast', chosen: true }]);
    expect(state.classes.standard).toEqual([{ provider: 'codex', model: 'gpt-6-sol', chosen: true }]);
    expect(state.followProviderOrder.standard).toBe(true);
    expect(state.followProviderOrder.subconscious).toBe(false);
  });

  // Story: Pre-modelRouting installs migrate primary, secondary, and subconscious settings into Standard/Local and Subconscious without polluting Standard
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-4)
  // Catches: legacy subconsciousModel leaking into classes.standard instead of classes.subconscious
  it('migrates pre-modelRouting legacy settings into classes.standard/local and classes.subconscious without polluting standard', () => {
    const migrator = new LegacyRoutingMigrator();
    const migrated = migrator.migrateLegacySettings(
      {
        primary:           'claude-code',
        primaryModel:      'claude-sonnet-5-5',
        secondary:         'codex',
        secondaryModel:    'gpt-6-sol',
        subconscious:      'grok',
        subconsciousModel: 'grok-4.1-fast',
      },
      recommendedState([]),
      new Set(['ollama']),
    );

    expect(migrated.classes.standard).toEqual([
      { provider: 'claude-code', model: 'claude-sonnet-5-5' },
      { provider: 'codex', model: 'gpt-6-sol' },
    ]);
    expect(migrated.classes.subconscious).toEqual([
      { provider: 'grok', model: 'grok-4.1-fast' },
    ]);
    expect(migrated.followProviderOrder.standard).toBe(false);
    expect(migrated.followProviderOrder.subconscious).toBe(false);

    // Local secondary routes to classes.local, and empty subconscious provider inherits primary.
    const withLocal = migrator.migrateLegacySettings(
      {
        primary:           'claude-code',
        primaryModel:      'claude-sonnet-5-5',
        secondary:         'ollama',
        secondaryModel:    'qwen3-coder',
        subconscious:      '',
        subconsciousModel: 'claude-haiku-5-5',
      },
      recommendedState([]),
      new Set(['ollama']),
    );
    expect(withLocal.classes.standard).toEqual([{ provider: 'claude-code', model: 'claude-sonnet-5-5' }]);
    expect(withLocal.classes.local).toEqual([{ provider: 'ollama', model: 'qwen3-coder' }]);
    expect(withLocal.classes.subconscious).toEqual([{ provider: 'claude-code', model: 'claude-haiku-5-5' }]);

    // Legacy 'default' sentinel for subconscious falls back to primary, and 'default' model strings are ignored.
    const withDefaultSubconscious = migrator.migrateLegacySettings(
      {
        primary:           'anthropic',
        primaryModel:      'default',
        secondary:         '',
        secondaryModel:    '',
        subconscious:      'default',
        subconsciousModel: 'claude-haiku-5-5',
      },
      recommendedState([]),
      new Set(['ollama']),
    );
    expect(withDefaultSubconscious.subconsciousList).toEqual([{ provider: 'anthropic', class: 'subconscious', enabled: true }]);
    expect(withDefaultSubconscious.classes.subconscious).toEqual([{ provider: 'anthropic', model: 'claude-haiku-5-5' }]);
    expect(withDefaultSubconscious.classes.standard).toEqual([]);

    const withDefaultModel = migrator.migrateLegacySettings(
      {
        primary:           'anthropic',
        primaryModel:      'claude-sonnet-5-5',
        secondary:         '',
        secondaryModel:    '',
        subconscious:      'default',
        subconsciousModel: 'default',
      },
      recommendedState([]),
      new Set(['ollama']),
    );
    expect(withDefaultModel.subconsciousList).toEqual([{ provider: 'anthropic', class: 'subconscious', enabled: true }]);
    expect(withDefaultModel.classes.subconscious).toEqual([]);
    expect(withDefaultModel.classes.standard).toEqual([{ provider: 'anthropic', model: 'claude-sonnet-5-5' }]);
  });
});

describe('AC-5 & AC-7: Runtime routing, per-class fallback, never-use and quota exhaustion', () => {
  // Story: Default agents walk Standard -> Frontier and Subconscious tasks walk Subconscious -> Fast -> Standard -> Frontier
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-5)
  // Catches: wrong fallback chain order or Subconscious falling back to wrong role
  it('routes default agents via Standard -> Frontier and Subconscious via Subconscious -> Fast -> Standard -> Frontier', async() => {
    expect(classFallbackChain('standard')).toEqual(['standard', 'frontier']);
    expect(classFallbackChain('subconscious')).toEqual(['subconscious', 'fast', 'standard', 'frontier']);

    const state = emptyEditable();
    state.classes.frontier = [{ provider: 'claude-code', model: 'claude-opus-5-5' }];
    state.classes.standard = [{ provider: 'codex', model: 'gpt-6-sol' }];
    state.classes.fast = [{ provider: 'grok', model: 'grok-4.1-fast' }];
    state.classes.subconscious = [{ provider: 'antigravity', model: 'gemini-4-neon', effort: 'high' }];
    f.store.set('modelRouting', state);

    const router = makeRouter();
    await expect(router.resolve('agents')).resolves.toEqual([{ provider: 'codex', model: 'gpt-6-sol' }]);
    await expect(router.resolve('desktop')).resolves.toEqual([{ provider: 'codex', model: 'gpt-6-sol' }]);
    await expect(router.resolve('subconscious')).resolves.toEqual([{ provider: 'antigravity', model: 'gemini-4-neon', effort: 'high' }]);

    // Empty Subconscious falls back to Fast, then Standard, then Frontier.
    const emptySub = structuredClone(state);
    emptySub.classes.subconscious = [];
    await expect(router.resolve('subconscious', { mode: 'list' }, emptySub)).resolves.toEqual([{ provider: 'grok', model: 'grok-4.1-fast' }]);

    emptySub.classes.fast = [];
    await expect(router.resolve('subconscious', { mode: 'list' }, emptySub)).resolves.toEqual([{ provider: 'codex', model: 'gpt-6-sol' }]);

    emptySub.classes.standard = [];
    await expect(router.resolve('subconscious', { mode: 'list' }, emptySub)).resolves.toEqual([{ provider: 'claude-code', model: 'claude-opus-5-5' }]);
    await expect(router.resolve('agents', { mode: 'list' }, emptySub)).resolves.toEqual([{ provider: 'claude-code', model: 'claude-opus-5-5' }]);
  });

  // Story: When every model in Subconscious is disconnected or on the never-use list, background tasks fall back to Fast instead of throwing
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-5, AC-7)
  // Catches: throwing or returning empty when classes.subconscious is non-empty but has zero runnable candidates while Fast is healthy
  it('falls back to Fast when Subconscious only has disconnected providers or never-use pairs, and skips #1 never-use to #2 within the same role', async() => {
    const state = emptyEditable();
    state.classes.subconscious = [{ provider: 'grok', model: 'grok-4.1-fast' }];
    state.classes.fast = [{ provider: 'codex', model: 'gpt-6-luna' }];
    f.store.set('modelRouting', state);

    // Only disconnected provider in Subconscious -> falls back to Fast.
    await expect(makeRouter(['codex']).resolve('subconscious')).resolves.toEqual([{ provider: 'codex', model: 'gpt-6-luna' }]);

    // Only never-use blocked entry in Subconscious -> falls back to Fast.
    const blockedOnly = structuredClone(state);
    blockedOnly.neverUse = [{ provider: 'grok', model: 'grok-4.1-fast', effort: 'any' }];
    await expect(makeRouter(['grok', 'codex']).resolve('subconscious', { mode: 'list' }, blockedOnly))
      .resolves.toEqual([{ provider: 'codex', model: 'gpt-6-luna' }]);

    // #1 never-use blocked and #2 healthy inside Subconscious -> skips #1, picks #2 without falling back to Fast.
    const skipToSecond = structuredClone(blockedOnly);
    skipToSecond.classes.subconscious.push({ provider: 'antigravity', model: 'gemini-4-neon' });
    await expect(makeRouter(['grok', 'antigravity', 'codex']).resolve('subconscious', { mode: 'list' }, skipToSecond))
      .resolves.toEqual([{ provider: 'antigravity', model: 'gemini-4-neon' }]);
  });

  // Story: Quota exhaustion on Subconscious falls back to a healthy fallback role and throws quota-wait only when the whole chain is quota-blocked
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-5)
  // Catches: throwing a quota wait prematurely before trying Fast/Standard, or swallowing quota wait when every fallback class is exhausted
  it('falls back past quota-blocked Subconscious to a healthy Fast model, and throws quota-wait only after the fallback chain is exhausted', async() => {
    const state = emptyEditable();
    state.classes.subconscious = [{ provider: 'antigravity', model: 'gemini-4-neon' }];
    state.classes.fast = [{ provider: 'codex', model: 'gpt-6-luna' }];
    f.store.set('modelRouting', state);

    const quotaBlock = (providerId: string): Extract<QuotaGateDecision, { blocked: true }> => ({
      blocked: true,
      kind:    'quota',
      untilMs: Date.now() + 60_000,
      reason:  `waiting for ${ providerId } quota reset`,
      providerId,
    });

    const filterSpy = vi.spyOn(ModelCliQuotaGateService.prototype, 'filterCandidates').mockImplementation(async<T extends { provider: string }>(candidates: readonly T[]) => {
      const allowed = candidates.filter(c => c.provider !== 'antigravity');
      const blocked = candidates.filter(c => c.provider === 'antigravity').map(c => quotaBlock(c.provider));
      return { candidates: allowed, blocked };
    });

    const router = makeRouter(['antigravity', 'codex']);
    // Antigravity quota-blocked in Subconscious -> falls back to Codex in Fast.
    await expect(router.resolve('subconscious')).resolves.toEqual([{ provider: 'codex', model: 'gpt-6-luna' }]);

    // Now block every provider along the fallback chain -> throws quota-wait after chain exhaustion.
    filterSpy.mockImplementation(async<T extends { provider: string }>(candidates: readonly T[]) => ({
      candidates: [] as T[],
      blocked:    candidates.map(c => quotaBlock(c.provider)),
    }));
    await expect(router.resolve('subconscious')).rejects.toThrow(/quota reset/i);
  });
});

describe('AC-6: Agent editor contract and model-routing IPC accept Subconscious role', () => {
  // Story: Users can assign any agent to the Subconscious role via the Agent Editor contract
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-6)
  // Catches: Agent Editor validation rejecting { mode: 'class', class: 'subconscious' } on create or patch
  it('accepts subconscious modelChoice in agent editor create and patch validation', () => {
    const created = validateAgentEditorCreateInput({
      slug:        'memory-watcher',
      name:        'Memory Watcher',
      prompt:      'Watch memory.',
      modelChoice: { mode: 'class', class: 'subconscious' },
    });
    expect(created.modelChoice).toEqual({ mode: 'class', class: 'subconscious' });

    const patched = validateAgentEditorPatch({
      modelChoice: { mode: 'class', class: 'subconscious' },
    });
    expect(patched.patch.modelChoice).toEqual({ mode: 'class', class: 'subconscious' });
  });

  // Story: Preferences → AI Models saves, resets, and lists users of the Subconscious role through model-routing IPC while rejecting unknown classes
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-1, AC-2, AC-6)
  // Catches: IPC rejecting classes.subconscious, followProviderOrder.subconscious, neverUse, or reset({ section: 'classes', class: 'subconscious' })
  it('accepts subconscious patches, neverUse, resets, and classUsers through ModelRoutingIpcController and rejects unknown classes', async() => {
    const router = makeRouter(['antigravity', 'codex']);
    f.store.set('modelRouting', emptyEditable());
    const ipc = new FakeIpc();
    const broadcast = vi.fn();
    const controller = new ModelRoutingIpcController(ipc, {
      router,
      recommendedState:         () => recommendedState([]),
      listAgents:               async() => [
        { id: 'a1', slug: 'curator', name: 'Curator', enabled: true, model_choice: { mode: 'class', class: 'subconscious' } },
      ],
      onIntegrationValueChange: () => undefined,
      broadcast,
    });
    controller.register();

    const updated = await ipc.invoke(MODEL_ROUTING_IPC.set, {
      classes:             { ...emptyEditable().classes, subconscious: [{ provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', chosen: true }] },
      followProviderOrder: { ...emptyEditable().followProviderOrder, subconscious: false },
      neverUse:            [{ provider: 'codex', model: 'gpt-6-luna', effort: 'any' }],
    });
    expect(updated.classes.subconscious).toEqual([{ provider: 'antigravity', model: 'gemini-4-neon', effort: 'high', chosen: true }]);
    expect(updated.neverUse).toEqual([{ provider: 'codex', model: 'gpt-6-luna', effort: 'any' }]);
    expect(updated.classUsers?.subconscious).toEqual(['Curator']);

    const afterReset = await ipc.invoke(MODEL_ROUTING_IPC.reset, { section: 'classes', class: 'subconscious' });
    expect(afterReset.classes.subconscious).toEqual([]);
    expect(afterReset.followProviderOrder.subconscious).toBe(false);

    await expect(ipc.invoke(MODEL_ROUTING_IPC.set, { classes: { bogus: [] } })).rejects.toThrow(/Unknown model class/);
    await expect(ipc.invoke(MODEL_ROUTING_IPC.set, { classes: [] })).rejects.toThrow(/Invalid classes payload/);
    await expect(ipc.invoke(MODEL_ROUTING_IPC.set, { followProviderOrder: [] })).rejects.toThrow(/Invalid followProviderOrder payload/);
    await expect(ipc.invoke(MODEL_ROUTING_IPC.reset, { section: 'classes', class: 'bogus' })).rejects.toThrow(/Invalid model routing reset class/);
  });
});
