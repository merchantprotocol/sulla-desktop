// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentModelChoice, ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { CLASS_LABELS } from '@pkg/components/settings/sections/modelRouting/routingLogic';

export interface AgentModelSelectionOwner {
  id: string;
  slug: string;
  modelChoice?: AgentModelChoice | null;
}

export interface EffectiveAgentModelSelectionResult {
  choice: AgentModelChoice;
  groupKey: string;
  groupLabel: string;
  displayLabel: string;
  searchText: string;
}

/** Resolves the model setting shown by the editor and directory from its saved authorities. */
export class EffectiveAgentModelSelection {
  constructor(private readonly state: ModelRoutingState | null) {}

  resolve(agent: AgentModelSelectionOwner): EffectiveAgentModelSelectionResult {
    const binding = this.state?.workerBindings?.[agent.slug];
    const candidate = binding?.agentId === agent.id && !binding.pendingPublication ? binding.candidates[0] : undefined;
    const choice: AgentModelChoice = candidate
      ? { mode: 'pin', provider: candidate.provider, model: candidate.model, ...(candidate.effort ? { effort: candidate.effort } : {}) }
      : agent.modelChoice ?? { mode: 'list' };

    if (choice.mode === 'pin') {
      const providerName = this.state?.providers.find(provider => provider.id === choice.provider)?.name ?? choice.provider;
      const modelName = this.state?.providers.find(provider => provider.id === choice.provider)?.models.find(model => model.id === choice.model)?.label ?? choice.model;
      const displayLabel = `${ providerName } · ${ modelName }${ choice.effort ? ` · ${ choice.effort }` : '' }`;
      return {
        choice,
        groupKey: `provider:${ choice.provider }`,
        groupLabel: providerName,
        displayLabel,
        searchText: [choice.provider, providerName, choice.model, modelName, choice.effort].filter(Boolean).join(' '),
      };
    }

    if (choice.mode === 'class') {
      const classLabel = CLASS_LABELS[choice.class];
      const displayLabel = `Class: ${ classLabel }`;
      return { choice, groupKey: `class:${ choice.class }`, groupLabel: displayLabel, displayLabel, searchText: `${ choice.class } ${ classLabel } ${ displayLabel }` };
    }

    return { choice, groupKey: 'shared', groupLabel: 'Shared defaults', displayLabel: 'Agents list', searchText: 'shared defaults agents list' };
  }
}
