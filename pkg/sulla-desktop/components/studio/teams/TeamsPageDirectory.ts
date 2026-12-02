// SPDX-License-Identifier: GPL-2.0-or-later

import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { TeamDirectoryEntry } from '@pkg/shared/teamDirectory';

import type { TeamsListModel } from './TeamsListEditor';
import type { TeamsPageAgent } from './TeamsPageIndex';

export interface TeamsPageSnapshot {
  agents: TeamsPageAgent[];
  modelsByAgent: Readonly<Record<string, readonly TeamsListModel[]>>;
}

export interface TeamsDirectoryReader {
  read(): Promise<TeamsPageSnapshot>;
}

export class TeamsPageDirectory implements TeamsDirectoryReader {
  private readonly readAgents: (options: { teams: true; strict: true }) => Promise<TeamDirectoryEntry[]>;
  private readonly readRouting: () => Promise<Pick<ModelRoutingState, 'providers'> | null>;

  constructor(readAgents: TeamsPageDirectory['readAgents'], readRouting: TeamsPageDirectory['readRouting']) {
    this.readAgents = readAgents;
    this.readRouting = readRouting;
  }

  async read(): Promise<TeamsPageSnapshot> {
    const [entries, routing] = await Promise.all([this.readAgents({ teams: true, strict: true }), this.readRouting().catch(() => null)]);
    const models = (routing?.providers ?? []).filter(provider => provider.connected).flatMap(provider =>
      provider.models.map(model => ({
        id: `${provider.id}/${model.id}`,
        label: `${provider.name} · ${model.label || model.id}`,
        model: model.id,
        provider: provider.id,
      })),
    );
    const agents = entries.map(entry => {
      const { modelSummary: { status, provider, model } } = entry;
      const modelId = provider && model ? `${provider}/${model}` : null;
      const modelLabel = model
        ? (provider ? `${provider} · ${model}` : model)
        : status === 'ready' ? null : status === 'deferred' ? 'Routing deferred' : status === 'waiting' ? 'Waiting for model' : 'Model blocked';

      return {
        slug: entry.slug,
        editVersionId: entry.editVersionId,
        name: entry.name,
        enabled: entry.enabled,
        canCall: entry.canCall,
        whenToCall: entry.whenToCall,
        costTier: entry.costTier,
        isCodex: /codex/i.test(entry.type ?? '') || /codex/i.test(provider ?? '') || /codex/i.test(entry.slug),
        modelId,
        modelLabel,
        modelStatus: status,
      };
    });

    return { agents, modelsByAgent: Object.fromEntries(agents.map(agent => [agent.slug, models])) };
  }
}
