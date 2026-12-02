// SPDX-License-Identifier: GPL-2.0-or-later

import type { TeamsDraftChanges } from '../../../shared/teamsEdit';
import type { TeamsEditSession } from './TeamsEditSession';
import type { TeamsPageSnapshot } from './TeamsPageDirectory';
import type { TeamsEditIntent, TeamsPageAgent } from './TeamsPageIndex';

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
      return {
        ...agent,
        canCall: changes.canCall ?? agent.canCall,
        ...(model && { modelId: option?.id ?? `${model.provider}/${model.model}`,
          modelLabel: option?.label ?? `${model.provider} · ${model.model}`, modelStatus: undefined }),
      };
    });
  }
}
