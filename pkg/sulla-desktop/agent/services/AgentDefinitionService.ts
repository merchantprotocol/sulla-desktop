// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import path from 'path';

import yaml from 'yaml';

import { FRONT_DOOR_CHOSEN_KEY, isRetiredCodingManagerSlug } from '../builtinAgents';
import {
  AgentDefinitionModel,
  type AgentCostTier,
  type AgentDefinition,
  type AgentDefinitionInput,
  type AgentDefinitionPatch,
  type AgentDefinitionStatus,
  type AgentModelSlot,
  type AgentDefinitionUpdateOptions,
} from '../database/models/AgentDefinitionModel';
import { resolveAllAgentsDirs } from '../utils/sullaPaths';

import type { PoolClient } from 'pg';

export const AGENT_MANIFEST_API_VERSION = 'sulla/v3';

export interface AgentMarketplaceManifest {
  apiVersion:      'sulla/v3';
  kind:            'Agent';
  manifestVersion: 1;
  metadata:        { slug: string; title: string; description: string; version: string; author?: string; marketplaceTemplateId?: string };
  spec: {
    enabled?: boolean;
    agentAwareness?: boolean;
    provider?:   string;
    /** @deprecated Read for compatibility only; new manifests write modelSlot. */
    model?:      string;
    modelSlot?:  AgentModelSlot;
    modelChoice?: import('../languagemodels/modelRoutingTypes').AgentModelChoice;
    models?: Omit<import('../languagemodels/agentModelTiers').AgentModelTiers, 'version'> & { version?: 1 };
    prompt:      string;
    soul?:       string;
    goals?:      string;
    tools:       string[];
    skills:      string[];
    routines?:    string[];
    config:      Record<string, unknown>;
    promptFiles: Record<string, string>;
    /** Agent-directory card (optional; older manifests omit it). */
    directory?: {
      whenToCall?:    string;
      whenNotToCall?: string;
      send?:          string;
      returns?:       string;
      costTier?:      AgentCostTier | null;
      canCall?:       string[];
      frontDoor?:     boolean;
    };
  };
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).filter(Boolean) : [];
}

function isModelSlot(value: unknown): value is AgentModelSlot {
  return value === 'primary' || value === 'secondary' || value === 'subconscious';
}

/** Back-compat bridge for old config.yaml/manifest model pins. */
function legacyModelSlot(value: unknown): AgentModelSlot | null {
  const model = typeof value === 'string' ? value.toLowerCase() : '';
  if (!model) return null;
  if (/(haiku|mini|flash|nano|lite|luna|fast)/.test(model)) return 'subconscious';
  if (/(sonnet|sol|turbo|medium)/.test(model)) return 'secondary';
  return 'primary';
}

/** Runtime-facing facade for database-backed agent definitions. */
export class AgentDefinitionService {
  private readonly routableAgentListeners = new Set<() => void>();

  get(id: string): Promise<AgentDefinition | null> { return AgentDefinitionModel.get(id) }
  findBySlug(slug: string): Promise<AgentDefinition | null> { return AgentDefinitionModel.findBySlug(slug) }
  list(status?: AgentDefinitionStatus): Promise<AgentDefinition[]> { return AgentDefinitionModel.list(status) }
  async create(input: AgentDefinitionInput): Promise<AgentDefinition> {
    if (isRetiredCodingManagerSlug(input.slug)) throw new Error(`Agent ${ input.slug } is retired and cannot be created.`);
    const created = await AgentDefinitionModel.create(input);
    this.notifyRoutableAgentsChanged();
    return created;
  }
  async update(
    id: string,
    patch: AgentDefinitionPatch,
    expectedUpdatedAt?: string,
    options: { fromEditor?: boolean } = {},
  ): Promise<AgentDefinition | null> {
    const current = await this.get(id);
    if (!current) return null;
    if (isRetiredCodingManagerSlug(current.slug) && (patch.enabled === true || (patch.status !== undefined && patch.status !== 'archive'))) {
      throw new Error(`Agent ${ current.slug } is retired and cannot be enabled or unarchived.`);
    }
    const promptFiles = patch.promptContent !== undefined && patch.promptFiles === undefined
      ? { ...current.prompt_files, 'prompt.md': patch.promptContent }
      : patch.promptFiles;
    const updateOptions: AgentDefinitionUpdateOptions = {
      markLinkedOwnerEdited: options.fromEditor === true && this.hasOwnerContentChange(current, patch),
    };
    const updated = await AgentDefinitionModel.update(
      id,
      { ...patch, ...(promptFiles ? { promptFiles } : {}) },
      expectedUpdatedAt,
      undefined,
      updateOptions,
    );
    if (updated && this.affectsRoutableAgents(patch)) this.notifyRoutableAgentsChanged();
    return updated;
  }

  async setStatus(id: string, status: AgentDefinitionStatus): Promise<AgentDefinition | null> {
    const current = await this.get(id);
    if (!current) return null;
    if (isRetiredCodingManagerSlug(current.slug) && status !== 'archive') {
      throw new Error(`Agent ${ current.slug } is retired and cannot be unarchived.`);
    }
    const updated = await AgentDefinitionModel.setStatus(id, status);
    if (updated) this.notifyRoutableAgentsChanged();
    return updated;
  }
  async delete(id: string): Promise<boolean> {
    const deleted = await AgentDefinitionModel.delete(id);
    if (deleted) this.notifyRoutableAgentsChanged();
    return deleted;
  }

  onRoutableAgentsChanged(listener: () => void): () => void {
    this.routableAgentListeners.add(listener);
    return () => this.routableAgentListeners.delete(listener);
  }

  private affectsRoutableAgents(patch: AgentDefinitionPatch): boolean {
    return patch.enabled !== undefined || patch.status !== undefined || patch.name !== undefined;
  }

  private hasOwnerContentChange(current: AgentDefinition, patch: AgentDefinitionPatch): boolean {
    const comparisons: Array<[unknown, unknown]> = [
      [patch.name, current.name],
      [patch.description, current.description],
      [patch.systemPrompt, current.system_prompt],
      [patch.soulContent, current.soul_content],
      [patch.allowedTools, current.allowed_tools],
      [patch.skillRefs, current.skill_refs],
      [patch.routineRefs, current.routine_refs],
      [patch.modelPriority, current.model_priority],
      [patch.promptContent, current.prompt_content],
      [patch.goalsContent, current.goals_content],
      [patch.promptFiles, current.prompt_files],
      [patch.provider, current.provider],
      [patch.model, current.model],
      [patch.modelSlot, current.model_slot],
      [patch.modelChoice, current.model_choice],
      [patch.agentAwareness, current.agent_awareness],
      [patch.runLocation, current.run_location],
      [patch.runSandboxed, current.run_sandboxed],
      [patch.whenToCall, current.when_to_call],
      [patch.whenNotToCall, current.when_not_to_call],
      [patch.send, current.send],
      [patch.returns, current.returns],
      [patch.costTier, current.cost_tier],
      [patch.canCall, current.can_call],
    ];
    if (comparisons.some(([next, previous]) => next !== undefined && !this.sameValue(next, previous))) return true;

    // The front-door selector is a preference, not agent content. Ignore its
    // marker when a full config object is submitted alongside other editor data.
    return patch.config !== undefined && !this.sameValue(
      this.configContent(patch.config),
      this.configContent(current.config),
    );
  }

  private configContent(config: Record<string, unknown>): Record<string, unknown> {
    const content = { ...config };
    delete content[FRONT_DOOR_CHOSEN_KEY];
    return content;
  }

  private sameValue(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true;
    if (Array.isArray(left) || Array.isArray(right)) {
      return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
        left.every((value, index) => this.sameValue(value, right[index]));
    }
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).sort();
    const rightKeys = Object.keys(rightRecord).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
      key === rightKeys[index] && this.sameValue(leftRecord[key], rightRecord[key]));
  }

  private notifyRoutableAgentsChanged(): void {
    for (const listener of this.routableAgentListeners) {
      try { listener() } catch { /* a lifecycle observer cannot block the definition save */ }
    }
  }

  removeFromEditor(id: string) { return AgentDefinitionModel.removeFromEditor(id) }

  /** Import legacy directories once. Existing DB slugs always win. */
  async importLegacyDirectories(roots = resolveAllAgentsDirs()): Promise<{ imported: number; skipped: number; errors: string[] }> {
    let imported = 0;
    let skipped = 0;
    const errors: string[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || seen.has(entry.name)) continue;
        seen.add(entry.name);
        if (isRetiredCodingManagerSlug(entry.name)) {
          skipped++;
          continue;
        }
        const dir = path.join(root, entry.name);
        const configPath = path.join(dir, 'config.yaml');
        if (!fs.existsSync(configPath)) continue;
        try {
          const config = yaml.parse(fs.readFileSync(configPath, 'utf8')) ?? {};
          const promptFiles: Record<string, string> = {};
          for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
            if (file.isFile() && file.name.endsWith('.md') && file.name !== 'environment.md') {
              promptFiles[file.name] = fs.readFileSync(path.join(dir, file.name), 'utf8');
            }
          }
          const existed = await this.findBySlug(entry.name);
          if (existed) { skipped++; continue; }
          await AgentDefinitionModel.importIfMissing({
            slug:          entry.name,
            name:          String(config.name || entry.name),
            description:   String(config.description || ''),
            systemPrompt:  promptFiles['prompt.md'] ?? '',
            promptContent: promptFiles['prompt.md'] ?? '',
            soulContent:   promptFiles['soul.md'] ?? '',
            goalsContent:  promptFiles['goals.md'] ?? '',
            promptFiles,
            allowedTools:  stringArray(config.tools),
            skillRefs:     stringArray(config.skills),
            routineRefs:   stringArray(config.routines),
            provider:      typeof config.provider === 'string' ? config.provider : null,
            model:         typeof config.model === 'string' ? config.model : null,
            modelSlot:     isModelSlot(config.modelSlot) ? config.modelSlot : legacyModelSlot(config.model),
            config,
            status:        'production',
            sourceKind:    'filesystem-import',
          });
          imported++;
        } catch (error) {
          errors.push(`${ entry.name }: ${ error instanceof Error ? error.message : String(error) }`);
        }
      }
    }
    return { imported, skipped, errors };
  }

  toManifest(agent: AgentDefinition): AgentMarketplaceManifest {
    return {
      apiVersion:      AGENT_MANIFEST_API_VERSION,
      kind:            'Agent',
      manifestVersion: 1,
      metadata:        {
        slug:        agent.slug,
        title:       agent.name,
        description: agent.description,
        version:     agent.marketplace_version ?? agent.version ?? '1.0.0',
        ...(agent.marketplace_author ? { author: agent.marketplace_author } : {}),
        ...(agent.marketplace_template_id ? { marketplaceTemplateId: agent.marketplace_template_id } : {}),
      },
      spec: {
        enabled: agent.enabled,
        agentAwareness: agent.agent_awareness,
        ...(agent.provider ? { provider: agent.provider } : {}),
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.model_choice ? { modelChoice: agent.model_choice } : {}),
        prompt:      agent.prompt_content,
        soul:        agent.soul_content,
        goals:       agent.goals_content,
        tools:       agent.allowed_tools,
        skills:      agent.skill_refs,
        routines:    agent.routine_refs,
        config:      agent.config,
        promptFiles: agent.prompt_files,
        directory:   {
          whenToCall:    agent.when_to_call,
          whenNotToCall: agent.when_not_to_call,
          send:          agent.send,
          returns:       agent.returns,
          costTier:      agent.cost_tier,
          canCall:       agent.can_call,
          ...(typeof agent.front_door === 'boolean' ? { frontDoor: agent.front_door } : {}),
        },
      },
    };
  }

  async exportManifest(slug: string): Promise<AgentMarketplaceManifest> {
    const agent = await this.findBySlug(slug);
    if (!agent) throw new Error(`Agent not found: ${ slug }`);
    return this.toManifest(agent);
  }

  async importManifest(manifest: AgentMarketplaceManifest, local?: { existing: AgentDefinition | null; transaction?: { client: PoolClient; id: string } }): Promise<AgentDefinition> {
    if (manifest.apiVersion !== AGENT_MANIFEST_API_VERSION || manifest.kind !== 'Agent' || manifest.manifestVersion !== 1) {
      throw new Error('Unsupported agent manifest. Expected sulla/v3 Agent manifestVersion 1.');
    }
    const { metadata, spec } = manifest;
    if (!metadata?.slug || !metadata?.title || !spec || typeof spec.prompt !== 'string') {
      throw new Error('Invalid agent manifest: metadata.slug, metadata.title, and spec.prompt are required.');
    }
    const existing = local ? local.existing : await AgentDefinitionModel.findExactBySlug(metadata.slug);
    const input: AgentDefinitionInput = {
      slug:                  metadata.slug,
      name:                  metadata.title,
      agentAwareness:        typeof spec.agentAwareness === 'boolean' ? spec.agentAwareness : true,
      description:           metadata.description ?? '',
      systemPrompt:          spec.prompt,
      promptContent:         spec.prompt,
      soulContent:           spec.soul ?? '',
      goalsContent:          spec.goals ?? '',
      promptFiles:           spec.promptFiles ?? {},
      allowedTools:          spec.tools ?? [],
      skillRefs:             spec.skills ?? [],
      ...(spec.routines === undefined ? {} : { routineRefs: stringArray(spec.routines) }),
      provider:              spec.provider ?? null,
      modelChoice:           spec.modelChoice,
      model:                 spec.model ?? null,
      modelSlot:             spec.modelSlot ?? legacyModelSlot(spec.model),
      config:                spec.config ?? {},
      version:               metadata.version,
      status:                'production',
      sourceKind:            local ? existing?.source_kind ?? 'local' : 'marketplace',
      marketplaceTemplateId: metadata.marketplaceTemplateId ?? null,
      marketplaceSlug:       metadata.slug,
      marketplaceVersion:    metadata.version,
      marketplaceAuthor:     metadata.author ?? null,
      ...(spec.directory
        ? {
          whenToCall:    spec.directory.whenToCall ?? '',
          whenNotToCall: spec.directory.whenNotToCall ?? '',
          send:          spec.directory.send ?? '',
          returns:       spec.directory.returns ?? '',
          costTier:      spec.directory.costTier ?? null,
          canCall:       spec.directory.canCall ?? [],
          ...(typeof spec.directory.frontDoor === 'boolean' ? { frontDoor: spec.directory.frontDoor } : {}),
        }
        : {}),
    };
    if (!existing) return local?.transaction ? AgentDefinitionModel.create(input, undefined, local.transaction) : this.create(input);
    const updated = await this.update(existing.id, input, local ? existing.updated_at : undefined);
    if (!updated) throw new Error('This agent changed while it was being imported. Reload its profile and try again.');
    return updated;
  }
}

export const agentDefinitionService = new AgentDefinitionService();
