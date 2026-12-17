// SPDX-License-Identifier: GPL-2.0-or-later

import { modelRouter } from '../agent/languagemodels/modelRouter';
import { effectiveModelChoice } from '../agent/languagemodels/threadModelChoice';
import { LaunchPreviewSession } from '../agent/services/ModelLaunchPreview';
import { SubconsciousAgentFilter } from '../shared/SubconsciousAgentFilter';

import type { AgentDefinition } from '../agent/database/models/AgentDefinitionModel';
import type { TeamDirectoryEntry, TeamModelSummary } from '../shared/teamDirectory';

export const TEAM_ROUTING_UNAVAILABLE = 'Teams model routing is temporarily unavailable.';

export class TeamDirectoryProjection {
  constructor(
    private readonly routing: Pick<typeof modelRouter, 'providerInfo' | 'getEditableState'> = modelRouter,
    private readonly subconsciousFilter: SubconsciousAgentFilter = new SubconsciousAgentFilter(),
  ) {}

  async project(definitions: readonly AgentDefinition[]): Promise<TeamDirectoryEntry[]> {
    const live = definitions.filter(row => row.status !== 'archive');
    if (!live.length) return [];

    const [providers, settings] = await Promise.all([
      this.routing.providerInfo(true), this.routing.getEditableState(true),
    ]).catch(() => { throw new Error(TEAM_ROUTING_UNAVAILABLE) });
    const session = new LaunchPreviewSession(providers, settings);

    return Promise.all(live.map(async(row) => {
      const modelSummary = await this.summarize(row, session, settings);
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        enabled: row.enabled,
        canCall: [...row.can_call],
        costTier: row.cost_tier,
        whenToCall: row.when_to_call,
        type: typeof row.config?.type === 'string' ? row.config.type : null,
        modelSummary,
        ...(row.use_case_file_id && row.use_case_version_id && row.source_kind === 'local'
          ? { editVersionId: row.use_case_version_id } : {}),
      };
    }));
  }

  private async summarize(row: AgentDefinition, session: LaunchPreviewSession, settings: Awaited<ReturnType<typeof modelRouter.getEditableState>>): Promise<TeamModelSummary> {
    // Match graph hydration and turn precedence without a thread or task override.
    const choice = effectiveModelChoice({
      provider: row.provider,
      model: row.model_slot || row.model,
      agentChoice: row.model_choice,
    });
    // Internal subconscious definitions preview against the subconscious slot; all other definitions use the agents slot.
    const slot = this.subconsciousFilter.isInternalSubconscious(row) ? 'subconscious' : 'agents';
    const preview = await session.preview({ agentId: row.id, slug: row.slug, choice }, { slot });
    const binding = settings.workerBindings?.[row.slug];
    const configured = binding?.agentId === row.id ? binding.candidates[0] : choice.mode === 'pin' ? choice : undefined;
    const selected = preview.candidates[0] ?? configured;
    return { status: preview.status, provider: selected?.provider ?? null, model: selected?.model ?? null };
  }
}
