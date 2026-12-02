// SPDX-License-Identifier: GPL-2.0-or-later

import type { ModelRoutingState } from '@pkg/agent/languagemodels/modelRoutingTypes';
import { modelName, providerName, shortModelName } from '@pkg/components/settings/sections/modelRouting/routingLogic';

import type { TeamsDraftChanges } from '../../../shared/teamsEdit';
import type { TeamsEditSession } from './TeamsEditSession';
import type { TeamsPageSnapshot } from './TeamsPageDirectory';
import type { TeamsEditIntent, TeamsPageAgent } from './TeamsPageIndex';
import type { TeamsListModel } from './TeamsListEditor';

export class TeamsEditOverlay {
  constructor(private readonly session: TeamsEditSession) {}

  stage(snapshot: TeamsPageSnapshot, intent: TeamsEditIntent): boolean {
    const slug = intent.kind === 'members' ? intent.leadSlug : intent.agentSlug;
    const agent = snapshot.agents.find(row => row.slug === slug);
    const version = agent?.editVersionId;
    if (!agent || !version) return false;
    let changes: TeamsDraftChanges;
    if (intent.kind === 'members') {
      const roster = intent.memberSlugs;
      const current = [...new Set(agent.canCall.filter(Boolean))];
      changes = { canCall: roster.length === current.length && roster.every((id, i) => id === current[i]) ? undefined : roster };
    } else if (intent.kind === 'enabled') {
      changes = { enabled: agent.enabled ? undefined : true };
    } else {
      const option = snapshot.modelsByAgent[slug]?.find(model => model.id === intent.modelId);
      if (!option?.provider || !option.model) return false;
      changes = { model: agent.modelId === option.id ? undefined : { provider: option.provider, model: option.model } };
    }
    return this.session.stage(slug, { publishedVersionId: version, expectedVersionId: version }, changes);
  }

  preview(snapshot: TeamsPageSnapshot): TeamsPageAgent[] {
    return snapshot.agents.map(agent => {
      const changes = this.session.changes(agent.slug);
      if (!changes) return agent;
      const model = changes.model;
      const option = model && snapshot.modelsByAgent[agent.slug]?.find(row => row.provider === model.provider && row.model === model.model);
      const modelLabels = model && this.modelLabels(option, model.provider, model.model);
      return {
        ...agent,
        canCall: changes.canCall ?? agent.canCall,
        ...(model && modelLabels && { modelId: option?.id ?? `${model.provider}/${model.model}`,
          modelLabel: modelLabels.full,
          modelChipLabel: modelLabels.chip,
          modelStatus: undefined, modelAvailability: undefined, modelPending: true }),
      };
    });
  }

  private modelLabels(option: TeamsListModel | undefined, provider: string, model: string): { full: string; chip: string } {
    const parts = option?.label.split(' · ') ?? [];
    const providerLabel = parts[0] || provider;
    const label = parts.slice(1).join(' · ') || option?.model || model;
    const routing = {
      providers: [{
        id: provider, name: providerLabel, connected: true, local: false, subscription: false,
        status: 'ready' as const, coolingUntil: null, lastError: null, models: [{ id: model, label }],
      }],
    } satisfies Pick<ModelRoutingState, 'providers'>;
    const fullModelName = modelName(routing, provider, model);
    const fullProviderName = providerName(routing, provider);

    return { full: `${fullModelName} through ${fullProviderName}`, chip: shortModelName(fullModelName) };
  }
}
