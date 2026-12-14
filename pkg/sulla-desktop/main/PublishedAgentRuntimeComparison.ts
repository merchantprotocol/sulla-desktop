// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentRuntimeContentRow } from '@pkg/agent/database/models/AgentDefinitionModel';

/**
 * What a published agent package would write into agent_definitions. A null directory field or
 * undefined runLocation/agentAwareness means the manifest omitted it, so the projection keeps the row value.
 */
export interface ProjectedAgentContent {
  name: string;
  description: string;
  prompt: string;
  soul: string;
  goals: string;
  tools: string[];
  skills: string[];
  routines: string[];
  config: Record<string, unknown>;
  promptFiles: Record<string, unknown>;
  whenToCall: string | null;
  whenNotToCall: string | null;
  send: string | null;
  returns: string | null;
  costTier: string | null;
  canCall: string[] | null;
  agentAwareness?: boolean;
  runLocation?: 'vm' | 'container';
}

/** Decides whether projecting a Files package would change an agent's runtime content. */
export class PublishedAgentRuntimeComparison {
  /** Names of runtime fields the projection would change; empty means identical content. */
  differences(row: AgentRuntimeContentRow, projected: ProjectedAgentContent): string[] {
    const checks: [string, unknown, unknown][] = [
      ['name', row.name ?? '', projected.name],
      ['description', row.description ?? '', projected.description],
      ['system_prompt', row.system_prompt ?? '', projected.prompt],
      ['prompt_content', row.prompt_content ?? '', projected.prompt],
      ['soul_content', row.soul_content ?? '', projected.soul],
      ['goals_content', row.goals_content ?? '', projected.goals],
      ['allowed_tools', row.allowed_tools ?? [], projected.tools],
      ['skill_refs', row.skill_refs ?? [], projected.skills],
      ['routine_refs', row.routine_refs ?? [], projected.routines],
      ['prompt_files', this.object(row.prompt_files), projected.promptFiles],
      ['config', this.object(row.config), projected.config],
    ];
    if (projected.whenToCall !== null) checks.push(['when_to_call', row.when_to_call ?? '', projected.whenToCall]);
    if (projected.whenNotToCall !== null) checks.push(['when_not_to_call', row.when_not_to_call ?? '', projected.whenNotToCall]);
    if (projected.send !== null) checks.push(['send', row.send ?? '', projected.send]);
    if (projected.returns !== null) checks.push(['returns', row.returns ?? '', projected.returns]);
    if (projected.costTier !== null) checks.push(['cost_tier', row.cost_tier, projected.costTier]);
    if (projected.canCall !== null) checks.push(['can_call', row.can_call ?? [], projected.canCall]);
    if (typeof projected.agentAwareness === 'boolean') checks.push(['agent_awareness', row.agent_awareness !== false, projected.agentAwareness]);
    if (projected.runLocation) checks.push(['run_location', row.run_location === 'vm' ? 'vm' : 'container', projected.runLocation]);
    return checks.filter(([, current, next]) => this.canonical(current) !== this.canonical(next)).map(([field]) => field);
  }

  private object(value: unknown): unknown {
    if (typeof value !== 'string') return value ?? {};
    try { return JSON.parse(value) } catch { return value }
  }

  /** Key-order-insensitive JSON so jsonb round trips compare equal. */
  private canonical(value: unknown): string {
    return JSON.stringify(this.sorted(value));
  }

  private sorted(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => this.sorted(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
        .map(key => [key, this.sorted((value as Record<string, unknown>)[key])]));
    }
    return value;
  }
}
