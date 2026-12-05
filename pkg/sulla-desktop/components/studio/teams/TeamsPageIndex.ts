// SPDX-License-Identifier: GPL-2.0-or-later

import type { TeamsGraphAgent, TeamsGraphMembership } from './TeamsGraphLayout';
import type { TeamsListAgent, TeamsListModel, TeamsListTeam } from './TeamsListEditor';

export interface TeamsPageAgent extends TeamsListAgent {
  canCall: readonly string[];
  whenToCall?: string | null;
  modelStatus?: import('@pkg/shared/teamDirectory').TeamModelSummary['status'];
}

export type TeamsEditIntent =
  | { kind: 'members'; leadSlug: string; memberSlugs: string[] }
  | { kind: 'model'; agentSlug: string; modelId: string }
  | { kind: 'enabled'; agentSlug: string; enabled: true };

export type TeamsFilter = 'all' | 'leads' | 'problems';

export class TeamsPageIndex {
  readonly bySlug = new Map<string, TeamsPageAgent>();
  readonly agents: TeamsPageAgent[];
  readonly graphAgents: TeamsGraphAgent[];
  readonly teams: TeamsListTeam[];
  readonly memberships: TeamsGraphMembership[] = [];
  readonly missing = new Set<string>();
  readonly problems = new Set<string>();
  readonly attention = new Set<string>();
  readonly modelLabels: string[];
  private readonly byLead = new Map<string, TeamsListTeam>();
  private readonly managers = new Map<string, string[]>();

  constructor(directory: readonly TeamsPageAgent[]) {
    for (const agent of directory) {
      if (agent.slug && agent.slug !== '*' && !this.bySlug.has(agent.slug)) this.bySlug.set(agent.slug, agent);
    }
    this.agents = [...this.bySlug.values()];
    this.graphAgents = this.agents.map(agent => ({
      id: agent.slug,
      name: agent.name,
      enabled: agent.enabled,
      modelLabel: agent.modelLabel ?? undefined,
      modelChipLabel: agent.modelChipLabel ?? undefined,
      modelAvailability: agent.modelAvailability,
      modelPending: agent.modelPending,
    }));
    this.teams = this.agents.map(agent => {
      const memberSlugs = agent.canCall.includes('*') ? ['*'] : [...new Set(agent.canCall.filter(Boolean))];
      const team = { leadSlug: agent.slug, memberSlugs };

      this.byLead.set(agent.slug, team);
      if (!agent.enabled) this.problems.add(agent.slug);
      if (memberSlugs.includes('*')) return team;

      for (const memberId of memberSlugs) {
        this.memberships.push({ leadId: agent.slug, memberId });
        const managers = this.managers.get(memberId) ?? [];

        managers.push(agent.slug);
        this.managers.set(memberId, managers);
        if (!this.bySlug.has(memberId)) this.missing.add(memberId);
        if (this.bySlug.get(memberId)?.enabled !== true) {
          this.attention.add(memberId);
          this.problems.add(memberId);
          this.problems.add(agent.slug);
        }
      }
      return team;
    });
    this.teams.sort((a, b) => Number(Boolean(b.memberSlugs.length)) - Number(Boolean(a.memberSlugs.length)));
    this.modelLabels = [...new Set(this.agents.map(agent => agent.modelLabel ?? 'Default'))].sort();
  }

  roster(slug: string): readonly string[] {
    return this.byLead.get(slug)?.memberSlugs ?? [];
  }

  worksFor(slug: string): readonly string[] {
    return this.managers.get(slug) ?? [];
  }

  visibleIds(search: string, filter: TeamsFilter, modelLabel: string): string[] | undefined {
    const query = search.trim().toLowerCase();

    if (!query && filter === 'all' && !modelLabel) return undefined;
    return [...this.bySlug.keys(), ...this.missing].filter(slug => {
      const agent = this.bySlug.get(slug);
      if (filter === 'leads' && !this.roster(slug).length) return false;
      if (filter === 'problems' && !this.problems.has(slug)) return false;
      if (modelLabel && (!agent || (agent.modelLabel ?? 'Default') !== modelLabel)) return false;
      return !query || [slug, agent?.name, agent?.modelLabel, agent?.whenToCall].some(value => value?.toLowerCase().includes(query));
    });
  }

  memberEdit(leadSlug: string, memberSlugs: readonly string[]): TeamsEditIntent | undefined {
    const team = this.byLead.get(leadSlug);

    // The delegation runtime treats no entries as open; never widen an explicit roster.
    if (!team || team.memberSlugs.includes('*') || !memberSlugs.length || new Set(memberSlugs).size !== memberSlugs.length) return;
    if (memberSlugs.some(slug => !slug || slug === '*' || (!team.memberSlugs.includes(slug) && (slug === leadSlug || !this.bySlug.has(slug))))) return;
    if (memberSlugs.length === team.memberSlugs.length && memberSlugs.every((slug, i) => slug === team.memberSlugs[i])) return;
    return { kind: 'members', leadSlug, memberSlugs: [...memberSlugs] };
  }

  modelEdit(agentSlug: string, modelId: string, options: readonly TeamsListModel[]): TeamsEditIntent | undefined {
    const agent = this.bySlug.get(agentSlug);

    if (!agent || agent.modelId === modelId || !options.some(option => option.id === modelId)) return;
    return { kind: 'model', agentSlug, modelId };
  }
}
