// SPDX-License-Identifier: GPL-2.0-or-later

import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import type { AgentDefinitionResponse } from '@pkg/main/agentsIpc';
import type { TeamDirectoryEntry } from '@pkg/shared/teamDirectory';

import { AgentModelConfiguration } from '../AgentModelConfiguration';
import { choiceLabel, modelName, providerName, resolveChoice, shortModelName } from '@pkg/components/settings/sections/modelRouting/routingLogic';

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
  private readonly readRouting: () => Promise<ModelRoutingState | null>;
  private readonly readDefinitions: () => Promise<AgentDefinitionResponse[]>;

  constructor(
    readAgents: TeamsPageDirectory['readAgents'],
    readRouting: TeamsPageDirectory['readRouting'],
    readDefinitions: TeamsPageDirectory['readDefinitions'],
  ) {
    this.readAgents = readAgents;
    this.readRouting = readRouting;
    this.readDefinitions = readDefinitions;
  }

  async read(): Promise<TeamsPageSnapshot> {
    const [entries, definitions, routing] = await Promise.all([
      this.readAgents({ teams: true, strict: true }),
      this.readDefinitions().catch(() => []),
      this.readRouting().catch(() => null),
    ]);
    const definitionsBySlug = new Map(definitions.map(definition => [definition.slug, definition]));
    const models = (routing?.providers ?? []).filter(provider => provider.connected).flatMap(provider =>
      provider.models.map(model => ({
        id: `${provider.id}/${model.id}`,
        label: `${provider.name} · ${model.label || model.id}`,
        model: model.id,
        provider: provider.id,
      })),
    );
    const agents = entries.map(entry => {
      const { modelSummary: { status } } = entry;
      const definition = definitionsBySlug.get(entry.slug);
      const fallbackChoice = definition?.modelChoice ?? { mode: 'list' as const };
      const choice = definition && routing
        ? new AgentModelConfiguration(definition.id, definition.slug, routing, definition.modelChoice).choice(fallbackChoice)
        : fallbackChoice;
      const resolved = routing ? resolveChoice(routing, choice) : undefined;
      const provider = resolved?.provider;
      const model = resolved?.model;
      const modelId = provider && model ? `${provider}/${model}` : null;
      const modelLabel = model && provider && routing
        ? `${model} through ${providerName(routing, provider)}`
        : definition
          ? `${choiceLabel(choice, routing)} · ${resolved?.text ?? 'model routing unavailable'}`
          : 'Agent model settings unavailable';
      const modelChipLabel = model && provider && routing
        ? shortModelName(modelName(routing, provider, model))
        : definition ? choiceLabel(choice, routing) : 'Unavailable';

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
        modelChipLabel,
        modelStatus: status,
      };
    });

    return { agents, modelsByAgent: Object.fromEntries(agents.map(agent => [agent.slug, models])) };
  }
}
