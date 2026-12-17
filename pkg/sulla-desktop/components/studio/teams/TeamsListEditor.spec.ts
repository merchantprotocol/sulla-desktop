// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { AgentDefinitionResponse } from '@pkg/main/agentsIpc';

import { TeamsEditOverlay } from './TeamsEditOverlay';
import { TeamsEditSession } from './TeamsEditSession';
import { TeamsGraphLayout } from './TeamsGraphLayout';
import { TeamsListEditor } from './TeamsListEditor';
import { TeamsPageDirectory } from './TeamsPageDirectory';
import { TeamsPageIndex } from './TeamsPageIndex';

describe('Teams list edit availability', () => {
  it('allows a Files-backed lead to edit and explains when every listed lead is non-editable', () => {
    // risk: silently hiding required team-edit eligibility and leaving the user unable to diagnose it
    const teams = [
      { leadSlug: 'files-lead', memberSlugs: ['member'] },
      { leadSlug: 'built-in-lead', memberSlugs: ['member'] },
    ];
    const editor = new TeamsListEditor([
      { slug: 'files-lead', name: 'Files Lead', enabled: true, editVersionId: 'version-1' },
      { slug: 'built-in-lead', name: 'Built-in Lead', enabled: true },
    ], {});

    const filesBacked = editor.editAvailability(teams[0]);
    const builtIn = editor.editAvailability(teams[1]);

    expect(filesBacked.canEdit).toBe(true);
    expect(filesBacked.reason).toBeNull();
    expect(builtIn.canEdit).toBe(false);
    expect(builtIn.reason).toBeTruthy();
    expect(editor.editUnavailableReason([teams[1]])).toBe(builtIn.reason);
    expect(editor.editUnavailableReason([teams[0]])).toBeUndefined();
    expect(editor.editUnavailableReason(teams)).toBeUndefined();

    const filesWildcardTeams = [teams[1], { leadSlug: 'files-open', memberSlugs: ['*'] }];
    const filesWildcardEditor = new TeamsListEditor([
      { slug: 'built-in-lead', name: 'Built-in Lead', enabled: true },
      { slug: 'files-open', name: 'Files-backed open lead', enabled: true, editVersionId: 'version-open' },
    ], {});
    expect(filesWildcardEditor.editUnavailableReason(filesWildcardTeams)).toBe(builtIn.reason);
  });
});

describe('Teams model availability projection', () => {
  it('preserves ready, waiting, and unavailable pins for graph nodes and list rows', () => {
    // risk: routing safety — a cooling or disconnected pin must not look like a runnable model.
    const availability = ['ready', 'waiting', 'unavailable'] as const;
    const index = new TeamsPageIndex(availability.map(modelAvailability => ({
      slug: modelAvailability,
      name: modelAvailability,
      enabled: true,
      canCall: [],
      modelId: `provider/${modelAvailability}`,
      modelLabel: `Model ${modelAvailability}`,
      modelChipLabel: modelAvailability,
      modelAvailability,
    })));
    const graph = new TeamsGraphLayout(index.graphAgents, index.memberships);

    expect(index.agents.map(agent => [agent.slug, agent.modelAvailability])).toEqual(availability.map(status => [status, status]));
    expect(availability.map(status => graph.byId.get(status)?.modelAvailability)).toEqual(availability);
  });

  it('shows a staged model chip and pending state, then restores live model data after discard', () => {
    // risk: draft integrity — never display the old pin as the staged choice or present an unpublished model as live.
    const snapshot = {
      agents: [{
        slug: 'worker', name: 'Worker', enabled: true, canCall: [], editVersionId: 'published-v1',
        modelId: 'claude-code/old', modelLabel: 'Old Model through Claude Code', modelChipLabel: 'Old Model',
        modelStatus: 'ready' as const, modelAvailability: 'ready' as const,
      }],
      modelsByAgent: { worker: [{ id: 'new-choice', label: 'Claude Code · claude-opus-5-5', provider: 'claude-code', model: 'claude-opus-5-5' }] },
    };
    const session = new TeamsEditSession({
      write: async () => ({ status: 'draft', fileId: 'draft-file', versionId: 'draft-v1' }),
      request: async () => ({ decisionId: 'decision-1', status: 'pending' }),
    }, () => 'edit-key');
    const overlay = new TeamsEditOverlay(session);

    expect(overlay.stage(snapshot, { kind: 'model', agentSlug: 'worker', modelId: 'new-choice' })).toBe(true);
    const [stagedAgent] = overlay.preview(snapshot);
    const stagedIndex = new TeamsPageIndex([stagedAgent]);
    const stagedGraph = new TeamsGraphLayout(stagedIndex.graphAgents, stagedIndex.memberships);

    expect(stagedIndex.agents[0]).toMatchObject({
      modelId: 'new-choice', modelLabel: 'claude-opus-5-5 through Claude Code', modelChipLabel: 'Opus 5.5',
      modelAvailability: undefined, modelPending: true,
    });
    expect(stagedGraph.byId.get('worker')).toMatchObject({ modelChipLabel: 'Opus 5.5', modelPending: true });

    expect(session.discard()).toBe(true);
    const [discardedAgent] = overlay.preview(snapshot);
    const discardedIndex = new TeamsPageIndex([discardedAgent]);

    expect(discardedIndex.agents[0]).toMatchObject({
      modelId: 'claude-code/old', modelLabel: 'Old Model through Claude Code', modelChipLabel: 'Old Model',
      modelAvailability: 'ready',
    });
    expect(discardedIndex.agents[0].modelPending).toBeUndefined();
  });
});

describe('Teams page directory', () => {
  it('keeps strict agent reads and degrades model-picker data when routing is unavailable', async () => {
    // risk: data accuracy — a picker outage must not hide the strict directory or invent a runnable pin.
    const requests: { teams: true; strict: true }[] = [];
    const rows = [{
      id: 'configured-id', slug: 'configured', name: 'Configured', enabled: true, canCall: ['gone'],
      costTier: null, whenToCall: 'Delegate model checks', type: null,
      modelSummary: { status: 'ready' as const, provider: null, model: null },
    }];
    const definitions = async (): Promise<AgentDefinitionResponse[]> => [{
      id: 'configured-id', slug: 'configured', name: 'Configured', description: '', provider: null, model: null,
      modelSlot: null, modelChoice: { mode: 'pin', provider: 'connected-provider', model: 'model-id' }, prompt: '',
      sourceKind: 'local', marketplaceVersion: null, status: 'published', enabled: true, runLocation: 'vm',
      whenToCall: 'Delegate model checks', whenNotToCall: '', send: '', returns: '', costTier: null, canCall: [],
      isBuiltin: false, frontDoor: null, agentAwareness: false, allowedTools: [], skillRefs: [], routineRefs: [],
      updatedAt: '2026-12-02T00:00:00.000Z', type: null,
    }];
    const availableRouting = async (): Promise<ModelRoutingState> => ({
      providers: [{
        id: 'connected-provider', name: 'Connected', connected: true, local: false, subscription: false,
        status: 'ready', coolingUntil: null, lastError: null, models: [{ id: 'model-id', label: 'Model' }],
      }],
      agentsList: [], subconsciousList: [],
      classes: { frontier: [], standard: [], fast: [], coding: [], subconscious: [], local: [] },
      followProviderOrder: { frontier: false, standard: false, fast: false, coding: false, subconscious: false, local: false },
      neverUse: [],
    });
    const reader = new TeamsPageDirectory(options => {
      requests.push(options);
      return Promise.resolve(rows);
    }, availableRouting, definitions);
    const snapshot = await reader.read();

    expect(requests).toEqual([{ teams: true, strict: true }]);
    expect(snapshot.agents[0]).toMatchObject({
      slug: 'configured', modelId: 'connected-provider/model-id', modelLabel: 'model-id through Connected',
      modelChipLabel: 'Model', modelAvailability: 'ready', canCall: ['gone'],
    });
    expect(snapshot.modelsByAgent.configured).toEqual([{
      id: 'connected-provider/model-id', label: 'Connected · Model', model: 'model-id', provider: 'connected-provider',
    }]);

    const degradedRequests: { teams: true; strict: true }[] = [];
    const degraded = await new TeamsPageDirectory(options => {
      degradedRequests.push(options);
      return Promise.resolve(rows);
    }, async () => { throw new Error('picker unavailable'); }, definitions).read();

    expect(degradedRequests).toEqual([{ teams: true, strict: true }]);
    expect(degraded.agents).toHaveLength(1);
    expect(degraded.agents[0]).toMatchObject({
      modelId: null, modelChipLabel: 'connected-provider · model-id', modelAvailability: 'unavailable',
      canCall: ['gone'],
    });
    expect(degraded.agents[0].modelLabel).toContain('model-id');
    expect(degraded.modelsByAgent.configured).toEqual([]);
    await expect(new TeamsPageDirectory(
      async () => { throw new Error('directory down'); }, availableRouting, definitions,
    ).read()).rejects.toThrow('directory down');
  });
});
