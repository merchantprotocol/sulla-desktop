// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentRuntimeContentRow } from '@pkg/agent/database/models/AgentDefinitionModel';
import { configYamlMarkdownFiles } from '@pkg/main/marketplace/agentPackageManifest';

/**
 * config.yaml keys that project into their own agent_definitions columns. A config.yaml manifest
 * folds them into its top level, so they are not part of the row's free-form config.
 */
const FIRST_CLASS_CONFIG_KEYS = [
  'name', 'description', 'version', 'enabled', 'agentAwareness', 'provider', 'model', 'modelSlot', 'modelChoice',
  'model_choice', 'modelPriority', 'models', 'runLocation', 'runSandboxed', 'tools', 'skills', 'routines',
  'whenToCall', 'whenNotToCall', 'send', 'returns', 'costTier', 'canCall', 'frontDoor', 'directory',
] as const;

/**
 * What a published agent package would write into agent_definitions. A null directory field or
 * undefined runLocation/runSandboxed/agentAwareness means the manifest omitted it, so the projection keeps the row value.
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
  runSandboxed?: boolean;
}

/** Decides whether projecting a Files package would change an agent's runtime content. */
export class PublishedAgentRuntimeComparison {
  /**
   * Names of runtime fields the projection would change; empty means identical content. Prompts
   * compare as the Markdown package each side exports to, so a row exported as a draft and then
   * published compares equal on the next scan.
   */
  differences(row: AgentRuntimeContentRow, projected: ProjectedAgentContent): string[] {
    const checks: [string, unknown, unknown][] = [
      ['name', row.name ?? '', projected.name],
      ['description', row.description ?? '', projected.description],
      ['prompt', this.markdown(row.prompt_files, this.rowPrompt(row), row.soul_content, row.goals_content),
        this.markdown(projected.promptFiles, projected.prompt, projected.soul, projected.goals)],
      ['allowed_tools', row.allowed_tools ?? [], projected.tools],
      ['skill_refs', row.skill_refs ?? [], projected.skills],
      ['routine_refs', row.routine_refs ?? [], projected.routines],
      ['config', this.comparableConfig(row.config), this.comparableConfig(projected.config)],
    ];
    if (projected.whenToCall !== null) checks.push(['when_to_call', row.when_to_call ?? '', projected.whenToCall]);
    if (projected.whenNotToCall !== null) checks.push(['when_not_to_call', row.when_not_to_call ?? '', projected.whenNotToCall]);
    if (projected.send !== null) checks.push(['send', row.send ?? '', projected.send]);
    if (projected.returns !== null) checks.push(['returns', row.returns ?? '', projected.returns]);
    if (projected.costTier !== null) checks.push(['cost_tier', row.cost_tier, projected.costTier]);
    if (projected.canCall !== null) checks.push(['can_call', row.can_call ?? [], projected.canCall]);
    if (typeof projected.agentAwareness === 'boolean') checks.push(['agent_awareness', row.agent_awareness !== false, projected.agentAwareness]);
    if (projected.runLocation) checks.push(['run_location', row.run_location === 'vm' ? 'vm' : 'container', projected.runLocation]);
    if (typeof projected.runSandboxed === 'boolean') checks.push(['run_sandboxed', row.run_sandboxed === true, projected.runSandboxed]);
    return checks.filter(([, current, next]) => this.canonical(current) !== this.canonical(next)).map(([field]) => field);
  }

  /** The prompt a row runs with and exports as prompt.md: prompt_content, else the legacy system_prompt. */
  rowPrompt(row: Pick<AgentRuntimeContentRow, 'prompt_content' | 'system_prompt'>): string {
    return row.prompt_content || row.system_prompt || '';
  }

  /**
   * The config a config.yaml package stores in agent_definitions.config: its free-form keys only.
   * modelChoice stays, matching the category policy's own config shape; it is still not compared.
   */
  storedConfig(config: unknown): Record<string, unknown> {
    const value = this.object(config);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const { modelChoice, ...rest } = value as Record<string, unknown>;
    return { ...this.without(rest), ...(modelChoice === undefined ? {} : { modelChoice }) };
  }

  private comparableConfig(config: unknown): Record<string, unknown> {
    const value = this.object(config);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const { removedFromEditor: _removed, frontDoorChosen: _frontDoorChosen, ...rest } = value as Record<string, unknown>;
    return this.without(rest);
  }

  private without(config: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(config).filter(([key]) => !(FIRST_CLASS_CONFIG_KEYS as readonly string[]).includes(key)));
  }

  /** Runtime ignores blank Markdown files, so blank and absent compare equal. */
  private markdown(promptFiles: unknown, prompt: string, soul: string | null, goals: string | null): Record<string, string> {
    return Object.fromEntries(Object.entries(configYamlMarkdownFiles(this.object(promptFiles), { prompt, soul, goals }))
      .filter(([, content]) => content.trim() !== ''));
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
