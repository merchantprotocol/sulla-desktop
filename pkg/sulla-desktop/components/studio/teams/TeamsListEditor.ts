// SPDX-License-Identifier: GPL-2.0-or-later

export interface TeamsListAgent {
  editVersionId?: string;
  slug: string;
  name: string;
  enabled: boolean;
  modelId?: string | null;
  modelLabel?: string | null;
  modelChipLabel?: string | null;
  costTier?: string | null;
  isCodex?: boolean;
}

export interface TeamsListTeam {
  leadSlug: string;
  memberSlugs: readonly string[];
}

export interface TeamsListModel {
  id: string;
  label: string;
  /** Concrete model ID if the selection ID is opaque or provider-qualified. */
  model?: string;
  provider?: string;
}

/** Computes edit intents without mutating the parent's directory or draft state. */
export class TeamsListEditor {
  private readonly agents: Map<string, TeamsListAgent>;
  private readonly modelsByAgent: Readonly<Record<string, readonly TeamsListModel[]>>;

  constructor(
    agents: readonly TeamsListAgent[],
    modelsByAgent: Readonly<Record<string, readonly TeamsListModel[]>>,
  ) {
    this.agents = new Map(agents.map(agent => [agent.slug, agent]));
    this.modelsByAgent = modelsByAgent;
  }

  agent(slug: string): TeamsListAgent | undefined {
    return this.agents.get(slug);
  }

  isUnrestricted(team: TeamsListTeam): boolean {
    return team.memberSlugs.includes('*');
  }

  candidates(team: TeamsListTeam): TeamsListAgent[] {
    if (this.isUnrestricted(team)) return [];
    const excluded = new Set([team.leadSlug, ...team.memberSlugs]);
    return [...this.agents.values()].filter(agent => !excluded.has(agent.slug));
  }

  add(team: TeamsListTeam, slug: string): string[] | undefined {
    if (!this.candidates(team).some(agent => agent.slug === slug)) return;
    return [...team.memberSlugs, slug];
  }

  remove(team: TeamsListTeam, slug: string): string[] | undefined {
    if (this.isUnrestricted(team) || !team.memberSlugs.includes(slug)) return;
    return team.memberSlugs.filter(member => member !== slug);
  }

  move(team: TeamsListTeam, slug: string, target: string): string[] | undefined {
    if (this.isUnrestricted(team) || slug === target) return;
    const from = team.memberSlugs.indexOf(slug);
    const to = team.memberSlugs.indexOf(target);

    if (from < 0 || to < 0) return;
    const members = [...team.memberSlugs];

    members.splice(from, 1);
    members.splice(to, 0, slug);
    return members;
  }

  models(slug: string): readonly TeamsListModel[] {
    const options = this.modelsByAgent[slug] ?? [];
    const agent = this.agent(slug);

    if (!(agent?.isCodex ?? /codex/i.test(slug))) return options;
    const preferred = options.find(option => (option.model ?? option.id) === 'gpt-6.2-sol');
    return preferred ? [preferred, ...options.filter(option => option !== preferred)] : options;
  }

  canSetModel(slug: string, id: string): boolean {
    const agent = this.agent(slug);

    return !!agent && agent.modelId !== id && this.models(slug).some(option => option.id === id);
  }
}
