// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { AgentModelChoice, ModelRoutingState, RoutingProviderInfo } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { AgentDefinitionResponse } from '@pkg/main/agentsIpc';
import type { TeamDirectoryEntry } from '@pkg/shared/teamDirectory';
import { resolveChoice } from '@pkg/components/settings/sections/modelRouting/routingLogic';
import { TeamsPageDirectory, type TeamsDirectoryAgent } from '@pkg/components/studio/teams/TeamsPageDirectory';

const BUILDER_ID = 'builder-definition';
const BUILDER_SLUG = 'builder';
const EMPTY_CLASSES: ModelRoutingState['classes'] = { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] };
const FUTURE = new Date(Date.now() + 60_000).toISOString();

class TeamsPageDirectoryHarness {
  constructor(
    private readonly state: ModelRoutingState | null,
    private readonly definitions: AgentDefinitionResponse[],
    private readonly entry: TeamDirectoryEntry = TeamsPageDirectoryHarness.directoryEntry(),
    private readonly routingUnavailable = false,
    private readonly definitionsUnavailable = false,
  ) {}

  async agent(): Promise<TeamsDirectoryAgent> {
    const directory = new TeamsPageDirectory(
      async () => [this.entry],
      async () => {
        if (this.routingUnavailable) throw new Error('routing unavailable');
        return this.state;
      },
      async () => {
        if (this.definitionsUnavailable) throw new Error('definitions unavailable');
        return this.definitions;
      },
    );

    return (await directory.read()).agents[0]!;
  }

  static definition(modelChoice: AgentModelChoice, id = BUILDER_ID): AgentDefinitionResponse {
    return { id, slug: BUILDER_SLUG, modelChoice } as AgentDefinitionResponse;
  }

  static directoryEntry(): TeamDirectoryEntry {
    return {
      id: 'runtime-builder',
      slug: BUILDER_SLUG,
      name: 'Builder',
      enabled: true,
      canCall: [],
      costTier: 'medium',
      whenToCall: 'Write and review code',
      type: 'codex',
      // Intentionally stale runtime summary: Teams must use the same resolver as the editor.
      modelSummary: { status: 'ready', provider: 'claude-code', model: 'claude-opus-5-5' },
    };
  }
}

function routingState(overrides: Partial<ModelRoutingState> = {}): ModelRoutingState {
  return {
    providers: [],
    agentsList: [],
    subconsciousList: [],
    classes: EMPTY_CLASSES,
    followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, subconscious: false, local: false },
    neverUse: [],
    ...overrides,
  };
}

function provider(
  id: string,
  name: string,
  status: RoutingProviderInfo['status'] = 'ready',
  connected = true,
  modelId = 'selected-model',
): RoutingProviderInfo {
  return {
    id,
    name,
    connected,
    local: false,
    subscription: false,
    status,
    coolingUntil: status === 'cooling' ? FUTURE : null,
    lastError: status === 'error' ? 'Provider error' : null,
    models: [{ id: modelId, label: 'Selected Model' }],
  };
}

describe('TeamsPageDirectory model parity with the Agents editor', () => {
  it('resolves a Standard choice through the editor resolver, including the empty-class fallback', async () => {
    // risk: data accuracy — a class choice must report the model actually selected by shared routing.
    const state = routingState({
      providers: [provider('anthropic', 'Anthropic', 'ready', true, 'claude-sonnet-5-5')],
      classes: { ...EMPTY_CLASSES, frontier: [{ provider: 'anthropic', model: 'claude-sonnet-5-5' }] },
    });
    const agent = await new TeamsPageDirectoryHarness(state, [TeamsPageDirectoryHarness.definition({ mode: 'class', class: 'standard' })]).agent();

    expect(agent.modelId).toBe('anthropic/claude-sonnet-5-5');
    expect(agent.modelLabel).toBe('claude-sonnet-5-5 through Anthropic');
    expect(agent.modelChipLabel).not.toContain('Anthropic');
    expect(agent.modelAvailability).toBe('ready');
  });

  // Story: Teams directory resolves default-role agents through the Standard role (skipping unavailable entries)
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/SUBCONSCIOUS-MODEL-ROLE-BRIEF.md (AC-5, AC-6)
  // Catches: stale Agents-list routing or reporting disconnected/empty Standard candidates as runnable
  it('skips unavailable Standard candidates, uses the next runnable model, and marks an empty Standard role unavailable', async () => {
    // risk: availability — unavailable routes must not be reported as the effective agent model.
    const state = routingState({
      providers: [provider('first', 'First Provider', 'disconnected', false), provider('second', 'Second Provider', 'ready', true, 'second-model')],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'first', model: 'selected-model' }, { provider: 'second', model: 'second-model' }] },
    });
    const selected = await new TeamsPageDirectoryHarness(state, [TeamsPageDirectoryHarness.definition({ mode: 'list' })]).agent();
    expect(selected.modelId).toBe('second/second-model');
    expect(selected.modelAvailability).toBe('ready');

    const waitingState = routingState({
      providers: [provider('first', 'First Provider', 'cooling')],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'first', model: 'selected-model' }] },
    });
    const waiting = await new TeamsPageDirectoryHarness(waitingState, [TeamsPageDirectoryHarness.definition({ mode: 'list' })]).agent();
    expect(waiting.modelId).toBeNull();
    expect(waiting.modelAvailability).toBe('waiting');
    expect(waiting.modelStatus).toBe('waiting');

    const skippedState = routingState({
      providers: [provider('first', 'First Provider', 'disconnected', false)],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'first', model: 'selected-model' }] },
    });
    const unavailable = await new TeamsPageDirectoryHarness(skippedState, [TeamsPageDirectoryHarness.definition({ mode: 'list' })]).agent();
    expect(unavailable.modelId).toBeNull();
    expect(unavailable.modelAvailability).toBe('unavailable');
    expect(unavailable.modelLabel).toContain('no model in Standard can run');
  });

  it.each([
    { case: 'healthy', connected: true, status: 'ready' as const, expected: 'ready' as const },
    { case: 'disconnected', connected: false, status: 'disconnected' as const, expected: 'unavailable' as const },
    { case: 'cooling', connected: true, status: 'cooling' as const, expected: 'waiting' as const },
  ])('keeps a $case pinned identity and never falls back', async ({ connected, status, expected }) => {
    // risk: data accuracy and availability — a pin stays the selected identity but is never substituted or marked runnable while unavailable.
    const state = routingState({
      providers: [provider('codex', 'Codex', status, connected, 'pinned-model'), provider('anthropic', 'Anthropic', 'ready', true, 'fallback-model')],
      agentsList: [{ provider: 'anthropic', class: 'standard', enabled: true }],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'anthropic', model: 'fallback-model' }] },
    });
    const choice = { mode: 'pin' as const, provider: 'codex', model: 'pinned-model' };
    const resolution = resolveChoice(state, choice);
    const agent = await new TeamsPageDirectoryHarness(state, [TeamsPageDirectoryHarness.definition(choice)]).agent();

    expect(resolution).toMatchObject({ model: 'pinned-model', provider: 'codex', availability: expected });
    expect(agent.modelId).toBe('codex/pinned-model');
    expect(agent.modelLabel).toBe('pinned-model through Codex');
    expect(agent.modelAvailability).toBe(expected);
    expect(agent.modelStatus).toBe(expected === 'unavailable' ? 'blocked' : expected);
    if (status === 'cooling') expect(resolution.availability).toBe('waiting');
    if (!connected) expect(resolution.availability).toBe('unavailable');
    if (status === 'ready') expect(resolution).toMatchObject({ model: 'pinned-model', availability: 'ready' });
  });

  it('uses the editor’s exact worker binding over the persisted class choice', async () => {
    // risk: data accuracy — binding identity and persisted Agent configuration must not be confused.
    const state = routingState({
      providers: [provider('codex', 'Codex', 'ready', true, 'gpt-6.2-sol'), provider('anthropic', 'Anthropic', 'ready', true, 'claude-sonnet-5-5')],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'anthropic', model: 'claude-sonnet-5-5' }] },
      workerBindings: {
        [BUILDER_SLUG]: { agentId: BUILDER_ID, revision: 4, editToken: 'fixture', candidates: [{ provider: 'codex', model: 'gpt-6.2-sol' }] },
      },
    });
    const agent = await new TeamsPageDirectoryHarness(state, [TeamsPageDirectoryHarness.definition({ mode: 'class', class: 'standard' })]).agent();

    expect(agent.modelId).toBe('codex/gpt-6.2-sol');
    expect(agent.modelAvailability).toBe('ready');
  });

  it('keeps a pinned identity unavailable when its provider is missing from routing state', async () => {
    // risk: availability — a remembered pin without a current provider must not appear runnable.
    const agent = await new TeamsPageDirectoryHarness(
      routingState(),
      [TeamsPageDirectoryHarness.definition({ mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol' })],
    ).agent();

    expect(agent.modelId).toBe('codex/gpt-6.2-sol');
    expect(agent.modelAvailability).toBe('unavailable');
    expect(agent.modelStatus).toBe('blocked');
  });

  it('ignores a worker binding owned by a different definition and keeps the saved choice', async () => {
    // risk: tenant/identity isolation — a reused slug cannot inherit another definition’s route.
    const state = routingState({
      providers: [provider('codex', 'Codex', 'ready', true, 'gpt-6.2-sol'), provider('anthropic', 'Anthropic', 'ready', true, 'claude-sonnet-5-5')],
      classes: { ...EMPTY_CLASSES, standard: [{ provider: 'anthropic', model: 'claude-sonnet-5-5' }] },
      workerBindings: {
        [BUILDER_SLUG]: { agentId: 'previous-builder-definition', revision: 4, candidates: [{ provider: 'codex', model: 'gpt-6.2-sol' }] },
      },
    });
    const agent = await new TeamsPageDirectoryHarness(state, [TeamsPageDirectoryHarness.definition({ mode: 'class', class: 'standard' })]).agent();

    expect(agent.modelId).toBe('anthropic/claude-sonnet-5-5');
    expect(agent.modelAvailability).toBe('ready');
  });

  it('does not use a runtime summary as a default when the definition is missing or unreadable', async () => {
    // risk: data accuracy — unavailable settings must not masquerade as a configured default model.
    const state = routingState({ providers: [provider('claude-code', 'Claude Code', 'ready', true, 'claude-opus-5-5')] });
    const missing = await new TeamsPageDirectoryHarness(state, []).agent();
    const unreadable = await new TeamsPageDirectoryHarness(state, [], undefined, false, true).agent();

    for (const agent of [missing, unreadable]) {
      expect(agent.modelId).toBeNull();
      expect(agent.modelLabel).toBe('Agent model settings unavailable');
      expect(agent.modelChipLabel).toBe('Unavailable');
      expect(agent.modelAvailability).toBe('unavailable');
    }
  });

  it('marks a missing routing state unavailable without relabeling the saved class as Default', async () => {
    // risk: availability — routing outages must not make an unresolved choice look runnable or unset.
    const agent = await new TeamsPageDirectoryHarness(null, [TeamsPageDirectoryHarness.definition({ mode: 'class', class: 'standard' })], undefined, true).agent();

    expect(agent.modelId).toBeNull();
    expect(agent.modelLabel).toBe('Class: Standard · model routing unavailable');
    expect(agent.modelChipLabel).toBe('Class: Standard');
    expect(agent.modelAvailability).toBe('unavailable');
    expect(agent.modelStatus).toBe('blocked');
  });
});
